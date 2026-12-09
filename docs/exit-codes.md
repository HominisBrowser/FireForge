<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Exit codes

A script branches on the exit code, and CI uses it to decide whether to retry or escalate. Every failure also has a stable string `code` (`lock-timeout`, `gate-dirty-tree`). It is printed on stderr with the message, followed by the hint when the failure has one:

```
error[gate-dirty-tree]: <message>
hint: <what to do next>
```

The `--json` failure document `{ schemaVersion, error, code, hint }` carries the same three ([machine-output.md](machine-output.md)). Branch on the exit code for the category and on `code` for the exact cause.

| Code | Name                   | Meaning                                                                                                                                                                                                                                                                      |
| ---: | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|    0 | `SUCCESS`              | Completed. A prompt answered "no" also exits 0: the run did what it was asked.                                                                                                                                                                                               |
|    1 | `GENERAL_ERROR`        | A failure you act on: a red `lint`, `typecheck`, `check` or `doctor`, a refusal before any work started.                                                                                                                                                                     |
|    2 | `CONFIG_ERROR`         | `fireforge.json` or a state document is missing or invalid, including an unknown key.                                                                                                                                                                                        |
|    3 | `DOWNLOAD_ERROR`       | The Firefox source could not be downloaded or extracted, or this host has not downloaded the pin yet.                                                                                                                                                                        |
|    4 | `GIT_ERROR`            | A git operation failed, or a ref could not be moved the way the command requires.                                                                                                                                                                                            |
|    5 | `BUILD_ERROR`          | `mach` failed: a build that did not compile, a test run that went red.                                                                                                                                                                                                       |
|    6 | `PATCH_ERROR`          | A patch did not apply, or the patch queue is inconsistent or could not be changed.                                                                                                                                                                                           |
|    7 | `MISSING_DEPENDENCY`   | A required tool (git, python3, watchman for `watch`) is not installed or not usable.                                                                                                                                                                                         |
|    8 | `INVALID_ARGUMENT`     | The command line is wrong: an unknown option, a bad value, a combination that is refused, or a command for the other mode (`patch-mode-required`, `source-mode-required`). `--version` prints the version only beside `--verbose`; `fireforge --bogus --version` is refused. |
|    9 | `FURNACE_ERROR`        | Component management failed: validation errors, generated typing files out of date.                                                                                                                                                                                          |
|   10 | `RESOLUTION_ERROR`     | Conflicts are left for a person to resolve, such as a rebase that ended with conflict markers.                                                                                                                                                                               |
|   11 | `INTERNAL_ERROR`       | An internal invariant did not hold: a bug in FireForge, never yours to fix. The message asks for a report.                                                                                                                                                                   |
|   12 | `SMOKE_EXIT_FAILURE`   | A smoke start (`run --smoke-exit`) saw console errors that no allowlist entry accepts, or an allowlist entry matched more lines than its `# max-hits:` cap (`smoke-console-errors`).                                                                                         |
|   13 | `SMOKE_LAUNCH_FAILURE` | A smoke start shows no start (`smoke-launch-failed`): the window elapsed without a line from the browser, or the browser exited before the window elapsed, unless it exited cleanly after printing.                                                                          |
|   14 | `INCONCLUSIVE`         | Nothing could be judged, for a reason that is not the commit's: what was judged changed underneath, the browser could not start for the harness, the host was disturbed, a volume is too full, or a workspace setup step failed. Run again; do not report it as red.         |
|   15 | `LOCK_TIMEOUT`         | A wait for a lock or a workspace expired, so the work never started. Run again, or pass `--wait-lock <seconds>`.                                                                                                                                                             |
|  130 | `USER_CANCELLED`       | Interrupted with Ctrl+C (SIGINT), at a prompt or while running. Changes in progress were rolled back.                                                                                                                                                                        |
|  143 | `TERMINATED`           | Asked to stop with SIGTERM. Changes in progress were rolled back.                                                                                                                                                                                                            |

A second interrupt while the first is still being handled ends the process at once with the same code, without the rollback.

## The commands that judge

### `test`

| Result                                                                                                                                                                                                                                                                                                      | Exit |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---: |
| Every planned test file passed, or was skipped beside one that passed; a negative control was caught; the tests stayed green under an `--expect-green` diff                                                                                                                                                 |    0 |
| `--affected`: the change affects no test file, or `--list` listed them; nothing ran (`note=nothing-affected`, `note=list`)                                                                                                                                                                                  |    0 |
| Every test a `--gtest` filter selected ran and passed                                                                                                                                                                                                                                                       |    0 |
| Refused before the harness started: a stale build under `--no-build`, a path that is not a test, `--affected` without a verified commit to start from (`affected-base-missing`), a port a foreign process or an uncleared leftover still holds when the wait ends, or no free Marionette port (`port-busy`) |    1 |
| Red: failures, a crash, a hang, a file that never started or finished, or every planned file skipped (`no-tests`)                                                                                                                                                                                           |    5 |
| `--gtest`: the gtest variant of the engine library did not build (`build-failed`)                                                                                                                                                                                                                           |    5 |
| A negative control failed: `control-missed`, `control-wrong-red`, `control-baseline-red`; the tests went red under an `--expect-green` diff (`control-not-held`)                                                                                                                                            |    5 |
| The engine changed while the harness ran, or a browser could not start for the harness (`test-inconclusive`, `control-inconclusive`)                                                                                                                                                                        |   14 |
| The workspace, the display, a build slot, a port lock another FireForge run holds or the turn to start a harness did not come free (`lock-timeout`); no harness started                                                                                                                                     |   15 |

### `check`

| Result                                                                                                                                                                                                                    | Exit |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---: |
| Every step that ran passed                                                                                                                                                                                                |    0 |
| A step failed, or a step had nothing to run and `check.failOnSkipped` is set (`check-failed`)                                                                                                                             |    1 |
| No step failed, and one timed out while the host was overloaded (`check-inconclusive`)                                                                                                                                    |   14 |
| The workspace holds what a killed command left and the lease could not put it back (`journal-conflict`, `journal-busy`, `materialize-drift`, `materialize-pin-mismatch`, `rollback-failed`); no step's result is reported |   14 |
| An unknown step name for `--only` or `--skip`                                                                                                                                                                             |    8 |
| The workspace did not come free; no step's result is reported                                                                                                                                                             |   15 |

### `gate`

| Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Exit |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---: |
| `verified`: everything passed, or everything but deep entries in a landing gate that ran them for the grace, and `refs/fireforge/verified` is at the commit                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |    0 |
| `pending`: everything passed and acceptances are outstanding; the ref has not moved                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |    0 |
| `feedback`: the entries named with `--lane` passed; no gate result was recorded and the ref has not moved                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |    0 |
| The working tree differs from HEAD (`gate-dirty-tree`); only the check is red (`gate-check-failed`); a control about to run, or one the gate declares, cannot run, judged before the wait for a workspace (`negative-control`, `test-path-missing`)                                                                                                                                                                                                                                                                                                                                                                                 |    1 |
| No commit to judge (`gate-no-commit`); the verified commit is not an ancestor (`gate-not-fast-forward`), or the last deep pass is not one for a gate that runs the deep entries, or that reads a recorded result that ran them (`gate-deep-not-fast-forward`); the ref moved while the gate ran to a commit the gated one does not descend from (`gate-ref-moved`), found at an entry boundary or at the end; the record of the deep run cannot be read (`gate-deep-state-unreadable`), or, with `gate.deep.grace`, the time a deep run became owed cannot be written; a deep pass whose record cannot be written moves neither ref |    4 |
| The build, a lane, a stress run, a native test entry, a control or a smoke start is red (`gate-failed`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |    5 |
| The working tree or HEAD changed while the gate ran (`gate-tree-moved`); every failed entry was blocked because the engine changed under it (`gate-inconclusive`) or because the host slept, lost its network, had no display awake or (for an entry with a window) had input during both of its runs (`gate-host-disturbed`); a volume has too little free space to start work, or every failed entry was blocked by that (`disk-low`); the host is slow before any work, a git call above `slowCallMs` twice in a row (`host-slow`)                                                                                               |   14 |
| The workspace did not come free, or every failed entry was blocked because a lock it needed did not (`lock-timeout`); another gate on the commit did not finish, also for `gate status --wait`; the repository's gate turn, held by a gate of another worktree, did not come free                                                                                                                                                                                                                                                                                                                                                   |   15 |

A gate that exits 0 has not necessarily moved the ref: read `result=` on the verdict line, `outcome` in the JSON document, or the ref itself. A landing gate that runs the deep entries because `gate.deep.grace` has run out exits by its landing entries: a deep entry that is red in it leaves the gate `verified` with exit 0 and `deep=failed` on the verdict line, which is what a script that needs the deep result reads ([gate.md](gate.md#the-deep-run)). A red check with green lanes exits 1 because nothing `mach` ran failed; any red build or declared entry exits 5 whatever the check said.

`gate accept` exits 1 when a lane it stands on has no recorded pass for the commit (`gate-evidence-missing`), when a scene comparison decides the acceptance and the gate has not made it for the commit in this checkout (`gate-scenes-missing`) or made it and it failed (`gate-scenes-failed`), or when the tree is dirty, and 8 for an undeclared ID.

`scenes diff` exits 0 whether or not scenes differ, and 8 for a path that is not a directory.

### Workspaces

| Result                                                                                                                                           | Exit |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ---: |
| A step of `workspace.setup` failed in the workspace a command leased (`workspace-setup-failed`); the command's own work never started            |   14 |
| A command that needs a build named a static workspace with `--workspace` (`workspace-static`)                                                    |    1 |
| A command named a workspace whose record this FireForge cannot read, or the pool holds nothing else it could use (`workspace-unreadable`)        |    1 |
| `workspace add` would exceed `maxWorkspaces` (`workspace-limit`), or `workspace add --build` would leave less than `minFreeGb` free (`disk-low`) |    1 |
| `workspace renew` has a replacement to build and the host never downloaded the project's Firefox (`pristine-missing`); nothing was removed       |    3 |
| `workspace renew` in a patch-mode project (`invalid-argument`)                                                                                   |    8 |
| No workspace came free in time (`lock-timeout`)                                                                                                  |   15 |

`workspace renew` exits 0 when nothing is old, and when it left old workspaces or could not create a replacement within the host's limits: both are named in its output. A replacement whose build fails exits 5 (`build-failed`).

### Worktrees

| Result                                                                                                                                      | Exit |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ---: |
| `worktree clear` ran; what git refused for one worktree or branch is listed with it                                                         |    0 |
| `worktree clear` outside a git repository (`worktree-no-repository`), or in one with no local default branch (`worktree-no-default-branch`) |    4 |
| `--idle-for` is not a number with a unit                                                                                                    |    8 |

The clearing a verified gate runs under `worktree.clear: "after-gate"` never changes the gate's exit code.

### Other commands

| Result                                                                                                                                                                                                                          | Exit |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---: |
| `status --check` with something unaccounted for (`status-not-clean`); the JSON report is written first                                                                                                                          |    1 |
| `run` whose browser ended abnormally (`browser-exited`), or a `run --screenshot` whose browser ended without writing the file (`screenshot-missing`)                                                                            |    5 |
| `furnace validate` found an error, or more warnings than `--max-warnings` (`furnace-validation-failed`); `furnace types --check` found a generated file out of date (`furnace-typing-drift`); each writes its JSON report first |    9 |

### `doctor`

Exits 0 when no check failed (warnings do not count) and 1 otherwise (`doctor-unhealthy`). A missing tool of `externalToolchains` is a failed check when it is `required` and a warning otherwise.
