// SPDX-License-Identifier: EUPL-1.2
/**
 * What of a component reaches a built browser.
 *
 * Deployment copies a component's modules and stylesheets into the engine
 * and writes a `toolkit/content/jar.mn` line for each file of a custom
 * component, so everything it deploys there is packaged as
 * `chrome://global/content/elements/<file>`. Two things fall outside that:
 * an entry of a component's directory that deployment does not copy, and an
 * element URL naming a file that no jar line packages. A browser that loads
 * a chrome URL nothing packages stops at startup, so validation reports
 * both.
 */
import type { DirEntry } from '../kernel/fs.js';
import { parseJar } from '../mozbuild/jar.js';
import { blankCssComments } from '../syntax/css.js';
import { blankJsComments } from '../syntax/js.js';
import { type CustomComponent, ELEMENTS_URL, type OverrideComponent } from './config.js';
import { customDeploys, overrideDeploys } from './deploy.js';

/** Where `chrome://global/content/elements/` is packaged from, as a jar target prefix. */
const ELEMENTS_TARGET = 'content/global/elements/';

/**
 * The entries of a component's directory that deployment leaves behind: a
 * file of a kind it does not copy, and any subdirectory. Dot files and an
 * override's `override.json` are no part of the component.
 *
 * @param entries - The directory's entries
 * @param name - The component
 * @param component - Its configuration: a custom component, or an override
 * @returns Their names, a directory with a trailing slash
 */
export function undeployedEntries(
  entries: readonly DirEntry[],
  name: string,
  component: { custom: CustomComponent } | { override: Pick<OverrideComponent, 'type'> }
): string[] {
  const deploys = (file: string): boolean =>
    'custom' in component
      ? customDeploys(name, component.custom, file)
      : file === 'override.json' || overrideDeploys(component.override.type, file);
  return entries
    .filter((entry) => !entry.name.startsWith('.'))
    .filter((entry) => entry.kind !== 'file' || !deploys(entry.name))
    .map((entry) => (entry.kind === 'directory' ? `${entry.name}/` : entry.name));
}

/**
 * The files a module or stylesheet names by element URL
 * (`chrome://global/content/elements/<file>`), comments left out. A URL that
 * continues in a template expression, or that names no file with an
 * extension, is built at run time and is not judged.
 *
 * @param file - The file's name, which says how its comments are written
 * @param text - Its content
 */
export function elementUrlFiles(file: string, text: string): string[] {
  const code = file.endsWith('.css') ? blankCssComments(text) : blankJsComments(text);
  const found = new Set<string>();
  const pattern = new RegExp(`${ELEMENTS_URL.replaceAll('/', '\\/')}([\\w.-]+)`, 'g');
  for (const match of code.matchAll(pattern)) {
    const named = (match[1] ?? '').replace(/\.+$/, '');
    const after = code.slice(match.index + match[0].length, match.index + match[0].length + 2);
    if (after === '${' || !/\.\w+$/.test(named)) continue;
    found.add(named);
  }
  return [...found];
}

/**
 * The files a jar manifest packages as elements.
 *
 * @param jar - The text of `toolkit/content/jar.mn`
 */
export function packagedElements(jar: string): Set<string> {
  return new Set(
    parseJar(jar)
      .entries.filter((entry) => entry.target.startsWith(ELEMENTS_TARGET))
      .map((entry) => entry.target.slice(ELEMENTS_TARGET.length))
  );
}
