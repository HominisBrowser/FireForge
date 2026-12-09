// SPDX-License-Identifier: EUPL-1.2
/**
 * The token file: which categories its base `:root` block is divided into,
 * which tokens each declares, and what a token resolves to in every block.
 *
 * A category is a banner comment inside the base block, either one line
 * (`/* = Spacing = *\/`) or a boxed block whose first text line is the name.
 * It owns everything up to the next banner. A decorative rule of only `=`
 * ends a section once the section has declarations, and belongs to the
 * section's own banner before that.
 */
import { FireForgeError } from '../kernel/errors.js';
import { type Infer, s } from '../kernel/schema.js';
import {
  type CssBlock,
  type CssComment,
  type CssDeclaration,
  customProperties,
  parseCss,
  type Stylesheet,
} from '../syntax/css.js';

/** The project's token conventions. */
export interface TokenSettings {
  /** Engine path of the token file. */
  file: string;
  /** Custom-property prefix of the project's tokens, such as `--brand-`. */
  prefix: string;
  /** Custom properties from elsewhere that may be referenced without a declaration. */
  exempt: ReadonlySet<string>;
  /** Prefixes of platform-owned custom properties (`--moz-`). */
  platformPrefixes: readonly string[];
  /** Sheet glob to the sheets (paths or globs) that load beside it, for pairings no link shows. */
  siblingSheets: Readonly<Record<string, readonly string[]>>;
}

/** Files by engine-relative path, for the commands that only read. */
export interface OwnedFiles {
  /** Engine paths the project owns (creates or changes). */
  paths: readonly string[];
  /** A file's text, or undefined when it does not exist. */
  read(path: string): Promise<string | undefined>;
}

/** The engine path of the project's token file. */
export function tokenFilePath(binaryName: string, keys?: TokenSettingsKeys): string {
  return keys?.tokenFile ?? `browser/themes/shared/${binaryName}-tokens.css`;
}

/** Reads the token file's text, throwing `token-file-missing` when absent. */
export async function readTokenFile(
  files: Pick<OwnedFiles, 'read'>,
  path: string
): Promise<string> {
  const text = await files.read(path);
  if (text === undefined) {
    throw new FireForgeError('token-file-missing', `Token file not found: ${path}`, {
      hint: 'Create it with a :root block, or set tokenFile in furnace.json to the file the project uses.',
    });
  }
  return text;
}

const cssVariable = s.string({
  pattern: /^--[\w-]+$/,
  format: 'a custom property such as --x',
});
const relativePath = s.string({
  pattern: /^(?!\/)(?![A-Za-z]:)(?!.*\.\.)[^\0\\]+$/,
  format: 'a relative path without ".." or backslashes',
});

/** The token keys of `furnace.json`, for its schema to spread in. */
export const tokenSettingsKeys = {
  tokenFile: relativePath
    .describe(
      'Engine path of the token file (default browser/themes/shared/<binaryName>-tokens.css)'
    )
    .optional(),
  tokenPrefix: s
    .string({ min: 1 })
    .describe('Custom-property prefix of the project tokens, such as --brand-')
    .optional(),
  tokenAllowlist: s
    .array(cssVariable)
    .describe('Custom properties from elsewhere that stylesheets may reference')
    .optional(),
  platformPrefixes: s
    .array(s.string({ min: 1 }))
    .describe('Prefixes of platform-owned custom properties')
    .optional(),
  runtimeVariables: s
    .array(cssVariable)
    .describe('Runtime state channels set from script')
    .optional(),
  tokenHostDocuments: s
    .array(relativePath)
    .describe('Accepted and not read: it changes no check')
    .optional(),
  tokenSiblingSheets: s
    .record(s.array(relativePath, { min: 1 }))
    .describe('Sheet glob to the sheets that load beside it')
    .optional(),
};

/** The token keys as the component configuration holds them. */
export type TokenSettingsKeys = Partial<{
  [K in keyof typeof tokenSettingsKeys]: Infer<(typeof tokenSettingsKeys)[K]>;
}>;

/** The project's token conventions from `furnace.json`, falling back to `--<binaryName>-`. */
export function tokenSettings(
  keys: TokenSettingsKeys | undefined,
  binaryName: string
): TokenSettings {
  return {
    file: tokenFilePath(binaryName, keys),
    prefix: keys?.tokenPrefix ?? `--${binaryName}-`,
    exempt: new Set([...(keys?.tokenAllowlist ?? []), ...(keys?.runtimeVariables ?? [])]),
    platformPrefixes: keys?.platformPrefixes ?? ['--moz-'],
    siblingSheets: keys?.tokenSiblingSheets ?? {},
  };
}

/** The base `:root` block: the first top-level rule that has `:root` as one of its selectors. */
export function baseRoot(sheet: Stylesheet): CssBlock | undefined {
  return sheet.blocks.find(
    (block) =>
      block.parent === undefined &&
      block.selector.split(',').some((part) => part.trim() === ':root')
  );
}

/** The custom properties written directly in a block. */
export function declarationsIn(sheet: Stylesheet, block: CssBlock): CssDeclaration[] {
  return customProperties(sheet).filter((declaration) => declaration.block === block);
}

/** Gives a block's closing brace its own line so a declaration can be spliced in front of it. */
export function isolateClose(lines: string[], block: CssBlock): number {
  const line = lines[block.close] ?? '';
  const indent = /^\s*/.exec(lines[block.open] ?? '')?.[0] ?? '';
  const tail = `${indent}${line.slice(block.closeCol)}`;
  if (block.open === block.close) {
    const body = line.slice(block.openCol + 1, block.closeCol).trim();
    const replacement = [
      line.slice(0, block.openCol + 1),
      ...(body === '' ? [] : [`${indent}  ${body}`]),
      tail,
    ];
    lines.splice(block.close, 1, ...replacement);
    return block.close + replacement.length - 1;
  }
  const before = line.slice(0, block.closeCol);
  if (before.trim() === '') return block.close;
  lines.splice(block.close, 1, before.trimEnd(), tail);
  return block.close + 1;
}

/** Ends the declaration above line `at` with `;` when it has none. */
export function terminateBefore(lines: string[], at: number): void {
  const code = parseCss(lines.join('\n')).code.slice(0, at);
  const i = code.findLastIndex((line) => line.trim() !== '');
  const end = (code[i] ?? '').trimEnd().length;
  if (end > 0 && !/[;{}]$/.test((code[i] ?? '').slice(0, end))) {
    lines[i] = `${(lines[i] ?? '').slice(0, end)};${(lines[i] ?? '').slice(end)}`;
  }
}

/** Adds lines at the end of a block's content, after its last non-blank line. */
export function appendToBlock(lines: string[], block: CssBlock, add: readonly string[]): void {
  const close = isolateClose(lines, block);
  let at = close;
  for (let i = close - 1; i > block.open; i--) {
    if ((lines[i] ?? '').trim() !== '') {
      at = i + 1;
      break;
    }
  }
  terminateBefore(lines, at);
  lines.splice(at, 0, ...add);
}

/** One category banner in the base block. */
export interface TokenCategory {
  name: string;
  /** Line of the banner (zero-based). */
  line: number;
  /** First line after the section. */
  end: number;
}

/** One token declared in the base block. */
export interface TokenEntry {
  name: string;
  /** One-based line. */
  line: number;
  value: string;
}

/** The tokens of one category, in file order. `category` is null above the first banner. */
export interface TokenGroup {
  category: string | null;
  tokens: TokenEntry[];
}

/** One declaration of a token and the block that holds it. */
export interface TokenValue {
  /** Enclosing selectors, outermost first, joined with ` > `; `(file scope)` outside any rule. */
  block: string;
  value: string;
  /** One-based line. */
  line: number;
}

/** What a banner comment declares: a name, a decorative rule (`''`), or nothing (undefined). */
function bannerName(comment: CssComment): string | undefined {
  const text = comment.text.trim();
  if (!text.startsWith('=')) return undefined;
  if (comment.start === comment.end) {
    if (!text.endsWith('=')) return undefined;
    return text.replace(/^=+/, '').replace(/=+$/, '').trim();
  }
  const rows = text.split('\n').map((row) => row.replace(/^\s*\*\s?/, '').trim());
  return rows.find((row) => row !== '' && !/^=+$/.test(row)) ?? '';
}

function within(root: CssBlock, line: number): boolean {
  return line > root.open && (root.close === -1 || line < root.close);
}

/**
 * The categories of the base block, in file order. Empty when the file has
 * no closed base block.
 *
 * @param sheet - The parsed token file
 */
export function categories(sheet: Stylesheet): TokenCategory[] {
  const root = baseRoot(sheet);
  if (root === undefined || root.close === -1) return [];
  const found: TokenCategory[] = [];
  let current: TokenCategory | undefined;
  for (const comment of sheet.comments) {
    if (!within(root, comment.start)) continue;
    const name = bannerName(comment);
    if (name === undefined) continue;
    if (name === '' && current !== undefined) {
      const owner = current;
      const started = customProperties(sheet).some(
        (declaration) =>
          declaration.block === root &&
          declaration.line > owner.line &&
          declaration.line < comment.start
      );
      if (!started) continue;
    }
    if (current !== undefined) current.end = comment.start;
    current = undefined;
    if (name !== '') {
      current = { name, line: comment.start, end: root.close };
      found.push(current);
    }
  }
  return found;
}

/**
 * The tokens declared in the base block, grouped under the banner above
 * them. A banner without tokens is still a group.
 *
 * @param text - The token file
 */
export function listTokens(text: string): TokenGroup[] {
  const sheet = parseCss(text);
  const root = baseRoot(sheet);
  if (root === undefined) return [];
  const sections = categories(sheet);
  const groups: TokenGroup[] = sections.map((section) => ({ category: section.name, tokens: [] }));
  const loose: TokenGroup = { category: null, tokens: [] };
  for (const declaration of customProperties(sheet)) {
    if (declaration.block !== root) continue;
    const index = sections.findIndex(
      (section) => declaration.line > section.line && declaration.line < section.end
    );
    const entry = { name: declaration.name, line: declaration.line + 1, value: declaration.value };
    (index === -1 ? loose : groups[index])?.tokens.push(entry);
  }
  return loose.tokens.length > 0 ? [loose, ...groups] : groups;
}

/** The selectors enclosing a declaration, outermost first, joined with ` > `. */
export function blockPath(block: CssBlock | undefined): string {
  const selectors: string[] = [];
  for (let at = block; at !== undefined; at = at.parent)
    selectors.unshift(at.selector || '(block)');
  return selectors.length > 0 ? selectors.join(' > ') : '(file scope)';
}

/**
 * Every declaration of a token in the file, labelled by its block.
 *
 * @param text - The token file
 * @param name - Custom property name, with `--`
 */
export function tokenValues(text: string, name: string): TokenValue[] {
  return customProperties(parseCss(text))
    .filter((declaration) => declaration.name === name)
    .map((declaration) => ({
      block: blockPath(declaration.block),
      value: declaration.value,
      line: declaration.line + 1,
    }));
}

/**
 * Every custom property the file declares, in any block.
 *
 * @param text - A stylesheet
 */
export function declaredTokens(text: string): Set<string> {
  return new Set(customProperties(parseCss(text)).map((declaration) => declaration.name));
}
