import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigSchema } from "../../src/config/schema.ts";
import { runPipeline } from "../../src/runners/pipeline.ts";
import { pooledExec } from "../../src/runners/pools.ts";
import type { ExecFn } from "../../src/runners/step.ts";

const input = { command: "work", cwd: "/project", env: {} };
const success = { exitCode: 0, durationMs: 1 };

describe("pool admission", () => {
  let cache: string;
  let previousCache: string | undefined;
  let previousHeld: string | undefined;

  beforeEach(() => {
    cache = fs.mkdtempSync(path.join(os.tmpdir(), "agent-hooks-pool-"));
    previousCache = process.env.XDG_CACHE_HOME;
    previousHeld = process.env.AGENT_HOOKS_HELD_POOL;
    process.env.XDG_CACHE_HOME = cache;
    delete process.env.AGENT_HOOKS_HELD_POOL;
  });

  afterEach(() => {
    if (previousCache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previousCache;
    if (previousHeld === undefined) delete process.env.AGENT_HOOKS_HELD_POOL;
    else process.env.AGENT_HOOKS_HELD_POOL = previousHeld;
    fs.rmSync(cache, { force: true, recursive: true });
  });

  test("parallel steps share slots with each individual file, including fallbacks", async () => {
    const config = ConfigSchema.parse({
      pools: { heavy: 2 },
      steps: {
        build: { pool: "heavy", invocation: "project", run: "build" },
        files: { pool: "heavy", invocation: "per-file", parallel: 4, run: "check {file}" },
        fallback: { pool: "heavy", files: "*.go", run: "lint", fallback: "all" },
      },
      pipelines: { ci: { steps: ["build", "files", "fallback"], parallel: true } },
    });
    let running = 0;
    let peak = 0;
    const commands: string[] = [];
    const messages: string[] = [];
    const result = await runPipeline({
      config,
      cwd: cache,
      pipelineName: "ci",
      files: ["a.ts", "b.ts", "c.ts", "d.ts"],
      onPoolWait: (message) => messages.push(message),
    }, async ({ command, env }) => {
      expect(env.AGENT_HOOKS_HELD_POOL).toBe("heavy");
      commands.push(command);
      peak = Math.max(peak, ++running);
      await Bun.sleep(10);
      running--;
      return success;
    });
    expect(result.ok).toBe(true);
    expect(peak).toBe(2);
    expect(commands.sort()).toEqual([
      "all", "build", "check 'a.ts'", "check 'b.ts'", "check 'c.ts'", "check 'd.ts'",
    ]);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('files queued for pool "heavy"');
  });

  test("different pools are independent and failed or timed out commands free their slots", async () => {
    const timeout = { exitCode: 124, timedOut: true, durationMs: 100 };
    const noQueue = () => { throw new Error("unexpected queue"); };
    const other = pooledExec(() => Promise.resolve(timeout), "Heavy", 1, noQueue);
    const first = pooledExec(async (args) => {
      expect(await other(args)).toEqual(timeout);
      throw new Error("exec failed");
    }, "heavy", 1, noQueue);
    await expect(first(input)).rejects.toThrow("exec failed");
    const exec: ExecFn = () => Promise.resolve(success);
    for (const pool of ["heavy", "Heavy"]) {
      expect(await pooledExec(exec, pool, 1, noQueue)(input)).toEqual(success);
    }
  });

  test("a nested request for an ancestor's pool fails instead of deadlocking", async () => {
    process.env.AGENT_HOOKS_HELD_POOL = "heavy";
    const run = pooledExec(() => Promise.resolve(success), "heavy", 1, () => {});
    await expect(run(input)).rejects.toThrow('already holds pool "heavy"');
    const other = pooledExec(() => Promise.resolve(success), "other", 1, () => {});
    await expect(other(input)).rejects.toThrow('already holds pool "heavy"');
  });

  test("skips need no queue storage, and a broken cache cannot bypass the pool", async () => {
    const config = ConfigSchema.parse({
      pools: { heavy: 1 },
      steps: { check: { pool: "heavy", files: "*.ts", run: "check" } },
      pipelines: { ci: { steps: ["check"] } },
    });
    const options = { config, cwd: cache, pipelineName: "ci", filesSelected: true };
    const exec: ExecFn = () => { throw new Error("should never run"); };
    const result = await runPipeline({ ...options, files: ["a.txt"] }, exec);
    expect(result.steps[0]?.result?.status).toBe("skipped");
    expect(fs.readdirSync(cache)).toEqual([]);
    fs.writeFileSync(path.join(cache, "agent-hooks"), "");
    await expect(runPipeline({ ...options, files: ["a.ts"] }, exec)).rejects.toThrow(/ENOTDIR|EEXIST/);
  });
});
