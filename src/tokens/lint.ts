// SPDX-License-Identifier: EUPL-1.2
/**
 * Structural checks over the token system:
 *
 * - `token-lockstep`: a themed block (the dark `@media` mirror, a
 *   `:root[variant]` block) declares only tokens the base `:root` declares;
 *   otherwise every other theme resolves the token to nothing.
 * - `token-undeclared`: a `var(--<prefix>...)` in the token file or an owned
 *   stylesheet names a token nothing declares. Declarations in the same
 *   sheet, in a sibling sheet, and the settings' exempt names do not count
 *   as missing, and neither does a reference with a fallback.
 */
import { posix } from 'node:path';

import { matchesAnyGlob } from '../kernel/glob.js';
import { parseJar } from '../mozbuild/jar.js';
import { manifestKind, resolveManifestPath } from '../mozbuild/paths.js';
import {
  blankCssComments,
  cssVarReferences,
  customProperties,
  parseCss,
  rawColors,
} from '../syntax/css.js';
import {
  baseRoot,
  blockPath,
  declaredTokens,
  type OwnedFiles,
  readTokenFile,
  type TokenSettings,
} from './model.js';

const LINK_TAG = /<(?:html:)?link\b[^>]*>/gi;
const STYLESHEET_PI = /<\?xml-stylesheet\b[^?]*?href\s*=\s*["']([^"']+)["']/gi;
const CSS_IMPORT = /@import\s+(?:(?:url\(\s*)?["']([^"']+)["']|url\(\s*([^)\s"']+))/gi;

function stylesheetUrls(file: string, content: string): string[] {
  if (file.endsWith('.css')) {
    return [...blankCssComments(content).matchAll(CSS_IMPORT)].map((m) => m[1] ?? m[2] ?? '');
  }
  const urls: string[] = [];
  for (const [tag] of content.matchAll(LINK_TAG)) {
    if (!/\brel\s*=\s*["']stylesheet["']/i.test(tag)) continue;
    const href = /\bhref\s*=\s*["']([^"'$]+)["']/i.exec(tag)?.[1];
    if (href !== undefined) urls.push(href);
  }
  for (const match of content.matchAll(STYLESHEET_PI)) urls.push(match[1] ?? '');
  return urls.filter((url) => url.endsWith('.css'));
}

async function jarTargets(owned: OwnedFiles): Promise<Map<string, string>> {
  const targets = new Map(owned.packaged);
  for (const manifest of owned.paths.filter((path) => manifestKind(path) === 'jar')) {
    for (const entry of parseJar((await owned.read(manifest)) ?? '').entries) {
      if (entry.localized) continue;
      const source = entry.source ?? posix.basename(entry.target);
      const exact = resolveManifestPath(manifest, source)?.exact;
      if (exact !== undefined) targets.set(entry.target, exact);
    }
  }
  return targets;
}

function resolveUrl(
  url: string,
  from: string,
  targets: ReadonlyMap<string, string>,
  sheets: ReadonlySet<string>
): string | undefined {
  const chrome = /^chrome:\/\/([\w.-]+)\/(content|skin|locale)\/(.+)$/.exec(url);
  if (chrome !== null) {
    const [, pkg = '', kind = '', path = ''] = chrome;
    const candidates =
      kind === 'skin'
        ? [`skin/classic/${pkg}/${path}`, `skin/${pkg}/${path}`]
        : [`${kind}/${pkg}/${path}`];
    return candidates.map((target) => targets.get(target)).find((source) => source !== undefined);
  }
  if (/^[a-z][\w+.-]*:/i.test(url)) return undefined;
  const resolved = posix.normalize(posix.join(posix.dirname(from), url));
  return sheets.has(resolved) ? resolved : undefined;
}

/** Maps each sheet to the sheets that load beside it. */
export async function siblingSheets(
  owned: OwnedFiles,
  sheets: readonly string[],
  settings: TokenSettings
): Promise<Map<string, Set<string>>> {
  const known = new Set(sheets);
  const targets = await jarTargets(owned);
  const siblings = new Map<string, Set<string>>();
  const link = (group: readonly string[]): void => {
    for (const sheet of group) {
      const set = siblings.get(sheet) ?? new Set<string>();
      for (const other of group) if (other !== sheet) set.add(other);
      if (set.size > 0) siblings.set(sheet, set);
    }
  };
  for (const file of owned.paths.filter((path) => /\.(?:css|xhtml|html|xml|mjs|js)$/.test(path))) {
    const linked = stylesheetUrls(file, (await owned.read(file)) ?? '')
      .map((url) => resolveUrl(url, file, targets, known))
      .filter((sheet): sheet is string => sheet !== undefined);
    link(file.endsWith('.css') ? [file, ...linked] : linked);
  }
  for (const [pattern, partners] of Object.entries(settings.siblingSheets)) {
    for (const owner of sheets.filter((sheet) => matchesAnyGlob(sheet, [pattern]))) {
      const set = siblings.get(owner) ?? new Set<string>();
      for (const partner of partners) {
        for (const sheet of /[*?]/.test(partner)
          ? sheets.filter((s) => matchesAnyGlob(s, [partner]))
          : [partner]) {
          if (sheet !== owner) set.add(sheet);
        }
      }
      if (set.size > 0) siblings.set(owner, set);
    }
  }
  return siblings;
}

/** Counts for one stylesheet. */
export interface CoverageFile {
  file: string;
  tokenUsages: number;
  allowlisted: number;
  unknownVars: number;
  rawColors: number;
}

/** Coverage over a set of stylesheets. */
export interface CoverageReport {
  files: CoverageFile[];
  percent: number;
  tokenUsages: number;
  allowlisted: number;
  unknownVars: number;
  rawColors: number;
  foreignDeclarations: string[];
}

function measureFile(file: string, css: string, settings: TokenSettings): CoverageFile {
  const sheet = parseCss(css);
  const entry: CoverageFile = {
    file,
    tokenUsages: 0,
    allowlisted: 0,
    unknownVars: 0,
    rawColors: 0,
  };
  for (const { name } of cssVarReferences(sheet)) {
    // An exempt name may carry the project prefix, and is no token all the same.
    if (settings.exempt.has(name)) entry.allowlisted++;
    else if (name.startsWith(settings.prefix)) entry.tokenUsages++;
    else if (settings.platformPrefixes.some((prefix) => name.startsWith(prefix))) {
      entry.allowlisted++;
    } else entry.unknownVars++;
  }
  entry.rawColors = rawColors(sheet).length;
  return entry;
}

/** Measures owned stylesheets for token usages, unknown variables, and raw colors. */
export async function measureCoverage(
  owned: OwnedFiles,
  settings: TokenSettings
): Promise<CoverageReport> {
  const tokenFile = settings.file;
  const files: CoverageFile[] = [];
  for (const path of owned.paths.filter((p) => p.endsWith('.css') && p !== tokenFile).sort()) {
    const css = await owned.read(path);
    if (css !== undefined) files.push(measureFile(path, css, settings));
  }
  const sum = (pick: (file: CoverageFile) => number): number =>
    files.reduce((total, file) => total + pick(file), 0);
  const tokenUsages = sum((f) => f.tokenUsages);
  const unknownVars = sum((f) => f.unknownVars);
  const rawColorsCount = sum((f) => f.rawColors);
  const total = tokenUsages + unknownVars + rawColorsCount;
  const tokens = owned.paths.includes(tokenFile) ? await owned.read(tokenFile) : undefined;
  return {
    files,
    percent: total === 0 ? 100 : Math.round((tokenUsages / total) * 100),
    tokenUsages,
    allowlisted: sum((f) => f.allowlisted),
    unknownVars,
    rawColors: rawColorsCount,
    foreignDeclarations: [
      ...new Set(
        (tokens === undefined ? [] : customProperties(parseCss(tokens)))
          .map((declaration) => declaration.name)
          .filter((name) => !name.startsWith(settings.prefix))
      ),
    ].sort(),
  };
}

/** One finding. */
export interface TokenLintFinding {
  check: 'token-lockstep' | 'token-undeclared';
  /** Engine-relative file. */
  file: string;
  /** One-based line. */
  line: number;
  token: string;
  message: string;
}

/** A finding as a line of output. */
export const tokenFindingLine = ({ file, line, check, message }: TokenLintFinding): string =>
  `${file}:${line} [${check}] ${message}`;

/** What token lint judged. */
export interface TokenLintReport {
  filesScanned: number;
  findings: TokenLintFinding[];
}

/** Themed declarations of prefixed tokens that the base block does not declare. */
function lockstep(file: string, text: string, prefix: string): TokenLintFinding[] {
  const sheet = parseCss(text);
  const root = baseRoot(sheet);
  if (root === undefined) return [];
  const declared = customProperties(sheet);
  const base = new Set(declared.filter((d) => d.block === root).map((d) => d.name));
  return declared
    .filter((d) => d.block !== root && d.name.startsWith(prefix) && !base.has(d.name))
    .map((d) => ({
      check: 'token-lockstep',
      file,
      line: d.line + 1,
      token: d.name,
      message:
        `${d.name} is declared in ${blockPath(d.block)} but not in the base :root block, so every ` +
        'other theme resolves it to nothing. Declare the base value first in the token file, or drop the override.',
    }));
}

/** `var(--<prefix>...)` references to tokens that are not declared anywhere they could come from. */
function undeclared(
  file: string,
  text: string,
  known: ReadonlySet<string>,
  settings: TokenSettings
): TokenLintFinding[] {
  const sheet = parseCss(text);
  const local = new Set(customProperties(sheet).map((d) => d.name));
  const findings: TokenLintFinding[] = [];
  const seen = new Set<string>();
  for (const { name, line, fallback } of cssVarReferences(sheet)) {
    const skip =
      fallback ||
      !name.startsWith(settings.prefix) ||
      known.has(name) ||
      local.has(name) ||
      settings.exempt.has(name) ||
      seen.has(name);
    if (skip) continue;
    seen.add(name);
    findings.push({
      check: 'token-undeclared',
      file,
      line: line + 1,
      token: name,
      message:
        `var(${name}) names a token the token file does not declare, so it resolves to nothing. ` +
        'Add the token, fix the name, or list a runtime channel in furnace.json runtimeVariables.',
    });
  }
  return findings;
}

/**
 * Judges the token file and every owned stylesheet.
 *
 * @throws `token-file-missing`
 */
export async function lintTokens(
  owned: OwnedFiles,
  settings: TokenSettings
): Promise<TokenLintReport> {
  const tokenFile = settings.file;
  const tokens = await readTokenFile(owned, tokenFile);
  const known = declaredTokens(tokens);
  const findings = [
    ...lockstep(tokenFile, tokens, settings.prefix),
    ...undeclared(tokenFile, tokens, known, settings),
  ];
  const sheets = owned.paths.filter((path) => path.endsWith('.css') && path !== tokenFile).sort();
  const siblings = await siblingSheets(owned, sheets, settings);
  let filesScanned = 1;
  for (const file of sheets) {
    const text = await owned.read(file);
    if (text === undefined) continue;
    filesScanned++;
    const visible = new Set(known);
    for (const sibling of siblings.get(file) ?? []) {
      for (const name of declaredTokens((await owned.read(sibling)) ?? '')) visible.add(name);
    }
    findings.push(...undeclared(file, text, visible, settings));
  }
  return { filesScanned, findings };
}
