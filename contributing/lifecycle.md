<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Process lifecycle

This page describes a running FireForge process: how it exits, what a signal does, and how locks and multi-file changes survive both. These are invariants. A change that breaks one changes this page in the same commit. [architecture.md](architecture.md) names the module that owns each mechanism.

## Exiting

- `bin/fireforge.ts` is the only caller of `process.exit`. Everything else returns an exit code or throws a `FireForgeError`, whose `exitCode` comes from `kernel/errors.ts`.
- `runProgram` (`cli/program.ts`) turns a thrown error into output and returns the exit code.
- Before the process exits it waits up to 5 seconds for stdout and stderr to be written (`cli/stdio.ts`). `process.exit` would discard what a pipe still has queued. Only a forced exit does not wait.
- A reader that closes the pipe early (`| head`) causes no error.
- An unhandled rejection is printed and exits 1. It is a bug: code awaits or handles every promise.
- When a command returns or fails, or a rejection goes unhandled, while an interrupt is being handled, the interrupt handling makes the exit.

## Signals

`installSignalHandlers` (`kernel/signals.ts`) listens for SIGINT, SIGTERM and SIGHUP.

- **The first signal** runs the phases below and then exits with 130 (SIGINT) or 143 (SIGTERM, SIGHUP).
- **A second signal** while the phases run exits at once with its own code, without rollback. Before that, the `onForceExit` handlers run. They cannot wait. The one in `kernel/process/spawn.ts` sends SIGKILL to every child that is not captured.
- **The same signal again within a second** changes nothing. A terminal sends Ctrl+C to every process in the foreground, and `npx` and `npm run` forward it, so one key press can arrive twice.

`finally` blocks do not run across `process.exit`. What must happen on an interrupt registers with `onShutdown(phase, handler)`. The phases run in this order:

| Phase      | Does                                               | Registered by             |
| ---------- | -------------------------------------------------- | ------------------------- |
| `announce` | writes the verdict line of a command that owes one | `cli/output.ts`           |
| `stop`     | stops the children and waits for them              | `kernel/process/spawn.ts` |
| `rollback` | undoes every open transaction                      | `kernel/journal.ts`       |
| `restore`  | removes temporary browser profiles                 | `engine/run.ts`           |
| `release`  | releases every lock the process holds              | `kernel/lock.ts`          |

Rules:

- `announce` handlers are synchronous and run in the signal's own tick, so nothing can stall them.
- A phase starts once every handler of the phase before has finished. So no child still writes a file that is being restored, and the next holder of a lock never sees a temporary change.
- A handler has 15 seconds. Those of `stop` and `rollback` have 120 seconds. A handler that fails is logged and stops nothing.
- When a handler overruns its time, every later phase is skipped, because a child may still be writing. The journal stays on disk for the next run. The locks are taken over once the process is gone.
- From the first signal on, `run` and `runBytes` start no child and a transaction makes no further change. Both throw `interrupted` (exit 143).

A feature module uses `transaction`, `run` and `withLock`, which register for it. It registers a handler itself only for a temporary change that none of them covers, in the `restore` phase, and takes the handler back once the change is undone.

## Children

- A child process is started through `run` or `runBytes` in `kernel/process/spawn.ts`, with a list of arguments and never a shell string. That is how the `stop` phase knows it.
- Three starts in `kernel/process` are not tracked: a detached gate, which is meant to outlive the command (`detach.ts`), the helper that keeps the host awake (`awake.ts`), and the listing of processes (`identity.ts`).
- A child in its own process group (such as `mach`), or one that writes straight to the terminal, gets SIGTERM, and SIGKILL after its grace. The process does not exit while the group is being torn down.
- A captured child, whose output FireForge reads (such as `git`), gets no signal. The `stop` phase waits for it. If it is still running when the time is up, undo and release are skipped.
- A test run can end its harness early: when the harness prints that the application timed out (`stopWhen` of `runMach`), and when a negative control has shown its expected reds (`stopOnce`). The whole process group is then killed at once.
- A process is identified by its pid and its start time (`kernel/process/identity.ts`). A pid alone is never enough to signal a process or to call the holder of a lock alive.
- A descendant that left the process group is signalled only when its command line names a directory this run owns (`kernel/process/tree.ts`).
- `mach` runs hold the workspace until every process of the run is gone. `test` also finds helpers by the run marker in their environment.
- When FireForge itself was killed, the harness of a test keeps the workspace only until its first process ends (`helpersKeepLocks`): its servers never end by themselves. The next command that takes the workspace to write ends them, and a browser that goes on, before it does anything else (`reapLeftovers`).

## Locks

All locks go through `kernel/lock.ts`. A lock is exclusive, shared, or shared by a limited number of holders.

- A lock is a directory. Taking it is one atomic hard link of the next owner record. Taking over from a dead holder is the same step, so two contenders race for one link and nothing deletes a live claim.
- A holder keeps its lock while any process group it started under the lock still runs, and for a test harness while the harness itself does. So a build that outlives a killed FireForge does not overlap the next one.
- The gate turns and the landing mark are taken with `groups: false` and end with their process. They guard refs, which no harness moves.
- Waiters form a line. Those with high priority are served first, the others in the order they came. A full gate waits with high priority, unless its commit is already verified. The line for a pool workspace (`engine/poolQueue.ts`) goes by arrival alone.
- A waiter prints progress after 5 seconds and then every minute. It gives up after two hours with `lock-timeout` (exit 15). `--wait-lock` and `FIREFORGE_WAIT_LOCK` set another time. With 0 it gives up at once at a holder or a line, but not at a shared taker that is only passing through the gate.
- Locks are not reentrant. Take each lock once, at the outermost point that needs it.
- A command that can wait for a lock takes `--wait-lock`. One that cannot wait does not.

### The order of the locks

A command takes the locks it needs in the order of this table, so two commands never wait for each other. Out of that order a lock is only tried, never waited for. That is the case for the lease of a workspace that is removed or that a static clone is made of, the pool lock for a static clone, and the lease a compile takes back.

One command goes against the table: `workspace add --from` holds the lease of the workspace it copies while it waits for `pool`, so that its wait for the lease holds up nobody who creates a workspace. Therefore a holder of `pool` never waits for a lease.

| Lock                                        | Held for                                | Mode                                    |
| ------------------------------------------- | --------------------------------------- | --------------------------------------- |
| `gate/.lock-run`                            | a gate of the checkout                  | exclusive                               |
| `gate/.lock-feedback`                       | a feedback run of the checkout          | exclusive, four slots                   |
| `gate-turn`, then `gate-turn-deep`          | a gate that can move the ref            | exclusive                               |
| `landing`                                   | a landing gate that has its turn        | shared                                  |
| `pristine-<pin>`                            | the import of a pin                     | exclusive                               |
| `pool`                                      | creating a workspace                    | exclusive                               |
| `pool-turn-<pin>`                           | one look at the line for a workspace    | exclusive                               |
| `workspace-<name>`, the lease               | work in a pool workspace                | exclusive                               |
| `.fireforge/locks/engine`                   | work in the engine of a patch project   | exclusive; shared by who only reads it  |
| `workspace-<name>` of a spare               | the lanes and controls of a gate        | exclusive                               |
| `copy-<n>`                                  | a test copy, from its making to its end | exclusive, only tried                   |
| `locks/setup`                               | the setup steps of a workspace          | exclusive                               |
| `quiet`                                     | a compile, or quiet entries             | shared; exclusive for quiet entries     |
| `build`                                     | a compile                               | shared, up to `buildSlots`              |
| `browsers`                                  | a test browser, or quiet entries        | shared; exclusive for quiet entries     |
| `display`                                   | a browser with a window                 | exclusive                               |
| `port-<n>`                                  | a harness that uses the port            | exclusive; shared by runs that move off |
| `harness-start`                             | the start of a harness                  | exclusive                               |
| the `*.lock` files                          | one change of the files it is named for | exclusive                               |
| `gate/detached.lock`, `gate/.lock-controls` | rewriting one record of the gate        | exclusive                               |
| `durations-<id>`                            | rewriting the durations of tests        | exclusive                               |

Where they live:

- The gate turns: the git directory that the worktrees of the repository share.
- `gate/`: the `.fireforge/` of the checkout.
- The `*.lock` files (`source.lock`, `config.lock`, `furnace.lock`, `state.lock`) and `locks/setup`: the `.fireforge/` of the checkout, or the directory of the pool workspace.
- Every other lock whose name has no directory: `~/.fireforge/locks/`.

What else holds:

- A gate that wants spares only tries their leases, unless `--wait-workers` lets it wait.
- A lease is only tried while `pool-turn-<pin>` is held.
- `browsers` is taken only where `host.json` sets `browserSlots`, by that many test browsers at once. The slots above the fifth are for gates that wait with high priority.
- No piece of work holds both `quiet` for a compile and `browsers`.
- A UI build takes neither `quiet` nor `build`.
- A quiet entry starts no compile, because the compile would wait for the entry's own lock.

## Multi-file changes

A change of several files runs inside `transaction` (`kernel/journal.ts`). An error, a signal or a crash then leaves either the old state or the new one. These changes run in one:

- importing the patch queue into the engine,
- materializing owned files into a workspace,
- deploying components,
- `furnace types`,
- `override`, updating an override, and `restore`,
- the rebase of a source-mode project.

How a transaction works:

- Before a path is touched, a copy of it and a journal record reach stable storage. `writeFiles` takes many files at once and shares the flushes between them.
- When the body returns, every changed path is flushed and the journal is deleted. That deletion is the commit.
- When the body throws, the copies are put back and the error is thrown on. A signal does the same, after the children have stopped.
- After a crash the journal is still there. The next transaction on the same journal path undoes it first.
- One journal path serves one transaction at a time. The caller holds the lock that makes that true.
- Commands that change the same files share the journal path, so each undoes what another left. For the owned files of a source-mode project that is `changeSource` (`source/edit.ts`). In patch mode `import` and `furnace types` share the engine journal (`queue/baseline.ts`), and `import` first undoes every journal of the engine (`recoverInterrupted` in `engine/pool.ts`), as a command that takes the workspace to write does.
- Every path is absolute.

A journal is a `*.journal` file, or lies under `journals/`, in the project's `.fireforge/` or in the directory of a pool workspace. `fireforge doctor --recover` looks there. It undoes each journal while it holds the lock that covers it. It lists and leaves a journal whose lock is held, or that no known lock covers.

`temporaryTransaction` undoes the changes of its body when the body returns as well as when it fails. A negative control's change of the engine is one.

These need no journal:

- A single file is replaced atomically by `kernel/fs.ts`.
- `setup` writes each file once, `fireforge.json` last. A setup that was cut short can be run again.
- `export` writes the queue into a directory beside the target and then moves it into place.
- A control over a clone of the application (`test/overlay.ts`) writes only into the clone. The clone is removed when the run ends, or by the next test run of the workspace after a kill.
- A test copy (`test/testCopy.ts`) is a directory of its own. It is removed when its run, or the last lane of its gate, ends or is interrupted, in the `restore` phase, once its harness has ended. After a kill its lock is free, and the next run of tests on the host ends what still runs from it and removes it (`clearDeadCopies`).

## State documents

Every state document has a schema and is read through it (`kernel/schema.ts`).

- A record that other work relies on, such as a ledger, a lock record or the deep-run state, is never silently reset. When it fails its schema, the error says what repairs it.
- A result that can be made again, such as a recorded gate result or a build baseline, reads as missing.

`.fireforge/state.json` and `workspace.json` are objects of named sections (`project/state.ts`). A module declares its section with `defineStateSection`, updates only that one and carries the others through. A lock serializes the updates, and each replaces the file atomically.

## Where this is tested

- `src/kernel/signals.test.ts`, `signals.integration.test.ts`: the order of the phases, their bounds, the skip after an overrun, a second signal.
- `src/kernel/journal.test.ts`: commit, rollback, recovery after a crash.
- `src/kernel/lock.test.ts`, `lock.integration.test.ts`, `lockRelease.test.ts`: taking over, shared limits, waiting lines, process groups, release.
- `src/kernel/process/spawn.test.ts`: children, their output and their teardown.
- `src/cli/stdio.test.ts`: draining and broken pipes.
