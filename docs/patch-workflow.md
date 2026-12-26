<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Patch workflow

In patch mode the fork's changes are a queue of patch files under `patches/`. It is the form for publishing a fork: others download Firefox, apply the queue and build. The changes themselves are written in a [source-mode](source-workflow.md) project, which exports the queue.

## Building from a queue

```sh
npx fireforge download
npx fireforge bootstrap
npx fireforge import
npx fireforge build
npx fireforge run
```

`download` puts the pinned Firefox into `engine/`. `import` applies the queue to it. The build also deploys the [Furnace components](furnace.md), if the project has any. `fireforge package` then makes a package to install.

`check`, `test` and `gate` work in patch mode too. `override`, `restore`, `export` and `rebase` need a source-mode project.

## Applying the queue: `import`

After `import`, every file the queue touches holds what the queue says. Edits in other files of `engine/` stay.

- **An edited queue file.** `import` refuses to overwrite an edit that no patch holds (`engine-unexported-edits`). `--force` overwrites it and saves a [recovery snapshot](#recovery-snapshots) first.
- **A patch that does not apply** (`patch-failed`). Either `engine/` is not at the pinned Firefox, or the queue was made for another version. For the first, run `fireforge download --force`, then `import` again. For the second, rebase the source-mode project and export the queue again.

### Recovery snapshots

`import --force` and `download --force` save the edits in `engine/` before they overwrite them. A snapshot is a commit in the git repository of `engine/`, and the newest 20 are kept. Files that git ignores are not in it.

```sh
git -C engine for-each-ref refs/fireforge/recovery/
git -C engine diff HEAD <ref> -- browser/base/content/browser.js
git -C engine checkout <ref> -- browser/base/content/browser.js
```

`<ref>` is a name from the first command. `download --force` also prints it.

## The state of `engine/`: `status` and `verify`

```sh
npx fireforge status
npx fireforge verify
```

`status` counts the files the queue touches and lists what is not in order. `--groups` lists the patches, and `--json` names every path. `status --check` exits 1 when anything is listed.

| Code             | Meaning                                                    | What to do                                       |
| ---------------- | ---------------------------------------------------------- | ------------------------------------------------ |
| `unapplied`      | The queue changes the file, and `engine/` holds upstream's | `fireforge import`                               |
| `outdated`       | `engine/` holds what an earlier import wrote               | `fireforge import`                               |
| `unexported`     | A queue file edited in `engine/`                           | `fireforge import --force`, which drops the edit |
| `missing`        | A queue file that is not in `engine/`                      | `fireforge import --force`                       |
| `unmanaged`      | A changed file that no patch holds                         | Remove the edit, or make it in source mode       |
| `does-not-apply` | A patch that does not apply                                | See [`import`](#applying-the-queue-import)       |

`verify` checks the stored queue: the manifest, every patch file, and that the patches apply. It exits 6 when it finds a fault.

## The queue

```
patches/
  patches.json
  001-branding-assets.patch
  002-ui-sidebar.patch
```

A patch file is plain `git diff` output, with binary files as `GIT binary patch` sections. A renamed file is a deletion and an addition.

`patches.json`, the manifest, lists the patches in the order they apply:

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
      "order": 2,
      "name": "ui-sidebar",
      "description": "The sidebar panel",
      "lintIgnore": [
        { "rule": "large-patch-lines", "max": 1800, "reason": "Reviewed: one feature" }
      ]
    }
  ]
}
```

- `order` and `name` give the file name: `001-branding-assets.patch`. The numbers may have gaps. A name is lowercase words with hyphens, and its first word is the patch's category.
- `firefox` is the version the queue was made for. A patch made for another one has its own `firefox`.
- `tier: "branding"` gives the patch the larger [size bands](quality.md#size-bands).
- `lintIgnore` holds the [waivers](quality.md#waivers) of the patch.
- `source` identifies the project state that an exported queue was made from.

`fireforge export` writes all of this. A queue kept by hand can also have these fields:

- `stagedDependencies` of a patch names a `file` in it that imports or registers a file which a later patch `creates`.
- `retired` lists the `order` and `name` of deleted patches. No other patch may take such a number.
