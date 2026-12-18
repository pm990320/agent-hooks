import { z } from "zod";

// --- Primitives ----------------------------------------------------------

const NonEmptyString = z.string().min(1);

const StringOrArray = z.union([NonEmptyString, z.array(NonEmptyString).min(1)]);

// --- Machine-wide job pools ----------------------------------------------

const poolNameError =
  "Pool names must start with a letter or digit and use only A-Z, a-z, 0-9, '.', '_' or '-' (max 64 characters)";
const PoolName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, poolNameError);

const Pools = z.preprocess(
  (value: Record<string, number>, ctx) => {
    // Zod records silently discard this key before validating key names.
    if (value != null && Object.hasOwn(value, "__proto__")) {
      ctx.addIssue({
        code: "custom",
        path: ["__proto__"],
        message: poolNameError,
      });
    }
    return value;
  },
  z.record(PoolName, z.number().int().positive(), {
    error: (issue) => issue.code === "invalid_key" ? poolNameError : undefined,
  }),
);

export const MachinePoolsSchema = z.object({ pools: Pools }).strict();

// --- Step.run ------------------------------------------------------------
//
// Two forms per PLAN §5.4a:
//   1. Plain string: single command, used for both file and project scopes.
//   2. Object with `files:` and/or `project:` variants.

const RunVariants = z
  .object({
    files: NonEmptyString.optional(),
    project: NonEmptyString.optional(),
  })
  .refine(
    (variants) =>
      variants.files !== undefined || variants.project !== undefined,
    {
    message: "run: object form must define at least one of `files` or `project`",
    },
  );

const Run = z.union([NonEmptyString, RunVariants]);

// --- Invocation modes (PLAN §5.4) ----------------------------------------

const InvocationMode = z.enum([
  "args",
  "per-file",
  "per-directory",
  "per-marker-dir",
  "stdin",
  "xargs",
  "glob",
  "project",
]);

const DirFrom = z.enum(["parent"]);

// --- Preflight requirements (PLAN §5.6.1) --------------------------------

const RequireCheck = z.union([
  z.object({ command: NonEmptyString }),
  z.object({ path: NonEmptyString }),
  z.object({ file: NonEmptyString }),
  z.object({ env: NonEmptyString }),
  z.object({ "node-modules": z.literal(true) }),
  /** A shell command that exits 0 when the requirement is met. */
  z.object({ check: NonEmptyString }),
]);

const OnMissing = z.enum(["warn", "warn-skip", "skip", "fail"]);

const OnFailure = z.enum(["warn", "fail"]);

// --- Change gates (PLAN §5.6a) -------------------------------------------

const WhenChangedSchema = z
  .object({
    paths: StringOrArray,
    since: z.enum(["head", "merge-base", "last-run"]).default("head"),
  })
  .strict();

// --- Area maps (PLAN §5.7) -----------------------------------------------

const Area = z.object({
  when: StringOrArray,
  run: StringOrArray,
});

const Unmatched = z.enum(["skip", "all", "smoke"]);

// --- Related tests -------------------------------------------------------
//
// Maps the changed files to the test files named after them, before the
// step's command is built. Globs select files; `to` templates name the
// candidate tests with `{dir}` / `{stem}` / `{name}` / `{ext}` tokens and
// `{a,b}` alternations. A glob starting with `!` excludes.

const RelatedTestRule = z
  .object({
    /** Changed source files this rule applies to. */
    from: StringOrArray,
    /** Candidate test paths; kept only when the file exists. */
    to: StringOrArray,
  })
  .strict();

const RelatedTestsAlwaysEntry = z.union([
  NonEmptyString,
  z
    .object({
      /** Add `add` only when a changed file matches one of these globs. */
      when: StringOrArray,
      add: StringOrArray,
    })
    .strict(),
]);

const RelatedTestsSchema = z
  .object({
    /** Keep the built-in JS/TS rules. Default true. */
    defaults: z.boolean().optional(),
    /** Extra globs for files that are tests themselves (passed through). */
    tests: StringOrArray.optional(),
    /** Extra source → test rules. */
    map: z.array(RelatedTestRule).optional(),
    /** Test files added whenever the step runs, or when `when` matches. */
    always: z.array(RelatedTestsAlwaysEntry).optional(),
  })
  .strict();

// --- Prompt templates (PLAN §6a.3) ---------------------------------------

const StepPrompts = z
  .object({
    "on-success": NonEmptyString.optional(),
    "on-failure": NonEmptyString.optional(),
  })
  .strict();

// --- Step ----------------------------------------------------------------

export const StepSchema = z
  .object({
    run: Run,
    files: NonEmptyString.optional(),
    fix: NonEmptyString.optional(),
    fallback: NonEmptyString.optional(),
    scope: z.enum(["project", "files"]).optional(),
    invocation: InvocationMode.default("args"),
    "dir-from": DirFrom.optional(),
    marker: StringOrArray.optional(),
    "exclude-ancestors": StringOrArray.optional(),
    chunk: z.number().int().positive().optional(),
    parallel: z.number().int().positive().optional(),
    pool: PoolName.optional(),
    tags: z.array(NonEmptyString).default([]),
    requires: z.array(RequireCheck).default([]),
    "on-missing": OnMissing.optional(),
    "on-failure": OnFailure.optional(),
    artifacts: z.array(NonEmptyString).default([]),
    areas: z.record(NonEmptyString, Area).optional(),
    unmatched: Unmatched.optional(),
    /**
     * Replace the step's file list with the test files named after the
     * changed files (`true` = built-in JS/TS conventions). See
     * docs/pipelines-and-steps.md#related-tests-by-name.
     */
    "related-tests": z.union([z.literal(true), RelatedTestsSchema]).optional(),
    "when-changed": WhenChangedSchema.optional(),
    prompts: StepPrompts.optional(),
    env: z.record(NonEmptyString, NonEmptyString).optional(),
    description: NonEmptyString.optional(),
    /**
     * Hard upper bound on how long a single step invocation may take,
     * in milliseconds. 0 disables the timeout (the default). When the
     * limit is reached, the runner sends SIGTERM, waits briefly, then
     * SIGKILL, and returns a synthetic non-zero exit code. The reason
     * is surfaced in the step summary as "timed out after Xms".
     */
    "timeout-ms": z.number().int().nonnegative().default(0),
    /**
     * How `--shard i/n` splits this step. `whole` runs the step in exactly
     * one shard (the default for single-invocation modes). `targets`
     * spreads the step's files or directories across shards (the default,
     * and only allowed, for per-file / per-directory / per-marker-dir).
     * `native` runs the step in every shard and leaves the split to the
     * tool, which reads `{shard}` or `AGENT_HOOKS_SHARD` (vitest
     * --shard, playwright --shard, …).
     */
    shard: z.enum(["whole", "targets", "native"]).optional(),
    /**
     * Relative cost used to balance shards, e.g. the step's typical
     * duration in seconds. Defaults to 1. For a `targets` step this is
     * the cost of the whole step, shared evenly among its targets.
     */
    weight: z.number().positive().optional(),
  })
  .superRefine((step, ctx) => {
    if (step["related-tests"] !== undefined) {
      if (step.areas !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["related-tests"],
          message: "related-tests and areas both rewrite the file list; use one",
        });
      }
      if (step.invocation === "project" || step.scope === "project") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["related-tests"],
          message: "related-tests needs a file-scoped step, not a project one",
        });
      }
    }
    if (
      step.shard === "targets" &&
      step.invocation !== "per-file" &&
      step.invocation !== "per-directory" &&
      step.invocation !== "per-marker-dir"
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["shard"],
        message:
          "shard: targets needs invocation per-file, per-directory or per-marker-dir",
      });
    }
    if (step.invocation === "per-directory" && step["dir-from"] === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["dir-from"],
        message: "dir-from is required when invocation=per-directory",
      });
    }
    if (step.invocation !== "per-directory" && step["dir-from"] !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["dir-from"],
        message: "dir-from is only supported when invocation=per-directory",
      });
    }
    if (step.invocation === "per-marker-dir" && step.marker === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["marker"],
        message: "marker is required when invocation=per-marker-dir",
      });
    }
    if (step.invocation !== "per-marker-dir" && step.marker !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["marker"],
        message: "marker is only supported when invocation=per-marker-dir",
      });
    }
    if (
      step.invocation !== "per-marker-dir" &&
      step["exclude-ancestors"] !== undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["exclude-ancestors"],
        message:
          "exclude-ancestors is only supported when invocation=per-marker-dir",
      });
    }
  })
  .strict();

// --- Pipeline ------------------------------------------------------------

export const PipelineSchema = z
  .object({
    steps: z.array(NonEmptyString).min(1),
    parallel: z.boolean().default(false),
    "exclude-tags": z.array(NonEmptyString).default([]),
    "include-tags": z.array(NonEmptyString).default([]),
    "on-excluded": z.enum(["silent", "warn"]).optional(),
    "continue-on-error": z.boolean().default(false),
    description: NonEmptyString.optional(),
  })
  .strict();

// --- Git hook installer --------------------------------------------------

/**
 * The full set of client-side git hook names we're willing to wire up.
 * Server-side hooks (pre-receive, update, post-receive, …) are excluded
 * because agent-hooks is a local dev tool — it doesn't belong on a server.
 */
export const GIT_HOOK_NAMES = [
  "applypatch-msg",
  "pre-applypatch",
  "post-applypatch",
  "pre-commit",
  "pre-merge-commit",
  "prepare-commit-msg",
  "commit-msg",
  "post-commit",
  "pre-rebase",
  "post-checkout",
  "post-merge",
  "pre-push",
  "post-rewrite",
  "pre-auto-gc",
  "sendemail-validate",
  "fsmonitor-watchman",
  "post-index-change",
] as const;

export type GitHookName = (typeof GIT_HOOK_NAMES)[number];

const GitHookScope = z.enum(["staged", "changed", "all"]);

const GitHookRule = z
  .object({
    pipeline: NonEmptyString,
    /**
     * Override the file scope for this hook. Defaults differ by hook
     * name (pre-commit → staged, post-merge → changed, etc.) and are
     * set in `scopeForGitHook` in the dispatcher. Setting this
     * explicitly overrides the default:
     *
     *   staged  — only `git diff --cached` files (default for
     *             pre-commit / commit-msg / prepare-commit-msg)
     *   changed — files that differ from the merge-base with the
     *             default branch (default for post-merge /
     *             post-checkout / post-rewrite)
     *   all     — every tracked file
     */
    scope: GitHookScope.optional(),
    "if-missing": OnMissing.optional(),
  })
  .strict();

const GitHooksMap = z
  .object(
    Object.fromEntries(
      GIT_HOOK_NAMES.map((name) => [name, GitHookRule.optional()]),
    ),
  )
  .strict();

const GitSchema = z
  .object({
    enabled: z.union([z.literal("auto"), z.boolean()]).default("auto"),
    hooks: GitHooksMap.optional(),
  })
  .strict();

// --- Beads integration ---------------------------------------------------

const BeadsSchema = z
  .object({
    enabled: z.union([z.literal("auto"), z.boolean()]).default("auto"),
    "pre-commit": z.enum(["stage", "warn", "off"]).default("stage"),
    "post-sync": z.enum(["commit", "warn", "off"]).default("commit"),
    "commit-message": NonEmptyString.default("chore(beads): sync"),
    "agent-marker": NonEmptyString.default("[claude]"),
  })
  .strict();

// --- Agents (PLAN §4.5 / §6) ---------------------------------------------

const AgentHookRule = z
  .object({
    matcher: NonEmptyString.optional(),
    pipeline: NonEmptyString,
  })
  .strict();

const AgentConfig = z
  .object({
    enabled: z.union([z.literal("auto"), z.boolean()]).default("auto"),
    hooks: z.record(NonEmptyString, z.array(AgentHookRule)).optional(),
  })
  .strict();

// --- Install (postinstall wiring, PLAN §4.4a) ----------------------------

const InstallSchema = z
  .object({
    postinstall: z.enum(["auto", "managed", "off"]).default("auto"),
  })
  .strict();

// --- Doctor --------------------------------------------------------------

const DoctorSchema = z
  .object({
    suppress: z.array(NonEmptyString).default([]),
  })
  .strict();

// --- Monorepo ------------------------------------------------------------

const MonorepoSchema = z
  .object({
    "run-workspace-selection-default": z
      .enum(["affected", "all"])
      .default("affected"),
  })
  .strict();

// --- Root ----------------------------------------------------------------

export const ConfigSchema = z
  .object({
    $schema: NonEmptyString.optional(),
    name: NonEmptyString.optional(),
    workspaces: z.array(NonEmptyString).min(1).optional(),
    pools: Pools.optional(),
    steps: z.record(NonEmptyString, StepSchema).default({}),
    pipelines: z.record(NonEmptyString, PipelineSchema).default({}),
    git: GitSchema.optional(),
    beads: BeadsSchema.optional(),
    agents: z.record(NonEmptyString, AgentConfig).optional(),
    env: z.record(NonEmptyString, NonEmptyString).optional(),
    install: InstallSchema.optional(),
    doctor: DoctorSchema.optional(),
    monorepo: MonorepoSchema.optional(),
  })
  .strict()
  .superRefine(({ steps, pools }, ctx) => {
    for (const [name, step] of Object.entries(steps)) {
      if (step.pool !== undefined && (!pools || !Object.hasOwn(pools, step.pool))) {
        ctx.addIssue({
          code: "custom",
          path: ["steps", name, "pool"],
          message: `Unknown pool "${step.pool}". Declare it under pools in this project's config.`,
        });
      }
    }
  });

// --- Inferred types ------------------------------------------------------

export type Config = z.infer<typeof ConfigSchema>;
export type Step = z.infer<typeof StepSchema>;
export type RelatedTestsConfig = z.infer<typeof RelatedTestsSchema>;
export type Pipeline = z.infer<typeof PipelineSchema>;
export type ConfigInput = z.input<typeof ConfigSchema>;
