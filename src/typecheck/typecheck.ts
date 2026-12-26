// SPDX-License-Identifier: EUPL-1.2
/**
 * `fireforge typecheck`: the configured jsconfig projects, each checked
 * whole with its own compiler options and the Firefox-globals shim, plus
 * the strict typing of the owned files that `lint` runs. One command, one
 * result: a run is green only when both are.
 *
 * A project path is project-relative; one under `engine/` names the file in
 * the workspace's engine, so the same configuration serves a project whose
 * engine is its own `engine/` and one whose engine is a leased workspace.
 */
import { dirname, isAbsolute, join, relative } from 'node:path';

import type { FireForgeConfig } from '../config/schema/index.js';
import type { TypecheckConfig } from '../config/schema/sections.js';
import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import {
  ensureDir,
  exists,
  isInside,
  listDir,
  readLink,
  remove,
  toPosixPath,
  writeLink,
} from '../kernel/fs.js';
import { hash } from '../kernel/hash.js';
import type { JsonObject } from '../kernel/json.js';
import { type CompilerDiagnostic, compilerFailure, withCompiler } from '../lint/compiler.js';
import type { EngineReader, Finding } from '../lint/rule.js';
import { checkOwnedTypes } from '../lint/run.js';
import {
  composeShim,
  type JudgedDiagnostic,
  judgeDiagnostic,
  type Shim,
} from '../lint/typescript.js';
import type { ChangeSet } from '../project/changes.js';
import { configuredPath, projectPaths } from '../project/project.js';

/** What a typecheck run reads. */
export interface TypecheckRequest {
  readonly config: FireForgeConfig;
  readonly projectRoot: string;
  /** The workspace's engine directory, which `engine/` project paths name. */
  readonly engineDir: string;
  /** The owned changes, for the strict pass. */
  readonly changes: ChangeSet;
  readonly engine: EngineReader;
  /** Directory of the strict pass's result cache. The projects are checked every time. */
  readonly cacheDir?: string;
  /** Projects to check instead of `typecheck.projects`, with the block's other settings. */
  readonly projects?: readonly string[];
  /** Owned-file checkJs findings already computed by a prior lint step in the same run. */
  readonly ownedFindings?: readonly Finding[];
}

/** One diagnostic of a project. */
export interface TypecheckIssue {
  /** Project-relative, `engine/…` for a file in the engine, or absolute outside both. */
  readonly path: string;
  readonly line: number;
  readonly column: number;
  /** The TypeScript code, 0 for FireForge's own findings about the project. */
  readonly code: number;
  readonly severity: 'error' | 'warning';
  readonly message: string;
}

/** One project's result. */
export interface ProjectResult {
  /** The project as configured. */
  readonly project: string;
  readonly filesChecked: number;
  readonly issues: readonly TypecheckIssue[];
}

/** The result of a run. */
export interface TypecheckReport {
  readonly projects: readonly ProjectResult[];
  /** Findings of the strict pass over the owned files. */
  readonly owned: readonly Finding[];
}

/**
 * The directory a run's projects are read in: the project's files with the
 * engine at `engine/`. Project files name engine files, and engine files
 * name project files, by relative paths that assume this layout (the paths
 * Furnace writes into a jsconfig among them).
 *
 * A patch-mode project is that layout. For a workspace elsewhere, it is a
 * directory of links under the project's state directory: `engine` to the
 * workspace's engine, and one link per entry of the project directory.
 *
 * @param request - The project directory and the engine
 */
async function projectLayout(
  request: Pick<TypecheckRequest, 'projectRoot' | 'engineDir'>
): Promise<string> {
  const { projectRoot, engineDir } = request;
  if (join(projectRoot, 'engine') === join(engineDir)) return projectRoot;
  const { stateDir } = projectPaths(projectRoot);
  const view = join(stateDir, 'view', hash(engineDir).slice(0, 16));
  const wanted = new Map<string, string>([['engine', engineDir]]);
  for (const entry of await listDir(projectRoot)) {
    if (entry.name === 'engine' || join(projectRoot, entry.name) === stateDir) continue;
    wanted.set(entry.name, join(projectRoot, entry.name));
  }
  await ensureDir(view);
  for (const entry of await listDir(view)) {
    if (!wanted.has(entry.name)) await remove(join(view, entry.name));
  }
  for (const [name, target] of wanted) {
    const link = join(view, name);
    const current = await readLink(link).catch(() => undefined);
    if (current !== target) await writeLink(link, target);
  }
  return view;
}

/**
 * The absolute path of a configured project path inside a layout:
 * `engine/…` names the engine, anything else a project file.
 *
 * @param layout - From {@link projectLayout}
 * @param path - A path as configured or typed
 */
function resolveProjectPath(layout: string, path: string): string {
  if (isAbsolute(path)) return path;
  const named = configuredPath(path);
  return named.tree === 'engine' ? join(layout, 'engine', named.path) : join(layout, named.path);
}

/**
 * A file as reports name it: project-relative, `engine/…` for a file in
 * the engine, or absolute outside both.
 *
 * @param request - The project directory and the engine
 * @param layout - From {@link projectLayout}
 * @param file - An absolute path
 */
function displayPath(
  request: Pick<TypecheckRequest, 'projectRoot' | 'engineDir'>,
  layout: string,
  file: string
): string {
  if (isInside(layout, file)) return toPosixPath(relative(layout, file));
  if (isInside(request.engineDir, file)) {
    return `engine/${toPosixPath(relative(request.engineDir, file))}`;
  }
  if (isInside(request.projectRoot, file)) return toPosixPath(relative(request.projectRoot, file));
  return file;
}

/**
 * The project shim a project uses: its `projectOverrides` entry (a path, or
 * null for none) when it has one, else `extraShim`.
 *
 * @param settings - The `typecheck` block
 * @param project - The project as configured or given
 */
function projectShim(
  settings: Omit<TypecheckConfig, 'projects'> | undefined,
  project: string
): string | undefined {
  const overrides = settings?.projectOverrides ?? {};
  const key = Object.keys(overrides).find(
    (candidate) => candidate.replace(/^\.\//, '') === project.replace(/^\.\//, '')
  );
  if (key !== undefined) return overrides[key] ?? undefined;
  return settings?.extraShim;
}

function fileIssue(
  path: string,
  message: string,
  severity: 'error' | 'warning' = 'error'
): TypecheckIssue {
  return { path, line: 1, column: 1, code: 0, severity, message };
}

/**
 * Checks one project with its own compiler. A project without its file or its
 * shim is a result of its own, with that as its issue.
 *
 * @param request - The run
 * @param layout - From {@link projectLayout}
 * @param project - The project as configured
 */
async function checkProject(
  request: TypecheckRequest,
  layout: string,
  project: string
): Promise<ProjectResult> {
  const settings = request.config.typecheck;
  const configFile = resolveProjectPath(layout, project);
  if (!(await exists(configFile))) {
    const issue = fileIssue(project, `The project file ${project} does not exist.`);
    return { project, filesChecked: 0, issues: [issue] };
  }
  let shim: Shim;
  try {
    shim = await composeShim(request.projectRoot, projectShim(settings, project), {
      litTypes: settings?.litTypes ?? false,
    });
  } catch (error) {
    return { project, filesChecked: 0, issues: [fileIssue(project, toError(error).message)] };
  }
  const shimPath = toPosixPath(join(dirname(configFile), `.fireforge-${shim.fileName}`));

  const issueOf = (
    { file = configFile, line, column, code }: CompilerDiagnostic,
    { severity, message }: JudgedDiagnostic
  ): TypecheckIssue => ({
    path: displayPath(request, layout, file),
    line,
    column,
    code,
    severity,
    message,
  });
  const issuesOf = async (
    diagnostics: readonly CompilerDiagnostic[]
  ): Promise<TypecheckIssue[]> => {
    const issues: TypecheckIssue[] = [];
    for (const diagnostic of diagnostics) {
      if (diagnostic.file === shimPath) continue;
      const judged = await judgeDiagnostic(diagnostic, {
        undefinedIdentifiers: settings?.undefinedIdentifiers ?? 'warning',
        missingModules: { path: 'error', bare: 'warning' },
      });
      if (judged !== undefined) issues.push(issueOf(diagnostic, judged));
    }
    return issues;
  };

  return withCompiler({ files: new Map([[shimPath, shim.source]]) }, async (compiler) => {
    const { options, files, diagnostics } = await compiler.readProject(configFile);
    if (options === undefined) {
      const issues = diagnostics.map((diagnostic) => issueOf(diagnostic, diagnostic));
      return { project, filesChecked: 0, issues };
    }
    const issues = await issuesOf(diagnostics);
    // The effective options: those of the file and of every configuration it extends.
    if (options['checkJs'] === false) {
      const message =
        'The project sets "checkJs": false, in its own options or through "extends", so it was skipped.';
      issues.push(fileIssue(project, message, 'warning'));
      return { project, filesChecked: 0, issues };
    }
    const { allowJs = true, checkJs = true } = options;
    const program = {
      roots: [...files, shimPath],
      options: { ...options, noEmit: true, allowJs, checkJs },
    };
    const [checked] = await compiler.check([program], (_, said) => issuesOf(said));
    issues.push(...(checked?.findings ?? []));
    if (checked?.failure !== undefined) {
      const { file } = checked.failure;
      const where = file === undefined ? project : displayPath(request, layout, file);
      issues.push(fileIssue(where, compilerFailure(checked.failure, `project ${project}`)));
    }
    return { project, filesChecked: files.length, issues };
  });
}

/**
 * Runs the configured projects and the strict pass over the owned files.
 *
 * @param request - See {@link TypecheckRequest}
 * @throws FireForgeError `typecheck-unconfigured` when there is nothing to
 *   check, `typescript-missing` when the compiler is not installed
 */
export async function runTypecheck(request: TypecheckRequest): Promise<TypecheckReport> {
  const projects = request.projects ?? request.config.typecheck?.projects ?? [];
  if (projects.length === 0 && !request.config.patchLint.checkJs) {
    throw new FireForgeError('typecheck-unconfigured', 'There is nothing to type-check.', {
      exitCode: ExitCode.CONFIG_ERROR,
      hint: 'Configure "typecheck.projects" or "patchLint.checkJs" in fireforge.json, or pass --project.',
    });
  }
  const results: ProjectResult[] = [];
  if (projects.length > 0) {
    const layout = await projectLayout(request);
    for (const project of projects) results.push(await checkProject(request, layout, project));
  }
  const owned =
    request.ownedFindings !== undefined
      ? [...request.ownedFindings]
      : await checkOwnedTypes(request.changes, request.engine, request.config, {
          projectRoot: request.projectRoot,
          ...(request.cacheDir === undefined ? {} : { cacheDir: request.cacheDir }),
        });
  return { projects: results, owned };
}

/** Counts and the judgement of a report: any error fails, warnings do not. */
export function typecheckVerdict(report: TypecheckReport): {
  pass: boolean;
  errors: number;
  warnings: number;
} {
  const severities = [
    ...report.projects.flatMap((result) => result.issues.map((issue) => issue.severity)),
    ...report.owned.map((finding) => finding.severity),
  ];
  const errors = severities.filter((severity) => severity === 'error').length;
  return {
    pass: errors === 0,
    errors,
    warnings: severities.filter((severity) => severity === 'warning').length,
  };
}

/**
 * Human lines: `[<project>] <path>:<line>:<column> TS<code> <message>`, as
 * `tsc --pretty false` writes them, then the strict pass, then a summary.
 *
 * @param report - The report
 */
export function renderTypecheckReport(report: TypecheckReport): string[] {
  const lines: string[] = [];
  for (const result of report.projects) {
    for (const issue of result.issues) {
      const code = issue.code > 0 ? ` TS${issue.code}` : '';
      lines.push(
        `[${result.project}] ${issue.path}:${issue.line}:${issue.column}${code} ${issue.severity} ${issue.message}`
      );
    }
  }
  for (const finding of report.owned) {
    lines.push(
      `[owned files] engine/${finding.path ?? ''}:${finding.line ?? 1} ${finding.severity} ${finding.message}`
    );
  }
  const verdict = typecheckVerdict(report);
  if (lines.length > 0) lines.push('');
  lines.push(
    `Typecheck: ${verdict.errors} error(s), ${verdict.warnings} warning(s) across ${report.projects.length} project(s) and the owned files`
  );
  return lines;
}

/**
 * The `--json` document of a run.
 *
 * @param report - The report
 */
export function typecheckReportJson(report: TypecheckReport): JsonObject {
  const verdict = typecheckVerdict(report);
  return {
    pass: verdict.pass,
    errors: verdict.errors,
    warnings: verdict.warnings,
    projects: report.projects.map((result) => ({
      project: result.project,
      filesChecked: result.filesChecked,
      issues: result.issues.map((issue) => ({ ...issue })),
    })),
    owned: report.owned.map((finding) => ({
      path: finding.path ?? null,
      line: finding.line ?? null,
      severity: finding.severity,
      message: finding.message,
      group: finding.group ?? null,
    })),
  };
}
