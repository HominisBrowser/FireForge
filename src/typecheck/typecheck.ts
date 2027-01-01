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
import { dirname, join, relative, resolve } from 'node:path';

import type { FireForgeConfig } from '../config/schema/index.js';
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
import {
  type CompilerDiagnostic,
  compilerFailure,
  type ServedDirectory,
  withCompiler,
} from '../lint/compiler.js';
import type { Draft, EngineReader, Finding } from '../lint/rule.js';
import { checkOwnedTypes } from '../lint/run.js';
import {
  composeShim,
  type JudgedDiagnostic,
  judgeDiagnostic,
  type Shim,
} from '../lint/typescript.js';
import type { ChangeSet } from '../project/changes.js';
import { projectPaths } from '../project/project.js';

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

/** What the projects read. */
type ProjectsRequest = Pick<TypecheckRequest, 'config' | 'projectRoot' | 'engineDir' | 'engine'>;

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
 * A file as reports name it: project-relative, `engine/…` for a file in
 * the engine, or absolute outside both.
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

/** Where the layout has a project file or directory, however its path is written. */
function inLayout(
  { projectRoot }: Pick<TypecheckRequest, 'projectRoot'>,
  layout: string,
  path: string
): string {
  const file = resolve(projectRoot, path);
  return isInside(projectRoot, file) ? join(layout, relative(projectRoot, file)) : file;
}

/**
 * The project shim a project uses: its `projectOverrides` entry (a path, or
 * null for none) when it has one, else `extraShim`.
 */
function projectShim(
  request: ProjectsRequest,
  layout: string,
  configFile: string
): string | undefined {
  const settings = request.config.typecheck;
  const overrides = settings?.projectOverrides ?? {};
  const key = Object.keys(overrides).find((path) => inLayout(request, layout, path) === configFile);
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

/** The engine for the compiler when it is not on disk. */
function servedEngine({ engine, engineDir }: ProjectsRequest): ServedDirectory | undefined {
  const { list } = engine;
  return list && { root: engineDir, read: (path) => engine.read(path), list };
}

/**
 * Checks one project with its own compiler. A project without its file or its
 * shim is a result of its own, with that as its issue.
 *
 * @param request - What the run reads
 * @param layout - From {@link projectLayout}
 * @param project - The project as configured
 * @param tests - Report on these files of the project only, named as in reports
 */
async function checkProject(
  request: ProjectsRequest,
  layout: string,
  project: string,
  tests?: ReadonlySet<string>
): Promise<ProjectResult> {
  const settings = request.config.typecheck;
  const configFile = inLayout(request, layout, project);
  const served = servedEngine(request);
  const found =
    served !== undefined && isInside(served.root, configFile)
      ? (await served.read(toPosixPath(relative(served.root, configFile)))) !== undefined
      : await exists(configFile);
  if (!found) {
    const issue = fileIssue(project, `The project file ${project} does not exist.`);
    return { project, filesChecked: 0, issues: [issue] };
  }
  let shim: Shim;
  try {
    shim = await composeShim(request.projectRoot, projectShim(request, layout, configFile), {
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

  return withCompiler({ files: new Map([[shimPath, shim.source]]), served }, async (compiler) => {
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
    // The compiler refuses `checkJs` without `allowJs`, which a project of TypeScript files turns off.
    const { allowJs = true, checkJs = allowJs } = options;
    const program = {
      roots: [...files, shimPath],
      options: { ...options, noEmit: true, allowJs, checkJs },
      // A project also holds the files its own ones reference.
      ...(tests === undefined
        ? {}
        : { report: (file: string) => tests.has(displayPath(request, layout, file)) }),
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

/**
 * What the configured projects say about owned test files, for `lint`: the
 * errors {@link runTypecheck} finds there, and whatever kept a project from
 * being judged, which names no file.
 *
 * @param request - `engineDir` is not read when the engine reader lists directories
 * @param tests - Engine paths of the test files
 */
export async function checkTestTypes(
  request: ProjectsRequest,
  tests: readonly string[]
): Promise<Draft[]> {
  const named = new Map(tests.map((path) => [`engine/${path}`, path]));
  const layout = await projectLayout(request);
  const found = new Map<string, Draft>();
  for (const project of request.config.typecheck?.projects ?? []) {
    const { issues } = await checkProject(request, layout, project, new Set(named.keys()));
    for (const { path: file, line, code, severity, message } of issues) {
      if (severity !== 'error') continue;
      const path = named.get(file);
      const draft = {
        ...(path === undefined ? {} : { path, line }),
        message: `${path === undefined ? `${project}: ` : ''}${code > 0 ? `TS${code}: ` : ''}${message}`,
      };
      found.set(JSON.stringify(draft), draft);
    }
  }
  return [...found.values()];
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
 * Human lines: `[<project>] <path>:<line>:<column> TS<code> <severity> <message>`,
 * without the code for FireForge's own findings, then the strict pass, then a summary.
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
