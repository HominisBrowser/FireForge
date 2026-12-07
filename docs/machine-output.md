<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Machine output

FireForge has three things a script reads: the exit code ([exit-codes.md](exit-codes.md)), the `--json` document, and the verdict line. stdout carries results and nothing else; progress, warnings and errors go to stderr.

## `--json`

With `--json`, stdout is exactly one JSON document on one line. It always carries `schemaVersion` (currently `1`); adding a key keeps the version, removing or retyping one raises it.

A failure writes this document instead of the command's own, unless the command had already written its result:

```json
{ "schemaVersion": 1, "error": "<message>", "code": "<stable-code>", "hint": "<what to do next>" }
```

`hint` is absent when the error has none. Without `--json` the same failure is two lines on stderr, `error[<code>]: <message>` and `hint: <hint>`; with `--json` those lines are still written to stderr. `code` is a stable kebab-case tag such as `lock-timeout`, `invalid-argument` or `gate-dirty-tree`. The commands that judge (`lint`, `typecheck`, `check`, `test`, `gate`, `doctor`, `status --check`, `furnace validate`) write their full document and then fail through the exit code, so a red result is the result document, not the failure document.

These commands take `--json`:

<!-- json-commands -->

- `fireforge setup`
- `fireforge config get`
- `fireforge config set`
- `fireforge rebase`
- `fireforge migrate`
- `fireforge doctor`
- `fireforge download`
- `fireforge workspace list`
- `fireforge workspace add`
- `fireforge workspace remove`
- `fireforge workspace renew`
- `fireforge workspace repair`
- `fireforge worktree list`
- `fireforge worktree clear`
- `fireforge status`
- `fireforge lint`
- `fireforge typecheck`
- `fireforge verify`
- `fireforge check`
- `fireforge build`
- `fireforge run`
- `fireforge test`
- `fireforge control new`
- `fireforge gate`
- `fireforge gate accept`
- `fireforge gate status`
- `fireforge scenes diff`
- `fireforge package`
- `fireforge export`
- `fireforge import`
- `fireforge resolve`
- `fireforge re-export`
- `fireforge patch rename`
- `fireforge patch reorder`
- `fireforge patch split`
- `fireforge patch move-files`
- `fireforge patch delete`
- `fireforge patch retire`
- `fireforge patch compact`
- `fireforge patch set`
- `fireforge discard`
- `fireforge reset`
- `fireforge override`
- `fireforge restore`
- `fireforge upstream`
- `fireforge merge-driver install`
- `fireforge register`
- `fireforge wire`
- `fireforge token add`
- `fireforge token list`
- `fireforge token show`
- `fireforge token lint`
- `fireforge token coverage`
- `fireforge furnace create`
- `fireforge furnace apply`
- `fireforge furnace status`
- `fireforge furnace validate`
- `fireforge furnace types`
- `fireforge furnace rename`
- `fireforge furnace remove`
- `fireforge furnace override`
- `fireforge version`

<!-- /json-commands -->

`bootstrap`, `watch`, `furnace diff` and `merge-driver run` have no JSON form: they hand the terminal to another program, stream until stopped, or write a patch body. `--json` written before a subcommand's name (`gate --json status`) reaches a subcommand that takes it.

## The verdict line

A command whose result is a pass/fail judgement ends stdout with one line:

```
FIREFORGE-VERDICT: PASS [key=value ...]
FIREFORGE-VERDICT: FAIL reason=<reason> [key=value ...]
```

Nothing follows it on stdout. Whitespace and `%` inside a value are percent-encoded, so the line splits on spaces into `key=value` pairs; decode a value with `decodeURIComponent`. Under `--json` the line is not written: the document carries the judgement.

The line is written on every way out. A run stopped by a signal writes `FAIL reason=killed signal=SIGINT` (or `SIGTERM`) before it cleans up, so a log tail can tell "killed" from "still running". A run that fails before it could judge writes `FAIL reason=<code>` with the error's `code`, a command line that does not validate included (`FAIL reason=invalid-argument`, for an unknown option as for a refused combination). `--help` writes no verdict line.

The `--json` document of each of these commands carries the same judgement as a boolean `pass`. These commands end with a verdict line:

<!-- verdict-commands -->

- `fireforge check`
- `fireforge test`
- `fireforge gate`
- `fireforge furnace validate`

<!-- /verdict-commands -->

### `check`

```
FIREFORGE-VERDICT: PASS steps=7 passed=3 skipped=4
FIREFORGE-VERDICT: FAIL reason=check-failed failed=status,lint steps=7 passed=1 skipped=4
FIREFORGE-VERDICT: FAIL reason=check-inconclusive inconclusive=eslint steps=8 passed=4 skipped=3
FIREFORGE-VERDICT: FAIL reason=check-failed failed=status,lint steps=7 passed=1 skipped=4 log=<path> logs=<directory>
```

| Key            | Meaning                                                                                                                                                           |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reason`       | `check-failed` when a step is red; `check-inconclusive` when none is and a step could not be judged; otherwise an error `code` (`lock-timeout`, `engine-missing`) |
| `failed`       | The red steps, comma-separated                                                                                                                                    |
| `inconclusive` | The steps that ended on their timeout while the host was overloaded, when no step is red                                                                          |
| `steps`        | Steps in the report                                                                                                                                               |
| `passed`       | Steps that passed                                                                                                                                                 |
| `skipped`      | Steps that did not run                                                                                                                                            |
| `log`          | A failed (or, with no red step, inconclusive) step's whole output, as the first such step with output names it; the file is `<step>.log`                          |
| `logs`         | With more than one such step: the directory holding the `<step>.log` of each; absent when one step has a log                                                      |

The document is `{ pass, failed, inconclusive, durationMs, steps }`. Each step is `{ name, kind, status, detail, durationMs, skipped, output }`: `kind` is `builtin` or `extra`; `status` is `pass`, `fail`, `inconclusive` (a step that ended on its timeout while the host was overloaded) or `skipped`; `skipped` is `config` (left out by `check.skip` or `--skip`), `unavailable` (the project has nothing for it to run) or `null`; `output` holds what a failed or inconclusive step reported, line by line (the last 30 lines of an extra step's output, all of what a built-in step reports), and `log` is the file holding the step's whole output, or `null` for a step that is not red or reported nothing.

The environment of a `check.extraSteps` command is in [quality.md](quality.md#extra-steps).

### `test`

```
FIREFORGE-VERDICT: PASS checks=12 unexpected=0 log=<path> [results=<path>]
FIREFORGE-VERDICT: FAIL reason=test-failures shards=3/4 log=<path>
FIREFORGE-VERDICT: FAIL reason=preflight note=build-stale
```

| `reason`               | Meaning                                                                                                                                                |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `test-failures`        | The suite ran and reported unexpected results, or planned files never started or finished                                                              |
| `crash`                | The harness or the browser died, or a clean exit showed no completed suite                                                                             |
| `server-startup`       | A test server never came up before any test ran                                                                                                        |
| `no-tests`             | The harness ran nothing, or skipped every planned file                                                                                                 |
| `validate`             | The harness was green and the lane's `validate` command exited nonzero                                                                                 |
| `inconclusive`         | The engine changed while the harness ran, or a browser could not start for the harness (`note=harness-startup`); exit code 14                          |
| `control-missed`       | A negative control's tests stayed green with the mutation applied                                                                                      |
| `control-wrong-red`    | A negative control went red, but not at exactly the expected assertions                                                                                |
| `control-baseline-red` | A negative control's tests were red without the mutation                                                                                               |
| `control-not-held`     | With `--expect-green`: the tests went red with the diff applied                                                                                        |
| `preflight`            | Refused before the harness started (exit 1); `note=` is the refusal's `code`, such as `build-stale` or `port-busy`, and its text precedes the verdict  |
| `lock-timeout`         | The workspace, the display, a build slot, a port lock another FireForge run holds or the turn to start a harness did not come free; no harness started |
| `killed`               | A signal ended the run; `signal=` names it                                                                                                             |

| Key                                                                                                  | Meaning                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `checks=<n>` `unexpected=<n>`                                                                        | The harness summary of a run with one harness invocation; `files=<n>` stands in place of `checks=<n>` when xpcshell ran several files in parallel and logged one result per file and no assertion                                                                                                                                       |
| `skipped=<n>`                                                                                        | Planned files the harness skipped, when there are any: a condition of their manifest holds for the run, or every test task of them was skipped                                                                                                                                                                                          |
| `skipped-tasks=<n>`                                                                                  | Test tasks the browser harness skipped (`add_task(...).skip(…)`), when there are any                                                                                                                                                                                                                                                    |
| `shards=<passed>/<total>`                                                                            | A run of several invocations                                                                                                                                                                                                                                                                                                            |
| `runs=<passed>/<total>`                                                                              | `--repeat`                                                                                                                                                                                                                                                                                                                              |
| `pref-pinned=<name>[,<name>]`                                                                        | A `--mach-arg --setpref` a selected mochitest's manifest pins to another value, so the harness ignored it ([testing.md](testing.md#how-tests-are-dispatched))                                                                                                                                                                           |
| `started=<n>/<m>` `first-unstarted=<path>` `started-source=`                                         | Where a run that did not start every planned file stopped, and what that was read from                                                                                                                                                                                                                                                  |
| `unfinished=<n>` `app-exit=<signal>`                                                                 | Files that started and never ended; the signal the browser died on                                                                                                                                                                                                                                                                      |
| `note=`                                                                                              | `exit-noise-ignored` or `teardown-noise-ignored` on a pass that overruled harness noise; `harness-startup` on an `inconclusive` run whose browser could not start                                                                                                                                                                       |
| `port=<n>`                                                                                           | With `note=harness-startup`: the port the browser could not bind, else the Marionette port the run held                                                                                                                                                                                                                                 |
| `control=caught\|missed\|wrong-red\|baseline-red\|inconclusive` `control-restore-build=done\|failed` | A negative control ([testing.md](testing.md#negative-controls)), and the build that restored a compiled mutation                                                                                                                                                                                                                        |
| `control=held\|not-held\|inconclusive`                                                               | With `--expect-green` ([testing.md](testing.md#green-under-a-diff)): whether the tests stayed green with the diff applied; `control-restore-build=` as for a control                                                                                                                                                                    |
| `control-red=<names>`                                                                                | On `control=wrong-red`: the test functions the mutated run went red in (the assertion message where the harness names no function), comma-separated, at most five and then `+<n>`. On `control=not-held`: the first red                                                                                                                 |
| `baseline=run\|recorded\|lane:<id>\|stress:<id>`                                                     | With `control=`: where the green of the unmutated tests came from: `run` (the control ran them), `recorded` (the workspace had recorded a green run of exactly these tests on this engine and build), or, for a control a gate ran, the lane or stress run of that gate that passed them ([gate.md](gate.md#the-baseline-of-a-control)) |
| `affected=<n>` `note=nothing-affected\|list`                                                         | With `--affected` ([testing.md](testing.md#tests-a-change-affects)): how many test files the change affects, first on the line; `note=nothing-affected` on the pass of a change that affects none (no harness started), `note=list` for `--list`, which runs nothing                                                                    |
| `via=overlay\|engine`                                                                                | With `control=`, for a control that asked for a clone of the application (`--overlay on`, or `gate.controlOverlay`): whether the mutation of the judged run was laid over a clone or applied to the engine ([gate.md](gate.md#controls-over-a-clone-of-the-application))                                                                |
| `browsers=<n>` `chunk=<k>[,<k>]` `chunk-log=<path>`                                                  | A run split over browsers ([testing.md](testing.md#several-browsers-at-once)): how many chunks it was cut into, the chunks that are not a pass, and the output of the first of them alone                                                                                                                                               |
| `shuffle=<seed>` `orphans-reaped=<n>`                                                                | The `--shuffle` seed; harness processes left over and terminated                                                                                                                                                                                                                                                                        |
| `log=<path>` `results=<path>`                                                                        | The run's complete output; the `--results` document                                                                                                                                                                                                                                                                                     |

The document of a run under `--affected` also carries `affected`: `{ since, changed, tests, notes }`, the revision the change is counted from, how many paths differ, the affected files as `{ path, reasons }` (a reason is `{ kind: 'changed' }`, `{ kind: 'loads', path }`, `{ kind: 'control', id }` or `{ kind: 'mapped', glob }`) and what could not be judged. A run that starts no harness (`--list`, or nothing affected) has the document `{ schemaVersion, verdict: 'pass', pass: true, tests: [], note, affected }`.

The document (also written by `--results`) is `{ schemaVersion, verdict, pass, reason?, log, tree, tests, chunks?, dispatches, files, summary, built?, engineMoved?, harnessStartup?, marionettePort?, validateExit? }`: `verdict` is `pass` or `fail`, and `pass` is true exactly when it is `pass`; `marionettePort` is the Marionette port a run with mochitest files leased; `harnessStartup` is `{ line, port?, attempts }` for a browser that could not start on any attempt, with the output line that says so; `tests` are the planned files with their suite; `chunks`, of a run split over browsers, is one `{ index, pass, reason?, tests, log, validateExit? }` per chunk: whether its own invocations passed and its own validator accepted, how many files it holds and where its output alone is; `dispatches` are the harness invocations with exit code, the `chunk` of a split run, attempts (every harness launch, the relaunch after an xpcshell install repair included) and verdict; `files` is one record per test file per invocation with its failures (at most 10 per file, each assertion and message clipped to 400 characters, `failuresOmitted` counting the rest) and, for a file that ended unexpectedly, the harness's `message`; `timedOut: true` marks a file whose browser stopped answering, whose process tree FireForge ended when the harness reported the application timed out (its `status` is `TIMEOUT`, it is unfinished, and the dispatch's verdict is `crash`) ([testing.md](testing.md#the-verdict)); `endedAt` is when the file ended, in milliseconds since the epoch, when the harness's log says; a skipped file carries `skipped: true`: one the harness skipped under a condition of its manifest (its `status` is `SKIP`), or a browser test file in which test tasks were skipped, none ran and nothing was unexpected; `skippedTasks` names the test tasks the browser harness skipped (`add_task(...).skip(…)`), in order, and is absent when there are none; a browser test file carries `tasks`, `[{ name, ms }]` in run order: each task function (`add_task`, `add_setup`) under the name the harness logs for it, with the milliseconds from the harness's `Entering` record for the task to its `Leaving` record, or to the file's end for a task the harness never left (one that timed out); a task the harness wrote no such record for cannot be timed and is left out, so an xpcshell file, a plain mochitest and a reftest have no `tasks`; a dispatch's `verdict` carries `failureBlocks`, the failing lines read from the output when no structured log named a failure; `summary` is `{ files, passed, failed, skipped, skippedTasks, unfinished, neverStarted, reaped }`, where a skipped file counts in `skipped` and never in `passed`, and `skippedTasks` counts the skipped tasks of all files. The document of an `--expect-green` run is the run's own with `control`: `held`, `not-held` or `inconclusive`. A negative control's document is `{ schemaVersion, verdict, pass, control, why?, targets, seen?, restoreBuild?, via?, overlay?, baselineFrom?, baseline?, mutated? }`, where `baseline` and `mutated` are run documents, `via` (`overlay` or `engine`) says how the mutation of the judged run reached the browser when the control asked for a clone of the application and `overlay` why a control that asked was judged in the engine ([gate.md](gate.md#controls-over-a-clone-of-the-application)), `baselineFrom` says where the green of the unmutated tests came from (`run`, `recorded`, or `lane:<id>` or `stress:<id>` for a control of a gate; `baseline` is the document of that run when the control ran it itself) and `seen` lists the reds of the mutated run, those an `--allow` label names included, as `{ test, name, message? }`: the test file, the test function the assertion failed in (empty where the harness names none) and the assertion's message, each clipped to 400 characters and at most 20. `restoreBuild` is `done` or `failed` for the build of the restored engine, and `deferred` for a control of a run of several (`gate --lane 'control:*'`), whose restoring build is left to the next control or to the end of the run.

A `--gtest` run ([testing.md](testing.md#native-tests)) uses the same reasons and these keys: `tests=<n>` (the tests that started) and `unexpected=<n>` (those that failed), `skipped=<n>` when tests skipped themselves, `unfinished=<Suite.Name>` for the test a process died or timed out in, `runs=<passed>/<total>` under `--repeat`, and on a `crash` a `note=`: `died-in-test`, `never-ended`, `exit-after-tests`, `never-started` or `timeout`. Its document is `{ schemaVersion, verdict, pass, reason?, suite, filter, log, tree, runs, tests, summary, built?, engineMoved? }`: `suite` is `gtest`; `filter` is the one filter handed to googletest; `runs` is one record per process, `{ run, exitCode, timedOut, source, reason?, note?, unfinished? }`, where `source` says whether the records were read from the process's structured log (`log`) or from its output (`output`); `tests` is one record per test per process, `{ test, run, finished, status?, unexpected, durationMs?, failures, failuresOmitted? }`, with `status` `PASS`, `FAIL` or `SKIP` and each failure `{ message, stack? }` (at most 10 per test, the message clipped to 400 characters); `summary` is `{ tests, passed, failed, skipped, unfinished, reaped }`.

### `gate`

```
FIREFORGE-VERDICT: PASS result=verified commit=<sha>
FIREFORGE-VERDICT: PASS result=pending commit=<sha> accept=visual,wording
FIREFORGE-VERDICT: PASS result=verified commit=<sha> reused=lane:tiles
FIREFORGE-VERDICT: PASS result=verified commit=<sha> rerun=lane:tiles
FIREFORGE-VERDICT: PASS result=pending commit=<sha> accept=visual scenes-changed=12
FIREFORGE-VERDICT: PASS result=verified commit=<sha> not-owed=lane:tiles,lane:sidebar deep-left=3
FIREFORGE-VERDICT: PASS result=verified commit=<sha> reused=lane:tiles carried=12 deep=ran
FIREFORGE-VERDICT: PASS result=verified commit=<sha> stood=lane:tiles@0123456789ab,lane:captures@0123456789ab
FIREFORGE-VERDICT: PASS result=verified commit=<sha> deep=failed deep-red=lane:captures,stress:soak
FIREFORGE-VERDICT: PASS result=verified commit=<sha> deep-left=146 controls-owed=focus,order,width,+143
FIREFORGE-VERDICT: FAIL result=failed reason=gate-host-disturbed failed=lane:tiles blocked=lane:tiles commit=<sha> rerun=lane:tiles
FIREFORGE-VERDICT: PASS result=feedback
FIREFORGE-VERDICT: FAIL result=failed reason=gate-failed failed=check,lane:tiles commit=<sha>
FIREFORGE-VERDICT: FAIL reason=gate-dirty-tree
```

| Key              | Meaning                                                                                                                                                                                                                                                                                                                               |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `result`         | `verified` (the ref is at the commit), `pending` (passed; acceptances outstanding; the ref has not moved), `failed`, or `feedback` (a `--lane` subset)                                                                                                                                                                                |
| `reason`         | `gate-failed` for a red entry; `lock-timeout`, `gate-inconclusive`, `gate-host-disturbed` or `disk-low` when every failed entry is blocked; otherwise the `code` of what stopped the gate (`gate-dirty-tree`, `gate-not-fast-forward`, `gate-deep-not-fast-forward`, `gate-ref-moved`, `gate-tree-moved`, `disk-low`, `lock-timeout`) |
| `failed`         | The failed entries, comma-separated: `check`, `build`, `lane:<id>`, `stress:<id>`, `gtest:<id>`, `control:<id>`, `run:<id>`                                                                                                                                                                                                           |
| `blocked`        | The failed entries that could not judge the commit (a lock did not come free, the engine changed under them, or the host slept, lost its network or had no display awake during both of their runs); a subset of `failed`                                                                                                             |
| `commit`         | The gated commit; absent for feedback                                                                                                                                                                                                                                                                                                 |
| `accept`         | The acceptance IDs still to record with `fireforge gate accept <id> --note <text>`                                                                                                                                                                                                                                                    |
| `ref-moved`      | With `result=failed`: the gate also ended early because this ref (`refs/fireforge/verified` or `refs/fireforge/deep`) left the commit behind, and the entries it did not start are `skipped`; a gate with nothing red that ends so has `reason=gate-ref-moved` and no `result` ([gate.md](gate.md#gates-in-several-worktrees))        |
| `reused`         | The entries taken from an earlier run of the commit, by `gate --resume` or by a gate continuing a run that was killed or blocked, comma-separated, not run again ([gate.md](gate.md#resuming))                                                                                                                                        |
| `carried`        | How many of the controls the gate would otherwise run were not, because a proof of each stands ([gate.md](gate.md#controls-owed))                                                                                                                                                                                                     |
| `stood`          | The lanes and stress runs not run because a pass of each at an ancestor of the commit stands, each as `<id>@<commit>` with the first 12 characters of the commit of that pass, comma-separated ([gate.md](gate.md#earlier-passes))                                                                                                    |
| `rerun`          | The entries that ran twice because the first run was red while the host slept, lost its network or had no display awake, comma-separated ([gate.md](gate.md#a-host-that-sleeps-or-loses-its-network))                                                                                                                                 |
| `not-owed`       | The lanes and stress runs left out because no path changed since the verified commit matches their `paths`, comma-separated ([gate.md](gate.md#lanes-owed)); changes no exit code                                                                                                                                                     |
| `deep`           | `ran`: the deep entries were part of the gate and count in `result`. `failed` or `pending`: a landing gate ran them for the grace and `result` stands on its landing entries; `refs/fireforge/deep` stayed and the deep run is still owed, for what `deep-red` or `deep-accept` names ([gate.md](gate.md#the-deep-run))               |
| `deep-red`       | With `deep=failed`: the deep entries that were red or blocked, comma-separated; changes no exit code                                                                                                                                                                                                                                  |
| `deep-accept`    | With `deep=pending`, and with `deep=failed` when there are any: the acceptances that stand on a deep entry and are not recorded                                                                                                                                                                                                       |
| `deep-left`      | How many deep entries a landing gate left out; changes no exit code                                                                                                                                                                                                                                                                   |
| `controls-owed`  | The declared controls with no standing proof, comma-separated ([gate.md](gate.md#controls-owed)); informs, changes no exit code                                                                                                                                                                                                       |
| `scenes-changed` | How many scenes differ from the baseline (changed, resized, added or removed), over every lane whose scenes were compared ([gate.md](gate.md#scenes)); absent when no lane compared any; changes no exit code                                                                                                                         |
| `scenes-renamed` | How many scenes only took another name, their pictures being the same bytes; absent when none; not part of `scenes-changed`                                                                                                                                                                                                           |
| `scenes-small`   | How many scenes differ in some pixels but by too little to be `changed`, over every lane whose scenes were compared; absent when none; not part of `scenes-changed`                                                                                                                                                                   |
| `duration-ms`    | How long the run took by the clock, in milliseconds, its waits included; only in a project that declares `gate.budgetMinutes`, and absent when the gate ran nothing; changes no exit code                                                                                                                                             |

`reused`, `stood`, `rerun`, `not-owed`, `deep-red` and `controls-owed` grow with what a project declares: each names at most three IDs and then, as its last item, `+<n>` for the `<n>` it leaves out (`controls-owed=focus,order,width,+143`). The JSON document lists every one (`resume.reused` and `entries`, `notRun`, `owed`), as `gate status --json` does for the controls and lanes. `failed`, `blocked`, `accept` and `deep-accept` always name every ID.

`PASS` means nothing was red; only `result=verified` means the commit is verified. A gate that outlives its session leaves this line in whatever file its output went to (`.fireforge/gate/detached.log` for one started with `--detach`, whose starting command prints no verdict line), and `gate status` says meanwhile whether it is still running.

The document is `{ outcome, basis, pass, commit, tree, entries, check, pending, notOwed, recordedAt, durationMs, waited, artifacts, owed, notRun, deep, resume, cleared, runningElsewhere, refMoved }`. `runningElsewhere` is empty unless the gate moved `refs/fireforge/verified` while gates of other worktrees of the repository were running or waiting for the repository's gate turn; then it lists each as in `gate status --json` below, but a deep run of a commit the ref moved past that holds the deep turn alone, with `descends`, whether its commit descends from the commit the ref moved to (`null` for a gate that does not say its commit) ([gate.md](gate.md#gates-in-several-worktrees)). `refMoved` is `null` unless the gate is `failed` with a red entry and also ended early because a ref it would move left the commit behind; then it is `{ ref, commit, why }`, the ref, the commit it is at now (`null` when it was deleted) and the sentence the gate printed, and each entry the gate did not start is `skipped` with its `detail` beginning `not started:` and the same reason. A gate that ended so with nothing red prints no such document: it ends with the error document of `gate-ref-moved` (exit 4). Either way `.fireforge/gate/<commit>/result.json` and `gate status` hold every entry, the ones not started included. `durationMs` is how long the run the entries come from took by the clock, its waits included: this invocation's, or that of the recorded run (`null` when nothing ran, and for a recorded result that does not say). `notRun` lists the declared entries the gate left out, which ran nothing and count for nothing, as `{ id, state, why }`: `state` is `not-owed` for a lane or a stress run whose `paths` no change since the verified commit matches ([gate.md](gate.md#lanes-owed)) and `deep` for an entry a landing gate leaves to a deep run; such an entry is not in `entries`. `deep` is `{ ran, why, commit, red, accept }`: whether the deep entries were part of what `entries` reports, for a landing gate that ran them by itself the reason (`null` otherwise), and the commit `refs/fireforge/deep` is at after the gate (`null` when no deep run has passed) ([gate.md](gate.md#the-deep-run)). `red` and `accept` are empty except in a landing gate that ran the deep entries for the grace and passed on its landing entries: `red` lists the deep entries that did not pass, which are `fail` in `entries` while `pass` is true, and `accept` the acceptances that stand on a deep entry and are not recorded; either keeps the deep ref where it was. `cleared` is `null` unless `worktree.clear` is `after-gate` and the gate ended `verified`; then it is the document of `worktree clear --json` ([`worktree`](#worktree)) for the clearing the gate ran as its last step, or `null` when that clearing could not run. `outcome` is the verdict's `result`. `basis` says where the entries come from: `run` (this invocation ran them), `recorded` (the pass recorded for this commit stands, or this gate waited for another gate of the commit and reports what that one recorded, red included; `recordedAt` is when that run ended and `waited` is true when it ended while this gate waited), `documents` (only `gate.documents` paths changed since the verified commit, so the check alone ran), `controls` (only documents, control diffs and `gate.controls` changed, so the check ran, and the build and the controls that changed when there were any), `already-verified`, or `feedback`. Each entry is `{ id, status, detail, durationMs, waitedMs?, ranAt?, reused?, carried?, stood?, artifacts?, blocked?, hint?, control?, baseline?, via?, load?, rerun?, disturbed?, notExcused?, scenes? }` with `status` `pass`, `fail` or `skipped` (after a red build or a build that could not run). `blocked` (`lock-timeout`, `inconclusive`, `host` or `disk`) marks a failed entry that could not judge the commit, with the error's `hint`; `control` is a negative control's outcome (`caught`, `missed`, `wrong-red`, `baseline-red`, `inconclusive`), and `baseline` on such an entry where the green of its unmutated tests came from: `run`, `recorded`, or `lane:<id>` or `stress:<id>` for an entry of the same gate that passed them ([gate.md](gate.md#the-baseline-of-a-control)). `durationMs` of an entry is the time it ran, and `waitedMs` the time it waited for locks that were not free when it asked (the quiet lock, the display, a build slot, a turn at the harness start, a port lock), which `durationMs` leaves out; `waitedMs` is absent on an entry that waited for none ([gate.md](gate.md#quiet-lanes)). `ranAt` is when the entry ended; `reused` is true on an entry taken from an earlier run of the commit, and `ranAt` is then when it originally ran. `carried` is present on a control that was not run because a proof of it stands ([gate.md](gate.md#controls-owed)): `{ tree, commit?, at, source }`, the tree and commit it was caught on, when, and whether the proof is `shared` (from `refs/fireforge/controls`) or `local` (from this checkout's record); such an entry is a `pass` with `durationMs` 0 and no `artifacts`. `stood` is present on a lane or a stress run that was not run because a pass of it at an ancestor of the commit stands ([gate.md](gate.md#earlier-passes)): `{ commit, tree, at, why }`, the commit and tree of that pass, when it ended (also its `ranAt`), and why nothing the entry is owed by changed since; such an entry is a `pass` with `durationMs` 0, and has `artifacts` (and `scenes`, for a lane that declares them) only when the output of that pass was brought into this run's directory. `rerun` is present on an entry that ran twice: `{ detail, disturbed, artifacts? }`, the first run's detail (with when its failing test files ended, where the run says), what the host did during it, and where its output was kept relative to the run's directory; `status`, `detail` and `artifacts` of the entry are the second run's, and `durationMs` covers both. `disturbed` is present on a `blocked: host` entry: what the host did during the run the entry reports. `notExcused` is present on a red entry that was not run again though the host was disturbed: a sentence that names the first failing test file, when the last one ended and what the host did only after ([gate.md](gate.md#a-host-that-sleeps-or-loses-its-network)). Both list `{ kind, after, seconds? }`, `kind` being `suspended`, `network-lost`, `display-asleep` or `input` (a key or the pointer reached the host during an entry with a window, on macOS), `after` the seconds into the run when it began, and `seconds` how long it lasted (absent for a network or a display still away at the end; for `input`, how long input went on arriving, 0 for one reading). `load` is present on an entry that was red, blocked or interrupted when the host could be sampled: `{ cpus?, start?, end?, busiest?, others?, idle?, callMs?, limitMs? }` (without a load average, on Windows say, `cpus`, `start`, `end` and `busiest` are absent and the rest stays), the one-minute load average when the entry started and ended, when either exceeded `cpus` the busiest process outside the command's own process tree as `{ pid, name, cpu }`, and in `others` the other FireForge commands that held a pool workspace, the display or a build slot when the entry ended, each `{ pid, command?, checkout?, workspace?, display?, build? }` (at most eight), and in `idle`, for an entry with a window on a host that reports input, the least time in seconds between a reading and the host's last input while it ran ([gate.md](gate.md#a-host-that-sleeps-or-loses-its-network)), and in `callMs` the milliseconds one `git status` took in an empty repository when the entry ended, with `limitMs` the `slowCallMs` it is held against ([gate.md](gate.md#a-slow-host)). It informs and never changes a verdict. `resume` is `null` unless the gate planned what to take from an earlier run: with `--resume`, or when it continued a run that was killed or blocked, or one that passed with a deep entry red. A gate that returns before that (a commit already verified, a recorded pass that stands) has `null`. Otherwise it is `{ reused, why }`, the IDs of the entries taken and, for a `--resume` that could take none (a controls-only run takes none), the reason (`null` otherwise). `pending` lists the acceptances the commit owes and nobody recorded; `notOwed` lists, as `{ id, why }`, the ones nobody recorded and that the change since the verified commit does not owe ([gate.md](gate.md#acceptance)). `owed` lists the declared controls with no standing proof as `{ id, reason, detail, inputs?, inputCount? }`, `reason` being `never-run`, `changed`, `tree-changed`, `missed`, `wrong-red` or `not-caught`. `inputs` and `inputCount` are present on a `tree-changed` control whose inputs changed ([gate.md](gate.md#controls-owed)): `inputCount` is how many changed, and `inputs` lists the first 50 of them as `{ path }`, the path relative to the repository. `check` is the check document of this invocation or `null`. `artifacts` is the run's directory, `.fireforge/gate/<commit>/`, which holds `result.json` and one directory per entry (`lane-<id>/output.log`, `lane-<id>/results.json`, `lane-<id>/upload/`, `run-<id>/console.txt`), and `disturbed/<entry>/` for the first run of an entry that ran twice. `scenes` is present on a lane that declares scenes and passed, unless its scenes could not be compared ([gate.md](gate.md#scenes)): `{ baseline?, differing, counts, page? }`, with `baseline` the commit whose stored scenes they were compared with (absent when there was none, and nothing was compared), `differing` the number of changed, resized, added and removed scenes together, `counts` as in [`scenes`](#scenes) below, and `page` the page showing them, relative to the run's directory (the document's `artifacts`); the entry's `detail` then ends `scenes-changed=<differing>`, followed by `scenes-renamed=<n>` when scenes were renamed.

`gate status --json` carries these keys:

| Key                | Meaning                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion`    | The version of the document's shape, as in every `--json` document                                                                                                                                                                                                                                                                                                                            |
| `head`             | The commit checked out                                                                                                                                                                                                                                                                                                                                                                        |
| `clean`            | Whether the working tree equals HEAD                                                                                                                                                                                                                                                                                                                                                          |
| `verified`         | The verified commit, or `null` when no gate has passed yet                                                                                                                                                                                                                                                                                                                                    |
| `relation`         | `verified`, `ahead` (HEAD descends from the verified commit), `diverged` or `unverified`                                                                                                                                                                                                                                                                                                      |
| `ahead`            | How many commits HEAD is ahead of the verified commit; `null` unless `relation` is `ahead`                                                                                                                                                                                                                                                                                                    |
| `accepted`         | The acceptances recorded for HEAD's tree, by ID, each `{ by, at, note, commit, scenes? }`                                                                                                                                                                                                                                                                                                     |
| `pending`          | The IDs of the acceptances HEAD owes and nobody recorded                                                                                                                                                                                                                                                                                                                                      |
| `reopened`         | The recorded acceptances the gate owes again, as `{ id, why }`: the captures or the baseline of a scene comparison differ from what was accepted, or the comparison failed; each one is also in `pending`                                                                                                                                                                                     |
| `notOwed`          | The acceptances nobody recorded and that the change does not owe, as `notOwed` above                                                                                                                                                                                                                                                                                                          |
| `controls`         | The declared controls owed a run, as `owed` above. A control with a standing proof is not listed. On a tree with uncommitted changes no proof is judged against the tree, and every declared control that is not owed follows as `{ id, reason, detail }` with `reason` `not-judged`; no other key lists those                                                                                |
| `scenes`           | The scene comparisons the gate of HEAD made in this checkout, as `{ lane, acceptance, baseline, differing, page }`: `acceptance` is the ID the comparison decides or `null`, `baseline` the commit compared with or `null`, and `page` the absolute path of the page or `null`                                                                                                                |
| `lanes`            | The declared lanes and stress runs as `{ id, state, why, commit? }`: `state` is `owed` (a gate of HEAD runs it), `stood` (owed, and a pass at an ancestor stands for HEAD, so a gate of HEAD without `--fresh` does not run it; `commit` is the commit of that pass), `not-owed` (its `paths` match no change, the commit needs only part of the gate, or HEAD is verified already) or `deep` |
| `deep`             | Where the deep run stands (below)                                                                                                                                                                                                                                                                                                                                                             |
| `running`          | The gates running in this checkout, as `{ pid, since, kind, commit, onHead, entry, entries, checkout }` (below)                                                                                                                                                                                                                                                                               |
| `runningElsewhere` | The gates running from the other worktrees of the repository, those waiting for a turn of the repository's refs included, as `{ checkout, pid, since, kind, commit, entry, entries }` (below); `--wait` does not wait for them                                                                                                                                                                |
| `waitedMs`         | The milliseconds `--wait` waited for a running gate of HEAD, for gates in line for its run slot and for running feedback runs; `null` without `--wait`                                                                                                                                                                                                                                        |
| `feedback`         | The last `--lane` feedback run of each feedback directory, when it is over, as `{ dir, pid, startedAt, endedAt, pass, entries, total }`: `endedAt` is `null` when its process is gone without having ended, `pass` says it ended with all `total` entries passed, and `entries` are those that ended                                                                                          |
| `died`             | The run of HEAD whose process no longer exists and that wrote no result, as `{ pid, startedAt, entries, ended, total }` (`entries` the IDs it was at work on; `ended` of `total` entries had ended), or `null`                                                                                                                                                                                |
| `result`           | What the gate recorded for HEAD in this checkout, as `{ pass, finishedAt, durationMs, entries }`, or `null`: `pass` is that gate's `pass`, `durationMs` is the time that run took by the clock (`null` when the result does not say), and each entry is an entry of the gate's document above                                                                                                 |

`running` is read from the locks without taking or changing them: `kind` is `full` or `feedback`, `since` is the ISO time the process asked for its run slot, `commit` is the commit a full gate judges, `onHead` says it is HEAD, `entry` is `{ id, position, total, since }` for the entry it is on, or `null` when it recorded none, and `entries` lists every entry at work, in the order they started, each `{ id, position, total, since, workspace }` with `workspace` the name of the workspace it runs in (`engine` in a patch-mode project, `null` when the record does not say); a gate whose lanes or controls run in several workspaces is on several entries at once, `entry` is then the first of `entries`, and `entries` is empty when `entry` is `null`. A feedback run lists the entries it is at work on the same way, with `commit` `null`: `position` and `total` count its build and the entries it was asked for. `checkout` is the top directory of the worktree the gate runs from. `runningElsewhere` is read the same way from the other worktrees, as `worktree list` reads them, and its entries have the same keys but `onHead`.

`gate accept --json` is `{ id, commit, tree, acceptance, pending }`, `acceptance` being the record as stored.

`deep` in `gate status --json` is `{ scheduled, entries, commit, ahead, passedAt, ageDays, owed, reasons, owedSince, grace, forced, error }` ([gate.md](gate.md#the-deep-run)):

| Key         | Meaning                                                                                                                                              |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scheduled` | Whether `gate.deep` is declared. Without it `owed` is always false                                                                                   |
| `entries`   | The IDs of the declared deep entries                                                                                                                 |
| `commit`    | The commit of the last deep pass (`refs/fireforge/deep`), or `null`                                                                                  |
| `ahead`     | How many commits HEAD is ahead of it; `null` when there is none or HEAD does not descend from it                                                     |
| `passedAt`  | When the last deep pass was made (ISO), or the commit's own date when no record of the pass is kept; `null` without one                              |
| `ageDays`   | Its age in days, or `null`                                                                                                                           |
| `owed`      | Whether a deep run is owed for HEAD                                                                                                                  |
| `reasons`   | Why, as `{ reason, detail }`: `reason` is `never-run`, `diverged`, `paths`, `commits`, `days`, `pin` or `fireforge`. Empty when none is owed         |
| `owedSince` | Since when it has been owed (ISO): written once per deep pass, by the first checkout descending from it that found it owed. `null` when none is owed |
| `grace`     | `gate.deep.grace` in days, or `null`                                                                                                                 |
| `forced`    | Whether the next landing gate that has work to do runs the deep entries itself: owed for the grace or longer                                         |
| `error`     | `null`, or why where the deep run stands could not be read (with `gate.deep` declared); every other key is then unknown                              |

An acceptance record is `{ by, at, note, commit, scenes? }`. `scenes` is present when a lane names the acceptance in `scenes.acceptance`: one `{ lane, baseline, changed, resized, added, removed, digests }` per such lane, with `baseline` the commit the scenes were compared with (`null` when nothing was compared), the four lists the names of the scenes that differed when the person decided, and `digests` the SHA-256 of the capture file of each changed, resized and added scene, by name. The acceptance stands only for that baseline, those scenes and those files ([gate.md](gate.md#what-a-changed-scene-costs)).

### `scenes`

`scenes diff --json` prints the document a gate lane writes as `scenes.json` in its output directory:

```json
{
  "schemaVersion": 1,
  "lane": "captures",
  "commit": "<sha>",
  "tree": "<sha>",
  "baseline": "<sha>",
  "before": "/Users/me/.fireforge/scenes/3f1c…/<sha>/captures",
  "after": "/work/browser/.fireforge/gate/<sha>/lane-captures/captures",
  "tolerance": { "channel": 24, "ratio": 0.0005 },
  "counts": {
    "before": 716,
    "after": 720,
    "same": 680,
    "changed": 12,
    "resized": 0,
    "added": 4,
    "removed": 0,
    "renamed": 0,
    "small": 3,
    "volatile": 24
  },
  "differing": 16,
  "changed": [
    {
      "name": "sidebar-open",
      "ratio": 0.0131,
      "pixels": 13414,
      "box": [0, 96, 320, 480],
      "size": [1280, 800]
    }
  ],
  "resized": [{ "name": "panel", "before": [1280, 800], "after": [1280, 820] }],
  "added": ["sidebar-pinned"],
  "removed": [],
  "renamed": [],
  "small": [
    {
      "name": "settings-row",
      "ratio": 0.0003,
      "pixels": 1715,
      "box": [40, 220, 300, 24],
      "size": [2936, 1946]
    }
  ],
  "volatile": [
    { "name": "memory-report", "kind": "changed", "ratio": 0.21, "box": [0, 0, 1280, 800] }
  ],
  "page": "/work/browser/.fireforge/gate/<sha>/lane-captures/scenes.html"
}
```

| Key                | Meaning                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lane`             | The gate lane, or `null` for `scenes diff`                                                                                                                                                                                                                                                                                                                                                                  |
| `commit`, `tree`   | What a full gate judged; `null` for a `--lane` feedback run and for `scenes diff`                                                                                                                                                                                                                                                                                                                           |
| `baseline`         | The commit whose stored scenes were compared with; `null` when there was none (the lists are then empty) and for `scenes diff`                                                                                                                                                                                                                                                                              |
| `before`, `after`  | The directories compared; `before` is `null` when there was nothing to compare with                                                                                                                                                                                                                                                                                                                         |
| `tolerance`        | The tolerance that applied                                                                                                                                                                                                                                                                                                                                                                                  |
| `counts`           | Scenes in each set, scenes that are the same, and the length of each list                                                                                                                                                                                                                                                                                                                                   |
| `differing`        | `changed`, `resized`, `added` and `removed` together: the gate's `scenes-changed`                                                                                                                                                                                                                                                                                                                           |
| `changed`          | Largest change first. `from` names the scene under its old name when a declared rename applied to it, as for `resized`, `small` and `volatile`. `ratio` is the share of the scene's pixels that differ, `pixels` their number, `box` the rectangle `[x, y, width, height]` holding them all, `size` the scene's `[width, height]`. For files compared byte for byte the four are `null` and `note` says why |
| `resized`          | The `[width, height]` before and after                                                                                                                                                                                                                                                                                                                                                                      |
| `added`, `removed` | Scene names                                                                                                                                                                                                                                                                                                                                                                                                 |
| `renamed`          | `{ from, to }` for each removed and added scene whose files are the same bytes, and each scene a declared rename took to another name without changing its picture: one scene under the two names. It is in no other list and not in `differing`                                                                                                                                                            |
| `findings`         | One line for each rename declared in `renames` that did not apply and why; empty when none                                                                                                                                                                                                                                                                                                                  |
| `small`            | The scenes with differing pixels that are too few or too scattered to be `changed`, largest share first, with the figures of `changed`: they are in no other list and not in `differing`                                                                                                                                                                                                                    |
| `volatile`         | The scenes matching `volatile` that are not the same: `kind` is `changed`, `resized`, `added` or `removed`; `ratio` and `box` as for `changed`, else `null`                                                                                                                                                                                                                                                 |
| `page`             | The page that shows the scenes side by side, or `null` when none was written                                                                                                                                                                                                                                                                                                                                |
| `error`            | Present when a gate could not make the comparison: why. `baseline` is then `null` and the lists are empty                                                                                                                                                                                                                                                                                                   |

### `status`

`status --json` is `{ mode, owned, groups, pending, clean }`. `owned` lists every owned path as `{ path, group }`, `group` being the ID of its group. `groups` lists the groups in application order as `{ id, kind, paths }`, `paths` being how many owned paths the group holds: `kind` is `patch`, `component` (the upstream changes of a source-mode component), `created` (a source-mode group of created files) or `furnace` (the files a Furnace component deploys, which are not among `owned`). `pending` lists what is unaccounted for as `{ code, subject?, message, hint? }`.

### `migrate`

`migrate --json` is `{ state, mode, converted, removed, manual, rewritten, deleted, followUp, verify, pass }`. `state` is `upgraded`, or `current` when the project was already in the current format and nothing was written. `converted`, `removed` and `manual` are lists of `{ key, message }`: what was rewritten, what was dropped and why, and what was not carried over because only a person can decide it. `rewritten` and `deleted` are project-relative files. `verify` is the `verify` document and `pass` its outcome. `migrate --to-source --json` is `{ created, overridden, deleted, pristineCommit }`.

A pre-push hook can compare the tree of `refs/fireforge/verified` with the tree of the commit being pushed:

```sh
test "$(git rev-parse refs/fireforge/verified^{tree})" = "$(git rev-parse "$pushed"^{tree})"
```

### `furnace validate`

```
FIREFORGE-VERDICT: PASS errors=0 warnings=2
FIREFORGE-VERDICT: FAIL reason=furnace-validation-failed errors=1 warnings=0
```

`reason` is `furnace-validation-failed` when an error, or more warnings than `--max-warnings`, makes it red. The document is `{ pass, judged, errors, warnings, findings, excepted }`.

### `workspace`

`workspace list --json` is `{ engine, host, workspaces, unreadable, waiters }`. It reads the locks without taking or changing them, so it is safe to poll.

`unreadable` lists the pool workspaces whose record this FireForge cannot read, each `{ name, path, reason }`; they are in no other list, and no command of this version uses them ([workspaces.md](workspaces.md#several-fireforge-versions-on-one-host)). `workspace repair --json` is `{ name, repaired, dropped, buildDropped }`: `dropped` names the keys of the workspace's record that this version does not read and left out (empty for a record it reads), and `buildDropped` says whether a build record it could not read went with them.

Each workspace is `{ name, path, pin, commit, built, static, build, clonedFrom, for, lessee, old, holders, leased, leases, unidentifiedHolders }`. `built` says a build has configured its object directory. `static` says the workspace is never built ([workspaces.md](workspaces.md#static-workspaces)). `for` is the label `workspace add --for` recorded, or `null`. `lessee` is `{ checkout, root, at }` for whoever leased it last, or `null`. `old` is `null` unless the command ran in a source-mode project and the workspace is old for it ([workspaces.md](workspaces.md#renewing-after-a-firefox-move)); then it is `{ renewable, standing, reason }`: `renewable` says whether `workspace renew` removes it, `standing` is `renewable`, `leased`, `running` (a process runs from it), `pinned` (a checkout of the repository still builds on its Firefox), `checkout-unread` (a checkout's pin cannot be read), `unknown-owner` (nothing records that it served this repository, or it stopped being this repository's while the command ran), `interrupted` (it holds an unfinished change) or `edited` (its engine holds files FireForge's records do not account for, or work `git status` does not show: a commit made in it, another HEAD, staged changes, a stash, a branch the pristine repository did not give it), and `reason` says the same in words, naming the holder, the process or the checkout. `leased` is true while a command holds it. `leases` lists those commands, `holders` their PIDs, and `unidentifiedHolders` counts holders that left no readable record (they also make `leased` true).

`build` is `null` for a workspace that is not built, and otherwise what its last successful build was made from: `{ kind, builtAt, tree, checkout }`. `kind` is `full` or `ui`, `builtAt` the ISO timestamp at which the build was recorded, and `checkout` the project root of the checkout whose source the engine held (`null` when the build did not record it). `tree` identifies the engine's content as that build read it: a commit in the engine's own repository wrapping its working tree. `lessee` says who used the workspace last, for any command; `build.checkout` says whose source its browser was built from.

`workspace renew --json` is `{ pin, dryRun, removed, left, pristineRemoved, pristineOrphans, created, notCreated }`. `pin` is the pin key of the Firefox the project builds on. `removed` lists the old workspaces that were removed as `{ name, pin, built, static }`, and `left` the old ones that stay as `{ name, pin, standing, reason }`, with `standing` and `reason` as in `old` above. `pristineRemoved` names the pristine repositories removed, by directory name, and `pristineOrphans` the ones that serve no workspace and no checkout of the repository and were left because `--prune-pristine` was not given (with it they are in `pristineRemoved`). `created` lists the replacements as `{ name, path, built, buildMs }` (`buildMs` is `null` for one that was not built), and `notCreated` the replacements the host's limits refused as `{ name, reason }`. With `dryRun` true nothing was changed, and `removed`, `pristineRemoved`, `created` and `notCreated` say what a run would do; a planned replacement has `built` false. A run in which nothing is old has every list empty.

`waiters` lists the commands waiting for a pool workspace, in arrival order within each pin, each `{ pid, pin, checkout, command, since, needs, workspace }`: `since` is the ISO timestamp at which the command began to wait, `needs` is `build` or `source` ([workspaces.md](workspaces.md#leasing)), and `workspace` is the workspace the command named with `--workspace`, or `null` for any. `command` is `null` when the waiter did not say.

A lease is `{ pid, mode, since, checkout, command }`: `mode` is `exclusive` or `shared`, `since` is the ISO timestamp at which the holder asked for the lock, `checkout` is the project root of the command that leased a workspace, and `command` is the command it runs. Either is `null` when the holder did not say.

`host` is `{ display, build, quiet, browsers }`, the locks shared by every project on the host. Each carries `leased`, `leases`, `unidentifiedHolders` and `waiting` (the live waiters in the queue). `build` adds `slots`, the limit of `buildSlots` in `host.json`, and `inUse`, the compiles using a slot; a free slot exists while `inUse` is below `slots`. `quiet` is held shared by every compile and exclusively by a quiet gate entry, in one hold for the quiet entries of one gate that run at once, whose lease names the entry that took it ([gate.md](gate.md#quiet-lanes)); a lease's `mode` says which. `browsers` adds `slots`, the limit of `browserSlots` in `host.json` (`null` on a host that counts no browsers, where the lock is never taken), and `inUse`, its holders: each shared lease is one test browser at work, and an exclusive one is the quiet entries of a gate holding every slot.

`engine` is `null` unless the project is in patch mode and has an `engine/`; then it is `{ path, holders, leased, leases, unidentifiedHolders, waiting }` for the engine lock.

### `worktree`

`worktree list --json` is `{ verified, worktrees }`. `verified` is the commit `refs/fireforge/verified` names, or `null` when no gate has passed yet. It reads refs, working trees and locks, takes no lock and changes nothing, so it is safe to poll.

Each worktree is `{ path, branch, head, main, current, prunable, locked, landed, ahead, clean, running }`. `branch` is `null` for a detached HEAD. `main` marks the repository's main working tree and `current` the one the command ran in. `prunable` says the directory is gone, and `locked` that `git worktree lock` holds it. `landed` is true when `head` is the verified commit or an ancestor of it; `ahead` counts the commits on `head` that the verified commit does not hold (`0` when landed, `null` when nothing is verified). `clean` says whether the working tree equals `head` as the gate judges it, or is `null` when it could not be read.

`running` lists the FireForge commands running from the worktree as `{ pid, command, since, workspace, display, build, gate }`: `workspace` is the pool workspace the command leases (`engine` for a patch-mode project's engine, `null` for none; several joined by `, ` for a gate whose lanes or controls run in more than one), `display` and `build` say whether it holds the display lock or a build slot, and `gate` is `null` or `{ kind, commit, entry, entries }` for a running gate (`kind` is `full` or `feedback`; `entry` is `{ id, position, total, since }` or `null`, and `entries` lists every entry at work as `{ id, position, total, since, workspace }`, as in `gate status --json`).

`worktree clear --json` is `{ dryRun, defaultBranch, idleForMs, worktrees, branches }` ([workspaces.md](workspaces.md#clearing-landed-worktrees)). `defaultBranch` is the local branch landed work is measured against, and `idleForMs` the idle window in milliseconds. `worktrees` and `branches` are each `{ removed, left }`; with `dryRun` true nothing was changed and `removed` says what a run would remove.

A removed worktree is `{ path, branch, head }` and a removed branch `{ name, head }`, `head` being the commit it was at. A worktree that stays is `{ path, branch, reasons, detail }`: `reasons` lists everything that keeps it, from `main`, `current`, `missing` (its directory is gone), `locked`, `detached`, `default-branch` (it has the default branch checked out), `dirty`, `unread` (its working tree could not be read), `operation` (a rebase, bisect, merge, cherry-pick or revert is under way in it), `no-commit`, `ahead` (its HEAD holds commits the default branch lacks), `running` (a FireForge command or another process runs from it), `nested` (another worktree of the repository lies inside its directory), `engine` (it holds a patch-mode `engine/`), `recent` (used within the idle window), `no-record` (nothing says when it was last used), `changed` (its branch or commit moved between the judgement and the removal) and `failed` (git refused the removal); `detail` says the same in words, such as `dirty, 2 ahead of main, used 3h ago`. A branch that stays is `{ name, reason, detail }` with `reason` one of `default`, `checked-out` (a remaining worktree has it checked out), `in-use` (a rebase or a bisect of a worktree works on it), `ahead` (it holds commits the default branch lacks, as the default branch is when it is judged for deletion) or `failed` (git refused the deletion, such as a branch that moved, or a default branch that moved, after the branch was judged merged).

### `doctor`

`doctor --json` is `{ healthy, checks }`. Each check is `{ id, title, status, detail, fix }`: `status` is `ok`, `warn` or `fail`, and `fix` is what to run or `null`. Check IDs: `config`, `git`, `pristine`, `engine`, `merge-driver`, `workspaces`, `storage`, `components`, `python`, `journals`, `locks`, `disk`, `speed`, `typing`, and `toolchain:<toolchain>/<tool>` for each tool `externalToolchains` declares. A check that does not apply to the project's mode, or that an earlier failure makes meaningless, is absent.

### Other commands

Each of these writes one document; a key shown as `x?` may be absent, and a value that does not apply is `null`.

| Command                                                                         | Document                                                                                                                                                                      |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `setup`                                                                         | `{ name, vendor, firefoxVersion, appId, binaryName, product, license, mode, files }`, `files` the project-relative files written                                              |
| `config get`                                                                    | `{ key, value, default, type, doc }`                                                                                                                                          |
| `config set`                                                                    | `{ key, value, changed }`                                                                                                                                                     |
| `version`                                                                       | `{ version, build, node }`                                                                                                                                                    |
| `download`                                                                      | `{ commit, pristine, engine, replaced, recovery }`: the pin's commit, the pristine repository, and in patch mode `engine/`, whether it was replaced and the recovery snapshot |
| `build`                                                                         | `{ workspace, kind, escalated, durationMs, unpackaged }`                                                                                                                      |
| `run`                                                                           | `{ exitCode, smoke, screenshot, profile }`                                                                                                                                    |
| `package`                                                                       | `{ objDir, outputs, outputDir, materialized }`                                                                                                                                |
| `lint`                                                                          | `{ pass, errors, warnings, notices, findings, suppressed, waivers }`; a finding is `{ rule, severity, message, path, line, group, measurement?, share? }`                     |
| `typecheck`                                                                     | `{ pass, errors, warnings, projects, owned }`; with `--explain`, `{ file, exists, projects, owned }`                                                                          |
| `verify`                                                                        | `{ mode, problems, pass }`, each problem `{ code, subject?, message, hint? }`                                                                                                 |
| `workspace add`                                                                 | `{ name, path, pin, built, static, for, buildMs }`                                                                                                                            |
| `workspace remove`                                                              | `{ name, removed }`, or with `--for` `{ for, removed, leased }`, the names removed and the names left in use                                                                  |
| `rebase`                                                                        | `{ status, pin, entries, conflicts }`: `status` is `complete`, `conflicts`, `up-to-date`, `dry-run` or `aborted`; `entries` is `{ subject, outcome }` per patch or owned path |
| `export`                                                                        | patch mode `{ patch, files }`; source mode `{ out, patches, digest }`, each patch `{ filename, files }`                                                                       |
| `import`                                                                        | `{ patches, written }`, each patch `{ patch, status, replaced? }`                                                                                                             |
| `resolve`                                                                       | `{ patch, files }`                                                                                                                                                            |
| `re-export`                                                                     | `{ dryRun, patches }`, each patch `{ patch, status, adopted, dropped, stamped }`                                                                                              |
| `patch rename`, `reorder`, `split`, `move-files`, `delete`, `retire`, `compact` | `{ renamed, created, rewritten, removed }` (`renamed` as `{ from, to }`), plus what the operation adds                                                                        |
| `patch set`                                                                     | `{ patch, changed, description, tier, lintIgnore, stagedDependencies }`                                                                                                       |
| `control new`                                                                   | `{ path, out, hunks, added, removed }`: the path the diff names the file by, where it was written, and its hunks and changed lines                                            |
| `discard`                                                                       | `{ paths, snapshot }`, each path `{ path, was, to, owners }`                                                                                                                  |
| `reset`                                                                         | `{ changed, snapshot }`; `{ changed: false, snapshot: null }` when the answer at the prompt is no                                                                             |
| `override`                                                                      | `{ path, record, driverInstalled }`; with `--update`, `{ path, record, previous, updated }`                                                                                   |
| `restore`                                                                       | `{ path, wasDeletion, removedFile }`                                                                                                                                          |
| `upstream`                                                                      | `{ path, commit, blob, mode }` for a file; with `--list`, `{ path, commit, entries }`, the names in the directory, a directory with a trailing `/`                            |
| `merge-driver install`                                                          | `{ driver, changed, labelSupported, removed }`                                                                                                                                |
| `register`                                                                      | `{ path, manifest, entry, changed, dryRun, steps }`                                                                                                                           |
| `wire`                                                                          | `{ name, dryRun, steps }`                                                                                                                                                     |
| `token add`                                                                     | `{ token, file, changed, dryRun, categoryCreated, mirrored }`                                                                                                                 |
| `token list`                                                                    | `{ categories }`, each `{ category, tokens }`                                                                                                                                 |
| `token show`                                                                    | `{ token, values }`                                                                                                                                                           |
| `token lint`                                                                    | `{ filesScanned, findings }`                                                                                                                                                  |
| `token coverage`                                                                | `{ files, percent, tokenUsages, allowlisted, unknownVars, rawColors, foreignDeclarations }`                                                                                   |
| `furnace create`, `override`, `rename`, `remove`, `types`                       | `{ dryRun, paths, notes }`; `types --check` is `{ current, drift }`                                                                                                           |
| `furnace apply`                                                                 | `{ changed, components, written, removed, dryRun }`                                                                                                                           |
| `furnace status`                                                                | `{ current, components }`, each component with its `name`, `kind`, `status` and `reasons`                                                                                     |
