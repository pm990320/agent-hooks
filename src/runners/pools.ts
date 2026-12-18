import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isShuttingDown } from "./process-registry.ts";
import { shellQuote, type ExecFn } from "./step.ts";

interface Ticket {
  readonly id: string;
  readonly slots: number;
  readonly order: number;
  readonly running: boolean;
}

// Use the invoking user's cache, never a step's cwd or its configured env.
// Hashing preserves case even on case-insensitive filesystems.
function poolDirectory(pool: string): string {
  const xdg = process.env.XDG_CACHE_HOME;
  const root = xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".cache");
  const key = createHash("sha256").update(pool).digest("hex");
  return join(root, "agent-hooks", "pools", key);
}

// A PID alone can belong to a different process after a crash or reboot.
// Cache the birth stamp so polling doesn't spawn ps at each check. Hosts
// without ps still get the normal signal-0 liveness check.
const stamps = new Map<number, { stamp: string; expires: number }>();
function processStamp(pid: number, expected?: string): string {
  if (process.platform === "win32") return "0";
  const cached = stamps.get(pid);
  // A new owner's ticket can appear before the old PID's cache expires.
  if (cached && cached.expires > Date.now() && (!expected || expected === cached.stamp)) {
    return cached.stamp;
  }
  const result = spawnSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
    env: { LC_ALL: "C", TZ: "UTC" },
    encoding: "utf8",
    timeout: 1000,
  });
  const start = result.stdout?.trim();
  const stamp = start ? createHash("sha256").update(start).digest("hex").slice(0, 16) : "0";
  stamps.set(pid, { stamp, expires: Date.now() + 30_000 });
  return stamp;
}

function alive(pid: number, stamp = "0"): boolean {
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") return false;
    if ((err as NodeJS.ErrnoException).code !== "EPERM") throw err;
  }
  if (stamp === "0") return true;
  const current = processStamp(pid, stamp);
  return current === "0" || stamp === current;
}

/**
 * Register the shell before it can do any work, even if the CLI gets
 * SIGKILL just as it spawns. A reaper revokes the permit before looking
 * for a surviving child. Either it sees the child or the shell must exit.
 */
export function poolCommand(command: string, ticket: string): string {
  const path = shellQuote(ticket);
  return `: > ${path}/child-$$ && [ -f ${path}/running ] || exit 1\n${command}`;
}

const ticketPattern = /^(\d+)-(\d+)-([a-f0-9]+)-[a-f0-9-]+$/;

function queue(directory: string): Ticket[] {
  const tickets: Ticket[] = [];
  for (const id of readdirSync(directory)) {
    const match = ticketPattern.exec(id);
    if (!match) continue;
    const ownerAlive = alive(Number(match[1]), match[3]);
    const path = join(directory, id);
    let markers: string[];
    try {
      if (!ownerAlive) rmSync(join(path, "running"), { force: true });
      markers = readdirSync(path);
    } catch (err) {
      // The command finished between the two directory reads.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    const child = markers.find((entry) => /^child-\d+$/.test(entry));
    const pid = Number(child?.slice(6));
    if (!ownerAlive && !(child && alive(process.platform === "win32" ? pid : -pid))) {
      // Every directory has a unique nonce, so a concurrent reaper can
      // never remove a successor's ticket, even if a PID is reused.
      rmSync(path, { recursive: true, force: true });
      continue;
    }
    tickets.push({
      id,
      slots: Number(match[2]),
      order: Number(markers.find((entry) => /^\d+$/.test(entry)) ?? 0),
      running: markers.includes("running") || !!child,
    });
  }
  return tickets;
}

/**
 * Lamport's bakery algorithm. Announce before choosing max + 1, then
 * publish the number atomically as a filename. A concurrent chooser can
 * pick the same number (id breaks ties), but a later arrival must see our
 * number. Nobody passes an unfinished chooser or an earlier waiter.
 * Only the head can mark itself running, so two processes cannot both
 * claim the last slot. No shared counter, stale lock, or wall clock.
 */
async function waitForSlot(
  directory: string,
  id: string,
  onWait: (slots: number) => void,
): Promise<void> {
  const path = join(directory, id);
  const order = 1 + queue(directory).reduce((max, ticket) => Math.max(max, ticket.order), 0);
  writeFileSync(join(path, String(order)), "");
  for (;;) {
    const tickets = queue(directory);
    const slots = tickets.reduce((min, ticket) => Math.min(min, ticket.slots), Infinity);
    const running = tickets.filter((ticket) => ticket.running).length;
    const blocked = tickets.some((ticket) =>
      !ticket.running && (ticket.order < order || (ticket.order === order && ticket.id < id)),
    );
    if (isShuttingDown()) return;
    if (!blocked && running < slots) {
      // If a stricter request arrived while an earlier job was leaving,
      // the scan may have missed both. Retry with the new membership.
      const seen = new Set(tickets.map((ticket) => ticket.id));
      if (readdirSync(directory).some((entry) => ticketPattern.test(entry) && !seen.has(entry))) {
        continue;
      }
      writeFileSync(join(path, "running"), "");
      return;
    }
    onWait(slots);
    // Poll less often further down the queue.
    await delay(blocked ? 250 : 100);
  }
}

/** Wrap each actual invocation, including fan-out workers and fallbacks. */
export function pooledExec(
  exec: ExecFn,
  pool: string,
  slots: number,
  onWait: (slots: number) => void,
): ExecFn {
  const directory = poolDirectory(pool);
  let notified = false;
  return async (input) => {
    const held = process.env.AGENT_HOOKS_HELD_POOL;
    if (held) {
      throw new Error(`Outer command already holds pool "${held}". Set a pool only on the innermost step.`);
    }
    const id = `${String(process.pid)}-${String(slots)}-${processStamp(process.pid)}-${randomUUID()}`;
    const path = join(directory, id);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    try {
      await waitForSlot(directory, id, (limit) => {
        if (!notified) onWait(limit);
        notified = true;
      });
      if (isShuttingDown()) return { exitCode: 130, durationMs: 0 };
      return await exec({
        ...input,
        env: { ...input.env, AGENT_HOOKS_HELD_POOL: pool },
        poolTicket: path,
      });
    } finally {
      rmSync(path, { recursive: true, force: true });
    }
  };
}
