import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { ExitError } from "../../src/cli.ts";
import {
  registerRelatedCommand,
  runRelatedCommand,
  type RelatedCommandDeps,
} from "../../src/commands/related.ts";
import { ConfigNotFoundError } from "../../src/config/errors.ts";
import type { LoadedConfig } from "../../src/config/load.ts";
import { ConfigSchema } from "../../src/config/schema.ts";

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "agent-hooks-related-cmd-"));
  for (const file of [
    "src/a.test.ts",
    "features/login.steps.ts",
    "web/b.test.ts",
  ]) {
    await fs.mkdir(path.join(root, path.dirname(file)), { recursive: true });
    await fs.writeFile(path.join(root, file), "");
  }
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function loaded(steps: Record<string, unknown>): LoadedConfig {
  return {
    config: ConfigSchema.parse({ steps }),
    sourcePath: path.join(root, ".config", "agent-hooks.yml"),
    localPath: null,
  };
}

function harness(
  config: LoadedConfig,
  overrides: Partial<RelatedCommandDeps> = {},
): { deps: RelatedCommandDeps; out: () => string; err: () => string } {
  let out = "";
  let err = "";
  return {
    deps: {
      cwd: root,
      write: (text) => {
        out += text;
      },
      writeErr: (text) => {
        err += text;
      },
      load: () => Promise.resolve(config),
      ...overrides,
    },
    out: () => out,
    err: () => err,
  };
}

const steps = {
  "test-web": {
    run: "bun test {files}",
    files: "web/**",
    "related-tests": true,
  },
  "test-bdd": {
    run: "bun test {files}",
    "related-tests": {
      map: [{ from: "**/*.feature", to: "{dir}/{stem}.steps.ts" }],
    },
  },
  lint: { run: "eslint {files}" },
};

describe("runRelatedCommand", () => {
  test("prints one related test per line with the default rules", async () => {
    const { deps, out } = harness(loaded({ lint: steps.lint }));
    expect(await runRelatedCommand({ files: ["src/a.ts", "web/b.ts"] }, deps)).toBe(0);
    expect(out()).toBe("./src/a.test.ts\n./web/b.test.ts\n");
  });

  test("uses the only step with related-tests when --step is omitted", async () => {
    const { deps, out } = harness(
      loaded({ "test-bdd": steps["test-bdd"], lint: steps.lint }),
    );
    await runRelatedCommand({ files: ["features/login.feature"] }, deps);
    expect(out()).toBe("./features/login.steps.ts\n");
  });

  test("--step applies that step's rules and files glob", async () => {
    const { deps, out } = harness(loaded(steps));
    await runRelatedCommand(
      { files: ["src/a.ts", "web/b.ts"], step: "test-web" },
      deps,
    );
    expect(out()).toBe("./web/b.test.ts\n");
  });

  test("paths are relative to the config root, from a subdirectory", async () => {
    const { deps, out } = harness(loaded({}), { cwd: path.join(root, "src") });
    await runRelatedCommand({ files: ["a.ts"] }, deps);
    expect(out()).toBe("./src/a.test.ts\n");
  });

  test("files outside the config root are ignored with a warning", async () => {
    const { deps, out, err } = harness(loaded({}));
    expect(await runRelatedCommand({ files: ["../elsewhere.ts"] }, deps)).toBe(0);
    expect(out()).toBe("");
    expect(err()).toContain("ignoring ../elsewhere.ts");
  });

  test("errors: ambiguous, unknown, or non-related step; missing config", async () => {
    const cases: [Partial<{ step: string }>, string][] = [
      [{}, "several steps use related-tests (test-web, test-bdd)"],
      [{ step: "nope" }, 'unknown step "nope"'],
      [{ step: "lint" }, 'step "lint" has no related-tests: block'],
    ];
    for (const [args, message] of cases) {
      const { deps, err } = harness(loaded(steps));
      expect(await runRelatedCommand({ files: ["a.ts"], ...args }, deps)).toBe(2);
      expect(err()).toContain(message);
    }
    const missing = harness(loaded({}), {
      load: () => Promise.reject(new ConfigNotFoundError(root, [])),
    });
    expect(await runRelatedCommand({ files: ["a.ts"] }, missing.deps)).toBe(2);
    const broken = harness(loaded({}), {
      load: () => Promise.reject(new Error("boom")),
    });
    await expect(runRelatedCommand({ files: ["a.ts"] }, broken.deps)).rejects.toThrow("boom");
  });
});

describe("registerRelatedCommand", () => {
  test("parses files and --step, and maps a non-zero code to ExitError", async () => {
    let out = "";
    const program = (): Command => {
      const cmd = new Command().exitOverride();
      registerRelatedCommand(cmd, {
        cwd: root,
        write: (text) => {
          out += text;
        },
        writeErr: () => undefined,
        load: () => Promise.resolve(loaded(steps)),
      });
      return cmd;
    };
    await program().parseAsync(["related", "--step", "test-web", "web/b.ts"], {
      from: "user",
    });
    expect(out).toBe("./web/b.test.ts\n");
    await expect(
      program().parseAsync(["related", "a.ts"], { from: "user" }),
    ).rejects.toBeInstanceOf(ExitError);
  });

  test("default deps load the config from the current directory", async () => {
    await fs.mkdir(path.join(root, ".config"), { recursive: true });
    await fs.writeFile(path.join(root, ".config", "agent-hooks.yml"), "steps: {}\n");
    const writes: string[] = [];
    const errors: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    const originalErr = process.stderr.write.bind(process.stderr);
    const cwd = process.cwd();
    process.chdir(root);
    process.stdout.write = ((chunk: string) => {
      writes.push(chunk);
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string) => {
      errors.push(chunk);
      return true;
    }) as typeof process.stderr.write;
    try {
      const program = new Command().exitOverride();
      registerRelatedCommand(program);
      await program.parseAsync(["related", "src/a.ts", "../outside.ts"], {
        from: "user",
      });
    } finally {
      process.stdout.write = original;
      process.stderr.write = originalErr;
      process.chdir(cwd);
    }
    expect(writes.join("")).toBe("./src/a.test.ts\n");
    expect(errors.join("")).toContain("ignoring ../outside.ts");
  });
});
