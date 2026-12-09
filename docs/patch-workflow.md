<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Patch workflow

Patch mode (`"mode": "patches"` in `fireforge.json`) is the public distribution workflow for FireForge: a fork maintained in [source mode](source-workflow.md) exports its changes as a numbered series of `.patch` files under `patches/` (`fireforge export`), and downstream users or CI download the pinned Firefox source, apply the queue, and build it.

Authoring, linting, rebasing, and gating live in source mode ([source-workflow.md](source-workflow.md)).

## The queue

`patches/` holds one `.patch` file per patch and a manifest, `patches.json`:

```
patches/
  patches.json
  001-branding-assets.patch
  010-ui-sidebar.patch
  012-ui-toolbar.patch
```

A patch file is plain `git diff` output: `a/` and `b/` prefixes, three lines of context, full blob ids, binary files as `GIT binary patch` sections, and no rename detection (a rename is a deletion plus an addition). The same change always gives the same bytes.

The manifest records which patches exist, their order, and metadata:

```json
{
  "version": 2,
  "firefox": { "product": "firefox-esr", "version": "140.9.0esr" },
  "patches": [
    {
      "order": 1,
      "name": "branding-assets",
      "description": "Logos, icons and brand strings",
      "tier": "branding"
    },
    {
      "order": 10,
      "name": "ui-sidebar",
      "description": "The sidebar panel",
      "lintIgnore": [
        "file-too-large",
        { "rule": "large-patch-lines", "max": 1800, "reason": "Reviewed: one feature" }
      ],
      "stagedDependencies": [
        {
          "file": "browser/base/content/browser-sidebar.js",
          "creates": "browser/modules/Sidebar.sys.mjs"
        }
      ]
    },
    { "order": 12, "name": "ui-toolbar", "description": "Toolbar buttons" }
  ],
  "retired": [{ "order": 11, "name": "ui-old-toolbar", "reason": "Folded into ui-toolbar" }]
}
```

- `name`: lowercase words joined by hyphens. The first word is the patch's category (`ui`, `branding`).
- `order`: the position in the apply order. Gaps are allowed unless `patchPolicy.allowGaps` is `false`. The file name follows from order and name: `<order padded to three digits>-<name>.patch`.
- `firefox`: the Firefox release the queue was last verified against. A patch whose stamp differs carries its own `firefox` field.
- `tier`: `branding` holds the patch to the larger branding size bands of the size rules.
- `lintIgnore`: waivers carried over from `patchLint.waivers` on export ([quality.md](quality.md#waivers)).
- `stagedDependencies`: `file`, in this patch, imports or registers `creates`, which a later patch creates.
- `retired`: orders that belonged to deleted patches and stay taken.

FireForge reads a manifest with `"version": 1` (rows carrying `filename`, `category` and `filesAffected`) and writes version 2 on export.

## Generating the queue (from source mode): `export`

In a source-mode repository, `fireforge export` generates `patches/patches.json` and the `.patch` series directly from `src/`, `components/`, and `exportQueue` configuration ([source-workflow.md](source-workflow.md#writing-a-patch-queue-export)):

```sh
npx fireforge export --out ../mybrowser-patches/patches
```

## Applying and building the queue (in patch mode)

```sh
npx fireforge download
npx fireforge import
npx fireforge build
npx fireforge run
npx fireforge package
```

### `import`

Every file the queue touches ends up holding what the queue leaves there. Other edits in `engine/` are kept. `import` refuses to overwrite edits in the queue's files that no patch accounts for; `--force` overwrites them after saving a recovery snapshot. `--until <patch>` applies the queue up to and including that patch.

If a patch does not apply cleanly, regenerate the patch queue from the source-mode repository with `fireforge export` after rebasing or updating `src/`, or pass `--force` / `download --force` to reset `engine/`.

### Recovery snapshots

Before a destructive engine operation (`import --force`, `download --force`), FireForge saves the working tree of `engine/` as a commit under `refs/fireforge/recovery/<time>-<label>-<id>` in the engine's git repository and prints the ref. The newest 20 are kept. The repository's index, HEAD and branches do not move.

```sh
git -C engine for-each-ref refs/fireforge/recovery/
git -C engine diff HEAD refs/fireforge/recovery/<ref> -- browser/base/content/browser.js
git -C engine checkout refs/fireforge/recovery/<ref> -- browser/base/content/browser.js
```

## Inspecting state: `status`

`fireforge status` counts the owned paths and their patches (`--groups` lists the patches, `--json` every path with its patch) and lists these states:

| Code             | Meaning                                                                   | Fix                                                                     |
| ---------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `unexported`     | Edited in `engine/` since its patch was written                           | `fireforge import --force` or regenerate from source mode with `export` |
| `unmanaged`      | Changed in `engine/`, and no patch holds it                               | Remove the edit in `engine/` or author it in source mode                |
| `unapplied`      | The queue changes it, and the engine holds the upstream state             | `fireforge import`                                                      |
| `outdated`       | The engine holds what an earlier import wrote; the queue moved since      | `fireforge import`                                                      |
| `missing`        | Absent from the engine where the queue, or the last import, leaves a file | `fireforge import --force`                                              |
| `session-paused` | An earlier import did not finish cleanly                                  | Re-run `fireforge import` (or `import --force`) with a clean queue      |
| `does-not-apply` | A patch does not apply cleanly to `engine/`                               | Regenerate the patch queue from source mode with `fireforge export`     |
