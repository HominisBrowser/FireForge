// SPDX-License-Identifier: EUPL-1.2
/**
 * What both type passes share beside the compiler: the Firefox-globals shim
 * and which diagnostics count. Owned-file checkJs and the whole-project
 * typecheck share all of it, so a file cannot pass one and fail the other
 * for a reason the operator could not see.
 */
import { dirname, relative, resolve } from 'node:path';

import { ExitCode, FireForgeError } from '../kernel/errors.js';
import { readTextIfExists, toPosixPath } from '../kernel/fs.js';
import { hash } from '../kernel/hash.js';
import { jsTokens } from '../syntax/js.js';
import type { CompilerDiagnostic } from './compiler.js';
import { FIREFOX_GLOBALS_SHIM, LIT_TYPES_SHIM, LOOSE_LIT_SHIM, TEST_HARNESS_SHIM } from './shim.js';

/** As the compiler reads it: the first thing in its comment, before which a line holds nothing but other comments. */
const REFERENCE =
  /(?:^|\*\/)\s*\/\/\/\s*<reference\s[^>\n]*?\bpath\s*=\s*(["'])((?:(?!\1).)+)\1/gim;

/**
 * The paths that the `/// <reference path>` directives of a source name, as written.
 *
 * @param source - The text of a script or a declaration file
 */
export function namedReferences(source: string): string[] {
  return [...source.matchAll(REFERENCE)].map(([, , named = '']) => named);
}

/** The shim files being inlined: where paths in errors are shown from, and the chain of references. */
interface InlineScope {
  readonly projectRoot: string;
  /** Each shim file on the way down, as reports name it; the last one holds the reference. */
  readonly chain: readonly string[];
}

/**
 * Inlines `/// <reference path>` directives, recursively and once each: the
 * shim is served at a synthetic path, against which a relative reference
 * would resolve to nothing.
 *
 * @throws FireForgeError `typescript-shim-missing` when a reference names no file
 */
async function inlineReferences(
  source: string,
  directory: string,
  seen: Set<string>,
  scope: InlineScope
): Promise<string> {
  const out: string[] = [];
  for (const line of source.split('\n')) {
    // A directive stays as it is: amid the shim it is a comment like any other.
    out.push(line);
    const [target] = namedReferences(line);
    if (target === undefined) continue;
    const absolute = resolve(directory, target);
    if (seen.has(absolute)) continue;
    seen.add(absolute);
    const text = await readTextIfExists(absolute);
    const shown = toPosixPath(relative(scope.projectRoot, absolute));
    if (text === undefined) {
      throw new FireForgeError(
        'typescript-shim-missing',
        `The TypeScript shim file ${shown} does not exist (referenced as "${target}" by ${scope.chain.join(' -> ')}).`,
        {
          exitCode: ExitCode.CONFIG_ERROR,
          hint: 'Create the file or correct the /// <reference path> that names it.',
        }
      );
    }
    out.push(
      await inlineReferences(text, dirname(absolute), seen, {
        projectRoot: scope.projectRoot,
        chain: [...scope.chain, shown],
      })
    );
  }
  return out.join('\n');
}

/** What a shim is composed of. */
export interface ShimOptions {
  /** Type Lit's modules with closed member lists. */
  readonly litTypes: boolean;
  /** Append the loose test-harness globals the project shim does not declare. */
  readonly testHarness?: boolean;
}

/** A composed shim and the synthetic file name it is served under. */
export interface Shim {
  readonly fileName: string;
  readonly source: string;
}

const HARNESS_DECLARATION = /^declare (?:function|var) ([\w$]+)/;

/** The functions and variables a declaration file declares at its top, outside every namespace and module. */
function declaredNames(source: string): Set<string> {
  const names = new Set<string>();
  const tokens = jsTokens(source).map(({ label, start, end }) => ({
    label,
    text: source.slice(start, end),
  }));
  let depth = 0;
  let inList = false;
  for (const [index, { label, text }] of tokens.entries()) {
    if (/^(?:[{([]|\$\{)$/.test(label)) depth++;
    else if (/^[})\]]$/.test(label)) depth--;
    else if (depth === 0) {
      // The `const` of `<const T>` belongs to a type parameter.
      const typeParameter = /^[<,]$/.test(tokens[index - 1]?.text ?? '');
      const first = /^(?:function|var|let|const)$/.test(text) && !typeParameter;
      if (first || text === ';') inList = first && text !== 'function';
      // A further name of a list: `declare var a: A, b, c: C;`. The comma of `Map<A, B>` has none.
      const further = inList && label === ',' && /^[:=,;]?$/.test(tokens[index + 2]?.label ?? '');
      if (first || further) names.add(tokens[index + 1]?.text ?? '');
    }
  }
  return names;
}

/** The loose harness globals but those the project's shim declares, whose types decide alone. */
function looseHarness(project: string): string {
  const typed = declaredNames(project);
  return TEST_HARNESS_SHIM.split('\n')
    .filter((line) => !typed.has(HARNESS_DECLARATION.exec(line)?.[1] ?? ''))
    .join('\n');
}

/**
 * Composes the shim: the built-in Firefox globals, typed or loose Lit, the
 * project's `.d.ts` (which can merge members into the shim's interfaces),
 * then for tests the loose harness globals the project's `.d.ts` does not
 * declare itself.
 *
 * @param projectRoot - Absolute project root
 * @param projectShim - Project-relative `.d.ts`, if configured
 * @param options - See {@link ShimOptions}
 * @throws FireForgeError `typescript-shim-missing` when the project shim, or a file it
 *   references, does not exist
 */
export async function composeShim(
  projectRoot: string,
  projectShim: string | undefined,
  options: ShimOptions
): Promise<Shim> {
  const parts = [FIREFOX_GLOBALS_SHIM, options.litTypes ? LIT_TYPES_SHIM : LOOSE_LIT_SHIM];
  let project = '';
  if (projectShim !== undefined) {
    const absolute = resolve(projectRoot, projectShim);
    const text = await readTextIfExists(absolute);
    if (text === undefined) {
      throw new FireForgeError(
        'typescript-shim-missing',
        `The TypeScript shim ${projectShim} does not exist.`,
        {
          exitCode: ExitCode.CONFIG_ERROR,
          hint: 'Create the file or correct its path in fireforge.json.',
        }
      );
    }
    project = await inlineReferences(text, dirname(absolute), new Set([absolute]), {
      projectRoot,
      chain: [projectShim],
    });
    parts.push(`// project shim: ${projectShim}`, project);
  }
  if (options.testHarness === true) parts.push(looseHarness(project));
  const source = parts.join('\n');
  return { fileName: `__fireforge_globals_${hash(source).slice(0, 12)}.d.ts`, source };
}

/**
 * Codes that are noise when Firefox JavaScript is checked outside its build:
 * the shim is narrow (`require`, `process`), a resolved package can lack
 * declarations, and a resolved module can lack a member the build supplies.
 * TS2305 and TS2306 still count on a specifier that resolved to a real file.
 */
const SUPPRESSED_CODES: ReadonlySet<number> = new Set([2306, 2305, 2580, 7016]);

/** Codes that say a module specifier resolved to nothing. */
const MISSING_MODULE_CODES: ReadonlySet<number> = new Set([2307, 2792]);

/** Undefined free identifiers, reported at the configured severity. */
const UNDEFINED_IDENTIFIER_CODES: ReadonlySet<number> = new Set([2304, 2552]);

/** Codes that count when their import's specifier resolved to a real file. */
const RESOLVED_MEMBER_CODES: ReadonlySet<number> = new Set([2305, 2306]);

const UNDEFINED_IDENTIFIER_HINT =
  '(undefined identifier: import or declare it, add the global to the project shim, or tune ' +
  '"undefinedIdentifiers")';

/** How undefined identifiers are reported. */
export type UndefinedIdentifiers = 'off' | 'warning' | 'error';

/** A diagnostic that counts, as both passes report it. */
export interface JudgedDiagnostic {
  readonly severity: 'error' | 'warning';
  readonly message: string;
}

/** Whether a diagnostic lies in an import or export declaration whose specifier led to a file. */
async function isOnResolvedImport(diagnostic: CompilerDiagnostic): Promise<boolean> {
  const { start } = diagnostic;
  return (await diagnostic.imports()).some(
    ({ statement, resolved }) =>
      resolved && statement !== undefined && start >= statement.start && start < statement.end
  );
}

/**
 * What a module specifier names. `url`: a scheme other than `node:`
 * (`resource:`, `chrome:`, `moz-src:` and the like), which only the Firefox
 * build resolves. `path`: a relative or absolute file path. `bare`: a
 * package name.
 */
export type SpecifierKind = 'url' | 'path' | 'bare';

/**
 * Classifies a module specifier.
 *
 * @param specifier - The text of an import's module specifier
 */
function specifierKind(specifier: string): SpecifierKind {
  if (/^\.{1,2}(?:\/|$)|^\//.test(specifier)) return 'path';
  if (/^[a-z][a-z0-9+.-]+:/i.test(specifier) && !specifier.startsWith('node:')) return 'url';
  return 'bare';
}

/** The specifier a "cannot find module" message is about. */
const MISSING_SPECIFIER = /module '(.+?)'(?: or |\.)/s;

/** How a specifier that resolved to no file is reported, by what it names: `off` drops it. */
export interface MissingModulePolicy {
  readonly path: 'off' | 'warning' | 'error';
  readonly bare: 'off' | 'warning' | 'error';
}

const MISSING_MODULE_HINTS: Record<'path' | 'bare', string> = {
  path:
    '(relative import resolves to no file: correct the path, or create the file; an import of an ' +
    'upstream file belongs behind its resource:// or chrome:// URL)',
  bare:
    "(package resolves to no installed module: install it, map it in the project's " +
    '"compilerOptions.paths", or declare the module in the project shim)',
};

/**
 * Judges one diagnostic: dropped when it is resolution or shim noise (a
 * missing export of a module that did resolve still counts) or an undefined
 * identifier under `off`; otherwise its severity and message.
 *
 * A specifier that resolved to no file is dropped when it is a URL, which
 * only the Firefox build resolves, and judged by `missingModules` when it
 * names a file path or a package. A "cannot find module" whose specifier
 * cannot be read from the message is dropped.
 *
 * @param diagnostic - The diagnostic
 * @param policy - Undefined-identifier severity, and how a missing path or
 *   package is reported
 */
export async function judgeDiagnostic(
  diagnostic: CompilerDiagnostic,
  policy: {
    readonly undefinedIdentifiers: UndefinedIdentifiers;
    readonly missingModules: MissingModulePolicy;
  }
): Promise<JudgedDiagnostic | undefined> {
  const { code, message, severity } = diagnostic;
  if (MISSING_MODULE_CODES.has(code)) {
    const specifier = MISSING_SPECIFIER.exec(message)?.[1];
    const kind = specifier === undefined ? 'url' : specifierKind(specifier);
    if (kind === 'url') return undefined;
    const missing = policy.missingModules[kind];
    if (missing === 'off') return undefined;
    return { severity: missing, message: `${message} ${MISSING_MODULE_HINTS[kind]}` };
  }
  if (SUPPRESSED_CODES.has(code)) {
    if (!RESOLVED_MEMBER_CODES.has(code) || !(await isOnResolvedImport(diagnostic)))
      return undefined;
  }
  if (UNDEFINED_IDENTIFIER_CODES.has(code)) {
    if (policy.undefinedIdentifiers === 'off') return undefined;
    return {
      severity: policy.undefinedIdentifiers,
      message: `${message} ${UNDEFINED_IDENTIFIER_HINT}`,
    };
  }
  return { severity, message };
}
