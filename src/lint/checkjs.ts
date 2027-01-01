// SPDX-License-Identifier: EUPL-1.2
/**
 * Strict typing of owned JavaScript (`patchLint.checkJs`).
 *
 * Programs are built in memory over the owned files' final content; the
 * engine is never read except for the targets of a reviewed `paths`
 * mapping. One program checks every created module (`.sys.mjs`); with
 * `checkJsTestFiles` each created test script is checked with the created
 * helpers it loads, since mochitest scripts share top-level scope only with
 * those: its directory's `head*.js`, the heads its directory's test
 * manifests install from elsewhere, and what any of them names in an
 * `import-globals-from` comment. Every program resolves `resource:` and
 * `chrome:` imports to the created module whose basename the specifier ends
 * with (`.mjs` also finding `.sys.mjs`), when exactly one matches and no
 * reviewed `paths` mapping names the specifier; any other
 * URL import falls to the shim's wildcard modules and types as `any`. The
 * compiler itself follows `/// <reference path>` directives, to the created
 * files they name.
 *
 * Tests with the same helpers first share a program, which clears nearly all
 * of them at once (see `sharedScope.ts`). A test it says anything about, and
 * one that cannot sit in it, gets a program of its own, and only programs of
 * one's own are reported from.
 *
 * The result of the whole pass is cached under everything it read (see
 * `cache.ts`): an unchanged tree costs no compiler, any change runs it all.
 */
import { posix } from 'node:path';

import type { PatchLintConfig } from '../config/schema/lint.js';
import { hash } from '../kernel/hash.js';
import { type Infer, s } from '../kernel/schema.js';
import { giveTurn } from '../kernel/turns.js';
import { manifestKind, resolveManifestPath } from '../mozbuild/paths.js';
import { installedPaths } from '../mozbuild/testManifest.js';
import { textContent } from '../project/changes.js';
import { cacheKey, cacheWarner, pruneCache, readCached, writeCached } from './cache.js';
import {
  type Compiler,
  type CompilerDiagnostic,
  compilerFailure,
  type CompilerOptions,
  compilerVersion,
  libraryNames,
  type ProgramRequest,
  type ProgramResult,
  withCompiler,
} from './compiler.js';
import type { OwnedFiles } from './input.js';
import { basename, directoryOf, type Draft, type EngineReader, isTestFile } from './rule.js';
import { sharedText, words } from './sharedScope.js';
import { composeShim, judgeDiagnostic, namedReferences, type Shim } from './typescript.js';

/** Where owned files live inside a program: a root no real file can sit under. */
const ROOT = '/fireforge-engine/';

/** Where the tests of a shared program live, as modules. */
const SHARED_ROOT = '/fireforge-shared/';

/** The engine path of a program's file under either root. */
const enginePath = (file: string): string => file.slice(file.indexOf('/', 1) + 1);

/** What {@link checkOwnedJs} reads. */
export interface CheckJsInput {
  readonly owned: OwnedFiles;
  readonly engine: EngineReader;
  readonly lint: PatchLintConfig;
  readonly projectRoot: string;
  readonly cacheDir: string | undefined;
  /** The run covers every owned file, so the cache drops what is out of use. */
  readonly complete: boolean;
  readonly selected: (path: string) => boolean;
}

/** One program: the files it reports on, the helpers it holds beside them, and its shim. */
interface Unit {
  readonly report: readonly string[];
  readonly helpers: readonly string[];
  readonly shim: Shim;
}

/** Whether a path is a test script the test pass checks. */
function isTestScript(path: string): boolean {
  return path.endsWith('.js') && isTestFile(path);
}

/** Whether a path is a test directory's `head.js` / `head_*.js` helper. */
function isHeadScript(path: string): boolean {
  return /^head(?:_.*)?\.js$/.test(basename(path));
}

/**
 * The created module a URL specifier resolves to: the one whose basename is
 * the specifier's last segment (`.mjs` also matching `.sys.mjs`). Relative,
 * ambiguous and unknown specifiers resolve to nothing.
 *
 * @param modules - The resolvable modules
 */
export function moduleMatcher(
  modules: Iterable<string>
): (specifier: string) => string | undefined {
  const byName = new Map<string, string[]>();
  for (const path of modules)
    byName.set(basename(path), [...(byName.get(basename(path)) ?? []), path]);
  return (specifier) => {
    if (specifier.startsWith('.')) return undefined;
    const name = basename(specifier.split(/[?#]/)[0] ?? specifier);
    if (name === '') return undefined;
    const candidates = [...(byName.get(name) ?? [])];
    if (name.endsWith('.mjs') && !name.endsWith('.sys.mjs')) {
      candidates.push(...(byName.get(name.replace(/\.mjs$/, '.sys.mjs')) ?? []));
    }
    return candidates.length === 1 ? candidates[0] : undefined;
  };
}

/**
 * The engine paths a reviewed `paths` mapping offers for a specifier, in
 * the order tried: patterns as declared, each pattern's targets in order. A
 * pattern's one `*` captures text that replaces the target's one `*`.
 *
 * @param paths - `checkJsCompilerOptions.paths`
 * @param specifier - The import specifier
 */
export function pathsCandidates(
  paths: Readonly<Record<string, readonly string[]>>,
  specifier: string
): string[] {
  const candidates: string[] = [];
  for (const [pattern, targets] of Object.entries(paths)) {
    const star = pattern.indexOf('*');
    let captured = '';
    if (star === -1) {
      if (specifier !== pattern) continue;
    } else {
      const [prefix, suffix] = [pattern.slice(0, star), pattern.slice(star + 1)];
      if (specifier.length < prefix.length + suffix.length) continue;
      if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
      captured = specifier.slice(prefix.length, specifier.length - suffix.length);
    }
    for (const target of targets) {
      const at = target.indexOf('*');
      const path = at === -1 ? target : target.slice(0, at) + captured + target.slice(at + 1);
      candidates.push(posix.normalize(path).replace(/^\.\//, ''));
    }
  }
  return candidates;
}

/**
 * Every quoted string of a source, wherever a quote may open one: a superset
 * of its module specifiers in statements, calls, types and comments.
 */
function quotedStrings(source: string): string[] {
  const quoted = source.matchAll(/(["'`])(?=((?:(?!\1)[^\\\n]|\\.)+)\1)/g);
  return [...quoted].map((match) => match[2] ?? '');
}

const LIBRARY_REFERENCE = /\/\/\/\s*<reference\s[^>\n]*?\blib\s*=/i;
/** What the compiler puts behind the path of a reference that has no extension. */
const REFERENCE_EXTENSIONS = ['', '.ts', '.tsx', '.d.ts', '.js', '.jsx'];

/** The engine paths that the `/// <reference path>` directives of a file can lead to. */
function referencePaths(path: string, source: string): string[] {
  return namedReferences(source).flatMap((named) => {
    const target = posix.join(directoryOf(path), named.replaceAll('\\', '/'));
    return REFERENCE_EXTENSIONS.map((extension) => target + extension);
  });
}

/** The files the programs can reach, and where a reviewed `paths` mapping leads. */
interface ProgramFiles {
  /** Text by engine path. */
  readonly files: ReadonlyMap<string, string>;
  /** Engine path by module specifier; undefined where a pattern fits and none of its targets exists. */
  readonly mapped: ReadonlyMap<string, string | undefined>;
}

/**
 * Collects the units' files, the created modules, and what any of them or a
 * shim reaches: the created files behind references, and `paths` targets.
 */
async function programFiles(
  input: CheckJsInput,
  created: { sources: ReadonlyMap<string, string>; modules: readonly string[] },
  units: readonly Unit[]
): Promise<ProgramFiles> {
  const files = new Map<string, string>();
  const queue = [...new Set(units.map((unit) => unit.shim.source))];
  const add = (path: string, text: string): void => {
    if (files.has(path)) return;
    files.set(path, text);
    queue.push(text);
    for (const target of referencePaths(path, text)) {
      const named = created.sources.get(target);
      if (named !== undefined) add(target, named);
    }
  };
  for (const path of [
    ...created.modules,
    ...units.flatMap((unit) => [...unit.report, ...unit.helpers]),
  ])
    add(path, created.sources.get(path) ?? '');
  const mapped = new Map<string, string | undefined>();
  const { checkJsStrict, checkJsCompilerOptions } = input.lint;
  const paths = checkJsStrict ? checkJsCompilerOptions?.paths : undefined;
  if (paths === undefined) return { files, mapped };
  for (let source = queue.pop(); source !== undefined; source = queue.pop()) {
    for (const specifier of quotedStrings(source)) {
      if (mapped.has(specifier)) continue;
      for (const candidate of pathsCandidates(paths, specifier)) {
        mapped.set(specifier, undefined);
        let text = files.get(candidate) ?? input.owned.get(candidate)?.text;
        if (text === undefined && !input.owned.deletes(candidate)) {
          const bytes = await input.engine.read(candidate);
          text = bytes === undefined ? undefined : textContent(bytes);
        }
        if (text === undefined) continue;
        mapped.set(specifier, candidate);
        add(candidate, text);
        break;
      }
    }
  }
  return { files, mapped };
}

/** The options of every program. */
async function compilerOptions(lint: PatchLintConfig): Promise<CompilerOptions> {
  const { ModuleKind, ModuleResolutionKind, ScriptTarget } =
    await import('@typescript/native/async');
  const strict = lint.checkJsStrict;
  return {
    allowJs: true,
    checkJs: true,
    noEmit: true,
    target: ScriptTarget.ESNext,
    module: ModuleKind.ESNext,
    moduleResolution: ModuleResolutionKind.Bundler,
    skipLibCheck: true,
    types: [],
    strict,
    noImplicitAny: strict,
    ...(strict ? lint.checkJsCompilerOptions : {}),
  };
}

/** Implicit-`any` codes, which an unresolved URL import explains. */
const IMPLICIT_ANY = new Set([7005, 7006, 7008, 7010, 7011, 7019, 7031, 7034]);
const WILDCARD_MEMBER = /^Namespace '"([^"]*)"' has no exported member /;

const findingsSchema = s.array(
  s.object({
    path: s.string(),
    line: s.int({ min: 1 }),
    severity: s.enum(['error', 'warning']),
    message: s.string(),
  })
);

/** A finding of a program, as the cache stores it. */
type CheckFinding = Infer<typeof findingsSchema>[number];

const REFERENCE_NOT_FOUND = 6053;

/** Codes that say a name is declared twice. */
const REDECLARED = new Set([2300, 2451]);

/**
 * Whether a diagnostic only says that a file binds a name the shim declares.
 * A test may do so (an xpcshell test imports `TestUtils`, which its scope
 * lacks), and its own binding, which the program reads first, types the name.
 */
function rebindsShim({ code, related }: CompilerDiagnostic, shimPath: string): boolean {
  return REDECLARED.has(code) && related.length > 0 && related.every((file) => file === shimPath);
}

/** Turns one diagnostic of a program into its finding, or nothing when it does not count. */
async function findingOf(
  diagnostic: CompilerDiagnostic,
  shimPath: string,
  undefinedIdentifiers: PatchLintConfig['undefinedIdentifiers']
): Promise<CheckFinding | undefined> {
  const { code, file, line } = diagnostic;
  // Like an import below: a reference to a file of Firefox leads nowhere here either.
  if (code === REFERENCE_NOT_FOUND) return undefined;
  const judged = await judgeDiagnostic(diagnostic, {
    undefinedIdentifiers,
    // The program resolves no file path and no package itself (it holds owned files only,
    // never node_modules or the rest of the engine), so an unresolved one says nothing here:
    // `relative-import` flags relative imports, and `typecheck` projects resolve the rest.
    missingModules: { path: 'off', bare: 'off' },
  });
  if (judged === undefined || file === undefined || rebindsShim(diagnostic, shimPath)) {
    return undefined;
  }
  const member = code === 2694 ? WILDCARD_MEMBER.exec(judged.message)?.[1] : undefined;
  if (member === 'resource:*' || member === 'chrome:*') return undefined;
  let hint = '';
  if (member !== undefined || IMPLICIT_ANY.has(code)) {
    const unresolved = (await diagnostic.imports())
      .filter(({ resolved, specifier }) => !resolved && /^(?:resource|chrome):/.test(specifier))
      .map(({ specifier }) => specifier);
    const anyTyped = [...new Set(unresolved)].sort();
    if (member !== undefined && anyTyped.includes(member)) return undefined;
    if (IMPLICIT_ANY.has(code) && anyTyped.length > 0)
      hint = ` (${anyTyped.join(', ')} resolves to no owned module here, so it types as any; annotate explicitly.)`;
  }
  return {
    path: enginePath(file),
    line,
    severity: judged.severity,
    message: `TS${code}: ${judged.message}${hint}`,
  };
}

/** A program of tests as modules, with the tests in it. */
interface SharedProgram {
  readonly tests: readonly Unit[];
  /** The tests' text as modules, by engine path. */
  readonly texts: ReadonlyMap<string, string>;
}

/**
 * Puts the tests with the same helpers into one program, those that can
 * share one. None can where an unknown member of `globalThis` is no error,
 * for a script's names are its members and a module's are not; and none
 * where a `paths` target is no module, or a module references a script or a
 * library, for the names of these would reach every test.
 */
async function shareTests(
  tests: readonly Unit[],
  { files, mapped }: ProgramFiles,
  options: CompilerOptions
): Promise<SharedProgram[]> {
  if (options['noImplicitAny'] !== true) return [];
  if ([...mapped.values()].some((path) => path?.endsWith('.mjs') === false)) return [];
  const referencedBy = (path: string): string[] =>
    referencePaths(path, files.get(path) ?? '').filter((target) => files.has(target));
  for (const [path, text] of files) {
    if (!path.endsWith('.mjs')) continue;
    if (LIBRARY_REFERENCE.test(text)) return [];
    if (referencedBy(path).some((target) => !target.endsWith('.mjs'))) return [];
  }
  const groups = new Map<string, Unit[]>();
  for (const test of tests) {
    const key = JSON.stringify(test.helpers);
    groups.set(key, [...(groups.get(key) ?? []), test]);
  }
  const library = await libraryNames();
  const shared: SharedProgram[] = [];
  for (const group of groups.values()) {
    const [first] = group;
    if (first === undefined || group.length === 1) continue;
    const helpers = new Set(first.helpers);
    // A set visits what joins it while it is walked, so the references of a referenced file count.
    for (const path of helpers) for (const target of referencedBy(path)) helpers.add(target);
    const beside = [first.shim.source, ...[...helpers].map((path) => files.get(path) ?? '')];
    const taken = new Set([...library, ...beside.flatMap(words)]);
    const texts = new Map<string, string>();
    for (const path of group.flatMap((test) => test.report)) {
      await giveTurn();
      const text = sharedText(files.get(path) ?? '', taken);
      if (text !== undefined) texts.set(path, text);
    }
    const able = group.filter((test) => test.report.every((path) => texts.has(path)));
    if (able.length > 1) shared.push({ tests: able, texts });
  }
  return shared;
}

/** What a run of the pass came to. */
interface PassResult {
  readonly findings: CheckFinding[];
  /** Whether the compiler answered for every program: a failure may be of the moment. */
  readonly complete: boolean;
}

/** Runs the pass: the shared programs, then every unit they did not clear. */
async function runPass(
  input: CheckJsInput,
  { units, tests }: Plan,
  modules: readonly string[],
  program: ProgramFiles
): Promise<PassResult> {
  const options = await compilerOptions(input.lint);
  const { files, mapped } = program;
  const shared = await shareTests(tests, program, options);
  const memory = new Map([...files].map(([path, text]) => [ROOT + path, text]));
  for (const { shim } of units) memory.set(ROOT + shim.fileName, shim.source);
  for (const { texts } of shared)
    for (const [path, text] of texts) memory.set(SHARED_ROOT + path, text);
  const matchModule = moduleMatcher(modules);
  const paths = options['paths'] ?? {};
  const resolveModule = (specifier: string): string | undefined => {
    // `mapped` has every specifier as it is written, and the compiler asks for what that means.
    if (!mapped.has(specifier) && pathsCandidates(paths, specifier).length > 0)
      throw new Error(`"${specifier}" is written with an escape, so "paths" was not applied to it`);
    const target = mapped.get(specifier) ?? matchModule(specifier);
    return target === undefined ? undefined : ROOT + target;
  };

  const request = ({ report, helpers, shim }: Unit, root: string): ProgramRequest => ({
    report: report.map((path) => root + path),
    // The shim comes last: a name that a file binds as well has the file's type.
    roots: [
      ...report.map((path) => root + path),
      ...helpers.map((path) => ROOT + path),
      ROOT + shim.fileName,
    ],
    options,
  });
  const check = (
    compiler: Compiler,
    requests: readonly ProgramRequest[]
  ): Promise<ProgramResult<CheckFinding>[]> =>
    compiler.check(requests, async ({ roots }, diagnostics) => {
      const shimPath = roots.at(-1) ?? '';
      const findings: CheckFinding[] = [];
      for (const diagnostic of diagnostics) {
        const finding = await findingOf(diagnostic, shimPath, input.lint.undefinedIdentifiers);
        if (finding !== undefined) findings.push(finding);
      }
      return findings;
    });

  return withCompiler({ files: memory, resolveModule }, async (compiler) => {
    const cleared = new Set<Unit>();
    const answers = await check(
      compiler,
      shared.flatMap(({ tests }) => {
        const [first] = tests;
        const report = tests.flatMap((unit) => unit.report);
        return first === undefined ? [] : request({ ...first, report }, SHARED_ROOT);
      })
    );
    for (const [index, { findings, failure }] of answers.entries()) {
      if (failure !== undefined) continue;
      const suspects = new Set(findings.map(({ path }) => path));
      for (const unit of shared[index]?.tests ?? [])
        if (!unit.report.some((path) => suspects.has(path))) cleared.add(unit);
    }
    const own = units.filter((unit) => !cleared.has(unit));
    const results = await check(
      compiler,
      own.map((unit) => request(unit, ROOT))
    );
    const findings: CheckFinding[] = [];
    let complete = true;
    for (const [index, result] of results.entries()) {
      findings.push(...result.findings);
      if (result.failure === undefined) continue;
      complete = false;
      const { report } = own[index] ?? { report: [] };
      const others = report.length - 1;
      const first = report[0] ?? '';
      const named = `the program of ${first}${others > 0 ? ` and ${others} more` : ''}`;
      const path = result.failure.file === undefined ? first : enginePath(result.failure.file);
      const message = compilerFailure(result.failure, named);
      findings.push({ path, line: 1, severity: 'error', message });
    }
    return { findings, complete };
  });
}

/** What the tests of one directory are loaded with, and the files that any file names. */
interface Loaded {
  readonly heads: Map<string, readonly string[]>;
  readonly named: Map<string, readonly string[]>;
}

const IMPORT_GLOBALS = /\/\*\s*import-globals-from\s+(\S+)\s*\*\//g;

/** The heads of a directory, and those a test manifest of it installs from elsewhere (`support-files`, `head`). */
function headsOf(
  input: CheckJsInput,
  sources: ReadonlyMap<string, string>,
  here: string
): string[] {
  const installed = input.owned
    .all()
    .flatMap(({ path, text }) =>
      text !== undefined && directoryOf(path) === here && manifestKind(path) === 'test-manifest'
        ? installedPaths(path, text).paths.flatMap(
            (entry) => resolveManifestPath(path, entry, { directories: true }) ?? []
          )
        : []
    );
  return [...sources.keys()].filter(
    (path) =>
      isHeadScript(path) &&
      (directoryOf(path) === here || installed.some((matcher) => matcher.matches(path)))
  );
}

/** The created files that a file names in its `import-globals-from` comments. */
function namedBy(sources: ReadonlyMap<string, string>, path: string): string[] {
  return [...(sources.get(path) ?? '').matchAll(IMPORT_GLOBALS)]
    .map(([, named = '']) => posix.join(directoryOf(path), named))
    .filter((target) => sources.has(target));
}

/**
 * The created scripts a test's program holds beside it: the heads its
 * directory gives it, and the files any of them, or the test, names in an
 * `import-globals-from` comment.
 */
function loadedWith(
  input: CheckJsInput,
  sources: ReadonlyMap<string, string>,
  test: string,
  known: Loaded
): string[] {
  const here = directoryOf(test);
  const heads = known.heads.get(here) ?? headsOf(input, sources, here);
  known.heads.set(here, heads);
  const loaded = new Set([test, ...heads]);
  // A set visits what joins it while it is walked, so a named file's own comments are read too.
  for (const path of loaded) {
    const named = known.named.get(path) ?? namedBy(sources, path);
    known.named.set(path, named);
    for (const target of named) loaded.add(target);
  }
  loaded.delete(test);
  return [...loaded].sort();
}

/** The created files' text, and the created modules among them. */
function createdFiles(input: CheckJsInput): { sources: Map<string, string>; modules: string[] } {
  const created = input.owned.all().filter((file) => file.created && file.text !== undefined);
  const sources = new Map(created.map((file) => [file.path, file.text ?? '']));
  const modules = created.map((file) => file.path).filter((path) => path.endsWith('.mjs'));
  return { sources, modules };
}

/** The programs of a pass: one for all modules, when there are any, then one per test script. */
interface Plan {
  readonly units: readonly Unit[];
  /** The test scripts' among them. */
  readonly tests: readonly Unit[];
}

async function plan(
  input: CheckJsInput,
  { sources, modules }: { sources: ReadonlyMap<string, string>; modules: readonly string[] }
): Promise<Plan> {
  const { projectRoot, selected, lint } = input;
  const { litTypes } = lint;
  const report = modules.filter((path) => path.endsWith('.sys.mjs') && selected(path));
  const scripts = [...sources.keys()]
    .filter((path) => isTestScript(path) && !isHeadScript(path) && selected(path))
    .sort();
  const units: Unit[] = [];
  const tests: Unit[] = [];
  if (report.length > 0) {
    const shim = await composeShim(projectRoot, lint.checkJsExtraShim, { litTypes });
    units.push({ report, helpers: [], shim });
  }
  if (lint.checkJsTestFiles && scripts.length > 0) {
    const shim = await composeShim(projectRoot, lint.checkJsTestShim, {
      litTypes,
      testHarness: true,
    });
    const known: Loaded = { heads: new Map(), named: new Map() };
    for (const test of scripts) {
      await giveTurn();
      tests.push({ report: [test], helpers: loadedWith(input, sources, test, known), shim });
    }
  }
  return { units: [...units, ...tests], tests };
}

/**
 * Type-checks the created modules and, with `checkJsTestFiles`, the created
 * test scripts. Findings carry the path and line they are on.
 *
 * @throws FireForgeError when the compiler is not installed or a configured shim is missing
 */
export async function checkOwnedJs(input: CheckJsInput): Promise<Draft[]> {
  const created = createdFiles(input);
  const planned = await plan(input, created);
  const { units } = planned;
  if (units.length === 0) return [];
  const program = await programFiles(input, created, units);
  const key = await cacheKey([
    compilerVersion,
    [input.lint.checkJsStrict, input.lint.checkJsCompilerOptions, input.lint.undefinedIdentifiers],
    units.map(({ report, helpers, shim }) => [report, helpers, shim.fileName]),
    created.modules,
    [...program.mapped].sort(),
    [...program.files].map(([path, text]) => [path, hash(text)]).sort(),
  ]);
  const { cacheDir } = input;
  const cacheFailed = cacheDir === undefined ? undefined : cacheWarner(cacheDir);
  let findings = await readCached(cacheDir, key, findingsSchema, cacheFailed);
  if (findings === undefined) {
    const pass = await runPass(input, planned, created.modules, program);
    findings = pass.findings;
    if (pass.complete) await writeCached(cacheDir, key, findings, cacheFailed);
  }
  if (input.complete && cacheDir !== undefined) await pruneCache(cacheDir, key, cacheFailed);
  return findings.map(({ path, line, severity, message }) => ({
    path,
    line,
    severity,
    message,
    group: input.owned.get(path)?.group,
  }));
}
