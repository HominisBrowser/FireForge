// SPDX-License-Identifier: EUPL-1.2
/**
 * Build-manifest and reference rules. Over the final state: moz.build lists
 * mozbuild keeps sorted, created modules that no moz.build installs where a
 * resource URL imports them from, and manifest entries the owned changes add
 * that name a file nothing provides. Over the order of sequential groups (a
 * patch queue): an import or manifest entry that names a file only a later
 * group creates, unless the group declares that staged dependency.
 *
 * A staged dependency is declared in the group's meta as
 * `stagedDependencies: [{ file, creates }]`: `file` (in this group) may
 * reference `creates` (created by a later group).
 */
import { posix } from 'node:path';

import { isRecord } from '../../kernel/json.js';
import { mozBuildInstalls, mozBuildSortViolations } from '../../mozbuild/mozbuild.js';
import { manifestKind, type ManifestReference } from '../../mozbuild/paths.js';
import { manifestReferences } from '../../mozbuild/references.js';
import type {
  ChangeGroup,
  CreateChange,
  ModifyChange,
  OwnedChange,
} from '../../project/changes.js';
import { textContent } from '../../project/changes.js';
import { importSpecifiers, type Specifier } from '../../syntax/js.js';
import { basename, type Draft, isJsFile, type Rule, type RuleContext } from '../rule.js';
import { jsFacts } from './javascript.js';

const sortedLists: Rule = {
  id: 'mozbuild-unsorted-list',
  severity: 'error',
  check(context) {
    return context.owned.all().flatMap((file) =>
      manifestKind(file.path) !== 'moz-build' || file.text === undefined
        ? []
        : mozBuildSortViolations(file.text).map((violation) => ({
            path: file.path,
            line: violation.line + 1,
            group: file.group,
            message:
              `moz.build list ${violation.variable} is not sorted: expected "${violation.expected}" ` +
              `but found "${violation.got}" (configure fails with UnsortedError).`,
          }))
    );
  },
};

/** The `modules/…` install path a `resource:///modules/` or `resource://gre/modules/` URL names. */
function installedModulePath(specifier: string): string | undefined {
  const cleaned = specifier.split(/[?#]/)[0] ?? specifier;
  const match = /^resource:\/\/(?:\/|gre\/)modules\/(.+\.sys\.mjs)$/.exec(cleaned);
  return match?.[1] === undefined ? undefined : `modules/${match[1]}`;
}

/** The moz.build list that installs into a directory: `EXTRA_JS_MODULES.mine` for `modules/mine`. */
function moduleList(directory: string): string {
  const [, ...parts] = directory.split('/');
  const keys = parts.map((part) => (/^[A-Za-z_]\w*$/.test(part) ? `.${part}` : `["${part}"]`));
  return `EXTRA_JS_MODULES${keys.join('')}`;
}

/** The module specifiers in the text a change introduces: a created file whole, else the added lines. */
async function introducedSpecifiers(
  context: RuleContext,
  change: CreateChange | ModifyChange
): Promise<readonly Specifier[]> {
  if (change.binary) return [];
  if (change.kind === 'create') return importSpecifiers(textContent(await change.after()) ?? '');
  const added = await context.owned.added(change);
  return importSpecifiers(added.map((entry) => entry.text).join('\n')).map(
    ({ specifier, line }) => ({ specifier, line: added[line - 1]?.line ?? line })
  );
}

/** The manifest entries on the lines a change introduces, read from the whole manifest it results in. */
async function introducedReferences(
  context: RuleContext,
  change: OwnedChange,
  text: string
): Promise<ManifestReference[]> {
  const references = manifestReferences(change.path, text);
  if (change.kind === 'create' || references.length === 0) return references;
  const added = new Set((await context.owned.added(change)).map((entry) => entry.line));
  return references.filter((reference) => added.has(reference.line + 1));
}

/**
 * Whether a source file is likely the one an install path names: it lies at
 * that path, or at the path below the module directory with `modules/` left
 * out, as `components/mine/Thing.sys.mjs` does for `modules/mine/Thing.sys.mjs`.
 * A bare file name is no such match, since Firefox has a module of its own there.
 */
function suppliesModule(file: string, installed: string): boolean {
  if (file.endsWith(`/${installed}`)) return true;
  const named = installed.slice('modules/'.length);
  return named.includes('/') && file.replaceAll('/modules/', '/').endsWith(`/${named}`);
}

const unregisteredModule: Rule = {
  id: 'unregistered-system-module',
  severity: 'error',
  async check(context) {
    const imported = new Set<string>();
    for (const file of context.owned.all()) {
      if (!isJsFile(file.path) || file.text === undefined) continue;
      const specifiers = file.created
        ? (await jsFacts(context, file)).specifiers
        : await introducedSpecifiers(context, file.change);
      for (const { specifier } of specifiers) {
        const installed = installedModulePath(specifier);
        if (installed !== undefined) imported.add(installed);
      }
    }
    const installs = context.owned
      .all()
      .filter((file) => manifestKind(file.path) === 'moz-build')
      .flatMap((file) => mozBuildInstalls(file.path, file.text ?? ''));
    return context.owned.all().flatMap((file): Draft[] => {
      if (!file.created || !file.path.endsWith('.sys.mjs')) return [];
      const [wanted] = [...imported]
        .filter((path) => suppliesModule(file.path, path))
        .sort((a, b) => b.length - a.length);
      if (wanted === undefined) return [];
      const installed = installs.some(
        ({ directory, files }) =>
          files.matches(file.path) &&
          // A pattern keeps the directories it matches, below that of its list.
          (files.exact === undefined || imported.has(posix.join(directory, basename(file.path))))
      );
      if (installed) return [];
      const directory = posix.dirname(wanted);
      return [
        {
          path: file.path,
          group: file.group,
          message:
            `The module is imported by resource URL, but no owned moz.build installs it in ${directory}/. ` +
            `Add it to ${moduleList(directory)}: source checks resolve the file, the packaged ` +
            'browser does not.',
        },
      ];
    });
  },
};

/** Reference kinds that name one file; support-files may name directories. */
const FILE_REFERENCES = new Set(['jar-source', 'test', 'head', 'tail']);

const danglingRegistration: Rule = {
  id: 'dangling-registration',
  severity: 'error',
  async check(context) {
    const drafts: Draft[] = [];
    for (const file of context.owned.all()) {
      for (const reference of await introducedReferences(context, file.change, file.text ?? '')) {
        const target = reference.matcher.exact;
        if (target === undefined || !FILE_REFERENCES.has(reference.kind)) continue;
        if (context.owned.get(target) !== undefined) continue;
        if (!context.owned.deletes(target) && (await context.engine.read(target)) !== undefined)
          continue;
        drafts.push({
          path: file.path,
          line: reference.line + 1,
          group: file.group,
          message: `"${reference.token}" names ${target}, which neither the owned changes nor the engine provide.`,
        });
      }
    }
    return drafts;
  },
};

interface StagedDependency {
  readonly file: string;
  readonly creates: string;
}

function stagedDependencies(group: ChangeGroup): StagedDependency[] {
  const declared = group.meta['stagedDependencies'];
  if (!Array.isArray(declared)) return [];
  return declared.flatMap((entry) =>
    isRecord(entry) && typeof entry['file'] === 'string' && typeof entry['creates'] === 'string'
      ? [{ file: entry['file'], creates: entry['creates'] }]
      : []
  );
}

/** One reference from a group's file to a path a later group creates. */
interface ForwardEdge {
  readonly kind: 'import' | 'registration';
  readonly group: string;
  readonly site: string;
  readonly line: number;
  readonly token: string;
  readonly creates: string;
  readonly creator: string;
}

/** Every forward edge of a sequential change set, in group order. */
function forwardEdges(context: RuleContext): Promise<ForwardEdge[]> {
  let edges = edgesByRun.get(context);
  if (edges === undefined) {
    edges = collectForwardEdges(context);
    edgesByRun.set(context, edges);
  }
  return edges;
}

/** The forward edges of each run, shared by the three rules that read them. */
const edgesByRun = new WeakMap<RuleContext, Promise<ForwardEdge[]>>();

async function collectForwardEdges(context: RuleContext): Promise<ForwardEdge[]> {
  const order = new Map(context.changes.groups.map((group, index) => [group.id, index]));
  const creations = context.changes.changes
    .filter((change) => change.kind === 'create' && change.group !== undefined)
    .map((change) => ({
      path: change.path,
      group: change.group ?? '',
      index: order.get(change.group ?? '') ?? 0,
    }));
  const edges: ForwardEdge[] = [];
  for (const [index, group] of context.changes.groups.entries()) {
    const later = creations.filter((creation) => creation.index > index);
    if (later.length === 0) continue;
    for (const step of context.changes.inGroup(group.id)) {
      if (step.kind === 'delete') continue;
      if (isJsFile(step.path)) {
        for (const { specifier, line } of await introducedSpecifiers(context, step)) {
          const leaf = basename(specifier.split(/[?#]/)[0] ?? specifier);
          if (!isJsFile(leaf)) continue;
          for (const creation of later.filter((candidate) => basename(candidate.path) === leaf)) {
            edges.push({
              kind: 'import',
              group: group.id,
              site: step.path,
              line,
              token: specifier,
              creates: creation.path,
              creator: creation.group,
            });
          }
        }
      }
      if (manifestKind(step.path) !== undefined) {
        const text = textContent(await step.after()) ?? '';
        for (const reference of await introducedReferences(context, step, text)) {
          for (const creation of later.filter((candidate) =>
            reference.matcher.matches(candidate.path)
          )) {
            edges.push({
              kind: 'registration',
              group: group.id,
              site: step.path,
              line: reference.line + 1,
              token: reference.token,
              creates: creation.path,
              creator: creation.group,
            });
          }
        }
      }
    }
  }
  return edges;
}

function isDeclared(context: RuleContext, edge: ForwardEdge): boolean {
  const group = context.changes.group(edge.group);
  return (
    group !== undefined &&
    stagedDependencies(group).some((d) => d.file === edge.site && d.creates === edge.creates)
  );
}

function forwardRule(
  id: 'forward-import' | 'forward-registration',
  kind: ForwardEdge['kind']
): Rule {
  return {
    id,
    severity: 'error',
    async check(context) {
      if (!context.sequential) return [];
      return (await forwardEdges(context))
        .filter((edge) => edge.kind === kind && !isDeclared(context, edge))
        .map((edge) => ({
          path: edge.site,
          line: edge.line,
          group: edge.group,
          message:
            `"${edge.token}" names ${edge.creates}, which the later group ${edge.creator} creates, ` +
            'so the groups before it do not build alone. Reorder the groups, move the reference ' +
            `into ${edge.creator}, or declare the staged dependency { file: "${edge.site}", ` +
            `creates: "${edge.creates}" } on ${edge.group}.`,
        }));
    },
  };
}

const unusedStaged: Rule = {
  id: 'staged-dependency-unused',
  severity: 'warning',
  async check(context) {
    if (!context.sequential) return [];
    const edges = await forwardEdges(context);
    return context.changes.groups.flatMap((group) =>
      stagedDependencies(group)
        .filter(
          (declared) =>
            !edges.some(
              (edge) =>
                edge.group === group.id &&
                edge.site === declared.file &&
                edge.creates === declared.creates
            )
        )
        .map((declared) => ({
          path: declared.file,
          group: group.id,
          message: `The staged dependency on ${declared.creates} matches no reference from ${declared.file} to a file a later group creates. Remove it.`,
        }))
    );
  },
};

export const registrationRules: readonly Rule[] = [
  sortedLists,
  unregisteredModule,
  danglingRegistration,
  forwardRule('forward-import', 'import'),
  forwardRule('forward-registration', 'registration'),
  unusedStaged,
];
