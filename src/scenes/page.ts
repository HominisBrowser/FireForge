// SPDX-License-Identifier: EUPL-1.2
/**
 * The page a person reads a comparison on: every scene that differs with its
 * picture before and after side by side, changed scenes first and the largest
 * change first, volatile ones folded away at the end. Where variants are
 * declared, a scene and its variants share one row. A renamed scene is one
 * row of its own list, with both names and its one picture, and a scene with
 * a small difference is listed after the rows that differ, with the region
 * outlined, so that a look can rule it in or out.
 *
 * The page is one file with no resource of its own beyond the pictures, which
 * it names where they are: relative to the page when they lie beside or below
 * it, by `file:` URL otherwise. Pictures load as they scroll into view.
 */
import { isAbsolute, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import { DENSE, sceneFile, type ScenesDocument } from './compare.js';

const escapeHtml = (text: string): string =>
  text.replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char
  );

/** How the page names a picture: relative to its own directory when that reaches it without climbing. */
function reference(pageDir: string, file: string): string {
  const path = relative(pageDir, file);
  return path === '' || path.startsWith('..') || isAbsolute(path)
    ? pathToFileURL(file).href
    : path.split(sep).map(encodeURIComponent).join('/');
}

const percent = (ratio: number): string =>
  `${(ratio * 100).toFixed(ratio < 0.01 ? 3 : 2).replace(/\.?0+$/, '')}%`;

const STYLE = `
:root { color-scheme: light dark; --ink: #1b1d21; --soft: #5c6470; --line: #d5d9e0; --ground: #f5f6f8; --card: #fff; --mark: #d6006f; }
@media (prefers-color-scheme: dark) { :root { --ink: #e8eaee; --soft: #9aa3b0; --line: #343a44; --ground: #15171b; --card: #1e2127; --mark: #ff5fae; } }
* { box-sizing: border-box; }
body { margin: 0; padding: 24px; background: var(--ground); color: var(--ink); font: 14px/1.45 system-ui, sans-serif; }
h1 { margin: 0 0 4px; font-size: 20px; }
h2 { margin: 32px 0 12px; font-size: 16px; }
h3 { margin: 0; font-size: 14px; font-family: ui-monospace, monospace; overflow-wrap: anywhere; }
p { margin: 4px 0; }
.soft, figcaption, .figures { color: var(--soft); }
.finding { color: var(--mark); }
nav { display: flex; flex-wrap: wrap; gap: 8px 16px; margin: 12px 0; }
a { color: inherit; }
article { margin: 0 0 16px; padding: 12px; background: var(--card); border: 1px solid var(--line); border-radius: 6px; }
.looks { display: flex; flex-wrap: wrap; gap: 16px; }
.looks > section { flex: 1 1 280px; min-width: 0; }
h4 { margin: 8px 0 0; font: inherit; font-family: ui-monospace, monospace; overflow-wrap: anywhere; }
.pair { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 12px; margin-top: 8px; }
figure { margin: 0; min-width: 0; }
figcaption { margin-bottom: 4px; font-size: 12px; }
.shot { position: relative; display: inline-block; max-width: 100%; line-height: 0; border: 1px solid var(--line); }
.shot img { display: block; max-width: 100%; height: auto; }
.box { position: absolute; outline: 2px solid var(--mark); pointer-events: none; }
body:has(#mark:not(:checked)) .box { display: none; }
details > summary { margin: 32px 0 12px; font-size: 16px; font-weight: 600; cursor: pointer; }
`;

/** The region of a picture that changed, and the size of the picture it is measured in. */
interface Mark {
  box: readonly number[];
  size: readonly number[];
}

/** One picture of a scene, linked to its file, with the changed region outlined when there is one. */
function shot(caption: string, source: string, mark?: Mark): string {
  const [x = 0, y = 0, wide = 0, high = 0] = mark?.box ?? [];
  const [width = 1, height = 1] = mark?.size ?? [];
  const at = (part: number, whole: number): string => `${((part / whole) * 100).toFixed(3)}%`;
  const outline =
    mark === undefined
      ? ''
      : `<span class="box" style="left:${at(x, width)};top:${at(y, height)};width:${at(wide, width)};height:${at(high, height)}"></span>`;
  const src = escapeHtml(source);
  return (
    `<figure><figcaption>${escapeHtml(caption)}</figcaption>` +
    `<a class="shot" href="${src}"><img loading="lazy" decoding="async" alt="${escapeHtml(caption)}" src="${src}">${outline}</a></figure>`
  );
}

/**
 * The scene a picture belongs to: its name without one trailing `-<variant>`,
 * the longest declared variant that fits. A name that ends in none, or that
 * would be empty without it, is its own scene's plain picture.
 *
 * @param name - The picture's name
 * @param variants - The declared variants
 */
export function sceneOf(
  name: string,
  variants: readonly string[]
): { scene: string; variant: string | undefined } {
  const variant = variants
    .filter((suffix) => name.length > suffix.length + 1 && name.endsWith(`-${suffix}`))
    .sort((a, b) => b.length - a.length)[0];
  return { scene: variant === undefined ? name : name.slice(0, -variant.length - 1), variant };
}

/** What the page needs to show one row per scene (or a gallery when no baseline exists). */
export interface SceneRows {
  /** The declared variants, in the order a row shows their pictures after the plain one. */
  variants?: readonly string[];
  /** Every picture of the set that is judged: a row names the ones that are the same. */
  names: readonly string[];
}

/** One picture as the page shows it. */
interface Picture {
  name: string;
  figures: string;
  shots: string[];
}

/** A picture under its name: what happened to it, and how it looks before and after. */
const body = (heading: string, { name, figures, shots }: Picture): string =>
  `<${heading}>${escapeHtml(name)}</${heading}><p class="figures">${escapeHtml(figures)}</p>` +
  `<div class="pair">${shots.join('')}</div>`;

/** A renamed scene: both names over its one picture. */
const renamedRow = (from: string, to: string, source: string): string =>
  `<article>${body('h3', {
    name: `${from} → ${to}`,
    figures: 'renamed: the same picture under another name',
    shots: [shot('picture', source)],
  })}</article>`;

/** One card per scene: its pictures in the declared order, under the names of those that are the same. */
function sceneRows(
  pictures: Picture[],
  rows: { variants: readonly string[]; names: readonly string[] },
  listed: ReadonlySet<string>
): string[] {
  const place = ({ name }: Picture): number =>
    rows.variants.indexOf(sceneOf(name, rows.variants).variant ?? '');
  const scenes = new Map<string, Picture[]>();
  for (const picture of pictures) {
    const { scene } = sceneOf(picture.name, rows.variants);
    scenes.set(scene, [...(scenes.get(scene) ?? []), picture]);
  }
  return [...scenes].map(([scene, looks]) => {
    const same = rows.names.filter(
      (name) => !listed.has(name) && sceneOf(name, rows.variants).scene === scene
    );
    return (
      `<article><h3>${escapeHtml(scene)}</h3>` +
      (same.length === 0 ? '' : `<p class="figures">the same: ${escapeHtml(same.join(', '))}</p>`) +
      `<div class="looks">${looks
        .sort((a, b) => place(a) - place(b))
        .map((look) => `<section>${body('h4', look)}</section>`)
        .join('')}</div></article>`
    );
  });
}

/** What the page shows of each class of scene, one picture card each. */
interface ScenePictures {
  changed: Picture[];
  resized: Picture[];
  added: Picture[];
  removed: Picture[];
  small: Picture[];
  volatile: Picture[];
}

/** The picture cards of a comparison, each with its before and after named relative to the page. */
function scenePictures(document: ScenesDocument, pageDir: string): ScenePictures {
  const before = (name: string): string =>
    reference(pageDir, sceneFile(document.before ?? '', name));
  const after = (name: string): string => reference(pageDir, sceneFile(document.after, name));
  const card = (name: string, figures: string, shots: string[]): Picture => ({
    name,
    figures,
    shots,
  });
  const both = (name: string, mark?: Mark, from?: string): string[] => [
    shot('before', before(from ?? name)),
    shot('after', after(name), mark),
  ];
  /** What a scene that took another name says first: where its before picture comes from. */
  const lead = (scene: { from?: string | undefined }): string =>
    scene.from === undefined ? '' : `renamed from ${scene.from}; `;
  const stability = (name: string): string => {
    const entry = document.history?.[name];
    return entry === undefined
      ? ''
      : `; historically unstable (${entry.distinct} distinct hashes across ${entry.sets} stored runs)`;
  };

  const changed = document.changed.map((scene) => {
    const where =
      scene.box === null
        ? ''
        : `, within ${scene.box[2] ?? 0}×${scene.box[3] ?? 0} at ${scene.box[0] ?? 0},${scene.box[1] ?? 0}`;
    const figures =
      lead(scene) +
      (scene.ratio === null
        ? (scene.note ?? 'compared byte for byte')
        : `${percent(scene.ratio)} of the pixels differ (${scene.pixels ?? 0})${where}` +
          (scene.size === null ? '' : `; ${scene.size.join('×')}`)) +
      stability(scene.name);
    const mark =
      scene.box === null || scene.size === null ? undefined : { box: scene.box, size: scene.size };
    return card(scene.name, figures, both(scene.name, mark, scene.from));
  });
  const resized = document.resized.map((scene) =>
    card(
      scene.name,
      `${lead(scene)}resized from ${scene.before.join('×')} to ${scene.after.join('×')}${stability(scene.name)}`,
      both(scene.name, undefined, scene.from)
    )
  );
  const added = document.added.map((name) =>
    card(name, 'added: not in the set before', [shot('after', after(name))])
  );
  const removed = document.removed.map((name) =>
    card(name, 'removed: not in the set after', [shot('before', before(name))])
  );
  const small = document.small.map((scene) =>
    card(
      scene.name,
      `${lead(scene)}small difference: ${percent(scene.ratio)} of the pixels differ (${scene.pixels}), within ${scene.box[2] ?? 0}×${scene.box[3] ?? 0} at ${scene.box[0] ?? 0},${scene.box[1] ?? 0}; ${scene.size.join('×')}${stability(scene.name)}`,
      both(scene.name, { box: scene.box, size: scene.size }, scene.from)
    )
  );
  const volatilePictures = document.volatile.map((scene) =>
    card(
      scene.name,
      scene.kind === 'changed' && scene.ratio !== null
        ? `${lead(scene)}volatile; ${percent(scene.ratio)} of the pixels differ`
        : `${lead(scene)}volatile; ${scene.kind}`,
      [
        ...(scene.kind === 'added' ? [] : [shot('before', before(scene.from ?? scene.name))]),
        ...(scene.kind === 'removed' ? [] : [shot('after', after(scene.name))]),
      ]
    )
  );
  return {
    changed,
    resized,
    added,
    removed,
    small,
    volatile: volatilePictures,
  };
}

/**
 * The page of a comparison.
 *
 * @param document - The comparison
 * @param pageDir - The directory the page is written to, which its picture paths are relative to
 * @param rows - Given, the pictures of a scene share one row; absent, each picture has its own
 */
export function renderScenesPage(
  document: ScenesDocument,
  pageDir: string,
  rows?: SceneRows
): string {
  const { counts } = document;
  const from = document.baseline?.slice(0, 12) ?? document.before ?? 'nothing';
  const after = (name: string): string => reference(pageDir, sceneFile(document.after, name));
  const variantRows =
    rows?.variants === undefined ? undefined : { variants: rows.variants, names: rows.names };
  const title = document.lane === null ? 'Scenes' : `Scenes of lane ${document.lane}`;
  if (document.before === null && document.baseline === null) {
    const gallery = (rows?.names ?? []).map((name): Picture => ({
      name,
      figures: 'captured (no baseline)',
      shots: [shot('after', after(name))],
    }));
    const cards =
      variantRows === undefined
        ? gallery.map((one) => `<article>${body('h3', one)}</article>`)
        : sceneRows(gallery, variantRows, new Set(rows?.names ?? []));
    return [
      '<!doctype html>',
      '<html lang="en"><head><meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      `<title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body>`,
      `<h1>${escapeHtml(title)}</h1>`,
      `<p>${counts.after} captured scene(s); no baseline to compare them with.</p>`,
      ...(cards.length === 0
        ? ['<p>No scenes captured.</p>']
        : ['<h2 id="captured">Captured</h2>', ...cards]),
      '</body></html>',
      '',
    ].join('\n');
  }
  const {
    changed,
    resized,
    added,
    removed,
    small,
    volatile: volatilePictures,
  } = scenePictures(document, pageDir);
  const renamed = document.renamed.map(({ from, to }) => renamedRow(from, to, after(to)));
  const differing = [...changed, ...resized, ...added, ...removed];
  const listed = new Set([
    ...[...differing, ...small, ...volatilePictures].map((picture) => picture.name),
    ...document.renamed.map((pair) => pair.to),
  ]);
  const layout = (pictures: Picture[]): string[] =>
    variantRows === undefined
      ? pictures.map((one) => `<article>${body('h3', one)}</article>`)
      : sceneRows(pictures, variantRows, listed);
  const volatile = layout(volatilePictures);
  // A renamed scene needs no look beyond its names: it follows what differs.
  const apart: [string, string, string[]][] = [
    ['small', 'Small differences', layout(small)],
    ['renamed', 'Renamed', renamed],
  ];
  const sections: [string, string, string[]][] =
    variantRows === undefined
      ? [
          ['changed', 'Changed', layout(changed)],
          ['resized', 'Resized', layout(resized)],
          ['added', 'Added', layout(added)],
          ['removed', 'Removed', layout(removed)],
          ...apart,
        ]
      : [['changed', 'Rows that differ', layout(differing)], ...apart];
  const inRows =
    variantRows === undefined
      ? '.'
      : `; ${document.differing} differ in ${sections[0]?.[2].length ?? 0} row(s).`;
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body>`,
    `<h1>${escapeHtml(title)}</h1>`,
    `<p>${counts.after} scenes compared with ${escapeHtml(from)}: ${counts.changed} changed, ${counts.resized} resized, ${counts.added} added, ${counts.removed} removed, ${counts.renamed} renamed, ${counts.small} small, ${counts.volatile} volatile, ${counts.same} the same${inRows}</p>`,
    `<p class="soft">A pixel differs when a channel differs by more than ${document.tolerance.channel}; a scene has changed when more than ${percent(document.tolerance.ratio)} of its pixels differ, or when at least ${DENSE.pixels} of them differ and fill ${percent(DENSE.density)} or more of the rectangle holding them; any other scene with differing pixels is a small difference.</p>`,
    ...document.findings.map((finding) => `<p class="finding">${escapeHtml(finding)}</p>`),
    '<nav>',
    ...sections
      .filter(([, , cards]) => cards.length > 0)
      .map(([id, label, cards]) => `<a href="#${id}">${label} (${cards.length})</a>`),
    ...(volatile.length > 0 ? [`<a href="#volatile">Volatile (${volatile.length})</a>`] : []),
    '<label><input type="checkbox" id="mark" checked> Outline the changed region</label>',
    '</nav>',
    ...(document.differing === 0 ? ['<p>No scene differs.</p>'] : []),
    ...sections
      .filter(([, , cards]) => cards.length > 0)
      .flatMap(([id, label, cards]) => [
        `<h2 id="${id}">${label} (${cards.length})</h2>`,
        ...cards,
      ]),
    ...(volatile.length > 0
      ? [
          `<details id="volatile"><summary>Volatile (${volatile.length})</summary>`,
          ...volatile,
          '</details>',
        ]
      : []),
    '</body></html>',
    '',
  ].join('\n');
}
