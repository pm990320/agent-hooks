import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StepSchema, type Step } from "../../src/config/schema.ts";
import {
  candidatesFor,
  defaultFileExists,
  expandAlternations,
  resolveRelatedTests,
  resolveRelatedTestsConfig,
} from "../../src/runners/related-tests.ts";

let root: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "agent-hooks-related-"));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function touch(...files: string[]): Promise<void> {
  for (const file of files) {
    const abs = path.join(root, file);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, "");
  }
}

function related(value: unknown): Step["related-tests"] {
  return StepSchema.parse({ run: "bun test {files}", "related-tests": value })[
    "related-tests"
  ];
}

async function resolve(
  value: unknown,
  files: readonly string[],
): Promise<readonly string[]> {
  const result = await resolveRelatedTests(
    resolveRelatedTestsConfig(related(value)),
    files,
    root,
  );
  expect(result.files.every((file) => file.startsWith("./"))).toBe(true);
  return result.files.map((file) => file.slice(2));
}

describe("expandAlternations", () => {
  test("expands every comma group, leaves other braces alone", () => {
    expect(expandAlternations("a.{test,spec}.{ts,tsx}")).toEqual([
      "a.test.ts",
      "a.test.tsx",
      "a.spec.ts",
      "a.spec.tsx",
    ]);
    expect(expandAlternations("a/{x}.ts")).toEqual(["a/{x}.ts"]);
  });
});

describe("candidatesFor", () => {
  test("fills dir, subdir, name, stem and ext", () => {
    expect(
      candidatesFor("src/lib/foo.ts", "{dir}|{subdir}|{name}|{stem}|{ext}", "src"),
    ).toEqual(["src/lib|lib|foo.ts|foo|ts"]);
  });

  test("root files and files at the glob base normalise to plain paths", () => {
    expect(candidatesFor("foo.go", "{dir}/{stem}_test.go", "")).toEqual([
      "foo_test.go",
    ]);
    expect(candidatesFor("src/foo.py", "tests/{subdir}/test_{stem}.py", "src")).toEqual([
      "tests/test_foo.py",
    ]);
  });

  test("subdir falls back to dir when the file is outside the base", () => {
    expect(candidatesFor("lib/foo.ts", "{subdir}", "src")).toEqual(["lib"]);
  });

  test("a file without an extension has an empty ext", () => {
    expect(candidatesFor("bin/tool", "{stem}.{ext}", "")).toEqual(["tool."]);
  });
});

describe("resolveRelatedTests — defaults", () => {
  test("results start with ./ so runners read them as paths", async () => {
    await touch("src/foo.test.ts");
    const result = await resolveRelatedTests(
      resolveRelatedTestsConfig(true),
      ["src/foo.ts"],
      root,
    );
    expect(result.files).toEqual(["./src/foo.test.ts"]);
  });

  test("true and {} both mean the built-in JS/TS rules", () => {
    expect(resolveRelatedTestsConfig(related(true))).toEqual(
      resolveRelatedTestsConfig(related({})),
    );
    expect(resolveRelatedTestsConfig(undefined)).toEqual(
      resolveRelatedTestsConfig(related({})),
    );
  });

  test("a source maps to its sibling and __tests__ tests", async () => {
    await touch(
      "src/foo.test.ts",
      "src/foo.spec.tsx",
      "src/__tests__/foo.test.js",
      "src/bar.test.ts",
    );
    expect(await resolve(true, ["src/foo.ts"])).toEqual([
      "src/__tests__/foo.test.js",
      "src/foo.spec.tsx",
      "src/foo.test.ts",
    ]);
  });

  test("a .vue source maps to ts tests", async () => {
    await touch("components/Button.test.ts");
    expect(await resolve(true, ["components/Button.vue"])).toEqual([
      "components/Button.test.ts",
    ]);
  });

  test(".d.ts files are ignored", async () => {
    await touch("types/env.d.test.ts");
    const result = await resolveRelatedTests(
      resolveRelatedTestsConfig(true),
      ["types/env.d.ts"],
      root,
    );
    expect(result).toEqual({
      files: [],
      reason: "no related tests for 1 changed file",
    });
  });

  test("changed tests pass through; deleted ones are dropped", async () => {
    await touch("src/kept.test.ts");
    expect(
      await resolve(true, ["src/kept.test.ts", "src/deleted.test.ts"]),
    ).toEqual(["src/kept.test.ts"]);
  });

  test("a deleted source still selects its existing test", async () => {
    await touch("src/gone.test.ts");
    expect(await resolve(true, ["src/gone.ts"])).toEqual(["src/gone.test.ts"]);
  });

  test("results are de-duplicated and sorted", async () => {
    await touch("b/x.test.ts", "a/y.test.ts");
    expect(
      await resolve(true, ["b/x.ts", "b/x.test.ts", "a/y.test.ts", "a/y.ts"]),
    ).toEqual(["a/y.test.ts", "b/x.test.ts"]);
  });

  test("no match reports how many files were mapped", async () => {
    const result = await resolveRelatedTests(
      resolveRelatedTestsConfig(true),
      ["README.md", "src/a.ts"],
      root,
    );
    expect(result).toEqual({
      files: [],
      reason: "no related tests for 2 changed files",
    });
  });
});

describe("resolveRelatedTests — custom rules", () => {
  test("extra test globs pass Gherkin step files through", async () => {
    await touch("features/login.steps.ts");
    expect(await resolve({ tests: "**/*.steps.ts" }, ["features/login.steps.ts"])).toEqual(
      ["features/login.steps.ts"],
    );
    expect(await resolve(true, ["features/login.steps.ts"])).toEqual([]);
  });

  test("a .feature file maps to the steps file beside it", async () => {
    await touch("features/login.steps.ts");
    expect(
      await resolve(
        { map: [{ from: "**/*.feature", to: "{dir}/{stem}.steps.ts" }] },
        ["features/login.feature"],
      ),
    ).toEqual(["features/login.steps.ts"]);
  });

  test("Python: foo.py → test_foo.py beside it or in tests/", async () => {
    await touch("pkg/test_foo.py", "tests/pkg/test_foo.py");
    const value = {
      defaults: false,
      tests: "**/test_*.py",
      map: [
        {
          from: ["**/*.py"],
          to: ["{dir}/test_{stem}.py", "tests/{dir}/test_{stem}.py"],
        },
      ],
    };
    expect(await resolve(value, ["pkg/foo.py", "pkg/test_bar.py"])).toEqual([
      "pkg/test_foo.py",
      "tests/pkg/test_foo.py",
    ]);
  });

  test("Go: foo.go → foo_test.go", async () => {
    await touch("internal/auth/token_test.go");
    expect(
      await resolve(
        {
          defaults: false,
          tests: "**/*_test.go",
          map: [{ from: "**/*.go", to: "{dir}/{stem}_test.go" }],
        },
        ["internal/auth/token.go"],
      ),
    ).toEqual(["internal/auth/token_test.go"]);
  });

  test("a mirrored test tree via {subdir}", async () => {
    await touch("test/runners/step.test.ts");
    expect(
      await resolve(
        { map: [{ from: "src/**/*.ts", to: "test/{subdir}/{stem}.test.ts" }] },
        ["src/runners/step.ts"],
      ),
    ).toEqual(["test/runners/step.test.ts"]);
  });

  test("defaults: false drops the built-in rules", async () => {
    await touch("src/foo.test.ts");
    expect(await resolve({ defaults: false }, ["src/foo.ts", "src/foo.test.ts"])).toEqual(
      [],
    );
  });

  test("! globs exclude files from a rule", async () => {
    await touch("src/gen/api.test.ts", "src/api.test.ts");
    expect(
      await resolve(
        {
          defaults: false,
          map: [{ from: ["src/**/*.ts", "!src/gen/**"], to: "{dir}/{stem}.test.ts" }],
        },
        ["src/gen/api.ts", "src/api.ts"],
      ),
    ).toEqual(["src/api.test.ts"]);
  });

  test("candidates outside the step directory are never selected", async () => {
    expect(
      await resolve(
        { map: [{ from: "*.ts", to: "../{stem}.test.ts" }] },
        ["foo.ts"],
      ),
    ).toEqual([]);
  });
});

describe("resolveRelatedTests — always", () => {
  test("an unkeyed entry joins a run but never starts one", async () => {
    await touch("src/a.test.ts", "test/smoke.test.ts");
    const value = { always: ["test/smoke.test.ts", "test/missing.test.ts"] };
    expect(await resolve(value, ["src/a.ts"])).toEqual([
      "src/a.test.ts",
      "test/smoke.test.ts",
    ]);
    expect(await resolve(value, ["src/none.ts"])).toEqual([]);
  });

  test("a keyed entry is added when its glob matches, even alone", async () => {
    await touch("test/config.test.ts");
    const value = {
      always: [{ when: "config/**", add: "test/config.test.ts" }],
    };
    expect(await resolve(value, ["config/app.yml"])).toEqual([
      "test/config.test.ts",
    ]);
    expect(await resolve(value, ["src/other.ts"])).toEqual([]);
  });
});

describe("defaultFileExists", () => {
  test("reports existing and missing paths", async () => {
    await touch("here.txt");
    expect(await defaultFileExists(path.join(root, "here.txt"))).toBe(true);
    expect(await defaultFileExists(path.join(root, "nope.txt"))).toBe(false);
  });
});
