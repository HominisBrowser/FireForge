# FireForge

[![npm version](https://img.shields.io/npm/v/@hominis/fireforge)](https://www.npmjs.com/package/@hominis/fireforge)
[![license](https://img.shields.io/npm/l/@hominis/fireforge)](LICENSE.md)
[![node](https://img.shields.io/node/v/@hominis/fireforge)](package.json)

FireForge is a CLI tool for maintaining Firefox-based browser forks. It downloads Firefoxs source code, ~~lets you export changes as patches, helps apply them~~ keeps your changes as ordinary source in Git, builds and tests said changes in their own separate workspaces, writes patches whenever you need that feature (and still supports the old patch-based workflow) and has some neat and/or mad code quality enforcement, built by taking a lot of learnings from modifying the existing Firefox source code and trying to make the process as robust as can be. Ideally, FireForge makes everything from managing custom UI components to enforcing some rudimentary typechecking much easier, but I'll be honest, there is only so much one can do, so understanding upstream is advised, especially once future updates come into the mix. Thankfully, the Firefox team did create some great docs. ~~I cannot guarantee how reliably these will apply, but I did try to assist in that process as much as I can by learning from prior Firefox versions which had major changes made to them, though this is of course still no guarantee for future success or that the methods will remain reliable. Beware of that.~~ Edit 16.07.2026: I have now upgraded and downgraded and sidegraded, really all the graded, across all the versions in many scenarios with modifications so far removed from upstream that I think it's fair to say upgrading is fairly reliable.

Edit 08.11.2026: Source mode is now the standard way to use FireForge with patch-based development still being an option but not adviced. It works, is reliable and easy to understand (export diffs, apply to engine), but simply doesn't scale for parallel work. With source mode, changes now live as plain files under `src/`, every build and test runs in its own workspace from a pool, and `fireforge gate` tells you what something still needs before it can land. Patches can still be used in conjuction with source mode, by the way, FireForge generates them from your source whenever you want an easier format to publish, hand to CI or roll back to.

Original patch mode was inspired by [fern.js](https://github.com/ghostery/user-agent-desktop) and [Melon](https://github.com/dothq/melon).

## What It Does

- **Source mode** Keep your changes as ordinary tracked files in Git. Edit them in any checkout or `git worktree`, run builds and tests in their own separate workspaces and let `gate` work out what a change still needs.
- **Patch mode** Public patch-queue distribution: export `.patch` files with manifest metadata from source mode (`export`), and let downstream users `download`, `import`, `build`, `run`, `package` and inspect `status` in patch mode.
- **Source rebasing** `rebase --to` three-way merges your source onto the new pin and hands you only the real conflicts.
- **Firefox source and build helpers** Download, bootstrap, build, run, test, package, smoke-check, etc.
- **Agent skill playbooks (`skills/`)** Shipped `SKILL.md` playbooks, which a project connects to its agent ([docs/authoring.md](docs/authoring.md#making-the-playbooks-available-to-an-agent)), guide coding agents through Firefox manifest registration, chrome subscript wiring, Furnace component authoring, design token management, and negative control diff creation without carrying brittle AST-rewriting CLI subcommands.
- **Furnace components** Deploy, validate, inspect, and generate typing files for custom `MozLitElement` widgets and stock overrides under `components/`.
- **Quality** `lint`, `typecheck`, `verify` and `doctor` catch common issues early, and `check` runs the static gates together with one verdict.
- **Tests** FireForge was built by taking apart and applying patches of all sorts to original Firefox source code across different versions and products, learning what works vs doesn't and creating some quite extensive tests based on that covering all manner of scenarios. Yes, we mock quite a bit, but when building a tool that modifies a separate code base, I think it's a solid compromise for the time being. Full end-to-end runs are currently run locally on my MacBook, as they require about 30 GB of disk and significant compute for multiple full builds. Full end-to-end via Actions will be added soonishlyTM but might need a different runner...

## Requirements

- Node.js 22.22.2+
- Python 3
- Git
- The normal Firefox platform build tools: Xcode command line tools on macOS, `build-essential`-style packages on Linux, Visual Studio Build Tools on Windows.
- Watchman, if you want `fireforge watch` (optional)

## Getting Started

Create a project and install FireForge locally:

```bash
mkdir mybrowser && cd mybrowser
npm init -y
npm install --save-dev @hominis/fireforge
```

Then initialise and build once (`fireforge setup` defaults to source mode; pass `--mode patches` for a patch-consumer repository):

```bash
npx fireforge setup
npx fireforge download
npx fireforge bootstrap
npx fireforge build
npx fireforge run
```

After setup you should have a `fireforge.json` and `src/` tracked in Git; `build` and `run` lease a workspace from `~/.fireforge/workspaces/` and materialize your changes into it.

## Source Mode Workflow

The new workflow for parallel work.

```bash
npx fireforge build                                               # once per fresh workspace
npx fireforge override browser/themes/shared/tabs.css            # first edit of an upstream file
$EDITOR src/browser/themes/shared/tabs.css
npx fireforge lint                                                # quick static feedback, no workspace needed
npx fireforge test browser/themes/test/browser_tabs.js            # build what changed, run the test in a workspace
npx fireforge watch                                               # rebuild on every save
npx fireforge run                                                 # open the browser on this checkout
npx fireforge gate status                                         # what this change needs, and whether it has it
npx fireforge gate                                                # before you push
```

## Patch Mode Workflow

Patch mode is designed for publishing a readable patch queue from a source-mode repository (`fireforge export`) so downstream users or CI can download upstream Firefox, apply the patches, and build without maintaining a full fork workspace:

```bash
npx fireforge download
npx fireforge import
npx fireforge status
npx fireforge build
npx fireforge run
npx fireforge package
```

In a source-mode project, `import` refuses and directs you to the source workflow. Authoring, linting, rebasing, and gating live in source mode.

## Rebasing Firefox Source

When Mozilla publishes a new Firefox release, source mode fetches the new pristine tree and three-way merges your changes onto it:

```bash
npx fireforge rebase --to 145.0.0esr --product firefox-esr --sha256 <archive-sha256>
```

Resolve any Git conflict markers in `src/`, commit, and re-run `fireforge export` if you maintain a public patch-mode repository.

## Furnace

Furnace is our solution for UI components. It can track stock widgets, create new fork-owned widgets and override existing ones. Component sources stay under `components/`, in source mode they are composed into each sessions engine and in patch mode they land inside the Firefox source directory and subseqeuntly are exported as part of your patches.

```bash
npx fireforge furnace apply
npx fireforge furnace status
npx fireforge furnace validate
npx fireforge furnace types
```

In source mode `apply` happens inside every build, run and test and `furnace types` keeps the generated typecheck files in your checkout current. Use `fireforge furnace --help` for the full set of component commands, and [`docs/furnace.md`](docs/furnace.md) for shared CSS fragments and typed cross-module imports.

## Documentation

[`docs/`](docs/README.md) holds the reference material:

- [Source workflow](docs/source-workflow.md) — source mode: overrides, materialization, exporting a queue, the merge driver, rebase
- [Workspaces](docs/workspaces.md) — worktrees, the workspace pool, locks, host state and disk use
- [Gate](docs/gate.md) — `gate`: lanes, controls, acceptances, the verified ref
- [Patch workflow](docs/patch-workflow.md) — exporting a public patch queue from source mode, importing and building in patch mode
- [Testing](docs/testing.md) — `fireforge test` scope, modes, build freshness, the verdict line
- [Furnace](docs/furnace.md) — components, shared CSS fragments, typed imports
- [Configuration](docs/configuration.md) — `fireforge.json`, design tokens, lock waits, environment variables
- [Exit codes](docs/exit-codes.md) and [machine-readable output](docs/machine-output.md) — the contract for scripts and CI
- [Test logs](docs/testing.md#logs-and-results) — what `test` leaves behind
- [Lifecycle invariants](contributing/lifecycle.md) — locking, rollback and signal handling internals

## Roadmap

- **Docker builds** Reproducible builds using Docker containers.
- **CI mode** Automated setup for continuous integration pipelines.
- **Update manifests** Generate update server manifests for auto-updates.
- **Nightly source support** Requires implementing `hg clone` support via mozilla-central. ESR, Beta, and Developer Edition source archives are supported through `fireforge rebase --to`.
- **E2E Github Actions** Requires either a higher tier of Githubs offering, an external VPS or another provider entirely. In any case, full end-to-end testing is currently run solely locally.
- **Remote workers** Workspaces on other machines, so builds and tests can run where the cores are.

## Licence

FireForge is licensed under [EUPL-1.2](LICENSE.md).

Firefox source downloaded into `engine/` is licensed under [MPL-2.0](https://www.mozilla.org/en-US/MPL/2.0/) and is not distributed by this repository. Firefox-derived files created through Furnace keep MPL-2.0 headers, regardless of the licence you choose for your own project files during `fireforge setup`.
