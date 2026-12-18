import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCli } from "./support/cli.ts";

const cli = path.resolve(import.meta.dir, "../../src/index.ts");

describe("machine job pools across project roots", () => {
  let root: string;
  let pool: string;
  const children: Bun.Subprocess[] = [];

  beforeEach(() => {
    root = fs.mkdtempSync(path.resolve(os.tmpdir(), "agent-hooks-pools-"));
    pool = `heavy-${crypto.randomUUID()}`;
    fs.writeFileSync(path.join(root, "events"), "");
  });

  afterEach(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    await Promise.all(children.splice(0).map((child) => child.exited));
    fs.rmSync(root, { recursive: true, force: true });
  });

  function events() {
    return fs.readFileSync(path.join(root, "events"), "utf8").trim().split("\n");
  }

  // Each CLI gets its own Git root and blocks inside the step until released.
  // Removing the fixture also releases any orphaned shell on test failure.
  async function launch(name: string, limit: number, state: "started" | "queued", timeout = 0) {
    const cwd = path.join(root, name);
    const hold = path.join(cwd, "hold");
    const stderr = path.join(cwd, "stderr");
    const env = {
      PATH: process.env.PATH,
      HOME: root,
      XDG_CONFIG_HOME: path.join(root, "config"),
      XDG_CACHE_HOME: path.join(root, "cache"),
    };
    execFileSync("git", ["init", "-q", cwd], { env });
    fs.writeFileSync(hold, "");
    fs.writeFileSync(path.join(cwd, "agent-hooks.yml"), `
pools: { ${pool}: ${limit} }
steps:
  job:
    pool: ${pool}
    invocation: project
    timeout-ms: ${timeout}
    run: |
      echo ${name}-start >> ../events
      while [ -f hold ]; do sleep 0.02; done
      echo ${name}-end >> ../events
`);
    const child = Bun.spawn([process.execPath, cli, "run", "job", "--all"], {
      cwd,
      env,
      stdout: "ignore",
      stderr: Bun.file(stderr),
    });
    children.push(child);

    async function waitFor(target: "started" | "queued" | "exited") {
      const deadline = Date.now() + 5_000;
      for (;;) {
        const output = fs.readFileSync(stderr, "utf8");
        const started = events().includes(`${name}-start`);
        const exited = child.exitCode !== null || child.signalCode !== null;
        if (target === "exited" && exited) return;
        if (target === "started" && started) return;
        if (target === "queued" && !started && output.includes("queued") && output.includes(pool)) {
          return;
        }
        if (exited || (target === "queued" && started) || Date.now() >= deadline) {
          throw new Error(`${name} expected ${target}, saw ${events().join(", ")}\n${output}`);
        }
        await Bun.sleep(20);
      }
    }

    await waitFor(state);
    return {
      started: () => waitFor("started"),
      async finish() {
        fs.unlinkSync(hold);
        await waitFor("exited");
        expect(await child.exited).toBe(0);
      },
      async cancel(signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
        child.kill(signal);
        await waitFor("exited");
        expect(await child.exited).not.toBe(0);
      },
    };
  }

  test("machine override serializes jobs in FIFO order past a cancelled waiter", async () => {
    const config = path.join(root, "config", "agent-hooks");
    fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(path.join(config, "pools.yml"), `pools: { ${pool}: 1 }\n`);

    const holder = await launch("holder", 2, "started");
    const cancelled = await launch("cancelled", 2, "queued");
    const first = await launch("first", 2, "queued");
    const second = await launch("second", 2, "queued");
    await cancelled.cancel();
    await holder.finish();
    await first.started();
    await first.finish();
    await second.finish();
    expect(events()).toEqual([
      "holder-start", "holder-end", "first-start", "first-end", "second-start", "second-end",
    ]);
  }, 20_000);

  test("the strictest limit applies only while its holder is live", async () => {
    const strict = await launch("strict", 1, "started");
    const loose = await launch("loose", 2, "queued");
    await strict.finish();
    await loose.started();
    const peer = await launch("peer", 2, "started");
    expect(events()).toEqual(["strict-start", "strict-end", "loose-start", "peer-start"]);
    await loose.finish();
    await peer.finish();
  }, 20_000);

  test("waiting for a slot does not consume the command timeout", async () => {
    const holder = await launch("holder", 1, "started");
    const waiter = await launch("waiter", 1, "queued", 400);
    await Bun.sleep(500);
    await holder.finish();
    await waiter.finish();
  }, 20_000);

  test("timeout reaches workers that ignore the shell's termination signal", async () => {
    fs.writeFileSync(path.join(root, "agent-hooks.yml"), `
pools: { ${pool}: 1 }
steps:
  hang:
    pool: ${pool}
    invocation: project
    run: |
      sh -c 'trap "" TERM; echo started > worker; sleep 0.6; echo leaked >> worker'; true
    timeout-ms: 300
`);
    const result = await runCli(["run", "hang", "--files", "agent-hooks.yml", "--no-prompts"], {
      cwd: root,
      env: {
        XDG_CONFIG_HOME: path.join(root, "config"),
        XDG_CACHE_HOME: path.join(root, "cache"),
        AGENT_HOOKS_HELD_POOL: "",
      },
    });
    expect(result.exitCode).toBe(124);
    await Bun.sleep(500);
    expect(fs.readFileSync(path.join(root, "worker"), "utf8")).toBe("started\n");
  });

  test("a surviving command keeps its slot after the CLI is killed", async () => {
    const holder = await launch("holder", 1, "started");
    await holder.cancel("SIGKILL");
    const waiter = await launch("waiter", 1, "queued");
    fs.unlinkSync(path.join(root, "holder", "hold"));
    await waiter.finish();
    expect(events()).toEqual(["holder-start", "holder-end", "waiter-start", "waiter-end"]);
  }, 20_000);
});
