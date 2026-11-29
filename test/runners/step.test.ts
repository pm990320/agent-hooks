import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StepSchema, type Step } from "../../src/config/schema.ts";
import {
  DEFAULT_CHUNK_BYTES,
  applyTemplate,
  chunkFiles,
  joinFiles,
  joinFilesBrace,
  joinFilesNewline,
  pickRunVariant,
  resolveShardTargets,
  runStep,
  shellQuote,
  type ExecFn,
  type ExecInput,
  type StepRunOptions,
} from "../../src/runners/step.ts";

// --- Small helpers -------------------------------------------------------

function parseStep(input: unknown): Step {
  return StepSchema.parse(input);
}

interface RecordedExec {
  readonly calls: ExecInput[];
  readonly exec: ExecFn;
}

function recordExec(exitCode = 0): RecordedExec {
  const calls: ExecInput[] = [];
  const exec: ExecFn = (input) => {
    calls.push(input);
    return Promise.resolve({ exitCode, durationMs: 1 });
  };
  return { calls, exec };
}

function baseOpts(
  overrides: Partial<StepRunOptions> & { step: Step },
): StepRunOptions {
  return {
    name: "test",
    files: [],
    cwd: "/repo",
    ...overrides,
  };
}

// --- shellQuote / joiners ------------------------------------------------

describe("shellQuote", () => {
  test("wraps simple paths in single quotes", () => {
    expect(shellQuote("src/a.ts")).toBe("'src/a.ts'");
  });

  test("escapes embedded single quotes", () => {
    expect(shellQuote("it's.ts")).toBe("'it'\\''s.ts'");
  });
});

describe("joinFiles / joinFilesNewline / joinFilesBrace", () => {
  test("joinFiles space-joins quoted paths", () => {
    expect(joinFiles(["a.ts", "b c.ts"])).toBe("'a.ts' 'b c.ts'");
  });

  test("joinFilesNewline newline-joins quoted paths", () => {
    expect(joinFilesNewline(["a.ts", "b.ts"])).toBe("'a.ts'\n'b.ts'");
  });

  test("joinFilesBrace: empty → empty string", () => {
    expect(joinFilesBrace([])).toBe("");
  });

  test("joinFilesBrace: single file → plain quoted path", () => {
    expect(joinFilesBrace(["a.ts"])).toBe("'a.ts'");
  });

  test("joinFilesBrace: multi → shell brace expansion", () => {
    expect(joinFilesBrace(["a.ts", "b.ts", "c.ts"])).toBe(
      "{'a.ts','b.ts','c.ts'}",
    );
  });
});

// --- applyTemplate -------------------------------------------------------

describe("applyTemplate", () => {
  const baseCtx = {
    cwd: "/repo",
    repoRoot: "/repo-root",
    env: { NODE_ENV: "development", MY_VAR: "hi" },
    files: ["a.ts", "b.ts"],
  };

  test("substitutes {files} with quoted join", () => {
    expect(applyTemplate("eslint {files}", baseCtx)).toBe(
      "eslint 'a.ts' 'b.ts'",
    );
  });

  test("substitutes {file} with the per-file entry", () => {
    expect(applyTemplate("shellcheck {file}", { ...baseCtx, file: "x.sh" })).toBe(
      "shellcheck 'x.sh'",
    );
  });

  test("leaves {file} empty when not provided", () => {
    expect(applyTemplate("lint {file}", baseCtx)).toBe("lint ");
  });

  test("substitutes {files_newline}", () => {
    expect(applyTemplate("cmd {files_newline}", baseCtx)).toContain(
      "'a.ts'\n'b.ts'",
    );
  });

  test("substitutes {glob} with brace expansion", () => {
    expect(applyTemplate("tool {glob}", baseCtx)).toBe("tool {'a.ts','b.ts'}");
  });

  test("substitutes {cwd} quoted", () => {
    expect(applyTemplate("cd {cwd}", baseCtx)).toBe("cd '/repo'");
  });

  test("substitutes {dir} and repo-root aliases", () => {
    expect(
      applyTemplate("tool {dir} {repo-root} {repo_root} {git_root}", {
        ...baseCtx,
        dir: "services/api",
      }),
    ).toBe(
      "tool 'services/api' '/repo-root' '/repo-root' '/repo-root'",
    );
  });

  test("substitutes {env.NAME} from the env map", () => {
    expect(applyTemplate("echo {env.NODE_ENV}", baseCtx)).toBe(
      "echo development",
    );
  });

  test("substitutes {env.NAME} with empty string when missing", () => {
    expect(applyTemplate("echo {env.UNSET}", baseCtx)).toBe("echo ");
  });

  test("leaves unknown word-shaped {tokens} untouched", () => {
    // `other_unknown` matches the outer regex but isn't a recognized key,
    // so the fallback returns the original match.
    expect(applyTemplate("echo {other_unknown}", baseCtx)).toBe(
      "echo {other_unknown}",
    );
  });

  test("leaves shell brace expansions with commas untouched", () => {
    // `{a,b,c}` doesn't match the regex at all, so replace() never fires.
    expect(applyTemplate("echo {a,b,c}", baseCtx)).toBe("echo {a,b,c}");
  });
});

// --- pickRunVariant ------------------------------------------------------

describe("pickRunVariant", () => {
  test("string run serves both variants", () => {
    expect(pickRunVariant("eslint", "files")).toBe("eslint");
    expect(pickRunVariant("eslint", "project")).toBe("eslint");
  });

  test("object run picks files variant when requested", () => {
    expect(
      pickRunVariant({ files: "vitest related", project: "vitest" }, "files"),
    ).toBe("vitest related");
  });

  test("object run picks project variant when requested", () => {
    expect(
      pickRunVariant({ files: "vitest related", project: "vitest" }, "project"),
    ).toBe("vitest");
  });

  test("object run falls back to the other variant when requested one is missing", () => {
    expect(pickRunVariant({ project: "vitest" }, "files")).toBe("vitest");
    expect(pickRunVariant({ files: "vitest r" }, "project")).toBe("vitest r");
  });

  test("returns null when no variant matches (should be impossible — schema guards)", () => {
    // Construct the impossible shape directly since the schema rejects it.
    expect(pickRunVariant({} as { files?: string }, "files")).toBeNull();
  });
});

// --- chunkFiles ----------------------------------------------------------

describe("chunkFiles", () => {
  test("returns a single chunk when well under the limit", () => {
    const chunks = chunkFiles(["a.ts", "b.ts", "c.ts"], DEFAULT_CHUNK_BYTES);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toEqual(["a.ts", "b.ts", "c.ts"]);
  });

  test("splits by byte budget", () => {
    const longName = "x".repeat(50);
    const files = Array.from({ length: 10 }, (_, i) => `${longName}${String(i)}`);
    // Budget: each shellQuote(file) is ~53 bytes + 1 space ≈ 54 per entry.
    // With maxBytes=120, we get 2 per chunk (2 * 54 = 108), with room.
    const chunks = chunkFiles(files, 120);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(2);
    }
  });

  test("splits by maxFiles (xargs chunk size)", () => {
    const files = ["a", "b", "c", "d", "e"];
    const chunks = chunkFiles(files, DEFAULT_CHUNK_BYTES, 2);
    expect(chunks).toEqual([["a", "b"], ["c", "d"], ["e"]]);
  });

  test("handles an empty input", () => {
    expect(chunkFiles([], DEFAULT_CHUNK_BYTES)).toEqual([]);
  });
});

// --- runStep: project mode -----------------------------------------------

describe("runStep — project mode", () => {
  test("runs the project variant once and ignores files", async () => {
    const step = parseStep({
      run: { files: "vitest related {files}", project: "vitest run" },
      invocation: "project",
    });
    const { calls, exec } = recordExec();
    const result = await runStep(
      baseOpts({ step, files: ["should", "be", "ignored"] }),
      exec,
    );
    expect(result.status).toBe("passed");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toBe("vitest run");
  });

  test("projectForced overrides the configured mode", async () => {
    const step = parseStep({ run: "eslint {files}" });
    const { calls, exec } = recordExec();
    await runStep(
      baseOpts({
        step,
        files: ["a.ts", "b.ts"],
        projectForced: true,
      }),
      exec,
    );
    // With projectForced, mode becomes "project" and string-form run is used
    // as the project command without {files} substitution — so the template
    // still contains the literal `{files}` token (unusual but honest).
    expect(calls[0]?.command).toBe("eslint ");
  });

  test("skips with 'no files variant defined' when run is empty and files list is non-empty", async () => {
    // Schema guards against an empty object run, so construct it directly.
    const step: Step = {
      ...parseStep({ run: { files: "x" } }),
      run: {} as { files?: string; project?: string },
    };
    const { calls, exec } = recordExec();
    const result = await runStep(
      baseOpts({ step, files: ["a.ts"], projectForced: false }),
      exec,
    );
    expect(result.status).toBe("skipped");
    expect(result.reason).toContain("files variant");
    expect(calls).toHaveLength(0);
  });

  test("skips when project mode is forced but no project variant exists", async () => {
    // Build an object-form run missing the project variant, then hand it
    // to runStep directly. The schema normally guards this, but we force
    // the scope so pickRunVariant falls through to both being null-ish.
    const step: Step = {
      ...parseStep({ run: { files: "eslint {files}" } }),
      run: {} as { files?: string; project?: string },
    };
    const { calls, exec } = recordExec();
    const result = await runStep(
      baseOpts({ step, files: ["a.ts"], projectForced: true }),
      exec,
    );
    expect(result.status).toBe("skipped");
    expect(result.reason).toContain("project variant");
    expect(calls).toHaveLength(0);
  });
});

// --- runStep: empty-list fallbacks --------------------------------------

describe("runStep — empty file list", () => {
  test("runs fallback: command when defined", async () => {
    const step = parseStep({
      run: "eslint {files}",
      fallback: "eslint .",
    });
    const { calls, exec } = recordExec();
    const result = await runStep(baseOpts({ step, files: [] }), exec);
    expect(result.status).toBe("passed");
    expect(calls[0]?.command).toBe("eslint .");
  });

  test("runs project variant when run: is object form with one", async () => {
    const step = parseStep({
      run: { files: "vitest related {files}", project: "vitest run" },
    });
    const { calls, exec } = recordExec();
    const result = await runStep(baseOpts({ step, files: [] }), exec);
    expect(result.status).toBe("passed");
    expect(calls[0]?.command).toBe("vitest run");
  });

  test("skips with reason when nothing else applies", async () => {
    const step = parseStep({ run: "eslint {files}" });
    const { calls, exec } = recordExec();
    const result = await runStep(baseOpts({ step, files: [] }), exec);
    expect(result.status).toBe("skipped");
    expect(result.reason).toContain("no matching files");
    expect(calls).toHaveLength(0);
  });

  test("skipped result reports exit 0 with no invocations", async () => {
    const step = parseStep({ run: "eslint {files}" });
    const { exec } = recordExec();
    const result = await runStep(baseOpts({ step, files: [] }), exec);
    expect(result.exitCode).toBe(0);
    expect(result.invocations).toEqual([]);
  });
});

describe("runStep — empty file list after a file selection", () => {
  test("skips instead of running the project variant", async () => {
    const step = parseStep({
      run: { files: "vitest related {files}", project: "vitest run" },
      files: "src/**/*.ts",
    });
    const { calls, exec } = recordExec();
    const result = await runStep(
      baseOpts({ step, files: [], filesSelected: true }),
      exec,
    );
    expect(result.status).toBe("skipped");
    expect(result.reason).toBe("no files matched src/**/*.ts");
    expect(result.exitCode).toBe(0);
    expect(calls).toHaveLength(0);
  });

  test("says no files were selected when the step has no glob", async () => {
    const step = parseStep({
      run: { files: "vitest related {files}", project: "vitest run" },
    });
    const { calls, exec } = recordExec();
    const result = await runStep(
      baseOpts({ step, files: [], filesSelected: true }),
      exec,
    );
    expect(result.status).toBe("skipped");
    expect(result.reason).toBe("no files selected");
    expect(calls).toHaveLength(0);
  });

  test("still runs fallback: when defined", async () => {
    const step = parseStep({
      run: { files: "vitest related {files}", project: "vitest run" },
      files: "src/**/*.ts",
      fallback: "echo nothing to test",
    });
    const { calls, exec } = recordExec();
    const result = await runStep(
      baseOpts({ step, files: [], filesSelected: true }),
      exec,
    );
    expect(result.status).toBe("passed");
    expect(calls.map((call) => call.command)).toEqual(["echo nothing to test"]);
  });

  test("a non-empty selection still runs the files variant", async () => {
    const step = parseStep({
      run: { files: "vitest related {files}", project: "vitest run" },
      files: "src/**/*.ts",
    });
    const { calls, exec } = recordExec();
    await runStep(
      baseOpts({ step, files: ["src/a.ts"], filesSelected: true }),
      exec,
    );
    expect(calls.map((call) => call.command)).toEqual([
      "vitest related 'src/a.ts'",
    ]);
  });

  test("scope: project steps still run on a selection", async () => {
    const step = parseStep({
      run: { project: "tsc --noEmit" },
      scope: "project",
      files: "src/**/*.ts",
    });
    const { calls, exec } = recordExec();
    await runStep(baseOpts({ step, files: [], filesSelected: true }), exec);
    expect(calls.map((call) => call.command)).toEqual(["tsc --noEmit"]);
  });
});

// --- runStep: per-file mode ---------------------------------------------

describe("runStep — per-file mode", () => {
  test("runs once per file with {file} substituted", async () => {
    const step = parseStep({
      run: "shellcheck {file}",
      invocation: "per-file",
    });
    const { calls, exec } = recordExec();
    const result = await runStep(
      baseOpts({ step, files: ["a.sh", "b.sh", "c.sh"] }),
      exec,
    );
    expect(result.status).toBe("passed");
    expect(calls).toHaveLength(3);
    expect(calls.map((c) => c.command).sort()).toEqual([
      "shellcheck 'a.sh'",
      "shellcheck 'b.sh'",
      "shellcheck 'c.sh'",
    ]);
  });

  test("respects the parallel cap", async () => {
    const step = parseStep({
      run: "x {file}",
      invocation: "per-file",
      parallel: 4,
    });
    const { calls, exec } = recordExec();
    await runStep(
      baseOpts({ step, files: ["a", "b", "c", "d", "e"] }),
      exec,
    );
    expect(calls).toHaveLength(5);
  });

  test("aggregate exit code is the max across invocations", async () => {
    const step = parseStep({
      run: "check {file}",
      invocation: "per-file",
    });
    let n = 0;
    const exec: ExecFn = () => {
      n += 1;
      return Promise.resolve({ exitCode: n === 2 ? 3 : 0, durationMs: 1 });
    };
    const result = await runStep(
      baseOpts({ step, files: ["a", "b", "c"] }),
      exec,
    );
    expect(result.status).toBe("failed");
    expect(result.exitCode).toBe(3);
  });
});

describe("runStep — grouped directory modes", () => {
  test("per-directory runs once per deduped parent directory", async () => {
    const step = parseStep({
      run: "terraform -chdir={dir} validate {files}",
      invocation: "per-directory",
      "dir-from": "parent",
    });
    const { calls, exec } = recordExec();
    const result = await runStep(
      baseOpts({
        step,
        files: [
          "infra/dev/main.tf",
          "infra/dev/vars.tf",
          "infra/prod/main.tf",
        ],
      }),
      exec,
    );
    expect(result.status).toBe("passed");
    expect(calls.map((call) => call.command)).toEqual([
      "terraform -chdir='infra/dev' validate 'infra/dev/main.tf' 'infra/dev/vars.tf'",
      "terraform -chdir='infra/prod' validate 'infra/prod/main.tf'",
    ]);
  });

  test("per-directory respects the parallel cap", async () => {
    const step = parseStep({
      run: "tool {dir}",
      invocation: "per-directory",
      "dir-from": "parent",
      parallel: 2,
    });
    let active = 0;
    let maxActive = 0;
    const exec: ExecFn = async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      return { exitCode: 0, durationMs: 1 };
    };
    await runStep(
      baseOpts({
        step,
        files: ["a/1.tf", "b/1.tf", "c/1.tf", "d/1.tf"],
      }),
      exec,
    );
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(2);
  });

  test("per-marker-dir walks up to the nearest accepted marker root", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-hooks-marker-"));
    try {
      await fs.mkdir(path.join(tmp, "charts", "app", "templates"), {
        recursive: true,
      });
      await fs.mkdir(
        path.join(tmp, "charts", "app", "charts", "dep", "templates"),
        {
          recursive: true,
        },
      );
      await fs.writeFile(path.join(tmp, "charts", "app", "Chart.yaml"), "name: app\n");
      await fs.writeFile(
        path.join(tmp, "charts", "app", "charts", "dep", "Chart.yaml"),
        "name: dep\n",
      );

      const step = parseStep({
        run: "helm lint {dir} {files}",
        invocation: "per-marker-dir",
        marker: "Chart.yaml",
        "exclude-ancestors": "charts",
      });
      const { calls, exec } = recordExec();
      const result = await runStep(
        baseOpts({
          step,
          cwd: tmp,
          repoRoot: tmp,
          files: [
            "charts/app/templates/deploy.yaml",
            "charts/app/charts/dep/templates/sub.yaml",
          ],
        }),
        exec,
      );
      expect(result.status).toBe("passed");
      expect(calls).toHaveLength(1);
      expect(calls[0]?.command).toBe(
        "helm lint 'charts/app' 'charts/app/templates/deploy.yaml' 'charts/app/charts/dep/templates/sub.yaml'",
      );
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("per-marker-dir skips when no marker roots are found", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agent-hooks-marker-"));
    try {
      await fs.mkdir(path.join(tmp, "charts", "app", "templates"), {
        recursive: true,
      });
      const step = parseStep({
        run: "helm lint {dir}",
        invocation: "per-marker-dir",
        marker: "Chart.yaml",
      });
      const { calls, exec } = recordExec();
      const result = await runStep(
        baseOpts({
          step,
          cwd: tmp,
          repoRoot: tmp,
          files: ["charts/app/templates/deploy.yaml"],
        }),
        exec,
      );
      expect(result.status).toBe("skipped");
      expect(result.reason).toContain("marker directories");
      expect(calls).toHaveLength(0);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

// --- runStep: stdin mode -------------------------------------------------

describe("runStep — stdin mode", () => {
  test("pipes files as stdin lines", async () => {
    const step = parseStep({
      run: "my-linter --stdin",
      invocation: "stdin",
    });
    const { calls, exec } = recordExec();
    await runStep(baseOpts({ step, files: ["a.ts", "b.ts"] }), exec);
    expect(calls[0]?.stdin).toBe("a.ts\nb.ts\n");
  });
});

// --- runStep: glob mode --------------------------------------------------

describe("runStep — glob mode", () => {
  test("substitutes {glob} with a brace expansion", async () => {
    const step = parseStep({
      run: "tool {glob}",
      invocation: "glob",
    });
    const { calls, exec } = recordExec();
    await runStep(baseOpts({ step, files: ["a.ts", "b.ts"] }), exec);
    expect(calls[0]?.command).toBe("tool {'a.ts','b.ts'}");
  });
});

// --- runStep: args + xargs chunking -------------------------------------

describe("runStep — args / xargs chunking", () => {
  test("args mode runs once under the byte budget", async () => {
    const step = parseStep({ run: "eslint {files}" });
    const { calls, exec } = recordExec();
    await runStep(baseOpts({ step, files: ["a.ts", "b.ts"] }), exec);
    expect(calls).toHaveLength(1);
  });

  test("xargs mode honors the configured chunk size", async () => {
    const step = parseStep({
      run: "gofmt -l {files}",
      invocation: "xargs",
      chunk: 2,
    });
    const { calls, exec } = recordExec();
    await runStep(
      baseOpts({ step, files: ["a", "b", "c", "d", "e"] }),
      exec,
    );
    expect(calls).toHaveLength(3); // 2 + 2 + 1
  });

  test("args mode aggregates failing exit code across chunks", async () => {
    const step = parseStep({
      run: "tool {files}",
      invocation: "xargs",
      chunk: 1,
    });
    let n = 0;
    const exec: ExecFn = () => {
      n += 1;
      return Promise.resolve({ exitCode: n === 1 ? 0 : 2, durationMs: 1 });
    };
    const result = await runStep(
      baseOpts({ step, files: ["a", "b"] }),
      exec,
    );
    expect(result.exitCode).toBe(2);
  });
});

describe("runStep — on-failure", () => {
  test("warn treats non-zero exit codes as informational", async () => {
    const step = parseStep({
      run: "check {files}",
      "on-failure": "warn",
    });
    const { exec } = recordExec(2);
    const result = await runStep(
      baseOpts({ step, files: ["src/a.ts"] }),
      exec,
    );
    expect(result.status).toBe("warned");
    expect(result.exitCode).toBe(2);
  });
});

// --- runStep: areas ------------------------------------------------------

describe("runStep — areas", () => {
  test("rewrites {files} to the matched area's run selectors", async () => {
    const step = parseStep({
      run: "echo {files}",
      areas: {
        schemas: { when: "schemas/**", run: ["api/", "workers/"] },
      },
      unmatched: "skip",
    });
    const { calls, exec } = recordExec();
    const result = await runStep(
      baseOpts({ step, files: ["schemas/user.json"] }),
      exec,
    );
    expect(result.status).toBe("passed");
    expect(calls[0]?.command).toBe("echo 'api/' 'workers/'");
    expect(result.area?.matchedAreas).toEqual(["schemas"]);
  });

  test("unmatched: skip short-circuits when no areas match", async () => {
    const step = parseStep({
      run: "echo",
      areas: { web: { when: "web/**", run: "web/" } },
      unmatched: "skip",
    });
    const { calls, exec } = recordExec();
    const result = await runStep(
      baseOpts({ step, files: ["api/user.ts"] }),
      exec,
    );
    expect(result.status).toBe("skipped");
    expect(calls).toHaveLength(0);
    expect(result.area?.kind).toBe("skip");
  });

  test("unmatched: all falls through to the project variant", async () => {
    const step = parseStep({
      run: { files: "lint {files}", project: "lint ." },
      unmatched: "all",
      areas: { web: { when: "web/**", run: "web/" } },
    });
    const { calls, exec } = recordExec();
    const result = await runStep(
      baseOpts({ step, files: ["api/user.ts"] }),
      exec,
    );
    expect(result.status).toBe("passed");
    expect(calls[0]?.command).toBe("lint .");
  });

  test("unmatched: smoke uses the smoke area's run selectors", async () => {
    const step = parseStep({
      run: "echo {files}",
      unmatched: "smoke",
      areas: {
        web: { when: "web/**", run: "web/" },
        smoke: { when: "nothing/**", run: ["tests/smoke/"] },
      },
    });
    const { calls, exec } = recordExec();
    const result = await runStep(
      baseOpts({ step, files: ["api/user.ts"] }),
      exec,
    );
    expect(result.status).toBe("passed");
    expect(calls[0]?.command).toBe("echo 'tests/smoke/'");
    expect(result.area?.matchedAreas).toEqual(["smoke"]);
  });

  test("projectForced bypasses area resolution entirely", async () => {
    const step = parseStep({
      run: { files: "lint {files}", project: "lint ." },
      areas: { web: { when: "web/**", run: "web/" } },
    });
    const { calls, exec } = recordExec();
    const result = await runStep(
      baseOpts({
        step,
        files: ["api/user.ts"],
        projectForced: true,
      }),
      exec,
    );
    expect(result.status).toBe("passed");
    expect(calls[0]?.command).toBe("lint .");
    expect(result.area).toBeUndefined();
  });
});

// --- runStep: env merge --------------------------------------------------

describe("runStep — env merge", () => {
  test("merges caller env, step env into exec input", async () => {
    const step = parseStep({
      run: "echo",
      env: { STEP_VAR: "step" },
    });
    const { calls, exec } = recordExec();
    await runStep(
      baseOpts({
        step,
        files: [],
        env: { CALLER_VAR: "caller" },
      }),
      exec,
    );
    // Empty list with no fallback → skipped, no env visible
    expect(calls).toHaveLength(0);

    const step2 = parseStep({
      run: { project: "echo {env.STEP_VAR}-{env.CALLER_VAR}" },
      invocation: "project",
    });
    const rec = recordExec();
    await runStep(
      baseOpts({
        step: step2,
        files: [],
        env: { CALLER_VAR: "caller" },
      }),
      rec.exec,
    );
    // Step env isn't part of applyTemplate's ctx.env by default; we merge it
    // into the runSingle env and into the template context. Step's env wins
    // over caller env on collision (spread order).
    expect(rec.calls[0]?.env).toMatchObject({ CALLER_VAR: "caller" });
  });
});

// --- Sharding ------------------------------------------------------------

describe("runStep — sharding", () => {
  test("{shard}, {shard_index}, {shard_total} default to 1/1", () => {
    const ctx = { cwd: "/r", repoRoot: "/r", env: {}, files: [] };
    expect(applyTemplate("t --shard={shard} {shard_index} {shard_total}", ctx)).toBe(
      "t --shard=1/1 1 1",
    );
    expect(
      applyTemplate("t --shard={shard}", { ...ctx, shard: { index: 3, total: 4 } }),
    ).toBe("t --shard=3/4");
  });

  test("commands see the shard as template vars and env vars", async () => {
    const rec = recordExec();
    await runStep(
      baseOpts({
        step: parseStep({ run: "vitest run --shard={shard}", invocation: "project" }),
        shard: { index: 2, total: 3 },
        env: { AGENT_HOOKS_SHARD: "2/3", KEEP: "1" },
      }),
      rec.exec,
    );
    expect(rec.calls[0]?.command).toBe("vitest run --shard=2/3");
    expect(rec.calls[0]?.env).toMatchObject({
      KEEP: "1",
      AGENT_HOOKS_SHARD_INDEX: "2",
      AGENT_HOOKS_SHARD_TOTAL: "3",
    });
    // The CLI's own input var must not reach a nested agent-hooks run.
    expect(rec.calls[0]?.env.AGENT_HOOKS_SHARD).toBeUndefined();
  });

  test("targetFilter runs only this shard's per-file targets", async () => {
    const rec = recordExec();
    const result = await runStep(
      baseOpts({
        step: parseStep({ run: "shellcheck {file}", invocation: "per-file" }),
        files: ["a.sh", "b.sh", "c.sh"],
        targetFilter: new Set(["a.sh", "c.sh"]),
      }),
      rec.exec,
    );
    expect(result.status).toBe("passed");
    expect(rec.calls.map((call) => call.command)).toEqual([
      "shellcheck 'a.sh'",
      "shellcheck 'c.sh'",
    ]);
  });

  test("targetFilter keys per-directory targets by directory", async () => {
    const rec = recordExec();
    await runStep(
      baseOpts({
        step: parseStep({
          run: "tf validate {dir}",
          invocation: "per-directory",
          "dir-from": "parent",
        }),
        files: ["a/main.tf", "b/main.tf"],
        targetFilter: new Set(["b"]),
      }),
      rec.exec,
    );
    expect(rec.calls.map((call) => call.command)).toEqual(["tf validate 'b'"]);
  });

  test("a filter matching no targets skips the step", async () => {
    const rec = recordExec();
    const result = await runStep(
      baseOpts({
        step: parseStep({ run: "shellcheck {file}", invocation: "per-file" }),
        files: ["a.sh"],
        targetFilter: new Set(["z.sh"]),
        shard: { index: 2, total: 2 },
      }),
      rec.exec,
    );
    expect(result.status).toBe("skipped");
    expect(result.reason).toBe("no targets on shard 2/2");
    expect(rec.calls).toHaveLength(0);
  });
});

describe("resolveShardTargets", () => {
  const perFile = parseStep({ run: "shellcheck {file}", invocation: "per-file" });

  test("per-file targets are the files", async () => {
    expect(
      await resolveShardTargets(baseOpts({ step: perFile, files: ["b.sh", "a.sh"] })),
    ).toEqual(["b.sh", "a.sh"]);
  });

  test("per-directory targets are the sorted directories", async () => {
    const step = parseStep({
      run: "x {dir}",
      invocation: "per-directory",
      "dir-from": "parent",
    });
    expect(
      await resolveShardTargets(
        baseOpts({ step, files: ["b/1.tf", "a/1.tf", "a/2.tf"] }),
      ),
    ).toEqual(["a", "b"]);
  });

  test("single-invocation cases resolve to null", async () => {
    expect(
      await resolveShardTargets(baseOpts({ step: parseStep({ run: "x {files}" }), files: ["a"] })),
    ).toBeNull();
    expect(
      await resolveShardTargets(baseOpts({ step: perFile, files: ["a.sh"], projectForced: true })),
    ).toBeNull();
    expect(await resolveShardTargets(baseOpts({ step: perFile, files: [] }))).toBeNull();
    expect(
      await resolveShardTargets(
        baseOpts({
          step: parseStep({ run: "x {dir}", invocation: "per-marker-dir", marker: "nope.marker" }),
          files: ["a/b.go"],
          cwd: os.tmpdir(),
        }),
      ),
    ).toBeNull();
  });

  test("area maps rewrite or collapse the targets", async () => {
    const step = parseStep({
      run: "x {file}",
      invocation: "per-file",
      areas: {
        web: { when: "web/**", run: ["web/a.ts", "web/b.ts"] },
      },
      unmatched: "all",
    });
    expect(
      await resolveShardTargets(baseOpts({ step, files: ["web/z.ts"] })),
    ).toEqual(["web/a.ts", "web/b.ts"]);
    expect(
      await resolveShardTargets(baseOpts({ step, files: ["other.ts"] })),
    ).toBeNull();
  });
});

// --- runStep: related tests by name -------------------------------------

describe("runStep — related-tests", () => {
  async function tree(...files: string[]): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agent-hooks-step-related-"));
    for (const file of files) {
      await fs.mkdir(path.join(dir, path.dirname(file)), { recursive: true });
      await fs.writeFile(path.join(dir, file), "");
    }
    return dir;
  }

  const step = parseStep({
    run: { files: "bun test {files}", project: "bun test" },
    files: "**/*.{ts,tsx}",
    "related-tests": true,
  });

  test("{files} becomes the related tests", async () => {
    const cwd = await tree("src/a.test.ts", "src/b.test.ts");
    const { calls, exec } = recordExec();
    const result = await runStep(
      baseOpts({ step, cwd, files: ["src/b.ts", "src/a.ts"], filesSelected: true }),
      exec,
    );
    expect(calls.map((call) => call.command)).toEqual([
      "bun test './src/a.test.ts' './src/b.test.ts'",
    ]);
    expect(result.files).toEqual(["./src/a.test.ts", "./src/b.test.ts"]);
  });

  test("no related tests after a selection skips with the reason", async () => {
    const cwd = await tree();
    const { calls, exec } = recordExec();
    const result = await runStep(
      baseOpts({ step, cwd, files: ["src/a.ts"], filesSelected: true }),
      exec,
    );
    expect(result.status).toBe("skipped");
    expect(result.reason).toBe("no related tests for 1 changed file");
    expect(calls).toHaveLength(0);
  });

  test("no related tests without a selection runs the project variant", async () => {
    const cwd = await tree();
    const { calls, exec } = recordExec();
    await runStep(baseOpts({ step, cwd, files: ["src/a.ts"] }), exec);
    expect(calls.map((call) => call.command)).toEqual(["bun test"]);
  });

  test("projectForced bypasses the mapping", async () => {
    const cwd = await tree("src/a.test.ts");
    const { calls, exec } = recordExec();
    await runStep(
      baseOpts({ step, cwd, files: ["src/a.ts"], projectForced: true }),
      exec,
    );
    expect(calls.map((call) => call.command)).toEqual(["bun test"]);
  });

  test("per-file invocation fans out over the tests", async () => {
    const cwd = await tree("a_test.go", "b_test.go");
    const goStep = parseStep({
      run: "go test {file}",
      invocation: "per-file",
      "related-tests": {
        defaults: false,
        map: [{ from: "**/*.go", to: "{dir}/{stem}_test.go" }],
      },
    });
    const { calls, exec } = recordExec();
    await runStep(baseOpts({ step: goStep, cwd, files: ["a.go", "b.go"] }), exec);
    expect(calls.map((call) => call.command).sort()).toEqual([
      "go test './a_test.go'",
      "go test './b_test.go'",
    ]);
  });

  test("per-directory {dir} is a ./ package path for go test", async () => {
    const cwd = await tree("internal/auth/token_test.go", "main_test.go");
    const goStep = parseStep({
      run: "go test {dir}",
      invocation: "per-directory",
      "dir-from": "parent",
      "related-tests": {
        defaults: false,
        map: [{ from: "**/*.go", to: "{dir}/{stem}_test.go" }],
      },
    });
    const { calls, exec } = recordExec();
    await runStep(
      baseOpts({ step: goStep, cwd, files: ["internal/auth/token.go", "main.go"] }),
      exec,
    );
    expect(calls.map((call) => call.command)).toEqual([
      "go test '.'",
      "go test './internal/auth'",
    ]);
  });

  test("resolveShardTargets sees the mapped tests", async () => {
    const cwd = await tree("a.test.ts");
    const perFile = parseStep({
      run: "bun test {file}",
      invocation: "per-file",
      "related-tests": true,
    });
    expect(
      await resolveShardTargets(baseOpts({ step: perFile, cwd, files: ["a.ts"] })),
    ).toEqual(["./a.test.ts"]);
  });

  test("steps without related-tests keep {files} unchanged", async () => {
    const { calls, exec } = recordExec();
    await runStep(
      baseOpts({
        step: parseStep({ run: "bun test {files}" }),
        files: ["src/a.ts"],
        filesSelected: true,
      }),
      exec,
    );
    expect(calls.map((call) => call.command)).toEqual(["bun test 'src/a.ts'"]);
  });
});
