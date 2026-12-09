<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Architecture

FireForge maintains a Firefox fork: it acquires a pinned Firefox source, keeps the fork's changes
apart from upstream, enforces quality rules on those changes, and builds, runs and tests the result.
This document is the map of the code and the rules it follows. A change that breaks a rule here
changes this document in the same commit. [lifecycle.md](lifecycle.md) holds the invariants of a
running process: exiting, signals, locks and rollback.

## Concepts

- **Project**: a directory with `fireforge.json`. Its `mode` is `patches` or `source`.
- **Pin**: the Firefox version, product and archive checksum the project builds on.
- **Engine**: a checkout of the pinned Firefox with the project's changes applied.
- **Owned change**: one path the project adds, modifies or deletes relative to the pin. Every
  quality rule (lint, policy, typecheck scope) is defined over the set of owned changes, never over
  a mode's storage format.
- **Patch mode**: public patch-queue distribution and consumer builds. Owned changes are exported from
  source mode into a numbered patch queue in `patches/` with a manifest. `download`, `import`,
  `build`, `run`, `package` and `status` apply and build the queue in `engine/`.
- **Source mode**: owned files are ordinary tracked files under `src/`, where `src/<path>` supplies
  engine file `<path>`. An upstream file is touched only after `override` records its upstream
  identity. The patch queue is generated output (`export`).
- **Workspace**: an engine with its object directory, at a stable path, that commands build and test
  in. In patch mode the project's `engine/` is its one workspace. In source mode workspaces live in
  a per-host pool; a command leases one for its duration, brings it to the checkout's source
  (materialize), and releases it. Parallel sessions are separate git worktrees leasing separate
  workspaces.
- **Gate**: `check` plus a build and the declared test lanes, run on a clean committed tree. A pass
  with every declared acceptance recorded moves `refs/fireforge/verified` to that commit. A gate
  that also ran the entries declared `deep` moves `refs/fireforge/deep` as well.

The daily commands (`status`, `lint`, `typecheck`, `check`, `build`, `test`, `run`) mean the same
thing and take the same flags in both modes. A mode adds verbs for its storage only.

## Layout

```
bin/fireforge.ts     process entry: signals, exit code, stdio drain. The only caller of process.exit.
src/
  kernel/            no FireForge concepts: fs, disk, json, json-edit, hash, glob, text, time, process, lock,
                     journal, signals, schema, errors, log, tty
  cli/               command definition, option parsing, output (human, --json, verdict line), error boundary,
                     the version and build identity
  config/            the fireforge.json schema (single source of types, validation and key paths), load, edit
  git/               git plumbing, the pinned git environment, byte-exact diff generation, status, snapshots of a
                     working tree, private index, the host speed probe
  diff/              unified diff model: parse, write, apply in memory
  mozbuild/          jar.mn, moz.build and test-manifest parsing and editing
  syntax/            the languages the fork's files are written in: JavaScript (acorn), CSS, fragment
                     markers
  project/           project context: root discovery, paths, the state document, the git checkout, the
                     owned-change model both modes produce, the tracked-files interface, license headers
  engine/            acquisition (archive, pristine repository), workspaces and the pool, host locks,
                     mach (mozconfig, invocation, output hints), build and staleness, run and smoke starts,
                     package, watch
  queue/             patch mode distribution: manifest, transactions, apply, baseline, import
  source/            source mode: override records, materialize, queue export plan, adoption, merge driver, pin refresh
  lint/              rules over owned changes, policy, checkJs, cache
  typecheck/         project typecheck
  test/              test runs: preflight, direct/mach harness invocation, crash classification, verdict, negative controls
  scenes/            screenshots a lane writes: PNG decoding, comparing two sets, the page that shows
                     them, the per-host store of the sets of verified commits
  furnace/           component deployment, registration, validation, scaffolding, generated typing files
  tokens/            design-token files
  register/          build-manifest registration and chrome subscript wiring
  mode/              the dispatch facade over both modes: each operation (owned changes, workspace
                     acquisition, tracked files, status and verify, queue export, rebase, project setup,
                     watch, the mode-dependent diagnostics) dispatches on the project's mode by itself
  check/             the composed static check, the gate, and the repository's worktrees as sessions:
                     listing them and clearing the landed ones
  doctor/            diagnostics
  commands/          domain-grouped CLI command modules (`project`, `engine`, `build`, `quality`,
                     `source`, `authoring`, plus dedicated suites `gate`, `test`, `workspace`, `furnace`,
                     `token`, and `index.ts`): declare commands and call feature modules
  testing/           fixtures shared by tests (temporary git repositories, synthetic Firefox trees, projects
                     of either mode, the stand-in mach)
```

### Layering

Imports go downward only:

```
commands  →  doctor  →  check  →  mode  →  feature modules  →  project  →  config, git, diff, mozbuild, syntax  →  cli, kernel
```

- `kernel` imports nothing from the rest of `src`.
- Feature modules (`engine`, `queue`, `source`, `lint`, `typecheck`, `test`, `scenes`, `furnace`,
  `tokens`, `register`) do not import `commands`, and import each other directly along the edges
  `MODULE_IMPORTS` allows: most of them read `engine`, `typecheck` reads `lint`, and `furnace` reads
  `register` and `tokens`.
- `queue` and `source` never import each other. What both need (the owned-change model, diff
  writing, the engine) is below them.
- `mode` is where an operation dispatches on the project's mode. Each of its operations does so by
  itself; `TrackedFiles` is its one interface with an implementation per mode. `mode` turns either
  storage into the owned-change set (`ownedChanges`), gives a command its workspace
  (`withWorkspace`) and its writer for tracked engine files (`trackedFiles`). Feature modules that
  judge, build or edit (`lint`, `typecheck`, `test`, `furnace`, `register`, `tokens`) take a change
  set, a workspace or a `TrackedFiles` as an argument and never ask where it came from. Below
  `mode` the mode appears only where the two project shapes are built (`config/schema/sections.ts`,
  `project/project.ts`) and where a mode-only command narrows its project (`requirePatchMode`,
  `requireSourceMode`). Above it, the gate and the diagnostics branch on the mode where only one
  mode has the thing they judge: `check/controls.ts`, `check/gateQueue.ts`, `check/gateHead.ts`,
  `check/worktrees.ts`, `check/proofs.ts`, `doctor/index.ts`, and `commands/workspace.ts` for
  `workspace add --build`.
- The exact allowed imports per module are the `MODULE_IMPORTS` table in `eslint.config.js`, paired
  with `dpdm` circular-dependency checks. Modules import target files directly (no pure re-export
  `index.ts` barrels).
- `testing` holds the fixtures. Tests and fixtures may import it, and it may import every module
  through its index; no production file imports it.
- No barrel exists only to keep old import paths alive, and no file re-exports another module's API.

ESLint enforces the layering with `no-restricted-imports` per directory, and `dpdm` refuses cycles.

## Rules

### One mechanism each

Each of these has exactly one implementation, and new code uses it:

| Need                                                        | Owner                              |
| ----------------------------------------------------------- | ---------------------------------- |
| File reads and writes, atomic replace, JSON documents       | `kernel/fs.ts`, `kernel/json.ts`   |
| Editing a JSON file without changing its layout             | `kernel/json-edit.ts`              |
| Hashing                                                     | `kernel/hash.ts`                   |
| Spawning, process groups, process identity, listing         | `kernel/process/`                  |
| Locks (exclusive, shared, queued, with crash recovery)      | `kernel/lock.ts`                   |
| Multi-file changes that roll back on failure or signal      | `kernel/journal.ts`                |
| Which kept records (run logs, gate runs) may be removed     | `kernel/retention.ts`              |
| Validation of untrusted documents                           | `kernel/schema.ts`                 |
| Globs                                                       | `kernel/glob.ts`                   |
| Reading the pixels of a PNG, comparing two sets of them     | `scenes/`                          |
| Git invocation                                              | `git/`                             |
| Parsing, writing and applying a unified diff                | `diff/`                            |
| Parsing and editing `jar.mn`, `moz.build`, test manifests   | `mozbuild/`                        |
| Parsing JavaScript, walking its AST, blanking its comments  | `syntax/js.ts`                     |
| CSS comments, declarations, `var()` references, raw colours | `syntax/css.ts`                    |
| `@fireforge-include` fragment markers                       | `syntax/fragments.ts`              |
| The upstream-edit comment marker                            | `config/schema/identity.ts`        |
| Applying a patch to an engine                               | `queue/apply.ts`                   |
| Producing a patch body from an engine or from source        | `git/diff.ts`                      |
| Deciding whether a build is stale                           | `engine/staleness.ts`              |
| Refusing a stale build, or building first                   | `engine/build.ts`                  |
| The default wait for what another command holds             | `kernel/lock.ts`, `cli/command.ts` |
| Diagnostics of work that runs beside other work, kept whole | `kernel/log.ts` (`logWhole`)       |
| The lock over a patch-mode project's engine and queue       | `engine/workspace.ts`              |
| Engine files a project tracks, read and written per mode    | `project/tracked.ts`, `mode/`      |
| License header text and its detection                       | `project/license.ts`               |
| Resolving a configured path to the engine or the project    | `project/project.ts`               |
| A command's options, their types and help text              | the command's `defineCommand` call |
| A config key, its type, validation and documentation string | `config/schema/`                   |
| The project state document and its sections                 | `project/state.ts`                 |
| The owned-change model lint, policy and typecheck read      | `project/changes.ts`               |

`node:fs`, `node:child_process` and `node:crypto` are imported only inside `kernel`. `JSON.parse` of
a file's content goes through `kernel/json.ts`.

### Files and functions

- A file is one cohesive unit and is as long as that unit needs. ESLint refuses past 1000 lines of
  code, which only catches a file that has stopped being one unit; the answer is a real seam, not a
  file of leftovers. A file is never split to satisfy a limit, and no comment mentions a line
  budget.
- A function over 120 lines or complexity 25 is refused. More than five parameters means an options
  object.
- A helper used by one caller lives in that caller's file.
- Comments state purpose, invariants and limits. They do not narrate history, incidents, versions
  or the code's earlier shape. Exported functions carry a short JSDoc.
- No project names in generic code. Anything specific to one fork is configuration.

### Commands

A command is declared once with `defineCommand` (`cli/command.ts`): its name, summary, arguments,
options and `run`. Option types are inferred from the declaration; there is no separate options
interface. `run` receives a `CommandContext` and returns nothing or throws.

- Command files are thin. They parse nothing by hand, hold no logic a test would want to reach
  without the CLI, and call one feature function.
- Output goes through `ctx.out`: results on stdout, progress and diagnostics on stderr. With
  `--json`, stdout carries exactly one JSON document with `schemaVersion`; a failure is
  `{schemaVersion, error, code, hint}`. Commands whose result is a pass/fail judgement (`test`, `check`,
  `gate`, `furnace validate`) end stdout with one `FIREFORGE-VERDICT:` line written by `ctx.out.verdict`,
  except under `--json` ([machine-output.md](../docs/machine-output.md#the-verdict-line) says when).
- Failures are `FireForgeError`s with a stable string `code`, a message that says what to do next,
  and an exit code from `kernel/errors.ts`. The error boundary (`cli/program.ts`) prints every
  failure the same way on stderr: `error[<code>]: <message>`, then `hint: <hint>` when there is
  one. Only `bin/fireforge.ts` exits the process.
- A flag exists because a user needs to choose. Behaviour that is always right is not a flag, and a
  flag is not added to work around one incident.

### Configuration

`config/schema/` declares `fireforge.json` with the combinators in `kernel/schema.ts`, one file
per section (`firefox.ts`, `lint.ts` for `patchLint`, `gate.ts`, ...) composed in `index.ts`; the
feature a section configures owns its file. The TypeScript type is inferred from it, validation
errors name the key path, unknown keys are refused with the nearest known key, and
`config get|set` reads its key list from it.

### State

- Project state lives under `.fireforge/` in the project and is never committed: the state
  document `state.json`, the engine lock, and, for a patch-mode project, what is recorded about
  its `engine/`.
- Host state lives under `~/.fireforge/` (`FIREFORGE_HOME` moves it): `pristine/` (pristine
  repositories per pin), `workspaces/` (the pool), `locks/` (display, build, quiet, the pool and one
  lease per workspace), `cache/` (downloaded archives), `scenes/` (the screenshots of the commits
  verified last, per repository and gate lane).
- What every worktree of a repository shares lives in git refs under `refs/fireforge/`, each
  moved by compare-and-swap: the verified commit and the commit of the last deep pass, and JSON
  blobs for the acceptances of a tree, the proofs of the negative controls, the passes of the
  lanes and stress runs that later gates may stand on, and the times kept for the deep run.
- What is recorded about an engine's content lives beside that engine, in the workspace's state
  directory (`workspaces/<name>/` for a pool workspace, `.fireforge/` for a patch-mode project):
  one file per record (`source-ledger.json`, `furnace-deployment.json`, their journals, test
  runs).
- A snapshot of a working tree (`git/capture.ts`) is written through a capture index kept in the
  repository's git directory, `fireforge/capture-index.<base tree>`: git compares the working tree
  with the stat records the last snapshot left, and the base tree is read in only when there is no
  index for it. Each
  snapshot works on a copy that replaces the kept index when it succeeds, so snapshots at once
  and a failed one leave a usable index; the tree is the one a fresh index of the base tree gives
  (`captureFresh`, which snapshots with `paths`, `includeIgnored` or another base do use).
- Every state document has a schema and is read through it; [lifecycle.md](lifecycle.md#state-documents)
  says when a document that fails it is reported and when it reads as missing.
- Multi-file changes run inside a `kernel/journal.ts` transaction; [lifecycle.md](lifecycle.md#multi-file-changes)
  lists them and the commands that order their writes instead.

### The previous format

What the previous release wrote is read in one clearly bounded file per owning module, named
`previous.ts` (`config/previous.ts`, `source/previous.ts`), and nowhere else. Each is a pure
conversion to the current format that reports what it rewrote or dropped and refuses what it cannot
convert without a decision. `mode/upgrade.ts` runs them as one journaled change (`fireforge
migrate`). No other code branches on a format.

### Tests

- A test exercises behaviour through a module's `index.ts` API or through the CLI, against real
  files and real git repositories from `src/testing/`. Pure functions (parsers, classifiers, rule
  logic) are tested as input/output tables.
- A test does not mock another FireForge module. The only doubles are for the outside world that a
  unit test cannot have: `mach`, a real Firefox build, the network, the clock.
- Tests live beside the code as `<file>.test.ts`; slower multi-module scenarios are
  `<name>.integration.test.ts` in the module's directory.
- Coverage is judged by one global threshold. There are no per-file pins.

## Workspaces in detail

[workspaces.md](../docs/workspaces.md) describes workspaces for users: what a directory holds,
repair and cloning, the order a lease takes them in, waiting, the host locks and renewal. Here are
the owners and the invariants behind them.

A workspace directory holds `engine/`, `workspace.json` and one file per record of what the engine
holds (`source-ledger.json`, `furnace-deployment.json`, their journals, test runs). Everything in it
describes its engine, so a clone copies all of it but the builds and their baseline.
`workspace repair` puts the engine back to pristine and clears every record of its content through
one function (`resetWorkspaceState` in `engine/pool.ts`), keeping only the engine, the release
build, and the sections `KEPT_ON_REPAIR` names: the identity, `usedBy` and the build sections of
`workspace.json`.

Acquiring one is `mode.withWorkspace`, over `engine/workspace.ts`: patch mode takes `engine/` under
the engine lock; source mode leases from the pool (`engine/poolLease.ts`), materializes
(`source/materialize.ts`) and deploys the components (`mode.deployComponents`), runs the command,
records the build baseline after a successful build (`engine/staleness.ts`), and releases.
`engine.ensureBuilt` refuses a stale build or runs the build that catches up. A lease lasts for one
command; the commands that only read owned changes take none.

One command holds more than one workspace: a gate runs its lanes, and after them its negative
controls, in further built workspaces that are free (`mode.withSpareWorkspace`, leased and made ready
in `check/gateSpares.ts`; the lanes take entries from one queue in `check/gateQueue.ts`, the controls
are dealt in `check/gateWorkers.ts`). Each is leased through the same lease, without waiting, and
prepared the same way, so nothing below `mode` knows the difference. The units that then run side by
side log through `logWhole`.

A gate runs its check beside its build and its lanes, in the workspace it holds (`checkAndRun` in
`check/gateRun.ts`). The check reads the engine source and writes none of it. What changes that
source or measures a host at rest, the controls and the quiet entries, waits until the check has
ended. The check and the build each begin with a component deployment, and the deployments one
process makes into one engine follow each other (`mode.deployComponents`).

A negative control changes the engine of its workspace, so controls run one at a time per workspace,
with one exception: a control laid over a copy-on-write clone of the built application
(`test/overlay.ts`, under `gate.controlOverlay`) writes only into its clone under the workspace's
state directory. Such controls run beside each other in one workspace, and what changes the engine
or the build waits for a turn in which no clone of that workspace is at work
(`ControlSession.engineTurn`, given by `check/gateWorkers.ts`): a clone links into the engine source
for every file its mutation does not name.

Three host locks apply in both modes (`engine/hostLocks.ts`): `display`, `build` and `quiet`. A
compile takes them through `holdCompileLocks`, quiet first. No command waits for them while it
holds a lease it may give back: `engine/build.ts` (`compileLocks`) gives the lease back through
`Workspace.lease`, which `leaseWorkspace` provides when the command asks for it
(`WorkspaceOptions.giveBack`); taking it again runs the lease's preparation again, so the engine
holds the checkout before the build is chosen anew.

`engine/poolRenew.ts` judges which workspaces are old for a project and removes the renewable ones;
`mode/renew.ts` builds their replacements. Which repository a workspace served is the `usedBy`
section of `workspace.json`, written at every lease.

A build is never copied or moved: an object directory belongs to the path it was configured at
(`engine/objdir.ts` says why).
