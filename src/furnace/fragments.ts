// SPDX-License-Identifier: EUPL-1.2
/**
 * Shared CSS fragments. Shadow DOM makes every widget stylesheet carry its
 * own copy of genuinely shared rules, so a component stylesheet names a
 * fragment of `components/shared/` with an include directive on its own
 * line (`src/syntax` reads the markers). The deployed copy has the fragment
 * inlined after the directive and fenced by its end marker; the project's
 * source keeps only the directive. A fragment may include fragments itself.
 * Editing a fragment therefore changes the deployed content of every
 * stylesheet that reaches it, which is what makes them stale. An override's
 * stylesheet is a component stylesheet like any other.
 */
import { join } from 'node:path';

import { isInside, readTextIfExists } from '../kernel/fs.js';
import {
  fragmentEnd,
  fragmentExpansions,
  fragmentInclude,
  fragmentIncludes,
} from '../syntax/fragments.js';
import { furnaceError } from './config.js';

/** Drops fenced expansions, leaving the bare directives, so expansion is idempotent. */
function stripExpansions(css: string): string[] {
  const lines = css.split('\n');
  const dropped = new Set<number>();
  for (const [start, end] of fragmentExpansions(lines)) {
    for (let at = start + 1; at <= end; at++) dropped.add(at);
  }
  return lines.filter((_, at) => !dropped.has(at));
}

/** A fragment's text; a name that leads out of `sharedDir` names no fragment. */
async function fragmentText(
  name: string,
  sharedDir: string,
  instead: ReadonlyMap<string, string> | undefined
): Promise<string | undefined> {
  const path = join(sharedDir, name);
  if (!isInside(sharedDir, path)) return undefined;
  return instead?.get(name) ?? (await readTextIfExists(path));
}

/**
 * Every fragment a stylesheet reaches, through the fragments it includes
 * too, with its text (undefined for one that does not exist).
 *
 * @param css - Stylesheet text
 * @param sharedDir - The fragments directory
 * @param instead - Fragment texts that stand in for the files of `sharedDir`, by name
 */
export async function reachedFragments(
  css: string,
  sharedDir: string,
  instead?: ReadonlyMap<string, string>
): Promise<Map<string, string | undefined>> {
  const reached = new Map<string, string | undefined>();
  const pending = fragmentIncludes(css);
  for (let name = pending.shift(); name !== undefined; name = pending.shift()) {
    if (reached.has(name)) continue;
    const text = await fragmentText(name, sharedDir, instead);
    reached.set(name, text);
    pending.push(...fragmentIncludes(text ?? ''));
  }
  return reached;
}

/**
 * The deployed form of a stylesheet: every directive followed by the
 * fragment's current text and its end marker. A fragment's own directives
 * expand in place, and a fragment the stylesheet reaches again is expanded
 * only at its first place (its later directives stay bare).
 *
 * @param css - Stylesheet text (a source, or an earlier expansion)
 * @param sharedDir - The fragments directory
 * @param instead - Fragment texts that stand in for the files of `sharedDir`, by name
 * @throws `furnace-fragment-missing` for a fragment that does not exist, or a cycle of includes
 */
export async function expandFragments(
  css: string,
  sharedDir: string,
  instead?: ReadonlyMap<string, string>
): Promise<string> {
  const lines = stripExpansions(css);
  if (!lines.some((line) => fragmentInclude(line) !== undefined)) return css;
  const out: string[] = [];
  const emitted = new Set<string>();
  const expand = async (from: readonly string[], chain: readonly string[]): Promise<void> => {
    for (const line of from) {
      out.push(line);
      const name = fragmentInclude(line);
      if (name === undefined) continue;
      if (chain.includes(name)) {
        throw furnaceError(
          'furnace-fragment-missing',
          `CSS fragments include each other: ${[...chain, name].join(' -> ')}.`,
          { hint: 'Remove one @fireforge-include directive of the cycle.' }
        );
      }
      if (emitted.has(name)) continue;
      emitted.add(name);
      const text = await fragmentText(name, sharedDir, instead);
      if (text === undefined) {
        throw furnaceError(
          'furnace-fragment-missing',
          `CSS fragment "${name}" does not exist in components/shared/.`,
          { hint: 'Create the fragment or remove the @fireforge-include directive.' }
        );
      }
      await expand(text.replace(/\n$/, '').split('\n'), [...chain, name]);
      out.push(fragmentEnd(name));
    }
  };
  await expand(lines, []);
  return out.join('\n');
}

/**
 * What a component's file deploys as: a stylesheet with its fragments
 * inlined, any other file as it is.
 *
 * @throws `furnace-fragment-missing`
 */
export async function deployedContent<T extends Uint8Array>(
  file: string,
  source: T,
  sharedDir: string,
  instead?: ReadonlyMap<string, string>
): Promise<T | Buffer> {
  if (!file.endsWith('.css')) return source;
  return Buffer.from(
    await expandFragments(Buffer.from(source).toString('utf8'), sharedDir, instead)
  );
}
