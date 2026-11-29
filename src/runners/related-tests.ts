/**
 * Related tests by name — map changed files to the test files named
 * after them, so a runner with no "related" mode of its own (Bun,
 * node:test, pytest, go test) can still run a narrow set on agent edits
 * and git hooks.
 *
 * This is a naming convention, not an import graph. A change to a module
 * selects only the tests named after that module, never the tests that
 * import it. That keeps hooks fast when a widely imported file changes,
 * at the cost of missing indirect breakage, which CI's full run catches.
 *
 * Rules are data. A rule's `from` globs pick changed source files; its
 * `to` templates name candidate tests, and a candidate is kept only when
 * the file exists. Template tokens, for a changed file `src/lib/foo.ts`
 * matched by `from: src/**\/*.ts`:
 *
 *   {dir}     src/lib       the file's directory ("." at the root)
 *   {subdir}  lib           the directory below the glob's static base
 *   {name}    foo.ts        the file name
 *   {stem}    foo           the name without its last extension
 *   {ext}     ts            the last extension, without the dot
 *
 * Any other `{a,b,c}` group is an alternation, so
 * `{dir}/{stem}.{test,spec}.{ts,tsx}` names four candidates. A `from`
 * glob starting with `!` excludes files.
 *
 * Results start with `./` so runners take them as paths, not filters.
 */

import { access } from "node:fs/promises";
import path from "node:path";
import picomatch from "picomatch";
import type { RelatedTestsConfig, Step } from "../config/schema.ts";

/** JS/TS extensions the built-in rules know about. */
const JS_EXTS = "ts,tsx,js,jsx,mjs,cjs";

/** Built-in globs for files that are tests themselves. */
export const DEFAULT_TEST_GLOBS: readonly string[] = [
  `**/*.{test,spec}.{${JS_EXTS}}`,
];

export interface RelatedTestRule {
  readonly from: readonly string[];
  readonly to: readonly string[];
}

/** Built-in rule: a JS/TS (or Vue) source maps to its sibling tests. */
export const DEFAULT_RULES: readonly RelatedTestRule[] = [
  {
    from: [`**/*.{${JS_EXTS},vue}`, "!**/*.d.{ts,mts,cts}"],
    to: [
      `{dir}/{stem}.{test,spec}.{${JS_EXTS}}`,
      `{dir}/__tests__/{stem}.{test,spec}.{${JS_EXTS}}`,
    ],
  },
];

interface AlwaysEntry {
  readonly when: readonly string[] | null;
  readonly add: readonly string[];
}

export interface ResolvedRelatedTestsConfig {
  readonly tests: readonly string[];
  readonly rules: readonly RelatedTestRule[];
  readonly always: readonly AlwaysEntry[];
}

export type FileExists = (absolutePath: string) => Promise<boolean>;

export interface RelatedTestsResult {
  /**
   * Existing test files, relative to the step's cwd, sorted, each
   * starting with `./`. The prefix makes every runner read them as
   * paths: `bun test` treats a bare argument as a name filter.
   */
  readonly files: readonly string[];
  /** Human-readable reason when `files` is empty. */
  readonly reason: string;
}

function toList(value: string | readonly string[] | undefined): string[] {
  if (value === undefined) return [];
  return typeof value === "string" ? [value] : [...value];
}

/** Merge a step's `related-tests:` value with the built-in defaults. */
export function resolveRelatedTestsConfig(
  value: Step["related-tests"],
): ResolvedRelatedTestsConfig {
  const config: RelatedTestsConfig = value === true || value === undefined ? {} : value;
  const useDefaults = config.defaults ?? true;
  return {
    tests: [...(useDefaults ? DEFAULT_TEST_GLOBS : []), ...toList(config.tests)],
    rules: [
      ...(useDefaults ? DEFAULT_RULES : []),
      ...(config.map ?? []).map((rule) => ({
        from: toList(rule.from),
        to: toList(rule.to),
      })),
    ],
    always: (config.always ?? []).map((entry) =>
      typeof entry === "string"
        ? { when: null, add: [entry] }
        : { when: toList(entry.when), add: toList(entry.add) },
    ),
  };
}

/** A glob list where `!pattern` entries exclude. */
interface GlobSet {
  readonly match: (file: string) => boolean;
  readonly bases: readonly { readonly base: string; readonly test: (file: string) => boolean }[];
}

function compileGlobs(globs: readonly string[]): GlobSet {
  const include = globs.filter((glob) => !glob.startsWith("!"));
  const exclude = globs
    .filter((glob) => glob.startsWith("!"))
    .map((glob) => picomatch(glob.slice(1), { dot: true }));
  const bases = include.map((glob) => ({
    base: picomatch.scan(glob).base,
    test: picomatch(glob, { dot: true }),
  }));
  return {
    bases,
    match: (file) =>
      bases.some((entry) => entry.test(file)) &&
      !exclude.some((test) => test(file)),
  };
}

/**
 * Expand `{a,b}` alternations (not nested). Groups without a comma are
 * left as they are, so unknown tokens stay visible in the output.
 */
export function expandAlternations(pattern: string): string[] {
  const match = /\{([^{}]*,[^{}]*)\}/.exec(pattern);
  if (!match) return [pattern];
  const before = pattern.slice(0, match.index);
  const after = pattern.slice(match.index + match[0].length);
  return (match[1] ?? "")
    .split(",")
    .flatMap((option) => expandAlternations(`${before}${option}${after}`));
}

function subdirBelow(dir: string, base: string): string {
  if (base === "" || base === ".") return dir;
  if (dir === base) return ".";
  return dir.startsWith(`${base}/`) ? dir.slice(base.length + 1) : dir;
}

/** Fill a `to` template for one file and expand it to candidate paths. */
export function candidatesFor(
  file: string,
  template: string,
  base: string,
): string[] {
  const dir = path.posix.dirname(file);
  const name = path.posix.basename(file);
  const ext = path.posix.extname(name);
  const tokens: Record<string, string> = {
    dir,
    subdir: subdirBelow(dir, base),
    name,
    stem: ext ? name.slice(0, -ext.length) : name,
    ext: ext.slice(1),
  };
  const filled = template.replace(
    /\{(dir|subdir|name|stem|ext)\}/g,
    (_match, key: string) => tokens[key] ?? "",
  );
  return expandAlternations(filled).map((candidate) =>
    path.posix.normalize(candidate),
  );
}

export const defaultFileExists: FileExists = async (absolutePath) => {
  try {
    await access(absolutePath);
    return true;
  } catch {
    return false;
  }
};

/**
 * Map `files` (relative to `cwd`) to the related test files that exist
 * under `cwd`. Changed tests pass through; sources map through the
 * rules; `always` entries are added only when something else was
 * selected or their `when` globs matched.
 */
export async function resolveRelatedTests(
  config: ResolvedRelatedTestsConfig,
  files: readonly string[],
  cwd: string,
  exists: FileExists = defaultFileExists,
): Promise<RelatedTestsResult> {
  const tests = compileGlobs(config.tests);
  const rules = config.rules.map((rule) => ({
    globs: compileGlobs(rule.from),
    to: rule.to,
  }));

  const candidates = new Set<string>();
  for (const file of files) {
    if (tests.match(file)) {
      candidates.add(file);
      continue;
    }
    for (const rule of rules) {
      if (!rule.globs.match(file)) continue;
      const base =
        rule.globs.bases.find((entry) => entry.test(file))?.base ?? "";
      for (const template of rule.to) {
        for (const candidate of candidatesFor(file, template, base)) {
          candidates.add(candidate);
        }
      }
    }
  }

  const found = await existing(candidates, cwd, exists);
  // An unkeyed `always` entry rides along with a run; it never starts one.
  // A keyed entry whose `when` matched does.
  const wanted = new Set<string>();
  for (const entry of config.always) {
    const applies =
      entry.when === null
        ? found.length > 0
        : files.some(compileGlobs(entry.when).match);
    if (!applies) continue;
    for (const add of entry.add) wanted.add(path.posix.normalize(add));
  }
  const all = sortUnique([...found, ...(await existing(wanted, cwd, exists))]);
  return {
    files: all.map((file) => `./${file}`),
    reason:
      all.length > 0
        ? ""
        : `no related tests for ${String(files.length)} changed file${files.length === 1 ? "" : "s"}`,
  };
}

async function existing(
  candidates: ReadonlySet<string>,
  cwd: string,
  exists: FileExists,
): Promise<string[]> {
  const kept = await Promise.all(
    [...candidates].map(async (candidate) =>
      !candidate.startsWith("../") && (await exists(path.join(cwd, candidate)))
        ? candidate
        : null,
    ),
  );
  return sortUnique(kept.filter((entry): entry is string => entry !== null));
}

function sortUnique(files: readonly string[]): string[] {
  return [...new Set(files)].sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
}
