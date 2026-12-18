import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ZodError } from "zod";
import { ConfigError, ConfigNotFoundError } from "../../src/config/errors.ts";
import {
  CONFIG_CANDIDATES,
  LOCAL_OVERRIDES,
  configRootDir,
  findFirstInDir,
  findLocalOverrideFor,
  formatZodError,
  loadConfig,
  loadConfigFromPath,
  parseConfigText,
  type LoaderFs,
} from "../../src/config/load.ts";
import { loadProjectConfig } from "../../src/config/project.ts";
import { ConfigSchema } from "../../src/config/schema.ts";

/**
 * In-memory LoaderFs so tests are deterministic and fast — no tmpdirs.
 */
function memFs(files: Record<string, string>): LoaderFs {
  return {
    exists(filePath) {
      return Promise.resolve(
        Object.prototype.hasOwnProperty.call(files, filePath),
      );
    },
    read(filePath) {
      const content = files[filePath];
      if (content === undefined) {
        return Promise.reject(
          Object.assign(new Error(`ENOENT: ${filePath}`), { code: "ENOENT" }),
        );
      }
      return Promise.resolve(content);
    },
  };
}

describe("parseConfigText", () => {
  test("parses YAML for .yml", () => {
    const result = parseConfigText("name: hello", "/r/.config/agent-hooks.yml");
    expect(result).toEqual({ name: "hello" });
  });

  test("parses YAML for .yaml", () => {
    const result = parseConfigText(
      "name: yeah",
      "/r/.config/agent-hooks.yaml",
    );
    expect(result).toEqual({ name: "yeah" });
  });

  test("parses JSON5 for .json5 with comments and trailing commas", () => {
    const result = parseConfigText(
      `{ /* comment */ name: 'hello', }`,
      "/r/agent-hooks.json5",
    );
    expect(result).toEqual({ name: "hello" });
  });

  test("parses JSON for .json", () => {
    const result = parseConfigText(`{"name":"hi"}`, "/r/agent-hooks.json");
    expect(result).toEqual({ name: "hi" });
  });

  test("throws ConfigError with the underlying message for bad YAML", () => {
    expect(() =>
      parseConfigText(
        "name: :\n  - oops: [",
        "/r/.config/agent-hooks.yml",
      ),
    ).toThrow(ConfigError);
  });

  test("ConfigError from parseConfigText carries the file path and details", () => {
    try {
      parseConfigText("not json", "/r/agent-hooks.json");
      throw new Error("expected parseConfigText to throw");
    } catch (err) {
      expect(err instanceof ConfigError).toBe(true);
      expect((err as ConfigError).path).toBe("/r/agent-hooks.json");
      expect((err as ConfigError).details).not.toBeNull();
    }
  });
});

describe("formatZodError", () => {
  test("joins issues one per line with dotted paths", () => {
    const result = ConfigSchema.safeParse({ nope: 1 });
    expect(result.success).toBe(false);
    if (!result.success) {
      const formatted = formatZodError(result.error);
      expect(formatted).toContain("- ");
    }
  });

  test("marks the root when path is empty", () => {
    const err = new ZodError([
      {
        code: "custom",
        path: [],
        message: "root issue",
        input: undefined,
      },
    ]);
    expect(formatZodError(err)).toContain("(root): root issue");
  });
});

describe("loadConfig", () => {
  test("loads a minimal YAML config from .config/agent-hooks.yml", async () => {
    const fs = memFs({
      "/repo/.config/agent-hooks.yml": `name: my-app\nsteps:\n  lint:\n    run: eslint\n`,
    });
    const loaded = await loadConfig({ cwd: "/repo", fs });
    expect(loaded.config.name).toBe("my-app");
    expect(loaded.sourcePath).toBe("/repo/.config/agent-hooks.yml");
    expect(loaded.localPath).toBeNull();
  });

  test("prefers the first candidate in search order", async () => {
    const fs = memFs({
      "/repo/.config/agent-hooks.yml": `name: first`,
      "/repo/agent-hooks.yml": `name: second`,
    });
    const loaded = await loadConfig({ cwd: "/repo", fs });
    expect(loaded.config.name).toBe("first");
  });

  test("falls through to root-level agent-hooks.yml", async () => {
    const fs = memFs({
      "/repo/agent-hooks.yml": `name: root-level`,
    });
    const loaded = await loadConfig({ cwd: "/repo", fs });
    expect(loaded.sourcePath).toBe("/repo/agent-hooks.yml");
  });

  test("merges a local override file on top of the base", async () => {
    const fs = memFs({
      "/repo/.config/agent-hooks.yml": `name: base\nsteps:\n  lint:\n    run: eslint\n`,
      "/repo/.config/agent-hooks.local.yml": `name: override`,
    });
    const loaded = await loadConfig({ cwd: "/repo", fs });
    expect(loaded.config.name).toBe("override");
    expect(loaded.localPath).toBe("/repo/.config/agent-hooks.local.yml");
  });

  test("throws ConfigNotFoundError when nothing matches", async () => {
    const fs = memFs({});
    await expect(loadConfig({ cwd: "/repo", fs })).rejects.toThrow(
      ConfigNotFoundError,
    );
  });

  test("throws ConfigError with details when the schema rejects the config", async () => {
    const fs = memFs({
      "/repo/.config/agent-hooks.yml": `steps:\n  lint:\n    run: ""\n`,
    });
    try {
      await loadConfig({ cwd: "/repo", fs });
      throw new Error("expected loadConfig to throw");
    } catch (err) {
      expect(err instanceof ConfigError).toBe(true);
      const e = err as ConfigError;
      expect(e.path).toBe("/repo/.config/agent-hooks.yml");
      expect(e.details).not.toBeNull();
    }
  });

  test("honors an explicit configPath override", async () => {
    const fs = memFs({
      "/repo/custom/my-config.yaml": `name: custom`,
    });
    const loaded = await loadConfig({
      cwd: "/repo",
      configPath: "custom/my-config.yaml",
      fs,
    });
    expect(loaded.sourcePath).toBe("/repo/custom/my-config.yaml");
    expect(loaded.config.name).toBe("custom");
  });

  test("throws ConfigError when explicit configPath does not exist", async () => {
    // Explicit configPath bypasses the candidate search, so this hits the
    // "explicit path missing" guard path.
    const missingFs: LoaderFs = {
      exists() {
        return Promise.resolve(false);
      },
      read() {
        return Promise.reject(new Error("unreachable"));
      },
    };
    await expect(
      loadConfig({
        cwd: "/repo",
        configPath: "missing.yml",
        fs: missingFs,
      }),
    ).rejects.toThrow(ConfigError);
  });

  test("explicit configPath uses a sibling local override instead of searching from cwd", async () => {
    const fs = memFs({
      "/repo/custom/my-config.yaml": `name: base`,
      "/repo/custom/agent-hooks.local.yml": `name: override`,
      "/repo/.config/agent-hooks.local.yml": `name: wrong-one`,
    });
    const loaded = await loadConfig({
      cwd: "/repo",
      configPath: "custom/my-config.yaml",
      fs,
    });
    expect(loaded.config.name).toBe("override");
    expect(loaded.localPath).toBe("/repo/custom/agent-hooks.local.yml");
  });
});

describe("loadConfig — job pools", () => {
  const project = "/repo/agent-hooks.yml";
  const local = "/repo/agent-hooks.local.yml";
  const machine = "/user-config/agent-hooks/pools.yml";
  const pooled = "pools: { heavy: 2 }\nsteps: { build: { run: x, pool: heavy } }";
  const originalXdg = process.env.XDG_CONFIG_HOME;

  async function configError(load: Promise<unknown>): Promise<ConfigError> {
    try {
      await load;
    } catch (err) {
      if (err instanceof ConfigError) return err;
      throw err;
    }
    throw new Error("Expected a ConfigError");
  }

  beforeEach(() => {
    process.env.XDG_CONFIG_HOME = "/user-config";
  });
  afterEach(() => {
    if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalXdg;
  });

  test("validates after merging local declarations and assignments, with no machine file", async () => {
    const fs = memFs({
      [project]: "pools: { cpu: 3 }\nsteps: { build: { run: x, pool: heavy }, check: { run: y } }",
      [local]: "pools: { heavy: 1, cpu: 2 }\nsteps: { check: { pool: cpu } }",
    });
    const { config } = await loadConfigFromPath(project, fs);
    expect(config.pools).toEqual({ heavy: 1, cpu: 2 });
    expect(config.steps.check?.pool).toBe("cpu");
  });

  test("applies machine limits last, up or down, to declared pools only", async () => {
    const fs = memFs({
      [project]: `${pooled}\nenv: { XDG_CONFIG_HOME: /ignored }`,
      [local]: "pools: { heavy: 3, cpu: 1, other: 2 }\nsteps: { check: { run: y, pool: cpu } }",
      [machine]: "pools: { heavy: 1, cpu: 4, elsewhere: 6 }",
    });
    const loaded = await loadConfig({ cwd: "/repo", fs });
    expect(loaded.config.pools).toEqual({ heavy: 1, cpu: 4, other: 2 });
    expect(loaded.localPath).toBe(local);
  });

  test("workspaces resolve their own pool counts without inheriting root declarations", async () => {
    const workspace = "/repo/app/agent-hooks.yml";
    const files = {
      [project]: `${pooled}\nworkspaces: [app]`,
      [workspace]: pooled,
      "/repo/app/agent-hooks.local.yml": "pools: { heavy: 1 }",
    };
    const fs = {
      ...memFs(files),
      listDir: (dir: string) => Promise.resolve(dir === "/repo" ? ["app"] : []),
      isDirectory: (dir: string) => Promise.resolve(dir === "/repo/app"),
    };
    const loaded = await loadProjectConfig({ cwd: "/repo", fs });
    expect(loaded.mode).toBe("monorepo");
    if (loaded.mode !== "monorepo") return;
    expect(loaded.root.config.pools).toEqual({ heavy: 2 });
    expect(loaded.workspaces[0]?.config.pools).toEqual({ heavy: 1 });
    files[workspace] = "steps: { build: { run: x, pool: other } }";
    files[project] = "workspaces: [app]\npools: { other: 2 }";
    const error = await configError(loadProjectConfig({ cwd: "/repo", fs }));
    expect(error.path).toBe(workspace);
    expect(error.details).toContain('Unknown pool "other"');
  });

  test("rejects undeclared pools before applying machine settings", async () => {
    const fs = memFs({
      [project]: "steps: { build: { run: x, pool: hevy } }",
      [machine]: "pools: { hevy: 1 }",
    });
    const error = await configError(loadConfigFromPath(project, fs));
    expect(error.path).toBe(project);
    expect(error.details).toContain('steps.build.pool: Unknown pool "hevy"');
  });

  test("an unsafe pool key in a local override cannot be silently dropped", async () => {
    const fs = memFs({ [project]: pooled, [local]: "pools: { __proto__: 1 }" });
    const error = await configError(loadConfigFromPath(project, fs));
    expect(error.details).toContain("pools.__proto__");
  });

  test("skips machine file discovery when no step uses a pool", async () => {
    const fs = memFs({
      [project]: "pools: { heavy: 2 }\nsteps: { lint: { run: x } }",
      [machine]: "broken: [",
    });
    const exists = spyOn(fs, "exists");
    const read = spyOn(fs, "read");
    const { config } = await loadConfigFromPath(project, fs);
    expect(config.pools).toEqual({ heavy: 2 });
    expect(exists).not.toHaveBeenCalledWith(machine);
    expect(read).not.toHaveBeenCalledWith(machine);
  });

  test("uses ~/.config for absent, empty, or relative XDG_CONFIG_HOME", async () => {
    const fs = memFs({
      [project]: pooled,
      [path.join(os.homedir(), ".config/agent-hooks/pools.yml")]: "pools: { heavy: 4 }",
    });
    for (const xdg of [undefined, "", "relative"]) {
      if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = xdg;
      const { config } = await loadConfigFromPath(project, fs);
      expect(config.pools).toEqual({ heavy: 4 });
    }
  });

  test.each([
    "",
    "pools: [",
    "pool: { heavy: 1 }",
    "pools: { heavy: 0 }",
    "pools: { ../unsafe: 1 }",
    "pools: { heavy: 1 }\nsteps: { build: { pool: heavy } }",
  ])("rejects malformed or unexpected machine settings: %s", async (source) => {
    const fs = memFs({ [project]: pooled, [machine]: source });
    const error = await configError(loadConfigFromPath(project, fs));
    expect(error.path).toBe(machine);
    expect(error.details).toBeTruthy();
  });

  test("reports an unreadable machine file even when exists() returns false", async () => {
    const fs = memFs({ [project]: pooled });
    const read = fs.read.bind(fs);
    fs.read = (file) => file === machine
      ? Promise.reject(Object.assign(new Error("permission denied"), { code: "EACCES" }))
      : read(file);
    const error = await configError(loadConfigFromPath(project, fs));
    expect(error.path).toBe(machine);
    expect(error.details).toBe("permission denied");
  });
});

describe("loadConfig — default filesystem", () => {
  let tmp: string;

  beforeAll(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-hooks-load-"));
    await fs.mkdir(path.join(tmp, ".config"), { recursive: true });
    await fs.writeFile(
      path.join(tmp, ".config", "agent-hooks.yml"),
      "name: from-disk\n",
      "utf8",
    );
  });

  afterAll(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });

  test("loads from a real directory using Bun.file", async () => {
    const loaded = await loadConfig({ cwd: tmp });
    expect(loaded.config.name).toBe("from-disk");
    expect(loaded.sourcePath).toBe(
      path.join(tmp, ".config", "agent-hooks.yml"),
    );
  });

  test("returns ConfigNotFoundError for a real empty dir", async () => {
    const empty = await fs.mkdtemp(
      path.join(os.tmpdir(), "agent-hooks-empty-"),
    );
    try {
      await expect(loadConfig({ cwd: empty })).rejects.toThrow(
        ConfigNotFoundError,
      );
    } finally {
      await fs.rm(empty, { recursive: true, force: true });
    }
  });
});

describe("CONFIG_CANDIDATES and LOCAL_OVERRIDES", () => {
  test("candidates cover the documented search priority", () => {
    expect(CONFIG_CANDIDATES[0]).toBe(".config/agent-hooks.yml");
    expect(CONFIG_CANDIDATES).toContain("agent-hooks.json5");
  });

  test("local overrides mirror the main candidates", () => {
    expect(LOCAL_OVERRIDES[0]).toBe(".config/agent-hooks.local.yml");
  });
});

describe("load helpers", () => {
  test("findFirstInDir only searches the requested directory", async () => {
    const fs = memFs({
      "/repo/.config/agent-hooks.yml": "name: root",
      "/repo/sub/agent-hooks.yml": "name: sub",
    });
    await expect(
      findFirstInDir("/repo/sub", CONFIG_CANDIDATES, fs),
    ).resolves.toBe("/repo/sub/agent-hooks.yml");
  });

  test("configRootDir maps .config files back to the project root", () => {
    expect(configRootDir("/repo/.config/agent-hooks.yml")).toBe("/repo");
    expect(configRootDir("/repo/custom/agent-hooks.yml")).toBe("/repo/custom");
  });

  test("findLocalOverrideFor resolves local overrides from the config owner dir", async () => {
    const fs = memFs({
      "/repo/.config/agent-hooks.local.yml": "name: root",
      "/repo/custom/agent-hooks.local.yml": "name: custom",
    });
    await expect(
      findLocalOverrideFor("/repo/.config/agent-hooks.yml", fs),
    ).resolves.toBe("/repo/.config/agent-hooks.local.yml");
    await expect(
      findLocalOverrideFor("/repo/custom/agent-hooks.yml", fs),
    ).resolves.toBe("/repo/custom/agent-hooks.local.yml");
  });

  test("loadConfigFromPath applies the sibling local override", async () => {
    const fs = memFs({
      "/repo/custom/agent-hooks.yml": "name: base",
      "/repo/custom/agent-hooks.local.yml": "name: override",
    });
    const loaded = await loadConfigFromPath("/repo/custom/agent-hooks.yml", fs);
    expect(loaded.config.name).toBe("override");
    expect(loaded.localPath).toBe("/repo/custom/agent-hooks.local.yml");
  });
});
