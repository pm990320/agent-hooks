# Pipelines and steps

This doc explains the execution model: what a step is, how files
are resolved, how invocation modes work, and how pipelines
compose them.

## Mental model

- **Step**: one command + metadata (file glob, tags, preflight, etc.)
- **Pipeline**: ordered or parallel group of steps
- **Context**: who called agent-hooks (CI / git hook / agent / manual)
- **Scope**: `files` (a filtered list) or `project` (whole repo)

## File resolution

Three contexts produce the file list:

1. **Git hook** — our installed `.git/hooks/<name>` stub dispatches via `agent-hooks hook git <name>`, which computes the right file list for that hook
2. **Agent hook** — the agent's hook handler parses its native input
   and passes files via `--files`
3. **Manual CLI** — agent-hooks shells out to `git diff` for
   `--changed` / `--staged`, or uses `--files`, `--all`, or defaults
   to `--changed`

All three produce the same internal list. It's then filtered through
the step's `files:` glob using `picomatch`.

## Invocation modes

Different tools want file lists in different shapes. Declare the mode
on the step.

### `args` (default)

```yaml
steps:
  lint:
    run: eslint {files}
    invocation: args
```

`{files}` is substituted with the shell-quoted, space-joined list.
Auto-chunked when the command line would exceed `ARG_MAX`.

### `per-file`

```yaml
steps:
  shellcheck:
    run: shellcheck {file}
    files: "**/*.sh"
    invocation: per-file
    parallel: 8
```

Runs once per file, substituting `{file}` (singular). Sequential by
default; `parallel: N` bounds concurrency.

### `per-directory`

```yaml
steps:
  terraform-validate:
    run: terraform -chdir={dir} init -backend=false && terraform -chdir={dir} validate
    files: "**/*.tf"
    invocation: per-directory
    dir-from: parent
    parallel: 4
```

Takes the matched files, derives one directory per file, dedupes the
directories, then runs once per directory with `{dir}` substituted.
`dir-from: parent` means "use the file's parent directory". Sequential
by default; `parallel: N` bounds directory-level concurrency.

This is the preferred shape for tools that operate on module folders
rather than individual files, such as Terraform validation.

### `per-marker-dir`

```yaml
steps:
  helm-lint:
    run: helm lint {dir}
    files: "**/*.{yaml,yml}"
    invocation: per-marker-dir
    marker: Chart.yaml
    exclude-ancestors: charts
    parallel: 4
```

For each matched file, walks upward until it finds a marker file,
dedupes the discovered roots, then runs once per root with `{dir}`
substituted. `marker` can be a string or list, for example
`[Chart.yaml, go.mod, package.json]`.

`exclude-ancestors` skips marker roots that have a named ancestor after
the first path segment. For Helm, `exclude-ancestors: charts` keeps the
top-level chart root (`charts/app`) while avoiding vendored nested
charts such as `charts/app/charts/subchart`.

### `stdin`

```yaml
steps:
  custom:
    run: my-linter --from-stdin
    invocation: stdin
```

Files are piped to stdin, one per line.

### `xargs`

```yaml
steps:
  gofmt:
    run: gofmt -l {files}
    invocation: xargs
    chunk: 200
```

Like `args` but with explicit `chunk:` batching.

### `glob`

Re-encodes the file list as the smallest glob the tool accepts.
Substitutes `{glob}`.

### `project`

```yaml
steps:
  typecheck:
    run: tsc --noEmit
    invocation: project
```

Never passes files. Equivalent to `scope: project`.

## Scoped vs project `run:` variants

Some tools need different command lines for file-list vs whole-project
invocations. Use the object form:

```yaml
steps:
  test:
    run:
      files: vitest related {files}
      project: vitest run
    files: "**/*.{ts,tsx}"
```

Which variant runs depends on the file list:

| Situation | Variant |
|---|---|
| File list present after filtering | `files` |
| `scope: project` | `project` |
| Empty file list, no fallback, and no file selection made (bare `ci` / `run`) | `project` |
| Empty file list, no fallback, after a file selection | none: the step skips |
| Only one variant defined | That one |
| String form | Treated as `files`, also used as `project` if no other variant |

When `project` runs, `{files}` is not substituted.

A **file selection** is any of `--files`, `--staged`, `--changed`, `--all`,
a git hook (whose scope selects staged, changed, or all files), or the
edited paths in an agent hook payload. If none of the selected files match
the step's `files:` glob, the step skips with `no files matched <glob>`:
editing `scripts/build.sh` must not run the whole test suite. With no scope
flag, `ci` and `run` default to the changed files but don't count as a
selection, so a step with no matching changes still runs its `project`
variant. That is the CI behaviour. An agent hook with no payload paths
(e.g. `Stop`) works the same way.

## Per-file linting

Most linters accept file paths directly. Use the two-form `run:`
syntax so agent-edit / pre-commit hooks only lint the files that
actually changed, while CI still checks the whole project.

### Linter recipes

**Terraform validate per module directory:**

```yaml
terraform-validate:
  run: terraform -chdir={dir} init -backend=false && terraform -chdir={dir} validate
  files: "**/*.tf"
  invocation: per-directory
  dir-from: parent
  parallel: 4
```

**Helm lint per chart root:**

```yaml
helm-lint:
  run: helm lint {dir}
  files: "**/*.{yaml,yml}"
  invocation: per-marker-dir
  marker: Chart.yaml
  exclude-ancestors: charts
  parallel: 4
```

**KubeLinter for Kubernetes manifest directories:**

```yaml
kube-linter-manifests:
  run: kube-linter lint {dir}
  files: "**/*.{yaml,yml}"
  invocation: per-directory
  dir-from: parent
  parallel: 4
```

KubeLinter also accepts Helm chart roots, so chart-based repos can use
the same marker pattern:

```yaml
kube-linter-helm:
  run: kube-linter lint {dir}
  files: "**/*.{yaml,yml}"
  invocation: per-marker-dir
  marker: Chart.yaml
  exclude-ancestors: charts
  parallel: 4
```

**ESLint** (JavaScript / TypeScript):

```yaml
lint:
  run:
    files: eslint {files}
    project: eslint .
  files: "**/*.{ts,tsx,js,jsx,mjs,cjs}"
```

**Biome** (JavaScript / TypeScript / JSON / CSS):

`agent-hooks init` detects Biome from `biome.json`, `biome.jsonc`, or
`@biomejs/biome` in `package.json` dependencies and scaffolds this as the
primary Node-family lint step when Biome is present.

```yaml
lint:
  run:
    files: biome check {files}
    project: biome check .
  files: "**/*.{js,jsx,ts,tsx,mjs,cjs,json,jsonc,css}"
```

**Prettier** (formatting check):

```yaml
format-check:
  run:
    files: prettier --check {files}
    project: prettier --check .
  files: "**/*.{ts,tsx,js,jsx,css,json,md}"
```

**Ruff** (Python — already per-file by default):

```yaml
lint:
  run: ruff check {files}
  files: "**/*.py"
```

Ruff is fast enough that per-file vs project makes little
difference, but the `files:` glob still filters the scope to
relevant files.

**Pylint** (Python):

```yaml
lint:
  run:
    files: pylint {files}
    project: pylint src/
  files: "**/*.py"
```

**golangci-lint** (Go):

```yaml
lint:
  run:
    files: golangci-lint run {files}
    project: golangci-lint run ./...
  files: "**/*.go"
```

**Shellcheck:**

```yaml
shellcheck:
  run: shellcheck {files}
  files: "**/*.sh"
  invocation: per-file
  parallel: 8
```

Shellcheck is inherently per-file. `invocation: per-file` + `parallel`
runs up to 8 files concurrently.

### Linters that can't be narrowed

Some tools need the full project context and can't lint one file
in isolation:

- **TypeScript (`tsc --noEmit`)** — needs the full type graph.
  Keep `invocation: project`.
- **Cargo clippy** — works per-crate, not per-file. Keep
  `invocation: project`.
- **mypy** — needs the full program for type inference. Keep
  `invocation: project`.

For these, set `invocation: project` and accept that they run in
full on every hook. They're typically fast enough that the cost is
acceptable (tsc incremental: ~2-5s, clippy incremental: ~1-3s).

## Affected-only testing

Running the full test suite on every agent edit is slow and noisy.
Most test frameworks can filter to only the tests that cover a
given source file. Use the two-form `run:` syntax above to run
affected tests during agent-edit / pre-commit hooks and the full
suite in CI.

**This is the single highest-impact optimization you can make for
agent feedback speed.** A 90-second full vitest suite becomes a
2-second `vitest related src/auth.ts` call when Claude edits one
file.

### Framework recipes

**Vitest** (recommended for Bun / Node projects):

```yaml
test:
  run:
    files: vitest related {files}
    project: vitest run
  files: "**/*.{ts,tsx}"
```

`vitest related` traces the import graph and runs only test files
that transitively import the given source files.

**Jest:**

```yaml
test:
  run:
    files: jest --findRelatedTests {files}
    project: jest
  files: "**/*.{ts,tsx,js,jsx}"
```

`--findRelatedTests` is Jest's equivalent — it uses the module
resolver to find test files that depend on the changed sources.

**Bun test** (no built-in related mode: use `related-tests:`):

```yaml
test:
  run:
    files: bun test {files}
    project: bun test
  files: "**/*.{ts,tsx,js,jsx,mjs,cjs,vue}"
  related-tests: true
```

Bun's test runner has no related mode, so agent-hooks maps the
changed files to their tests by name: editing `src/auth.ts` runs
`src/auth.test.ts` and `src/__tests__/auth.spec.ts` if they exist, and
an edited test runs itself. See [Related tests by
name](#related-tests-by-name). The same works for `node --test`, and
for any runner without a related mode.

**pytest** (Python):

```yaml
test:
  run:
    files: pytest --testmon {files}
    project: pytest
  files: "**/*.py"
```

`pytest-testmon` (`pip install pytest-testmon`) tracks which tests
cover which source files and re-runs only affected tests. Without
testmon, pytest has no built-in related-file mode — falling back
to `pytest {files}` only works for test files, not source files.

**Go:**

```yaml
test:
  run:
    files: go test {files}
    project: go test ./...
  files: "**/*.go"
```

Go's test runner works per-package. `{files}` here would be
package paths like `./pkg/auth`. For finer granularity, use
`gotestfmt` or `gotestsum` with package-level filtering.

**Cargo (Rust):**

```yaml
test:
  run: cargo test
  invocation: project
```

Cargo doesn't have a per-file related-test mode. Its incremental
compilation makes full `cargo test` fast enough for most projects.

### Related tests by name

`related-tests:` replaces a step's file list with the test files
*named after* the changed files, before `{files}` (or `{file}`, or
stdin) is filled in. It is for runners with no related mode of their
own: Bun, `node --test`, pytest without testmon, `go test`.

```yaml
test:
  run:
    files: bun test {files}
    project: bun test
  files: "**/*.{ts,tsx,vue,feature}"
  related-tests:
    tests: "**/*.steps.ts"               # also tests: pass through when edited
    map:
      - from: "**/*.feature"             # Gherkin feature → its step file
        to: "{dir}/{stem}.steps.ts"
    always:
      - when: "config/**"                # anything under config/ changed
        add: test/config.test.ts
```

For each file that passed the step's `files:` glob:

1. A **test file** (matches a `tests` glob) is kept as it is.
2. Any other file goes through every `map` rule whose `from` globs
   match it. Each `to` template names candidate tests.
3. A candidate is kept only if the file exists, so deleted files and
   missing tests drop out. The result is de-duplicated and sorted.
4. `always` entries are added: a plain path whenever the step runs at
   all, a `{ when, add }` entry when a changed file matches `when`
   (that one can start a run by itself). Missing paths drop out.

`related-tests: true` uses the built-in JavaScript / TypeScript rules
alone:

| Built-in | Value |
|---|---|
| Test files | `**/*.{test,spec}.{ts,tsx,js,jsx,mjs,cjs}` |
| Sources | `**/*.{ts,tsx,js,jsx,mjs,cjs,vue}`, except `*.d.ts` |
| Their tests | `{dir}/{stem}.{test,spec}.<any of those extensions>` and the same under `{dir}/__tests__/` |

`tests` and `map` add to the built-ins; `defaults: false` drops them,
for non-JS projects.

**Templates.** A `to` template is a path relative to the step's
directory with these tokens, shown for `src/lib/foo.ts` matched by
`from: "src/**/*.ts"`:

| Token | Value |
|---|---|
| `{dir}` | `src/lib`: the file's directory (`.` at the root) |
| `{subdir}` | `lib`: the directory below the `from` glob's fixed prefix |
| `{name}` | `foo.ts` |
| `{stem}` | `foo`: the name without its last extension |
| `{ext}` | `ts` |
| `{a,b}` | alternation: one candidate per option |

A `from` entry starting with `!` excludes files (`["src/**/*.ts",
"!src/generated/**"]`).

More rules:

```yaml
# Python: foo.py → test_foo.py beside it or under tests/
related-tests:
  defaults: false
  tests: "**/test_*.py"
  map:
    - from: "**/*.py"
      to: ["{dir}/test_{stem}.py", "tests/{dir}/test_{stem}.py"]

# Go: foo.go → foo_test.go, then one `go test` per package directory
# that has one (go test takes packages, not files)
run: go test {dir}
invocation: per-directory
dir-from: parent
related-tests:
  defaults: false
  tests: "**/*_test.go"
  map:
    - from: "**/*.go"
      to: "{dir}/{stem}_test.go"

# A mirrored tree: src/runners/step.ts → test/runners/step.test.ts
related-tests:
  map:
    - from: "src/**/*.ts"
      to: "test/{subdir}/{stem}.test.ts"
```

**When nothing is selected.** If the changed files map to no tests
after a file selection (`--files`, `--staged`, `--changed`, a git hook,
an agent edit), the step is skipped with `no related tests for N changed
files`, the same way an unmatched `files:` glob skips. It never runs
the test command with an empty list, which most runners read as "run
everything". `fallback:` still runs if you define one. With no file
selection (a bare `ci` with no scope flag) an empty mapping runs the
`project` variant instead, as an empty `files:` match does. `--all`
skips the mapping and runs the `project` variant.

**Paths.** Files in and out are relative to the directory the step runs
in. In a monorepo that is the workspace root, and only that workspace's
changed files are mapped. Selected tests start with `./`
(`./src/auth.test.ts`): `bun test` reads a bare argument as a name
filter, which would also match `other/src/auth.test.ts` and would skip
a file not named `*.test.*` such as `login.steps.ts`. With the prefix
every runner takes them as paths, and `{dir}` in per-directory mode is
a package path (`./internal/auth`) that `go test` accepts.

**It is a name match, not an import graph.** Editing `src/db.ts` runs
`src/db.test.ts`, not the forty tests that import `db.ts`. That is
deliberate: on a widely imported module an import graph selects most
of the suite, and a pre-push hook takes minutes. What it misses: a test
named after something else that breaks through an import, tests for a
changed fixture or config file (add those with `always`), and tests
that don't follow the naming convention. Keep the full suite in CI
(`agent-hooks ci --all` runs the `project` variant).

To see what a step would select, run
[`agent-hooks related`](./cli.md#related):

```
$ agent-hooks related --step test src/auth.ts features/login.feature
./features/login.steps.ts
./src/auth.test.ts
```

`related-tests:` cannot be combined with `areas:` (both rewrite the
file list) or with a project-scoped step.

### How it works with agent hooks

When a coding agent edits a file, the `PostToolUse` hook fires
with the edited file paths in the payload. agent-hooks passes
those as the pipeline's file list. Steps with `files:` globs filter
to matching files, and the `run.files` variant is invoked with
`{files}` replaced by the actual paths. Steps without a `files:`
glob or with `invocation: project` run once regardless.

The `when-changed` gate also matches against these payload files,
so a `license-audit` step gated on `package.json` only fires when
the agent actually edited `package.json` — not on every edit.

## Template variables

| Variable | Modes | Value |
|---|---|---|
| `{files}` | `args`, `xargs` | Shell-quoted, space-joined. With `related-tests:`, the related test files |
| `{file}` | `per-file` | One file at a time |
| `{dir}` | `per-directory`, `per-marker-dir` | Current grouped directory target |
| `{files_newline}` | any | Newline-joined |
| `{glob}` | `glob` | Minimal glob pattern |
| `{cwd}` | any | Current working dir |
| `{repo-root}` | any | Repo root |
| `{repo_root}` | any | Repo root alias |
| `{git_root}` | any | Repo root alias kept for compatibility |
| `{env.NAME}` | any | Env var passthrough |
| `{shard}` | any | Current shard as `i/n` (`1/1` when not sharded). See [sharding](./sharding.md) |
| `{shard_index}` | any | Current shard index, 1-based |
| `{shard_total}` | any | Shard count |

## Symlinks

`git ls-files` reports symlinks as ordinary entries, so they flow
through the file resolver and end up in the step's file list
verbatim. agent-hooks does not filter them and does not follow them
on your behalf — whatever your tool does is what happens:

- **eslint, ruff, prettier**: usually follow the link and lint the
  target. If two symlinks point at the same file you get duplicate
  diagnostics.
- **shellcheck**: follows the link.
- **cargo, go**: resolve through the symlink and apply their own
  rules.

If a step needs different behavior, write the command explicitly:

```yaml
steps:
  lint:
    # `find -L` follows symlinks; `find -P` (default) does not.
    run: find -P {files} -type f -name '*.ts' | xargs eslint
```

We considered filtering symlinks at the resolver level and decided
against it: removing them would silently drop legitimate files for
users who curate symlink trees on purpose, and the per-tool semantics
are too varied to paper over.

## Empty-list behavior

| Mode | Empty list |
|---|---|
| `args`, `stdin`, `xargs`, `per-file`, `per-directory` | Run `fallback:` if defined; else, with no file selection, the object-form `project` variant; else skip (exit 0) |
| `per-marker-dir` | Skip (exit 0) if no marker roots are found |
| `glob` | Run with empty glob (tool decides) |
| `project` | Always runs |

## Informational failures

Use `on-failure: warn` when a step should report a non-zero tool exit
without failing the pipeline:

```yaml
steps:
  tflint:
    run: tflint --chdir={dir}
    files: "**/*.tf"
    invocation: per-directory
    dir-from: parent
    on-failure: warn
```

The step appears as `warned (exit N)` in output. Its command exit code
is still recorded, but the pipeline exits successfully unless another
step actually fails.

## Pipelines

A pipeline sequences or parallelizes steps.

```yaml
pipelines:
  ci:
    steps: [lint, typecheck, test, build]
  pre-commit:
    steps: [lint, typecheck, test]
    parallel: true
    exclude-tags: [slow]
```

### Parallelism

- `parallel: false` *(default)* — run in order, fail-fast
- `parallel: true` — run concurrently, fail-fast unless `continue-on-error: true`
- Use `--jobs N` to limit parallel steps in one pipeline. Use a
  [shared job pool](./configuration.md#shared-job-pools) to queue commands
  across CLI runs, Git hooks, agents, and worktrees on the same machine.
- Across machines: `--shard i/n` runs one share of the pipeline in each
  CI job. See [sharding](./sharding.md)

### Tag filtering

`exclude-tags:` drops steps with any matching tag. `include-tags:`
keeps only steps with any matching tag. `on-excluded: silent | warn`
controls whether excluded steps appear in output.

See [testing](./testing.md) for how this keeps e2e suites out of
fast feedback loops.
