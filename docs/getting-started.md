<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Getting started

This page takes you from an empty directory to a built, running fork, then shows the loop you repeat every day. It covers both ways a project can store its changes:

- **Source mode** (default): your changes are ordinary files under `src/`, tracked by git. `src/<path>` supplies the Firefox file `<path>`. FireForge builds them in a workspace it keeps on the host, and can write a patch queue from them whenever you want one.
- **Patch mode**: public patch-queue distribution. A source-mode repository exports `.patch` files under `patches/`, and a patch-mode checkout downloads Firefox, imports the queue, and builds from `engine/`.

Use source mode for authoring, testing, rebasing, and gating; use patch mode for publishing and building a patch queue.

## Requirements

- Node.js 22.22.2 or later
- Git
- Python 3
- The Firefox platform build tools: the Xcode command line tools on macOS, the `build-essential` packages on Linux, Visual Studio Build Tools on Windows. `fireforge bootstrap` installs the rest.
- Watchman, only for `fireforge watch`
- Disk: a built Firefox takes tens of gigabytes. In source mode each further workspace costs that again (see [workspaces.md](workspaces.md)).

## Create the project

Install FireForge into a fresh directory that is a git repository:

```sh
mkdir mybrowser && cd mybrowser
git init
npm init -y
npm install --save-dev @hominis/fireforge
```

Then create the project. `--name`, `--vendor` and `--firefox-version` are required; on a terminal, each one left out is asked for. `--app-id` (default `org.<name>.browser`), `--binary-name` (default the name in lowercase) and `--product` (default from the version's shape) are derived when left out. `--license` (default `EUPL-1.2`) and `--mode` (default `source`) are asked for only when the name is answered at a prompt.

Source mode (default):

```sh
npx fireforge setup --name MyBrowser --vendor "My Company" --firefox-version 140.9.0esr
```

Patch mode (for a public patch-consumer repository):

```sh
npx fireforge setup --name MyBrowser --vendor "My Company" --firefox-version 140.9.0esr --mode patches
```

`setup` writes:

- `fireforge.json`: the project configuration ([configuration.md](configuration.md)).
- `configs/*.mozconfig`: the build configuration templates. FireForge fills in your browser's name and identity and places the object directory itself; a template that sets `MOZ_OBJDIR` is refused.
- `LICENSE`, and `.gitignore` entries for `engine/` (patch mode) and `.fireforge/`, the project's local state.
- Source mode only: `src/.gitattributes`, which routes owned files through FireForge's merge driver. Creating a source-mode project also downloads the pinned Firefox, because `fireforge.json` records the exact commit it imports as (`source.pristineCommit`).

Commit the result:

```sh
git add -A && git commit -m "Create MyBrowser"
```

## Download, bootstrap, build, run

The same four commands work in both modes.

```sh
npx fireforge download
npx fireforge bootstrap
npx fireforge build
npx fireforge run
```

- `download` fetches the Firefox source archive named in `fireforge.json`, checks its SHA-256, and imports it as one commit into a pristine repository under `~/.fireforge/pristine/`. In patch mode it then checks that commit out as `engine/`. A host that already has the pin downloads nothing. A transfer that stalls (30 seconds without data) or breaks is continued from the bytes already received, up to three transfers in one command, and a later command continues what an earlier one left in `~/.fireforge/cache/` (`<archive>.part`); the SHA-256 check at the end still decides, and a server that cannot continue the file sends it again from the start.
- `bootstrap` runs `mach bootstrap`, which installs the compilers and libraries Firefox needs. It may prompt and ask for elevated rights. A mozconfig that sets `--disable-bootstrap` makes configure look for every tool on `PATH` only, so what `bootstrap` installed under `~/.mozbuild` is not used; when a build fails on a tool that is too old or missing there, the hint says so.
- `build` runs a full `mach build`. The first one takes an hour or more.
- `run` starts the browser you just built. Arguments after `--` go to the browser: `npx fireforge run -- --jsconsole`. `--profile <dir>` launches with that profile and keeps it, `--temp-profile` with a fresh one removed afterwards (not both); `--capture-console <file>` writes everything the browser prints to the file. `--screenshot <file>` starts the browser headless in a fresh profile, saves a picture of a page to the file and ends: the page is the first argument after `--` that does not start with `-` (`npx fireforge run --screenshot boot.png -- https://example.org/`), else `about:blank`. A file already at that path is removed first, and the command fails with `screenshot-missing` (exit 5) when the browser ends without writing one. A smoke start (`--smoke-exit <seconds>`) accepts console lines matched by `--console-allow <regex>` or a `--console-allow-file` ([gate.md](gate.md#runs)).

In patch mode, a project that already has a patch queue applies it before the first build:

```sh
npx fireforge import
```

In source mode there is no `engine/` in the project. `bootstrap`, `build`, `run` and `test` lease a workspace from the host pool (the first free name `w1`, `w2`, ... on the host, `w1` on an empty one), and bring it to your checkout's `src/` before they start. [workspaces.md](workspaces.md) explains the pool.

## Make a first change

In source mode, a Firefox file is touched only after `override` records which upstream version you started from. It copies the pristine file to `src/` for you to edit:

```sh
npx fireforge override browser/base/content/browser.js
$EDITOR src/browser/base/content/browser.js
```

A file Firefox does not have needs no override; create it under `src/`:

```sh
mkdir -p src/browser/base/content/mybrowser
$EDITOR src/browser/base/content/mybrowser/panel.mjs
```

## The daily loop

```sh
npx fireforge status
npx fireforge lint
npx fireforge typecheck
npx fireforge build --ui
npx fireforge test browser/base/content/test/mybrowser/browser_panel.js
npx fireforge check
git add src .fireforge-sources && git commit -m "Add the panel"
```

What each step does:

- `status` counts the owned changes (every path the project adds, modifies or deletes relative to the pinned Firefox) and lists anything unaccounted for: in source mode, upstream files edited without an override; in patch mode, unapplied or edited queue entries. `status --groups` lists the groups by ID, and `status --json` names every owned path. `status --check` exits 1 when anything is unaccounted for.
- `lint` runs the quality rules over the owned changes ([quality.md](quality.md)).
- `typecheck` checks the `jsconfig` projects in `typecheck.projects` and the strict typing of owned files.
- `build --ui` rebuilds only the front end (`mach build faster`). When a compiled source or a build definition changed since the last build, it runs a full build instead; a `moz.build` that only lists other test manifests or script modules regenerates the build backend (`mach build-backend`) and stays a UI build.
- `test` runs mochitest, xpcshell and reftest files and ends with one `FIREFORGE-VERDICT:` line ([testing.md](testing.md)). A build older than the source is built first; `--no-build` refuses it instead.
- `fireforge export` writes a patch queue from `src/` when you want to publish a patch-mode repository ([source-workflow.md](source-workflow.md), [patch-workflow.md](patch-workflow.md)).
- `check` runs status, verify, lint, typecheck, component validation, the token checks and your own extra steps as one judgement ([quality.md](quality.md)).

Before you push, `fireforge gate` runs `check`, a build and the test lanes `fireforge.json` declares on the committed tree, and marks the commit verified ([gate.md](gate.md)).

## When something is wrong

```sh
npx fireforge doctor
```

`doctor` checks the configuration, git, the pinned source, the engine or the workspace pool, the stored changes, interrupted runs, locks, disk space, host speed, generated typing files and the tools `externalToolchains` declares, and says what to run for each problem. `doctor --recover` undoes changes an interrupted command left half-made, holding the lock that command would have held; a journal whose lock is taken, or that no known lock covers, is listed and left for the command that owns it.

Every failure prints `error[<code>]: <message>` with its stable code, and a `hint:` line saying what to do next. Scripts read the exit code ([exit-codes.md](exit-codes.md)) and `--json` ([machine-output.md](machine-output.md)).
