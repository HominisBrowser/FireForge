<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Exit codes

A script branches on the exit code, and CI uses it to decide whether to run again. Every failure also has a `code`, a stable name such as `lock-timeout`. stderr shows it with the message, and with a hint when there is one:

```
error[gate-dirty-tree]: <message>
hint: <what to do next>
```

With `--json` the [failure document](machine-output.md#--json) carries the same. The exit code gives the kind of failure, and `code` the exact cause.

| Code | Name                   | Meaning                                                                                                        |
| ---: | ---------------------- | -------------------------------------------------------------------------------------------------------------- |
|    0 | `SUCCESS`              | Completed.                                                                                                     |
|    1 | `GENERAL_ERROR`        | Something to act on: a red `lint`, `typecheck`, `check` or `doctor`, or a refusal before any work started.     |
|    2 | `CONFIG_ERROR`         | `fireforge.json` or a record of the project is missing or invalid.                                             |
|    3 | `DOWNLOAD_ERROR`       | The Firefox source could not be downloaded or unpacked, or this host does not have it.                         |
|    4 | `GIT_ERROR`            | A git operation failed, or a ref could not be moved as the command requires.                                   |
|    5 | `BUILD_ERROR`          | A build failed, a test run went red, or the browser failed.                                                    |
|    6 | `PATCH_ERROR`          | A patch did not apply, or the patch queue is inconsistent.                                                     |
|    7 | `MISSING_DEPENDENCY`   | A tool such as git, Python or TypeScript is missing or not usable.                                             |
|    8 | `INVALID_ARGUMENT`     | The command line is wrong, or the command belongs to the other mode.                                           |
|    9 | `FURNACE_ERROR`        | A component is invalid, or its generated typing files are out of date.                                         |
|   10 | `RESOLUTION_ERROR`     | Conflicts are left for a person, as after a `rebase` (`rebase-conflicts`).                                     |
|   11 | `INTERNAL_ERROR`       | A bug in FireForge. The message asks for a report.                                                             |
|   12 | `SMOKE_EXIT_FAILURE`   | `run --smoke-exit` saw a console error nothing allows, or an allowed one too often (`smoke-console-errors`).   |
|   13 | `SMOKE_LAUNCH_FAILURE` | `run --smoke-exit` saw no sound start: no output, or a browser that ended too early (`smoke-launch-failed`).   |
|   14 | `INCONCLUSIVE`         | Nothing could be judged, for a reason that is not the commit's. Run again; it is not red.                      |
|   15 | `LOCK_TIMEOUT`         | A lock or a workspace did not come free, so the work was not done. Run again, or pass `--wait-lock <seconds>`. |
|  130 | `USER_CANCELLED`       | Ctrl+C (SIGINT) ended the command.                                                                             |
|  143 | `TERMINATED`           | SIGTERM ended the command, or its terminal was closed.                                                         |

The sections below list the results a script is likely to meet. Any other error ends with the code of its kind in this table. An error FireForge did not foresee (`unexpected-error`) exits 1.

A command that a signal ends first undoes the changes it had under way. What it cannot undo in time, the next command does. A second signal ends the process at once and undoes nothing. The same signal within a second counts as one, because `npx` and `npm run` pass a single Ctrl+C on twice.

## The commands that judge

### `test`

[machine-output.md](machine-output.md#test) explains each `reason`.

| Result                                                                                                        | Exit |
| ------------------------------------------------------------------------------------------------------------- | ---: |
| Every planned file passed, or was skipped beside one that passed                                              |    0 |
| Every native test of `--gtest` passed                                                                         |    0 |
| A control was caught, or the tests stayed green under `--expect-green`                                        |    0 |
| Nothing had to run: `--list`, `--check-only`, or a change that affects no test                                |    0 |
| Refused before a harness started, such as `build-stale`, `port-busy`, `test-path-missing` or `affected-limit` |    1 |
| The tests passed, and the `--results` file could not be written (`results-unwritable`)                        |    1 |
| Red (`test-failure`): a failure, a crash, a hang, a file that did not start or end, or no test at all         |    5 |
| A control failed: `control-missed`, `control-wrong-red`, `control-baseline-red`, `control-not-held`           |    5 |
| The build before the tests failed (`build-failed`)                                                            |    5 |
| The engine changed, or a browser or a test server could not start (`test-inconclusive`)                       |   14 |
| The same for a control, or the volume is too full for one (`control-inconclusive`)                            |   14 |
| No test could run from a [test copy](testing.md#runs-from-a-copy) (`test-copy-broken`)                        |   14 |
| The engine changed while a test copy was made of it (`engine-moved`)                                          |   14 |
| The checkout was edited while the command waited (`checkout-moved`)                                           |   14 |
| A lock or a workspace did not come free, so nothing was judged (`lock-timeout`)                               |   15 |

A refusal keeps the exit code of its cause. It is 8 for a wrong argument, 2 for the configuration and 14 for a workspace that could not be set up.

### `check`

| Result                                                                                        | Exit |
| --------------------------------------------------------------------------------------------- | ---: |
| Every step that ran passed                                                                    |    0 |
| A step failed, or had nothing to run while `check.failOnSkipped` is set (`check-failed`)      |    1 |
| `--only` or `--skip` names an unknown step                                                    |    8 |
| No step failed, and one could not judge (`check-inconclusive`)                                |   14 |
| The workspace could not be set up (`workspace-setup-failed`)                                  |   14 |
| The workspace holds what a killed command left, and it could not be undone                    |   14 |
| The workspace did not come free, or a landing gate still ran its quiet lanes (`lock-timeout`) |   15 |

The codes for what a killed command left are `journal-conflict`, `journal-busy`, `materialize-drift`, `materialize-pin-mismatch` and `rollback-failed`. With these, `workspace-setup-failed` and `lock-timeout` the check ends without a report. In patch mode it also does when a step needs the engine and `engine/` is missing (exit 1) or `furnace.json` cannot be read (exit 2).

### `gate`

| Result                                                                                        | Exit |
| --------------------------------------------------------------------------------------------- | ---: |
| `verified`, `pending` or `feedback` with nothing red                                          |    0 |
| Only the check is red (`gate-check-failed`)                                                   |    1 |
| The working tree differs from HEAD (`gate-dirty-tree`)                                        |    1 |
| The project's lockfile installs another version of FireForge (`gate-version`)                 |    1 |
| A declared control cannot run (`negative-control`, `test-path-missing`)                       |    1 |
| The record of a running gate cannot be read (`gate-lock-unreadable`)                          |    1 |
| There is no commit to judge (`gate-no-commit`)                                                |    4 |
| HEAD does not descend from the verified commit (`gate-not-fast-forward`)                      |    4 |
| HEAD does not descend from the last deep pass, for a deep gate (`gate-deep-not-fast-forward`) |    4 |
| A ref moved during the run to a commit HEAD does not descend from (`gate-ref-moved`)          |    4 |
| The build or a declared entry is red (`gate-failed`)                                          |    5 |
| The working tree or HEAD changed during the run (`gate-tree-moved`)                           |   14 |
| Every failed entry is blocked: it could not judge (`gate-inconclusive`)                       |   14 |
| Every failed entry is blocked: the host was disturbed (`gate-host-disturbed`)                 |   14 |
| The engine changed while a test copy was made of it (`engine-moved`)                          |   14 |
| A volume has too little free space (`disk-low`)                                               |   14 |
| The [host is slow](gate.md#a-slow-host), so nothing started (`host-slow`)                     |   14 |
| The gate, or every failed entry, waited too long for a lock (`lock-timeout`)                  |   15 |

- Exit 0 does not mean that the commit is verified. Read `result=` on the verdict line, or `outcome` in the JSON document.
- When entries are blocked for different reasons, the first of them decides.
- An entry could not judge when the engine changed under it or held files that belong to no commit, when a browser or a test server could not start, when its workspace could not be set up, or when the check was inconclusive.
- The host is disturbed when it slept, lost its network or had no display awake, or when somebody used it during an entry with a window.

`gate accept`:

| Result                                                                                                       | Exit |
| ------------------------------------------------------------------------------------------------------------ | ---: |
| The decision is recorded                                                                                     |    0 |
| A lane it stands on has no recorded pass for the commit (`gate-evidence-missing`)                            |    1 |
| The gate has not compared the scenes it decides (`gate-scenes-missing`), or could not (`gate-scenes-failed`) |    1 |
| The working tree differs from HEAD (`gate-dirty-tree`)                                                       |    1 |
| Another decision was recorded at the same moment (`gate-accept-raced`)                                       |    4 |
| `gate.acceptance` does not declare the ID                                                                    |    8 |

With `--verify` it ends as the gate it runs. When the recorded run of the commit is red it runs none, and ends as that run did.

`gate status` exits 0 whatever it finds, a red gate included. With `--wait` it ends as soon as the gate of HEAD has a red entry, with `--until-end` only once that gate has ended. It exits 15 when the wait runs out first (`lock-timeout`).

`gate stop` exits 0 when it stopped every gate it was asked to, or when none was running. It exits 1 when `--pid` names no running gate of this checkout (`gate-not-running`), or when a gate could not be stopped (`gate-stop-failed`), or when it finds none to stop and the record of one cannot be read (`gate-lock-unreadable`).

### Workspaces

| Result                                                                                                                   | Exit |
| ------------------------------------------------------------------------------------------------------------------------ | ---: |
| `--workspace` names a static workspace for a command that needs a build (`workspace-static`)                             |    1 |
| `--workspace` names one that does not exist, or one on another Firefox (`workspace-not-found`, `workspace-pin-mismatch`) |    1 |
| `--workspace` names one whose record cannot be read, or the pool has no other (`workspace-unreadable`)                   |    1 |
| `workspace remove` names one that is in use (`workspace-busy`)                                                           |    1 |
| `workspace add` would exceed `maxWorkspaces` (`workspace-limit`)                                                         |    1 |
| `workspace add --build` would leave less than `minFreeGb` free (`disk-low`)                                              |    1 |
| A workspace has to be made, and this host does not have its Firefox (`pristine-missing`)                                 |    3 |
| `workspace renew` could not build a replacement (`build-failed`)                                                         |    5 |
| `workspace renew` in a patch-mode project (`invalid-argument`)                                                           |    8 |
| A step of [`workspace.setup`](workspaces.md#workspace-setup) failed (`workspace-setup-failed`)                           |   14 |
| No workspace came free in time (`lock-timeout`)                                                                          |   15 |

`workspace renew` exits 0 when nothing is old. It also does when it left an old workspace, or when the limits of the host allow no replacement. Its output names both.

### Worktrees

| Result                                                                    | Exit |
| ------------------------------------------------------------------------- | ---: |
| `worktree clear` ran, even when git refused to remove something           |    0 |
| The project is not in a git repository (`worktree-no-repository`)         |    4 |
| The repository has no local default branch (`worktree-no-default-branch`) |    4 |
| `--idle-for` is not a number with a unit (`invalid-argument`)             |    8 |

The clearing after a gate (`worktree.clear`) never changes the exit code of the gate.

### Other commands

Each of these writes its report first.

| Result                                                                                                         | Exit |
| -------------------------------------------------------------------------------------------------------------- | ---: |
| `status --check`: something is unaccounted for (`status-not-clean`)                                            |    1 |
| `lint` or `typecheck` is red (`lint-failed`, `typecheck-failed`)                                               |    1 |
| `token lint` found something, or `token coverage` is below `--min` (`token-lint-failed`, `token-coverage-low`) |    1 |
| `verify` found a problem in source mode (`verify-failed`)                                                      |    2 |
| `verify` found a problem in patch mode (`verify-failed`)                                                       |    6 |
| `furnace validate` is red (`furnace-validation-failed`)                                                        |    9 |
| `furnace types --check` found an outdated file (`furnace-typing-drift`)                                        |    9 |

These end without a report.

| Result                                                                                           | Exit |
| ------------------------------------------------------------------------------------------------ | ---: |
| `run` or `package`: the build is missing or older than the engine (`build-stale`)                |    1 |
| `scenes export`: the store does not have what was asked for (`scenes-export-missing`)            |    1 |
| `status`, `verify` or `lint`: this host does not have the project's Firefox (`pristine-missing`) |    3 |
| `build`, or a command with `--build`: the build failed (`build-failed`)                          |    5 |
| `run`: the browser ended badly (`browser-exited`), or left no screenshot (`screenshot-missing`)  |    5 |
| `scenes diff`: a path is not a directory (`invalid-argument`)                                    |    8 |
| `typecheck`: a generated typing file is out of date (`furnace-typing-drift`)                     |    9 |

`scenes diff` exits 0 whether or not scenes differ.

### `doctor`

`doctor` exits 1 when a check failed (`doctor-unhealthy`), and otherwise 0. Warnings do not count. A missing tool of `externalToolchains` is a failure when it is `required`, and a warning when it is not.
