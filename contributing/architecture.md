<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Architecture

FireForge maintains a Firefox fork. It downloads a pinned Firefox source, keeps the fork's changes
apart from upstream, checks those changes against rules, and builds, runs and tests the result.

This page is the map of the code and the rules it follows. A change that breaks a rule here changes
this page in the same commit. [lifecycle.md](lifecycle.md) describes a running process: exiting,
signals, locks and rollback.

## Concepts

- **Project**: a directory with `fireforge.json`. Its `mode` is `source` or `patches`.
- **Pin**: the Firefox version, product and archive checksum the project builds on.
- **Engine**: a checkout of the pinned Firefox with the project's changes applied.
- **Owned change**: one path the project adds, modifies or deletes relative to the pin. Every
  quality rule judges the set of owned changes, whatever way the mode stores them.
- **Source mode**: owned files are ordinary tracked files, where `src/<path>` supplies the engine
  file `<path>`. An upstream file is changed only after `override` has recorded its upstream
  identity. `export` generates a patch queue from the owned files.
- **Patch mode**: owned changes are a numbered queue of patches in `patches/` with a manifest. It is
  the form in which a fork is published and built by others.
- **Workspace**: an engine with its object directory (the build output), at a stable path. Commands
  build and test in it. In patch mode the project's `engine/` is the one workspace. In source mode
  workspaces live in a pool per host.
- **Lease**: the hold a command has on a pool workspace while it runs. The command first brings the
  workspace to the checkout's source, which is called materializing.
- **Gate**: the check, a build and the declared tests, run on a clean committed tree. A pass with
  every owed acceptance recorded moves `refs/fireforge/verified` to that commit. A gate that also ran
  the entries declared `deep` moves `refs/fireforge/deep`.

The daily commands (`status`, `lint`, `typecheck`, `check`, `build`, `test`, `run`) mean the same
thing in both modes.

## Layout

```
bin/fireforge.ts     process entry: signals, exit code, stdio drain
src/
  kernel/            nothing about Firefox: files, disk space, JSON, hashes, globs, text, time,
                     processes, locks, waiting lines, journals, signals, schemas, errors, log
  cli/               command definition, options, output (human, --json, verdict line), the error
                     boundary, version and build identity
  config/            fireforge.json: schema, loading, editing
  git/               running git, diffs, status, snapshots of a working tree with their native
                     scanner (`scan.c`), records behind a ref, the speed probe of the host
  diff/              unified diffs: parse, write, apply in memory
  mozbuild/          jar.mn, moz.build and test manifests: parse and edit
  syntax/            JavaScript, CSS and fragment markers
  project/           a loaded project: root, paths, state document, owned-change model, tracked
                     files, license headers
  engine/            the pin (archive, pristine repository), the workspace pool, host locks, mach,
                     builds and their staleness, run and smoke starts, packages
  queue/             the patch queue: manifest, apply, import, baseline, status
  source/            owned files: override records, materializing, export plan, merge driver, pin
                     refresh
  lint/              rules over owned changes, waivers, checkJs with its cache, the TypeScript
                     compiler as a child process
  typecheck/         the project's type check
  test/              test runs: plan, harnesses, ports and browsers, verdict, negative controls
  scenes/            screenshots a lane writes: PNG reading, comparison, page, store
  furnace/           components: deployment, registration, validation, generated typing files
  tokens/            design tokens: lint and coverage
  mode/              operations that differ by mode, each choosing by the project's mode
  check/             the static check, the gate, and the worktrees of the repository
  doctor/            diagnostics
  commands/          one file per group of commands: declarations that call the modules above
  testing/           fixtures: temporary git repositories, synthetic Firefox trees, projects of
                     either mode, a stand-in for mach
skills/              playbooks for agents (`SKILL.md`): registration and wiring, component
                     authoring, design tokens, control diffs
```

### Layering

Imports go downward only:

```
commands  →  doctor  →  check  →  mode  →  feature modules  →  project  →  config, git, diff, mozbuild, syntax  →  cli, kernel
```

- The feature modules are `engine`, `queue`, `source`, `lint`, `typecheck`, `test`, `scenes`,
  `furnace` and `tokens`. Some of them import each other. The `MODULE_IMPORTS` table in
  `eslint.config.js` lists what each module may import, and ESLint refuses the rest.
- `kernel` imports nothing from the rest of `src`.
- `queue` and `source` never import each other. What both need is below them.
- `testing` may import every module. Only tests and fixtures import it.
- `dpdm` refuses circular imports (`npm run cycles:check`).
- Modules import the file they need. No file re-exports the API of another module.

### Where the mode matters

`mode` turns either storage into the set of owned changes (`ownedChanges`), gives a command its
workspace (`withWorkspace`) and gives it a writer for tracked engine files (`trackedFiles`). Each
operation of `mode` chooses by the project's mode itself. `TrackedFiles` is the one interface with
an implementation per mode.

- A feature module that judges, builds or edits takes a change set, a workspace or a `TrackedFiles`
  as an argument. It does not ask where that came from.
- Below `mode`, the mode appears where the two project shapes are built (`config/schema/sections.ts`,
  `project/project.ts`) and where a command of one mode narrows its project (`requirePatchMode`,
  `requireSourceMode`).
- Above `mode`, `check`, `doctor` and `commands` look at the mode only where one mode has something
  the other lacks, such as the pool.

## Rules

### One mechanism each

Each of these has exactly one implementation, and new code uses it:

| Need                                                        | Owner                              |
| ----------------------------------------------------------- | ---------------------------------- |
| File reads and writes, atomic replace                       | `kernel/fs.ts`                     |
| JSON documents                                              | `kernel/json.ts`                   |
| Editing a JSON file without changing its layout             | `kernel/json-edit.ts`              |
| Hashing                                                     | `kernel/hash.ts`                   |
| Spawning, process groups, process identity, listing         | `kernel/process/`                  |
| Locks between processes                                     | `kernel/lock.ts`                   |
| A line of waiting processes                                 | `kernel/tickets.ts`                |
| Turns and slots inside one process                          | `kernel/turns.ts`                  |
| The line in which test browsers are shared out              | `test/unitLine.ts`                 |
| Multi-file changes that roll back                           | `kernel/journal.ts`                |
| Which kept records may be removed                           | `kernel/retention.ts`              |
| Validation of untrusted documents                           | `kernel/schema.ts`                 |
| Globs                                                       | `kernel/glob.ts`                   |
| Keeping the log of work that runs beside other work whole   | `kernel/log.ts` (`logWhole`)       |
| How long a command waits by default                         | `kernel/lock.ts`, `cli/command.ts` |
| Git invocation                                              | `git/run.ts`                       |
| Producing a patch body                                      | `git/diff.ts`                      |
| Records that all worktrees of a repository share            | `git/refStore.ts`                  |
| Parsing, writing and applying a unified diff                | `diff/`                            |
| `jar.mn`, `moz.build`, test manifests                       | `mozbuild/`                        |
| Parsing JavaScript, blanking its comments                   | `syntax/js.ts`                     |
| CSS comments, declarations, `var()` references, raw colours | `syntax/css.ts`                    |
| `@fireforge-include` fragment markers                       | `syntax/fragments.ts`              |
| The comment marker of an upstream edit                      | `config/schema/sections.ts`        |
| A config key: type, validation, documentation               | `config/schema/`                   |
| A command's options: types and help text                    | the command's `defineCommand` call |
| The owned-change model                                      | `project/changes.ts`               |
| The project state document and its sections                 | `project/state.ts`                 |
| Resolving a configured path                                 | `project/project.ts`               |
| License header text and its detection                       | `project/license.ts`               |
| Tracked engine files, read and written per mode             | `project/project.ts`, `mode/`      |
| Applying a patch to an engine                               | `queue/apply.ts`                   |
| Whether a build is stale                                    | `engine/staleness.ts`              |
| Refusing a stale build, or building first                   | `engine/build.ts`                  |
| The lock over a patch-mode project's engine and queue       | `engine/workspace.ts`              |
| Comparing two sets of screenshots                           | `scenes/`                          |

In production code only `kernel` imports `node:fs`, `node:child_process` and `node:crypto`. `JSON.parse` of a file's content goes through `kernel/json.ts`.

### Files and functions

- A file is one cohesive unit and is as long as that unit needs. ESLint refuses more than 1000 lines
  of code, which catches a file that has stopped being one unit. Split it where the unit ends, never
  to satisfy the limit.
- A function has at most 120 lines, a complexity of 25 and five parameters. More parameters become
  an options object.
- A helper with one caller lives in that caller's file.
- Comments state purpose, invariants and limits. They do not tell history, incidents, versions or
  what the code looked like before. Exported functions carry a short JSDoc.
- Generic code names no project. What belongs to one fork is configuration.

### Commands

A command is declared once with `defineCommand` (`cli/command.ts`): name, summary, arguments,
options and `run`. The option types follow from the declaration. `run` gets a `CommandContext`, and
returns nothing or throws.

- Command files are thin. They parse nothing by hand and call one feature function. Logic that a
  test would want to reach without the CLI belongs in a feature module.
- Output goes through `ctx.out`: results on stdout, progress and diagnostics on stderr.
- With `--json`, stdout carries exactly one JSON document.
  [machine-output.md](../docs/machine-output.md) describes it, and the verdict line that commands
  with a pass or fail result write.
- A failure is a `FireForgeError` with a stable `code`, a message, a hint that says what to do next,
  and an exit code from `kernel/errors.ts`. The error boundary (`cli/program.ts`) prints every
  failure the same way.
- A flag exists because a user needs to choose. Behaviour that is always right is not a flag, and no
  flag is added to work around one incident.

### Configuration

- `config/schema/` declares `fireforge.json` with the combinators of `kernel/schema.ts`: `gate.ts`
  holds `gate`, `lint.ts` holds `patchLint`, `sections.ts` the other sections, and `index.ts`
  composes them.
- The TypeScript type is inferred from the schema. `config get` and `config set` read their list of
  keys from it.
- A validation error names the key path. An unknown key is refused, with the nearest known key.
- The schema of `furnace.json` is in `furnace/config.ts` and is as strict.
- The schema of `~/.fireforge/host.json` is in `engine/hostLocks.ts`. It only warns of an unknown
  key, because every checkout on the host reads this one file with its own FireForge.

### Tests

- A test exercises behaviour through a module's exported functions or through the CLI, against real
  files and real git repositories from `src/testing/`. Parsers, classifiers and rules are tested as
  tables of input and output.
- A test does not mock another FireForge module. The only stand-ins are for what a unit test cannot
  have: mach, a Firefox build, the network, the clock.
- A test lives beside the code as `<file>.test.ts`. A slower scenario over several modules is
  `<name>.integration.test.ts` in the module's directory.
- One global threshold judges coverage. No file has its own.

## State

| Where                                                            | What                                                            |
| ---------------------------------------------------------------- | --------------------------------------------------------------- |
| `.fireforge/` in the project                                     | `state.json`, locks, results of checks and gates                |
| `~/.fireforge/` (`FIREFORGE_HOME` moves it)                      | what the checkouts of one host share                            |
| `refs/fireforge/` in the project's repository                    | what the worktrees of one repository share                      |
| `workspaces/<name>/`, or `.fireforge/` in a patch project        | what is recorded about that engine                              |
| `refs/fireforge/` and `fireforge/` in the engine's git directory | build baselines, recovery refs, the index and scan of a capture |

Nothing under `.fireforge/` is committed. Every state document has a schema and is read through it.
[lifecycle.md](lifecycle.md#state-documents) says when a document that fails its schema is reported
and when it reads as missing.

### On the host

| Under `~/.fireforge/` | Holds                                                           |
| --------------------- | --------------------------------------------------------------- |
| `pristine/`           | one pristine Firefox repository per pin                         |
| `workspaces/`         | the pool                                                        |
| `copies/`             | test copies, one directory each                                 |
| `locks/`              | host locks, the pool's locks, one lease per workspace and copy  |
| `cache/`              | downloaded archives, the compiled scanner, a guard mach imports |
| `scenes/`             | screenshots of verified commits, per repository and lane        |
| `durations/`          | how long each test file took lately, per repository             |
| `steps/`              | green and red runs of check steps with `paths`, per repository  |
| `host.json`           | the settings of the host                                        |
| `builds.jsonl`        | one line per build                                              |

### Refs of a repository

Each ref under `refs/fireforge/` moves by compare-and-swap, so two worktrees never overwrite each
other. `verified` and `deep` point at commits. The others point at JSON.

| Ref               | Holds                                                      | Code                    |
| ----------------- | ---------------------------------------------------------- | ----------------------- |
| `verified`        | the commit a gate verified last                            | `check/gate.ts`         |
| `deep`            | the commit that passed a deep run last                     | `check/gateDeep.ts`     |
| `deep-state`      | the time of that pass, and later deep runs that were red   | `check/gateDeep.ts`     |
| `accepted/<tree>` | the acceptances recorded for a tree                        | `check/record.ts`       |
| `controls`        | proofs that a negative control was caught                  | `test/controlProofs.ts` |
| `passes`          | passes of lanes and stress runs that later gates may reuse | `check/gatePasses.ts`   |
| `reds`            | reds that outweigh such a pass                             | `check/gatePasses.ts`   |
| `flakes`          | test files whose red a gate excused                        | `check/gateFlakes.ts`   |

### Snapshots of a working tree

FireForge often needs the git tree a working tree stands for: to judge whether a build is stale,
whether an engine was changed, or what a test ran on. `captureWorktree` in `git/capture.ts` returns
it and leaves the repository's own index alone.

- It keeps an index in the repository's git directory, `fireforge/capture-index.<base tree>`. Git
  then reads only files whose stat data changed.
- Each snapshot works on a copy and replaces the kept index when it succeeds. Snapshots that run at
  once, and one that fails, leave a usable index.
- On macOS `git/scan.c` looks for the changed files. The package ships it as source, and
  `git/scan.ts` compiles it once per host. `scan.snapshot` and `scan.json` beside the index hold
  what the last scan saw.
- The scanner only names files that differ. Git still decides what the tree is. Git looks at every
  file itself when the scanner is missing, could not see everything, or cannot be sure.
- A scan is taken before git reads a file. What changes in between is found by the next scan.
- A snapshot limited to `paths`, one with `includeIgnored`, and one against another base use a fresh
  index (`captureFresh`).
- `auditCapture` compares the scanner's tree with that of a full look by git. A gate that can move a
  ref runs it beside its build.

A snapshot costs one look at the whole engine. A caller that has just taken one passes the tree on
(`knownEngineTree` in `test/run.ts`, `tree` of `ensureBuilt`). It drops the tree once a build, mach or
a mutation has run.

## Workspaces in detail

[workspaces.md](../docs/workspaces.md) describes workspaces for users. These are the owners and the
invariants behind them.

- **Getting one.** `mode.withWorkspace` gives a command its workspace, and first ends and undoes
  what a killed command left in it. In patch mode it takes
  `engine/` under the engine lock. In source mode it leases from the pool (`engine/poolLease.ts`),
  materializes (`source/materialize.ts`) and deploys the components (`mode.deployComponents`). A
  lease lasts for one command, or until a long test run has its copy (below). A command that only
  reads owned changes takes none.
- **Building.** `ensureBuilt` in `engine/build.ts` refuses a stale build, or runs the build that
  catches up. `engine/staleness.ts` records what a successful build was made of.
- **Records.** A workspace directory holds `engine/`, `workspace.json` and one file per record of what
  the engine holds, such as `source-ledger.json` and `furnace-deployment.json`. Everything in it
  describes its own engine.
- **Repair.** `workspace repair` puts the engine back to pristine and clears every record of its
  content in one function (`resetWorkspaceState` in `engine/pool.ts`). It keeps the engine, the
  release build and the sections of `workspace.json` that `KEPT_ON_REPAIR` names.
- **Cloning.** A clone takes the engine and its records, but no build. It leaves out the files
  snapshots keep, because those go by inodes. A workspace with an unfinished change is not cloned.
- **Builds stay.** An object directory belongs to the path it was configured at, so it is never
  copied or moved (`engine/objdir.ts`).
- **Test copies.** `test/testCopy.ts` clones what the harness needs of a finished build, with every
  link replaced by the file it names. `runTests` prepares the workspace, makes the copy, gives the
  lease back (`release` of `leaseWorkspace`) and runs from the copy. A copy is a `Workspace` whose
  `copy` names the engine tree and the build it was made from. Both are looked at again after the
  cloning, and the copy is dropped when either moved.
  - Code that is handed a copy never reads the workspace. What it wants to know of the engine tree
    and the build it asks `engineTree` and `buildIdentity` in `test/runDirectory.ts`, which answer
    for the copy.
  - A copy holds only the folders of its planned tests. So a plan is made in the workspace, and no
    directory or pattern is ever resolved in a copy.
  - A copy has no mach. A harness that cannot be started without it, or that ends before any test
    started, is refused as inconclusive (`test-copy-broken`).
  - When a copy cannot be made, the run goes on in the workspace, whose lease it still holds. Only
    an engine that changed meanwhile ends it (`engine-moved`).
  - Whoever looks for the commands at work lists the copies (`listTestCopies`) beside the workspaces.
- **Renewing.** `engine/poolRenew.ts` judges which workspaces are old for a project and removes those
  that may go. `mode/renew.ts` builds their replacements. The `usedBy` section of `workspace.json`
  names the repository a workspace served. Every lease writes it.
- **Host locks.** `engine/hostLocks.ts` owns the locks over what a host has once: the display, build
  slots, a quiet host and browser slots. They apply in both modes.
- **Waiting for a compile.** `build` and `run` give their lease back while they wait for the compile
  locks (`WorkspaceOptions.giveBack`, `compileLocks` in `engine/build.ts`). Taking it again prepares
  the workspace anew, so the engine holds the checkout before the build is chosen.

## A gate in detail

[gate.md](../docs/gate.md) describes the gate for users. `check/gate.ts` decides what a commit owes and
moves the refs. `check/gateRun.ts` runs it in the workspace the gate holds, in this order:

1. **Check, build and lanes.** The check runs beside component deployment and the build
   (`checkAndRun`). It only reads the engine source. The lanes, stress runs and native tests start
   after the build and do not wait for the check.
2. **Quiet entries.** An entry declared `quiet` measures a host at rest. It starts once the check and
   every other lane, stress run and native test have ended.
3. **Negative controls.** They start once the check and everything above have ended. In a gate that
   can move a ref they do not start after a red entry.
4. **Smoke starts.** They run one after the other in the gate's own workspace.

In a run without controls, `check/gateCopy.ts` moves the lanes that can to a test copy made right after
the build. Two queues then work side by side, one in each place, and hold each other's quiet entries
(`beforeQuiet`): those of the workspace wait for the other lanes of the copy, and those of the copy
for the whole workspace. The smoke starts follow the queue of the workspace, which is given back once
they and the check have ended. The lanes are planned in the workspace (`Declared.fromCopy`), before
the copy is made, and run as planned in either place. The queue of the copy starts once the first lane
that stays has a browser slot (`RunOptions.onBrowser`), so that the workspace is not held for a slot,
or once a native test that comes before it has started.

A red entry of the first two steps stops none of the others. Each of the two steps is one line of
chunks over all lanes and workspaces (`check/gateQueue.ts`, `test/unitLine.ts`). A lane holds a
browser only while a chunk of it runs, not while its output is judged. The controls are dealt out by `check/gateWorkers.ts`.

### Further workspaces

Lanes and controls also run in further built workspaces, called spares (`check/gateSpares.ts`,
`mode.withSpareWorkspace`). A spare is leased and prepared like any other workspace. The gate takes
only what is free, unless `--wait-workers` lets it wait. Work starts in the gate's own workspace, and
a spare joins when it is ready. Spares that both lanes and controls want are held from one to the
other. All are released before the smoke starts.

Work that runs side by side logs through `logWhole`, so its lines stay together.

### Controls beside each other

A negative control changes the engine of its workspace, so a workspace runs one at a time. With
`gate.controlOverlay` there is an exception (`test/overlay.ts`). Such a control writes only into a
copy-on-write clone of the built application, so several run beside each other in one workspace.

The clone links into the engine source for every file the control does not change. What changes the
engine or the build therefore waits until no clone of that workspace is at work
(`ControlSession.engineTurn`, given by `check/gateWorkers.ts`).

### Several gates

Gates of one repository share the refs, so each takes a turn (`check/gateTurn.ts`).
[lifecycle.md](lifecycle.md#the-order-of-the-locks) lists the locks. A running gate looks at the refs
again between entries. A ref that moved to an ancestor of the gated commit is no conflict. After any
other move the gate starts nothing more.

A feedback run (`--lane`) takes no turn and moves no ref (`check/gateFeedback.ts`).
