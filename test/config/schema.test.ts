import { describe, expect, test } from "bun:test";
import {
  ConfigSchema,
  PipelineSchema,
  StepSchema,
} from "../../src/config/schema.ts";

describe("StepSchema — run variants", () => {
  test("accepts string run", () => {
    const step = StepSchema.parse({ run: "eslint {files}" });
    expect(step.run).toBe("eslint {files}");
  });

  test("accepts object run with files variant only", () => {
    const step = StepSchema.parse({ run: { files: "eslint {files}" } });
    expect(typeof step.run).toBe("object");
  });

  test("accepts object run with project variant only", () => {
    const step = StepSchema.parse({ run: { project: "tsc --noEmit" } });
    expect(typeof step.run).toBe("object");
  });

  test("accepts object run with both variants", () => {
    const step = StepSchema.parse({
      run: {
        files: "vitest run --related {files}",
        project: "vitest run",
      },
    });
    expect(typeof step.run).toBe("object");
  });

  test("rejects empty object run", () => {
    expect(() => StepSchema.parse({ run: {} })).toThrow();
  });

  test("rejects empty string run", () => {
    expect(() => StepSchema.parse({ run: "" })).toThrow();
  });
});

describe("StepSchema — optional fields and defaults", () => {
  test("defaults invocation to args", () => {
    const step = StepSchema.parse({ run: "eslint" });
    expect(step.invocation).toBe("args");
  });

  test("defaults tags, requires, artifacts to empty arrays", () => {
    const step = StepSchema.parse({ run: "eslint" });
    expect(step.tags).toEqual([]);
    expect(step.requires).toEqual([]);
    expect(step.artifacts).toEqual([]);
  });

  test("accepts every invocation mode", () => {
    for (const mode of ["args", "per-file", "stdin", "xargs", "glob", "project"] as const) {
      const step = StepSchema.parse({ run: "x", invocation: mode });
      expect(step.invocation).toBe(mode);
    }
  });

  test("accepts grouped invocation fields for per-directory and per-marker-dir", () => {
    const perDirectory = StepSchema.parse({
      run: "terraform -chdir={dir} validate",
      invocation: "per-directory",
      "dir-from": "parent",
    });
    expect(perDirectory["dir-from"]).toBe("parent");

    const perMarker = StepSchema.parse({
      run: "helm lint {dir}",
      invocation: "per-marker-dir",
      marker: ["Chart.yaml", "go.mod"],
      "exclude-ancestors": "charts",
    });
    expect(perMarker.marker).toEqual(["Chart.yaml", "go.mod"]);
    expect(perMarker["exclude-ancestors"]).toBe("charts");
  });

  test("accepts chunk and parallel positive integers", () => {
    const step = StepSchema.parse({ run: "x", chunk: 200, parallel: 8 });
    expect(step.chunk).toBe(200);
    expect(step.parallel).toBe(8);
  });

  test("rejects chunk that isn't a positive integer", () => {
    expect(() => StepSchema.parse({ run: "x", chunk: 0 })).toThrow();
    expect(() => StepSchema.parse({ run: "x", chunk: -1 })).toThrow();
    expect(() => StepSchema.parse({ run: "x", chunk: 1.5 })).toThrow();
  });

  test("accepts every on-missing mode", () => {
    for (const mode of ["warn", "warn-skip", "skip", "fail"] as const) {
      const step = StepSchema.parse({ run: "x", "on-missing": mode });
      expect(step["on-missing"]).toBe(mode);
    }
  });

  test("accepts every on-failure mode", () => {
    for (const mode of ["warn", "fail"] as const) {
      const step = StepSchema.parse({ run: "x", "on-failure": mode });
      expect(step["on-failure"]).toBe(mode);
    }
  });

  test("accepts every requires shape", () => {
    const step = StepSchema.parse({
      run: "x",
      requires: [
        { command: "eslint" },
        { path: "node_modules/.bin" },
        { file: ".eslintrc.json" },
        { env: "NODE_ENV" },
        { "node-modules": true },
        { check: "python3 -c 'import yaml'" },
      ],
    });
    expect(step.requires).toHaveLength(6);
  });

  test("accepts area map with string when + string run", () => {
    const step = StepSchema.parse({
      run: "playwright test {files}",
      areas: {
        auth: { when: "src/auth/**", run: "e2e/auth/**/*.spec.ts" },
      },
    });
    expect(step.areas?.["auth"]?.when).toBe("src/auth/**");
  });

  test("accepts area map with array when + array run", () => {
    const step = StepSchema.parse({
      run: "playwright test {files}",
      areas: {
        checkout: {
          when: ["src/checkout/**", "src/payment/**"],
          run: ["e2e/checkout/**", "e2e/payment/**"],
        },
      },
    });
    expect(Array.isArray(step.areas?.["checkout"]?.when)).toBe(true);
  });

  test("accepts related-tests: true and the object form", () => {
    expect(
      StepSchema.parse({ run: "bun test {files}", "related-tests": true })[
        "related-tests"
      ],
    ).toBe(true);
    const step = StepSchema.parse({
      run: "bun test {files}",
      "related-tests": {
        defaults: false,
        tests: "**/*.steps.ts",
        map: [{ from: "**/*.feature", to: ["{dir}/{stem}.steps.ts"] }],
        always: ["test/smoke.test.ts", { when: "config/**", add: "test/config.test.ts" }],
      },
    });
    expect(step["related-tests"]).toMatchObject({ defaults: false });
  });

  test("rejects related-tests with areas or on a project step", () => {
    expect(() =>
      StepSchema.parse({
        run: "x {files}",
        "related-tests": true,
        areas: { app: { when: "app/**", run: "app/" } },
      }),
    ).toThrow(/related-tests and areas/);
    expect(() =>
      StepSchema.parse({ run: "x", invocation: "project", "related-tests": true }),
    ).toThrow(/file-scoped step/);
    expect(() =>
      StepSchema.parse({ run: "x", scope: "project", "related-tests": true }),
    ).toThrow(/file-scoped step/);
    expect(() =>
      StepSchema.parse({ run: "x", "related-tests": { map: [{ from: "a" }] } }),
    ).toThrow();
  });

  test("accepts every unmatched value", () => {
    for (const value of ["skip", "all", "smoke"] as const) {
      const step = StepSchema.parse({ run: "x", unmatched: value });
      expect(step.unmatched).toBe(value);
    }
  });

  test("accepts prompts block", () => {
    const step = StepSchema.parse({
      run: "x",
      prompts: {
        "on-success": "all good",
        "on-failure": "fix it",
      },
    });
    expect(step.prompts?.["on-failure"]).toBe("fix it");
  });

  test("accepts a when-changed block with string paths", () => {
    const step = StepSchema.parse({
      run: "x",
      "when-changed": { paths: "package.json", since: "head" },
    });
    expect(step["when-changed"]?.paths).toBe("package.json");
    expect(step["when-changed"]?.since).toBe("head");
  });

  test("accepts a when-changed block with array paths", () => {
    const step = StepSchema.parse({
      run: "x",
      "when-changed": {
        paths: ["package.json", "bun.lockb"],
        since: "merge-base",
      },
    });
    expect(Array.isArray(step["when-changed"]?.paths)).toBe(true);
  });

  test("when-changed.since defaults to head when omitted", () => {
    const step = StepSchema.parse({
      run: "x",
      "when-changed": { paths: "package.json" },
    });
    expect(step["when-changed"]?.since).toBe("head");
  });

  test("accepts when-changed.since: last-run", () => {
    const step = StepSchema.parse({
      run: "x",
      "when-changed": { paths: "x", since: "last-run" },
    });
    expect(step["when-changed"]?.since).toBe("last-run");
  });

  test("rejects unknown when-changed.since values", () => {
    expect(() =>
      StepSchema.parse({
        run: "x",
        "when-changed": { paths: "x", since: "yesterday" },
      }),
    ).toThrow();
  });

  test("rejects unknown step fields (strict)", () => {
    expect(() => StepSchema.parse({ run: "x", nope: 1 })).toThrow();
  });

  test("rejects per-directory without dir-from", () => {
    expect(() =>
      StepSchema.parse({
        run: "terraform -chdir={dir} validate",
        invocation: "per-directory",
      }),
    ).toThrow();
  });

  test("rejects per-marker-dir without marker", () => {
    expect(() =>
      StepSchema.parse({
        run: "helm lint {dir}",
        invocation: "per-marker-dir",
      }),
    ).toThrow();
  });

  test("rejects grouped-only fields on non-grouped invocation modes", () => {
    expect(() =>
      StepSchema.parse({
        run: "eslint {files}",
        invocation: "args",
        "dir-from": "parent",
      }),
    ).toThrow();
    expect(() =>
      StepSchema.parse({
        run: "eslint {files}",
        invocation: "args",
        marker: "Chart.yaml",
      }),
    ).toThrow();
    expect(() =>
      StepSchema.parse({
        run: "eslint {files}",
        invocation: "args",
        "exclude-ancestors": "charts",
      }),
    ).toThrow();
  });
});

describe("PipelineSchema", () => {
  test("requires at least one step", () => {
    expect(() => PipelineSchema.parse({ steps: [] })).toThrow();
  });

  test("defaults parallel to false and continue-on-error to false", () => {
    const pipe = PipelineSchema.parse({ steps: ["lint"] });
    expect(pipe.parallel).toBe(false);
    expect(pipe["continue-on-error"]).toBe(false);
  });

  test("defaults tag lists to empty", () => {
    const pipe = PipelineSchema.parse({ steps: ["lint"] });
    expect(pipe["exclude-tags"]).toEqual([]);
    expect(pipe["include-tags"]).toEqual([]);
  });

  test("accepts on-excluded values", () => {
    for (const value of ["silent", "warn"] as const) {
      const pipe = PipelineSchema.parse({
        steps: ["lint"],
        "on-excluded": value,
      });
      expect(pipe["on-excluded"]).toBe(value);
    }
  });

  test("rejects unknown pipeline fields (strict)", () => {
    expect(() => PipelineSchema.parse({ steps: ["lint"], nope: 1 })).toThrow();
  });
});

describe("ConfigSchema — job pools", () => {
  test("accepts named pools and leaves unpooled steps alone", () => {
    const config = ConfigSchema.parse({
      pools: { "cpu_1.build-x": 2 },
      steps: {
        build: { run: "x", pool: "cpu_1.build-x" },
        lint: { run: "y" },
      },
    });
    expect(config.steps.build?.pool).toBe("cpu_1.build-x");
    expect(config.steps.lint?.pool).toBeUndefined();
    expect(ConfigSchema.parse({}).pools).toBeUndefined();
  });

  test("checks names on both pool declarations and assignments", () => {
    for (const pool of ["", " ", "..", "../cpu", "a/b", "a b", "__proto__", "a".repeat(65)]) {
      expect(() => ConfigSchema.parse({ pools: { [pool]: 1 } })).toThrow(/Pool names/);
      expect(() => StepSchema.parse({ run: "x", pool })).toThrow(/Pool names/);
    }
    expect(() => StepSchema.parse({ run: "x", pool: 2 })).toThrow();
    expect(() => StepSchema.parse({ run: "x", pools: "cpu" })).toThrow();
    expect(() => ConfigSchema.parse({ pool: { cpu: 1 } })).toThrow();
  });

  test("rejects slot counts other than positive integers", () => {
    for (const slots of [0, -1, 1.5, "2", true, null, { slots: 2 }]) {
      expect(() => ConfigSchema.parse({ pools: { cpu: slots } })).toThrow();
    }
    expect(() => ConfigSchema.parse({ pools: null })).toThrow();
  });

  test("inherited property names are not declarations", () => {
    expect(() => ConfigSchema.parse({
      pools: {},
      steps: { build: { run: "x", pool: "constructor" } },
    })).toThrow(/Unknown pool/);
  });
});

describe("ConfigSchema — root", () => {
  test("accepts an empty config and fills in defaults", () => {
    const config = ConfigSchema.parse({});
    expect(config.steps).toEqual({});
    expect(config.pipelines).toEqual({});
  });

  test("accepts a minimal realistic config", () => {
    const config = ConfigSchema.parse({
      name: "my-app",
      steps: {
        lint: { run: "eslint {files}" },
        typecheck: { run: "tsc --noEmit", invocation: "project" },
      },
      pipelines: {
        ci: { steps: ["lint", "typecheck"] },
      },
    });
    expect(config.name).toBe("my-app");
    expect(Object.keys(config.steps)).toEqual(["lint", "typecheck"]);
  });

  test("accepts the full beads block with defaults", () => {
    const config = ConfigSchema.parse({ beads: {} });
    expect(config.beads?.enabled).toBe("auto");
    expect(config.beads?.["pre-commit"]).toBe("stage");
    expect(config.beads?.["commit-message"]).toBe("chore(beads): sync");
  });

  test("accepts agents with hook rules", () => {
    const config = ConfigSchema.parse({
      agents: {
        "claude-code": {
          hooks: {
            PostToolUse: [
              { matcher: "Write|Edit|MultiEdit", pipeline: "agent-edit" },
            ],
            Stop: [{ pipeline: "session-wrap" }],
          },
        },
      },
    });
    expect(config.agents?.["claude-code"]?.hooks?.PostToolUse).toHaveLength(1);
  });

  test("accepts the install block with default", () => {
    const config = ConfigSchema.parse({ install: {} });
    expect(config.install?.postinstall).toBe("auto");
  });

  test("accepts every install.postinstall value", () => {
    for (const value of ["auto", "managed", "off"] as const) {
      const config = ConfigSchema.parse({ install: { postinstall: value } });
      expect(config.install?.postinstall).toBe(value);
    }
  });

  test("accepts the doctor suppress list", () => {
    const config = ConfigSchema.parse({
      doctor: { suppress: ["playwright-checkpoint"] },
    });
    expect(config.doctor?.suppress).toEqual(["playwright-checkpoint"]);
  });

  test("accepts the git section with hook rules", () => {
    const config = ConfigSchema.parse({
      git: {
        enabled: true,
        hooks: {
          "pre-commit": { pipeline: "pre-commit" },
          "pre-push": { pipeline: "pre-push" },
          "post-merge": { pipeline: "reinstall" },
        },
      },
    });
    expect(config.git?.enabled).toBe(true);
    expect(config.git?.hooks?.["pre-commit"]?.pipeline).toBe("pre-commit");
  });

  test("git.enabled defaults to auto when the git section is present but empty", () => {
    const config = ConfigSchema.parse({ git: {} });
    expect(config.git?.enabled).toBe("auto");
  });

  test("rejects unknown git hook names", () => {
    expect(() =>
      ConfigSchema.parse({
        git: { hooks: { "not-a-real-hook": { pipeline: "x" } } },
      }),
    ).toThrow();
  });

  test("accepts env maps at root and per-step", () => {
    const config = ConfigSchema.parse({
      env: { NODE_ENV: "development" },
      steps: { lint: { run: "x", env: { CUSTOM: "value" } } },
    });
    expect(config.env?.NODE_ENV).toBe("development");
    expect(config.steps.lint?.env?.CUSTOM).toBe("value");
  });

  test("accepts workspaces at the root", () => {
    const config = ConfigSchema.parse({
      workspaces: ["services/*", "packages/api"],
    });
    expect(config.workspaces).toEqual(["services/*", "packages/api"]);
  });

  test("accepts monorepo config with default dispatch mode", () => {
    const config = ConfigSchema.parse({ monorepo: {} });
    expect(config.monorepo?.["run-workspace-selection-default"]).toBe(
      "affected",
    );
  });

  test("accepts every monorepo run-workspace-selection-default value", () => {
    for (const value of ["affected", "all"] as const) {
      const config = ConfigSchema.parse({
        monorepo: { "run-workspace-selection-default": value },
      });
      expect(config.monorepo?.["run-workspace-selection-default"]).toBe(
        value,
      );
    }
  });

  test("rejects unknown root fields (strict)", () => {
    expect(() => ConfigSchema.parse({ nope: 1 })).toThrow();
  });

  test("accepts $schema pointer", () => {
    const config = ConfigSchema.parse({
      $schema: "./node_modules/agent-hooks/schema.json",
    });
    expect(config.$schema).toBe("./node_modules/agent-hooks/schema.json");
  });
});

describe("StepSchema — sharding", () => {
  test("accepts shard modes and a positive weight", () => {
    const step = StepSchema.parse({ run: "vitest --shard={shard}", shard: "native", weight: 90 });
    expect(step.shard).toBe("native");
    expect(step.weight).toBe(90);
    expect(
      StepSchema.parse({ run: "x {file}", invocation: "per-file", shard: "targets" }).shard,
    ).toBe("targets");
  });

  test("rejects shard: targets on a single-invocation step", () => {
    const parsed = StepSchema.safeParse({ run: "x", invocation: "project", shard: "targets" });
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues)).toContain(
      "shard: targets needs invocation per-file, per-directory or per-marker-dir",
    );
  });

  test("rejects a non-positive weight and unknown modes", () => {
    expect(StepSchema.safeParse({ run: "x", weight: 0 }).success).toBe(false);
    expect(StepSchema.safeParse({ run: "x", shard: "files" }).success).toBe(false);
  });
});
