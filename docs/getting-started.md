<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Getting started

This page takes you from an empty directory to a running fork of Firefox, and then through a day of work on it.

A project keeps its changes in one of two ways:

- **Source mode**: the changes are ordinary files under `src/`, tracked by git. Use it to develop a fork. `setup` creates such a project unless you ask for the other mode.
- **Patch mode**: the changes are a queue of patch files that a source-mode project exported. Use it to publish a fork and to build a published one ([patch-workflow.md](patch-workflow.md)).

## Requirements

- Node.js 22.22.2 or later
- Git 2.44 or later; 2.35 is enough for patch mode
- Python 3
- The basic build tools of the platform: the Xcode command line tools on macOS, `build-essential` or its equivalent on Linux. `fireforge bootstrap` installs the rest.
- Tens of gigabytes of free disk space

npm must install optional dependencies, as it does by default: the TypeScript compiler behind `fireforge typecheck` is one.

FireForge is tested on macOS and Linux. Windows is untested, and smoke starts do not work there.

## Create the project

Install FireForge into a new git repository:

```sh
mkdir mybrowser && cd mybrowser
git init
npm init -y
npm install --save-dev @hominis/fireforge
```

Create the project and commit it:

```sh
npx fireforge setup --name MyBrowser --vendor "My Company" --firefox-version 140.9.0esr
git add -A && git commit -m "Create MyBrowser"
```

These three options are required. The others have defaults:

| Option          | Default                                                             |
| --------------- | ------------------------------------------------------------------- |
| `--app-id`      | `org.<name>.browser`, with the name in lowercase letters and digits |
| `--binary-name` | The name in lowercase letters and digits                            |
| `--product`     | By the version: `140.9.0esr` gives `firefox-esr`                    |
| `--license`     | `EUPL-1.2`                                                          |
| `--mode`        | `source`                                                            |

`setup` writes these files, and keeps those that exist:

- `fireforge.json`, the project's settings ([configuration.md](configuration.md))
- `configs/*.mozconfig`, the build settings for `mach`. FireForge puts your browser's name in and chooses the object directory itself.
- `src/.gitattributes`, in source mode, for the [merge driver](source-workflow.md#the-merge-driver)
- `LICENSE`, and lines in `.gitignore`

In source mode `setup` also downloads the pinned Firefox, if this host does not have it yet.

## Build and run

```sh
npx fireforge bootstrap
npx fireforge build
npx fireforge run
```

- `bootstrap` runs `mach bootstrap`, which installs the compilers and libraries Firefox needs. It may ask questions and want administrator rights.
- `build` runs a full build. The first one takes an hour or more.
- `run` starts the browser you built.

In source mode the build happens in a workspace, which FireForge keeps outside the project, under `~/.fireforge/` ([workspaces.md](workspaces.md)).

On another host, or after a clone, run these first instead of `setup`:

```sh
npm install
npx fireforge download
npx fireforge merge-driver install    # source mode
```

`download` fetches the pinned Firefox once per host and checks its SHA-256. If the transfer breaks, run it again, and it continues where it stopped. Behind a proxy, set `NODE_USE_ENV_PROXY=1` beside `HTTPS_PROXY`. A new `git worktree` of a checkout on the same host needs only `npm install` ([workspaces.md](workspaces.md)).

## Make a first change

To change a file that Firefox has, declare it first. `override` copies the file to `src/` for you to edit:

```sh
npx fireforge override browser/base/content/browser.js
$EDITOR src/browser/base/content/browser.js
```

To add a file, create it under `src/`:

```sh
mkdir -p src/browser/base/content/mybrowser
$EDITOR src/browser/base/content/mybrowser/panel.mjs
```

A file that the browser loads must also be listed in a build manifest ([authoring.md](authoring.md#build-manifest-registration-and-chrome-wiring)). [source-workflow.md](source-workflow.md) explains the rest.

## The daily loop

```sh
npx fireforge build --ui
npx fireforge run
npx fireforge test browser/base/content/test/mybrowser/browser_panel.js
npx fireforge check
git add src .fireforge-sources && git commit -m "Add the panel"
npx fireforge gate
```

- `build --ui` rebuilds only the front end. It does nothing when the build is current, and runs a full build when a compiled source or a build definition changed.
- `test` runs Firefox's test harnesses on the files you name. It builds first when the build is out of date ([testing.md](testing.md)).
- `check` runs the static checks: `status`, `verify`, `lint`, `typecheck`, the component and token checks, and your own steps. Each also runs on its own ([quality.md](quality.md)).
- `gate` judges the commit before you push it. It runs `check`, a build and the test lanes that `fireforge.json` declares ([gate.md](gate.md)).

`fireforge status` shows what you changed. It also names files that are not in order, such as an upstream file edited without `override`.

## More ways to run

Arguments after `--` go to the browser:

```sh
npx fireforge run -- --jsconsole
npx fireforge run --profile ../test-profile
npx fireforge run --screenshot boot.png -- https://example.org/
```

- `--profile <dir>` uses that profile and keeps it. `--temp-profile` uses a new one and removes it afterwards.
- `--screenshot <file>` saves a picture of the page and ends. It runs without a window, in a new profile. Without a page it takes `about:blank`.
- `--capture-console <file>` writes everything the browser prints to the file.
- `--smoke-exit <seconds>` watches the console for that long and fails on errors ([gate.md](gate.md#runs)).
- `--build` builds first when the build is out of date. Without it, `run` refuses such a build.

## When something is wrong

```sh
npx fireforge doctor
```

`doctor` checks the project and the host, and says what to do about each problem. `doctor --recover` undoes changes that an interrupted command left half-made.

Every failure prints `error[<code>]: <message>`, and usually a `hint:` line that says what to do next. Scripts read the exit code ([exit-codes.md](exit-codes.md)) and `--json` ([machine-output.md](machine-output.md)).
