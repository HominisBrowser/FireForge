// SPDX-License-Identifier: EUPL-1.2
/**
 * Token conventions and read-only helpers for inspecting the project's
 * design-token stylesheet.
 */
import { FireForgeError } from '../kernel/errors.js';
import { type Infer, s } from '../kernel/schema.js';
import { type CssBlock, customProperties, parseCss, type Stylesheet } from '../syntax/css.js';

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
  /** Engine paths the project supplies: its own files and those its components deploy. */
  paths: readonly string[];
  /** A file's text, or undefined when it does not exist. */
  read(path: string): Promise<string | undefined>;
  /** Engine paths by jar target, for files packaged without a line in an owned manifest. */
  packaged?: ReadonlyMap<string, string>;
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

/** The selectors enclosing a declaration, outermost first, joined with ` > `. */
export function blockPath(block: CssBlock | undefined): string {
  const selectors: string[] = [];
  for (let at = block; at !== undefined; at = at.parent)
    selectors.unshift(at.selector || '(block)');
  return selectors.length > 0 ? selectors.join(' > ') : '(file scope)';
}

/**
 * Every custom property the file declares, in any block.
 *
 * @param text - A stylesheet
 */
export function declaredTokens(text: string): Set<string> {
  return new Set(customProperties(parseCss(text)).map((declaration) => declaration.name));
}
