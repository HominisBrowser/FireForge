<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Source workflow

In source mode the fork's changes are ordinary files tracked by git. This page covers how they map onto Firefox, how you change an upstream file, how you move to another Firefox version, and how you publish the changes as a patch queue. [getting-started.md](getting-started.md) shows the daily loop.

## The mapping

`src/<path>` supplies the Firefox file `<path>`. So `src/browser/base/content/browser.js` is `browser/base/content/browser.js` in the engine, the Firefox source tree FireForge builds in.

- A **created file** has a path that Firefox does not have. Create it and go on; it needs nothing else.
- An **override** replaces a file that Firefox has. It needs an override record, which says which upstream version the edit started from.

The project owns what git sees under `src/`: tracked files, and untracked files that git does not ignore. Untracked files that systems and editors leave behind (`.DS_Store`, `Thumbs.db`, `*~`, swap files) are passed over. `src/.gitattributes` and `src/.gitignore` configure git and do not reach the engine.

Edit the files under `src/`, never the files inside a [workspace](workspaces.md).

The names of the directories and the Firefox commit are set under [`source`](configuration.md#source) in `fireforge.json`.

## Declaring an upstream file: `override`

```sh
npx fireforge override browser/base/content/browser.js
$EDITOR src/browser/base/content/browser.js
```

`override` writes the record and copies the upstream file to `src/<path>`. If you edited a file there before you declared it, the command refuses. Move the file aside, run `override`, and put the edit back.

- `--delete` declares that the project deletes the upstream file.
- `--component <name>` names the component the change belongs to. The upstream changes of one component form one [group](#groups). The default is the top directory of the path.
- `--classification registration` is the default. It stands for wiring an addition into Firefox, such as a line in a `jar.mn`.
- `--classification exception --adr <path>` stands for a reviewed change to what Firefox does. The decision record at `<path>` must exist in the project.

The record lies at `.fireforge-sources/overrides/<path>.json`:

```json
{
  "base": {
    "blob": "8c3f0d2a5e1b4c7d9f6a2b0e3d5c7a9b1e4f6d8c",
    "commit": "3f1c7b2d9e0a4c6f8b1d3e5a7c9f0b2d4e6a8c1f",
    "mode": "100644"
  },
  "classification": "registration",
  "component": "browser",
  "kind": "override"
}
```

`base` identifies the upstream file. `kind` is `override` or `delete`.

To change the component, the classification or the decision record later, add `--update`:

```sh
npx fireforge override gfx/wr/webrender/src/print_tree.rs --update --component gfx-diagnostics
```

`--update` leaves the owned file and `base` as they are. With `--classification registration` and no `--adr`, the record loses its decision record.

## Giving a file back: `restore`

```sh
npx fireforge restore browser/base/content/browser.js
```

`restore` removes the record and the owned file, and the next build uses the upstream file. It refuses while the owned file has uncommitted edits. `--discard` drops them.

## Reading an upstream file: `upstream`

```sh
npx fireforge upstream toolkit/mozapps/extensions/AddonManager.sys.mjs
npx fireforge upstream --list toolkit/mozapps/extensions
```

`upstream <path>` prints the file as the pinned Firefox holds it, also when the project overrides it. `--out <file>` writes it to a file, which a binary file needs. `--list` prints the names in a directory; `.` is the top. The host must have the pinned Firefox (`fireforge download`).

## `status` and `verify`

```sh
npx fireforge status
npx fireforge verify
```

`status` counts the owned paths and lists the problems below, each with the command that fixes it. `--groups` lists the groups. `--json` names every path. `status --check` exits 1 while there is a problem.

`verify` reports the same problems and exits 2 when it finds one.

| Code                 | Meaning                                                  |
| -------------------- | -------------------------------------------------------- |
| `undeclared`         | An upstream file edited without an override record       |
| `stale`              | A record whose base is not the pinned upstream file      |
| `orphaned`           | A record without its owned file                          |
| `adr-missing`        | A record whose decision record does not exist            |
| `ignored`            | A file that git ignores, so a commit would not hold it   |
| `filtered`           | A file whose bytes git attributes could change on commit |
| `unmerged`           | An unresolved merge conflict                             |
| `tombstone-has-file` | A `delete` record with an owned file                     |
| `case-collision`     | Two paths that differ only in case                       |
| `unsupported-kind`   | A link, submodule or directory where a file belongs      |
| `path-conflict`      | A file where upstream has a directory, or the reverse    |
| `invalid-path`       | A path that cannot be owned                              |
| `invalid-record`     | A record that cannot be read                             |

`export` and `rebase` refuse while there is any problem. Builds and tests refuse only for the last seven, because these leave open what the file should hold.

## Groups

Every owned path is in exactly one group. Lint findings name groups, and so do `patchLint.waivers`, `patchPolicy.scopeRules` and `patchPolicy.reservedRanges`. An export writes each group of paths under `src/` as one patch.

| Group                                         | ID                                                       |
| --------------------------------------------- | -------------------------------------------------------- |
| The upstream changes of a component           | The component, as the override records spell it          |
| Created files that match `exportQueue.groups` | The `name` of the first entry that matches               |
| The remaining created files, by directory     | `created-<directory>`, such as `created-browser-modules` |
| The files a Furnace component deploys         | The component's tag, such as `moz-my-widget`             |

```sh
npx fireforge status --groups
```

```
214 owned path(s) in 3 group(s), and 1 Furnace component(s)
  ui-sidebar  component  3 path(s)
  created-browser-modules  created  180 path(s)
  ui-tiles  created  31 path(s)
  moz-my-widget  furnace  2 path(s)
```

The remaining created files are grouped from the top. When they fit `exportQueue.maxGroupBytes` together (1 MiB by default), they are one group, `created-root`. Otherwise each directory is judged the same way: it is one group when its files fit, and is split into its own files and its subdirectories when they do not. A growing file can therefore split a group.

Two groups cannot have the same ID (`source-group-name-collision`). Rename the component or the `exportQueue` group. For two directories whose names differ only in case or separators, put one into a group of its own.

## Writing a patch queue: `export`

```sh
npx fireforge export
npx fireforge export --out ../mybrowser-patches/patches
```

`export` writes one patch per [group](#groups) of the paths under `src/`. The default directory is `patches/`. The directory must be empty or hold nothing but an exported queue, which is replaced.

Before it replaces anything, `export` applies the new queue to the pristine Firefox. The result must be exactly the source that this checkout builds.

- The patches of the components come first, then those of the created files. Within each part they are ordered by ID.
- A patch is named after its group's ID, in lowercase and with hyphens. An ID like `012-ui-sidebar.patch` gives the name `ui-sidebar`. A name must start with a letter (`source-group-unexportable`).
- The manifest carries the tier of each group and its waivers from `patchLint.waivers`. Tiers are set under [`exportQueue`](configuration.md#exportqueue).
- The files Furnace deploys are not in the queue. They come from `components/` and `furnace.json`.

### Publishing as a patch queue

A repository that others build from needs these files of the project:

- `patches/`, as `export` writes it
- `configs/`
- `components/` and `furnace.json`, when the project has components
- `fireforge.json`, with `"mode": "patches"` and without the `source` block

[patch-workflow.md](patch-workflow.md) shows how others build it.

## Moving to another Firefox version: `rebase`

```sh
npx fireforge rebase --to 140.10.0esr
```

`src/`, the override records and `fireforge.json` must be committed. `rebase` downloads the new version and merges every owned file: the old upstream file is the base, and your file and the new upstream file are the two sides. It updates `src/`, the records and the version in `fireforge.json`. Review it with `git diff`, and undo it with git.

A conflict looks like a git conflict: `git status` lists the file as unmerged, and `git checkout --ours` or `--theirs` takes one side. `ours` is your version, `theirs` the new Firefox's. Overlapping changes to a text file leave conflict markers. In every other conflict your version stays as it is: a binary file, a file that one side deleted, or a file that you created and the new Firefox also has. `rebase` then exits 10. Resolve the files and commit:

```sh
$EDITOR src/browser/base/content/browser.js
git add src/browser/base/content/browser.js
npx fireforge status
git commit -am "Rebase onto 140.10.0esr"
```

`rebase` does not touch the copies in `components/overrides/`. Compare each with the new upstream file, then set its `baseVersion` in `furnace.json`. Until then `furnace validate` fails with `override-base-version-drift`.

To build on a release candidate, name its build: `--to 140.10.0esr --candidate build2`. To go from the candidate to the release, name the same version without `--candidate`. A `firefox.sha256` set for the candidate stays. If the release was made from another build, pass its digest with `--sha256`.

## The merge driver

Two branches can each override the same upstream file for the first time. Plain git then sees two unrelated files and reports a conflict over the whole file. FireForge's merge driver merges them against the upstream file instead.

The first `override` in a repository configures the driver in its git config, which all its worktrees share. In a fresh clone, run:

```sh
npx fireforge merge-driver install
```

`src/.gitattributes`, which `setup` writes, routes the owned files through the driver:

```
* -text
* merge=fireforge
```

- The driver needs Git 2.44 or later.
- It cannot help where git names no single ancestor commit, for example in a merge with several merge bases or in `git am -3`. You then get git's usual conflict.
- It runs the FireForge in `node_modules` of the worktree, else that of the main checkout, else the one on `PATH`. If that one cannot run, git merges the file as text.

`fireforge doctor` reports a driver that is missing or differs from the one this FireForge configures.

## Materialization

Builds and tests run in a workspace: a Firefox checkout with its build, which FireForge keeps on the host ([workspaces.md](workspaces.md)). Before a command uses a workspace, it _materializes_ the project there: the engine becomes the pinned Firefox plus your owned files. Then it deploys the [Furnace components](furnace.md#deploying).

- Only files that differ are written.
- A file that the checkout does not own gets its upstream content back.
- An interrupted materialization is undone before the next one.

FireForge overwrites a file only when it knows where its content comes from. If somebody else changed the file in the workspace, the command stops with `materialize-drift` and lists it:

```
Engine files changed outside FireForge; materialization would overwrite them:
  browser/base/content/browser.js
```

Save what you need from it. Then reset the workspace, which keeps its build, and run the command again:

```sh
npx fireforge workspace repair w1
```
