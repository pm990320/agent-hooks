/**
 * `agent-hooks related [--step <name>] <files...>` — print the test files
 * a step's `related-tests:` rules select for the given files, one per
 * line. Same resolution the step runner uses, for scripts and debugging.
 *
 * Paths are printed relative to the config's root (the directory the
 * step runs in; a workspace root in a monorepo). Input paths are
 * relative to the current directory.
 */

import path from "node:path";
import type { Command } from "commander";
import { ExitError } from "../cli.ts";
import { ConfigError, ConfigNotFoundError } from "../config/errors.ts";
import {
  configRootDir,
  loadConfig,
  type LoadedConfig,
} from "../config/load.ts";
import type { Step } from "../config/schema.ts";
import { filterByGlob } from "../runners/files.ts";
import {
  resolveRelatedTests,
  resolveRelatedTestsConfig,
} from "../runners/related-tests.ts";

export interface RelatedCommandDeps {
  readonly cwd: string;
  readonly write: (text: string) => void;
  readonly writeErr: (text: string) => void;
  readonly load: (cwd: string) => Promise<LoadedConfig>;
}

export interface RelatedArgs {
  readonly files: readonly string[];
  readonly step?: string;
}

type PickedStep =
  | { readonly step: Step | null }
  | { readonly error: string };

function pickStep(loaded: LoadedConfig, name: string | undefined): PickedStep {
  const steps = Object.entries(loaded.config.steps);
  if (name !== undefined) {
    const step = loaded.config.steps[name];
    if (!step) return { error: `unknown step "${name}"` };
    if (step["related-tests"] === undefined) {
      return { error: `step "${name}" has no related-tests: block` };
    }
    return { step };
  }
  const using = steps.filter(([, step]) => step["related-tests"] !== undefined);
  if (using.length > 1) {
    return {
      error: `several steps use related-tests (${using.map(([stepName]) => stepName).join(", ")}); pass --step <name>`,
    };
  }
  return { step: using[0]?.[1] ?? null };
}

export async function runRelatedCommand(
  args: RelatedArgs,
  deps: RelatedCommandDeps,
): Promise<number> {
  let loaded: LoadedConfig;
  try {
    loaded = await deps.load(deps.cwd);
  } catch (err) {
    if (err instanceof ConfigNotFoundError || err instanceof ConfigError) {
      deps.writeErr(`✗ ${err.message}\n`);
      return 2;
    }
    throw err;
  }
  const picked = pickStep(loaded, args.step);
  if ("error" in picked) {
    deps.writeErr(`✗ ${picked.error}\n`);
    return 2;
  }

  const root = configRootDir(loaded.sourcePath);
  const files: string[] = [];
  for (const file of args.files) {
    const rel = path.relative(root, path.resolve(deps.cwd, file));
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      deps.writeErr(`  ⚠ ignoring ${file}: outside ${root}\n`);
      continue;
    }
    files.push(rel.split(path.sep).join("/"));
  }

  // With --step, mirror the step: its `files:` glob filters first.
  const step = picked.step;
  const scoped = step ? filterByGlob(files, step.files) : files;
  const related = await resolveRelatedTests(
    resolveRelatedTestsConfig(step?.["related-tests"]),
    scoped,
    root,
  );
  for (const test of related.files) deps.write(`${test}\n`);
  return 0;
}

export function registerRelatedCommand(
  program: Command,
  overrides: Partial<RelatedCommandDeps> = {},
): Command {
  return program
    .command("related")
    .description(
      "Print the test files a step's related-tests rules select for the given files",
    )
    .argument("<files...>", "Changed files, relative to the current directory")
    .option("--step <name>", "Use this step's related-tests rules and files glob")
    .action(async (files: string[], opts: { step?: string }) => {
      const deps: RelatedCommandDeps = {
        cwd: overrides.cwd ?? process.cwd(),
        write: overrides.write ?? ((text) => process.stdout.write(text)),
        writeErr: overrides.writeErr ?? ((text) => process.stderr.write(text)),
        load: overrides.load ?? ((cwd) => loadConfig({ cwd })),
      };
      const code = await runRelatedCommand(
        { files, ...(opts.step !== undefined ? { step: opts.step } : {}) },
        deps,
      );
      if (code !== 0) throw new ExitError(code);
    });
}
