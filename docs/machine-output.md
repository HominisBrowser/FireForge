<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Machine output

A script reads three things from FireForge: the exit code ([exit-codes.md](exit-codes.md)), the `--json` document and the verdict line. stdout carries results only. Progress, warnings and errors go to stderr.

On this page a field written `x?` is absent when it does not apply. Every other field is always there, and is `null` or empty when it has nothing to say. A time is an ISO timestamp and a duration is in milliseconds, unless the table says otherwise.

## `--json`

```sh
fireforge gate status --json
```

stdout is then one JSON document on one line. Every document carries `schemaVersion`, which is `1`; the tables below leave it out. The number stands for this frame: one document per command, and the document of a failure below. It says nothing about the fields of a document. A release that removes a field or changes its type names it in [CHANGELOG.md](../CHANGELOG.md).

A command that fails before it has a result writes this document instead:

```json
{ "schemaVersion": 1, "error": "<message>", "code": "<stable-code>", "hint": "<what to do next>" }
```

`code` is a stable name such as `lock-timeout` or `gate-dirty-tree`. `hint` is absent when the error has none. stderr shows the [same error](exit-codes.md) with and without `--json`.

A red result is not such a failure. These commands write their full document first and then fail through the exit code: `check`, `test`, `gate`, `gate accept --verify`, `lint`, `typecheck`, `verify`, `doctor`, `status --check`, `furnace validate`, `furnace types --check`, `token lint`, `token coverage --min` and `rebase`.

A command that a signal ends may write no document. It exits 130 or 143.

These commands take `--json`:

<!-- json-commands -->

- `fireforge setup`
- `fireforge config get`
- `fireforge config set`
- `fireforge rebase`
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
- `fireforge gate`
- `fireforge gate accept`
- `fireforge gate status`
- `fireforge gate stop`
- `fireforge gate export-proofs`
- `fireforge gate import-proofs`
- `fireforge scenes diff`
- `fireforge scenes export`
- `fireforge package`
- `fireforge export`
- `fireforge import`
- `fireforge override`
- `fireforge restore`
- `fireforge upstream`
- `fireforge merge-driver install`
- `fireforge token lint`
- `fireforge token coverage`
- `fireforge furnace apply`
- `fireforge furnace status`
- `fireforge furnace validate`
- `fireforge furnace types`
- `fireforge version`

<!-- /json-commands -->

`bootstrap` and `merge-driver run` have no `--json`. The option may also stand before a subcommand: `fireforge gate --json status`.

## The verdict line

These commands judge something, and end stdout with one line that says how it came out:

<!-- verdict-commands -->

- `fireforge check`
- `fireforge test`
- `fireforge gate`
- `fireforge furnace validate`

<!-- /verdict-commands -->

```
FIREFORGE-VERDICT: PASS [key=value ...]
FIREFORGE-VERDICT: FAIL [key=value ...]
```

Nothing follows the line on stdout. A failing line has a `reason=`. White space and `%` inside a value are percent-encoded, so split the line on spaces and decode each value with `decodeURIComponent`.

A command that could not finish writes the line too:

- A signal ended it: `FAIL reason=killed signal=SIGINT`. The line comes before the cleaning up.
- It failed before it could judge: `FAIL reason=<code>`, with the `code` of the error. A wrong command line is `reason=invalid-argument`.

When a log has no line, the command still runs, or something killed it outright: SIGKILL, or a host out of memory.

Under `--json` there is no verdict line. The field `pass` of the document says the same; a failure document has `error` instead. `--help` and `gate --detach` write no line either.

### `check`

```
FIREFORGE-VERDICT: PASS steps=7 passed=3 skipped=4
FIREFORGE-VERDICT: FAIL reason=check-failed failed=status,lint steps=7 passed=1 skipped=4 log=<path> logs=<directory>
FIREFORGE-VERDICT: FAIL reason=check-inconclusive inconclusive=eslint steps=8 passed=4 skipped=3 log=<path>
```

| Key            | Meaning                                                                                |
| -------------- | -------------------------------------------------------------------------------------- |
| `reason`       | `check-failed`, `check-inconclusive`, or the `code` of the error that stopped it       |
| `failed`       | The red steps                                                                          |
| `inconclusive` | The steps that could not judge; only when no step is red                               |
| `steps`        | How many steps the report has                                                          |
| `passed`       | How many passed                                                                        |
| `skipped`      | How many did not run                                                                   |
| `stood`        | How many of the passed steps stood on an earlier run; absent when none did             |
| `log`          | The whole output of the first step named in `failed` or `inconclusive` that has one    |
| `logs`         | The directory of the logs, one `<step>.log` each, when more than one such step has one |

The document:

| Field          | Meaning                              |
| -------------- | ------------------------------------ |
| `pass`         | Whether the check passed             |
| `failed`       | The names of the red steps           |
| `inconclusive` | The names of the inconclusive steps  |
| `durationMs`   | How long the check took              |
| `steps`        | One record per step, as listed below |

A step:

| Field        | Meaning                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------- |
| `name`       | The step                                                                                    |
| `kind`       | `builtin`, or `extra` for one of `check.extraSteps`                                         |
| `status`     | `pass`, `fail`, `inconclusive` or `skipped`                                                 |
| `detail`     | One line on how it came out                                                                 |
| `durationMs` | How long it took                                                                            |
| `skipped`    | `config` (left out by `check.skip` or `--skip`), `unavailable` (nothing to run) or `null`   |
| `stood`      | When the green run ended that the step [stands on](quality.md#paths), or `null` when it ran |
| `output`     | The lines the step reported; of an extra step the last 30                                   |
| `log`        | The file with the whole output, or `null`                                                   |

A built-in step has `output` and `log` only when it is `fail` or `inconclusive`. An extra step also has them when it passed and printed something. [quality.md](quality.md#check) says when a step is inconclusive.

### `test`

```
FIREFORGE-VERDICT: PASS checks=12 unexpected=0 log=<path>
FIREFORGE-VERDICT: FAIL reason=test-failures shards=3/4 log=<path>
FIREFORGE-VERDICT: FAIL reason=preflight note=build-stale
```

| `reason`               | Meaning                                                                       |
| ---------------------- | ----------------------------------------------------------------------------- |
| `test-failures`        | A test reported something unexpected, or a planned file did not start or end  |
| `crash`                | The harness or the browser died or stopped answering, or left no complete log |
| `no-tests`             | The harness ran nothing, or skipped every file                                |
| `validate`             | The tests were green and the lane's `validate` command rejected the run       |
| `server-startup`       | A test server could not start or answer                                       |
| `inconclusive`         | The engine changed during the run, or a browser could not start               |
| `control-missed`       | The tests of a control stayed green with the mutation                         |
| `control-wrong-red`    | They went red, but not at every expected assertion, or crashed or hung        |
| `control-baseline-red` | They were red without the mutation                                            |
| `control-not-held`     | `--expect-green`: the tests went red with the diff                            |
| `results-unwritable`   | The run was green and its `--results` file could not be written               |
| `preflight`            | Refused before a harness started; `note=` is the `code` of the refusal        |
| `lock-timeout`         | A lock or a workspace did not come free, so the tests were not judged         |
| `killed`               | A signal ended the run; `signal=` names it                                    |

A control is `inconclusive` also when a test server could not start or the volume is too full. [testing.md](testing.md#a-browser-that-hangs-or-ends-early) tells a test that hangs from a browser that hangs. The exit codes are in [exit-codes.md](exit-codes.md#test).

Keys of a run:

| Key                          | Meaning                                                                 |
| ---------------------------- | ----------------------------------------------------------------------- |
| `checks`, `unexpected`       | The counts of the harness, for a run that started it once               |
| `files`                      | Stands for `checks` when the harness counted files and no assertions    |
| `shards`                     | `<passed>/<total>` harness starts, when there were several              |
| `runs`                       | `<passed>/<total>` repetitions, with `--repeat`                         |
| `skipped`                    | Requested files that ran no test: skipped, or in need of a window       |
| `skipped-tasks`              | Test tasks the browser harness skipped                                  |
| `started`, `first-unstarted` | `<n>/<m>` planned files that started, and the first that did not        |
| `continued`                  | Files a second browser ran because the first never started them         |
| `unfinished`                 | Files that started and never ended                                      |
| `app-exit`                   | The signal the browser died of                                          |
| `leaks`                      | Processes that leaked more than they may                                |
| `note`                       | See the next table                                                      |
| `port`                       | With `note=harness-startup`: the port in question                       |
| `copy`                       | `yes`: the tests ran [from a copy](testing.md#runs-from-a-copy)         |
| `browsers`                   | How many browsers could be at work at once, for a run of several        |
| `chunk`, `chunk-log`         | The chunks that did not pass, and the output of the first of them       |
| `shuffle`                    | The seed of `--shuffle`                                                 |
| `orphans-reaped`             | Left-over harness processes that were ended                             |
| `foreign-files`              | Engine files that are not how the checkout and its components left them |
| `pref-pinned`                | Preferences of `--setpref` that a manifest sets to another value        |
| `affected`                   | `--affected`: how many test files the change affects                    |
| `only-red`, `red-gone`       | `--red`: the red files it covers, and those that are no tests any more  |
| `log`, `results`             | The whole output, and the `--results` file                              |

| `note`               | Meaning                                                        |
| -------------------- | -------------------------------------------------------------- |
| `exit-noise-ignored` | A pass whose bad exit status came from mach's resource monitor |
| `harness-startup`    | The run is inconclusive because a browser could not start      |
| `check-only`         | `--control --check-only`: the diff was checked and no test ran |
| `nothing-affected`   | `--affected`: the change affects no test, so nothing ran       |
| `list`               | `--list`: the tests were listed and none ran                   |
| a `code`             | With `reason=preflight`: the refusal, such as `build-stale`    |

Keys of a [negative control](testing.md#negative-controls), and of a run [green under a diff](testing.md#green-under-a-diff):

| Key                     | Meaning                                                                                                                       |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `control`               | `caught`, `missed`, `wrong-red`, `baseline-red` or `inconclusive`; with `--expect-green` `held`, `not-held` or `inconclusive` |
| `baseline`              | Where the green without the mutation came from: `run` or `recorded`                                                           |
| `via`                   | `overlay` or `engine`, for a control that asked for a clone of the application                                                |
| `control-red`           | `wrong-red`: up to five test functions that went red, then `+<n>`; `not-held`: the first failing assertion                    |
| `control-red-msg`       | `wrong-red`: the first failing message, cut at 160 characters                                                                 |
| `control-restore-build` | `done` or `failed`: the build that brought back the original code                                                             |

#### The document of a test run

`fireforge test --json` prints it. `--results <path>` writes it to a file, without `affected`. A run keeps it in its directory as `results.json`, and a gate keeps one per lane. [`fireforge test --red`](testing.md#running-the-red-files-again) reads it.

| Field               | Meaning                                                                                                              |
| ------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `verdict`           | `pass` or `fail`                                                                                                     |
| `pass`              | The same as true or false                                                                                            |
| `reason?`           | Why it did not pass: a `reason` of the table above                                                                   |
| `log`               | The file with the whole output                                                                                       |
| `tree`              | The git tree of the engine that was tested                                                                           |
| `headed`            | Whether the browsers had a window                                                                                    |
| `dispatchMode`      | How mochitest files shared browsers: `shards`, `one-browser` or `standalone`                                         |
| `tests`             | The planned files: `{ path, suite }`                                                                                 |
| `leftOut?`          | Requested files the run left out, since they need a window or are for another build or system                        |
| `elsewhere?`        | Those of `leftOut` that are for another build or system                                                              |
| `dispatches`        | One [record per start of the harness](#a-start-of-the-harness)                                                       |
| `files`             | One [record per test file](#a-test-file), for each start of the harness                                              |
| `summary`           | Counts: `files`, `passed`, `skipped`, `skippedTasks`, `failed`, `unfinished`, `neverStarted`, and `reaped` processes |
| `chunks?`           | One record per chunk of a run that several browsers shared                                                           |
| `built?`            | `full` or `ui`: the build that ran first                                                                             |
| `engineMoved?`      | Engine files that changed during the run                                                                             |
| `harnessStartup?`   | A browser that could not start: `{ line, attempts, port? }`                                                          |
| `marionettePort?`   | The Marionette port the run used                                                                                     |
| `validateExit?`     | The exit status of the validator                                                                                     |
| `validateFindings?` | What a validator that rejected the run said, line by line                                                            |
| `unstartedFile?`    | A file that lists the tests that never started, for `fireforge test --unstarted`                                     |
| `affected?`         | `--affected`: which tests the change affects, and why                                                                |
| `red?`              | `--red`: `{ from, files, skipped, gone, besides }`                                                                   |
| `control?`          | `--expect-green`: `held`, `not-held` or `inconclusive`                                                               |
| `restoreBuild?`     | `--expect-green`: `done` or `failed`, the build that brought back the original code                                  |

A chunk is `{ index, pass, reason?, tests, log, validateExit?, validateFindings? }`. `tests` is how many files it holds.

`red` says that the run covers only some files of an earlier one. `from` is the document they came from, `files` those that ran, `skipped` those this run skipped, `gone` those that are no tests any more, and `besides` what else made that run red.

`affected` is `{ since, changed, tests, notes }`:

- `since` is the revision the change is counted from, and `changed` how many paths differ.
- `tests` lists `{ path, reasons }`. A reason is `{ kind: "changed" }`, `{ kind: "loads", path, function? }`, `{ kind: "control", id }` or `{ kind: "mapped", glob }`.
- `function` is the changed function of `path` that the test reaches. Without it the whole file counts.
- `notes` says what could not be judged.

A command that starts no harness writes a shorter document:

- With `--list`, or when nothing is affected, it is `{ verdict, pass, tests, note, affected }`. `tests` holds only the files named on the command line, as `{ path }`.
- With `--check-only` it is `{ verdict, pass, checkOnly, targets, skipped? }`. `targets` are the engine files the diff changes. `skipped` are those that cannot be checked without a workspace.

#### A start of the harness

| Field      | Meaning                                                          |
| ---------- | ---------------------------------------------------------------- |
| `run`      | The repetition, from 1                                           |
| `index`    | Its place within the repetition, from 1                          |
| `chunk?`   | The chunk it belongs to                                          |
| `rest?`    | `true` when it ran the files the browser before it never started |
| `suite`    | `mochitest`, `xpcshell` or `generic`                             |
| `paths`    | The files it was given                                           |
| `exitCode` | The exit status of the harness                                   |
| `attempts` | How often the harness was launched                               |
| `verdict`  | What it proves, as follows                                       |

| Field of `verdict`       | Meaning                                                                   |
| ------------------------ | ------------------------------------------------------------------------- |
| `kind`                   | `pass`, `test-failures`, `crash` or `no-tests`                            |
| `checks?`, `unexpected?` | The counts of the harness                                                 |
| `signature?`             | The recognized failure: `{ reason, line, verdictReason?, harnessLines? }` |
| `failureLine?`           | The first line that says what failed                                      |
| `failureBlocks?`         | The first unexpected lines of the output, with their context              |
| `note?`                  | How the verdict was reached, when that needs saying                       |
| `incomplete?`            | What besides its tests stands against it                                  |

`incomplete` has `started`, `requested` and, where they apply, `skipped`, `firstUnstarted`, `unstarted`, `unfinished`, `shutdownLine`, `crashLine`, `appExit`, `leaks` and `exitEvidence`.

#### A test file

| Field                  | Meaning                                                             |
| ---------------------- | ------------------------------------------------------------------- |
| `test`                 | The file                                                            |
| `run`, `dispatch`      | The repetition, and the start of the harness within it              |
| `planned`              | `false` for a record of the harness about itself                    |
| `started`, `finished`  | Whether it started, and whether it ended                            |
| `status?`, `expected?` | The status the harness logged, and the one it expected              |
| `unexpected`           | Whether the file is red                                             |
| `durationMs?`          | How long it took                                                    |
| `endedAt?`             | When it ended, in milliseconds since 1970                           |
| `failures`             | Up to 10 of `{ assertion, status, expected, message? }`             |
| `failuresOmitted?`     | How many more there were                                            |
| `message?`             | What the harness said about a file that ended badly                 |
| `skipped?`             | `true` when the file or every one of its tasks was skipped          |
| `skippedTasks?`        | The names of the skipped tasks                                      |
| `tasks?`               | Browser tests: `{ name, ms }` per task, in the order they ran       |
| `timedOut?`            | `true` when the browser stopped answering and was ended             |
| `stoppedAtReds?`       | `true` when the browser was ended once every expected red had shown |

Texts of the harness are cut at 400 characters. `tasks` leaves out a task the harness logged no start for.

#### The document of a control

| Field             | Meaning                                                                             |
| ----------------- | ----------------------------------------------------------------------------------- |
| `verdict`, `pass` | `pass` and true only for a control that was caught                                  |
| `control`         | The outcome, as on the verdict line                                                 |
| `why?`            | Why it was not caught                                                               |
| `targets`         | The engine files the mutation changed                                               |
| `seen?`           | The first 20 reds of the mutated run: `{ test, name, message? }`                    |
| `stopped?`        | `true` when the run ended [at the last expected red](testing.md#the-end-of-the-run) |
| `via?`            | `overlay` or `engine`, for a control that asked for a clone of the application      |
| `overlay?`        | Why a control that asked for a clone was judged in the engine                       |
| `baselineFrom?`   | Where the green without the mutation came from                                      |
| `baseline?`       | The document of the run without the mutation, when the control made one             |
| `mutated?`        | The document of the run with the mutation                                           |
| `restoreBuild?`   | `done` or `failed`; in a gate also `deferred`, when a later build does it           |

`baselineFrom` is `run` or `recorded`. For a control of a gate it can also be `lane:<id>` or `stress:<id>` ([gate.md](gate.md#the-baseline-of-a-control)). `name` in `seen` is the test function, and is empty where the harness names none.

#### Native tests

A `--gtest` run ([testing.md](testing.md#native-tests)) uses the reasons above and these keys: `note`, `tests` (how many started), `unexpected` (how many failed), `skipped`, `unfinished` (the test a process died in), `runs`, `orphans-reaped`, `log`, `results` and `foreign-files`. After a crash `note` is `died-in-test`, `never-ended`, `exit-after-tests`, `never-started` or `timeout`.

The document of the run:

| Field                        | Meaning                                                                |
| ---------------------------- | ---------------------------------------------------------------------- |
| `verdict`, `pass`, `reason?` | As for any test run                                                    |
| `suite`                      | `gtest`                                                                |
| `filter`                     | The filter handed to googletest                                        |
| `log`, `tree`                | The whole output, and the git tree of the engine                       |
| `runs`                       | One record per process                                                 |
| `tests`                      | One record per test and process                                        |
| `summary`                    | Counts: `tests`, `passed`, `failed`, `skipped`, `unfinished`, `reaped` |
| `built?`, `engineMoved?`     | As for any test run                                                    |

- A process is `{ run, exitCode, timedOut, source, reason?, note?, unfinished? }`. `source` says what was read: `log` (the structured log) or `output`.
- A test is `{ test, run, finished, status?, unexpected, durationMs?, failures, failuresOmitted? }`. `status` is `PASS`, `FAIL` or `SKIP`, and a failure is `{ message, stack? }`.

A native control has the keys `reason`, `control`, `targets` (how many engine files the mutation changed), `log`, `results` and `foreign-files`. Its document is that of a control with `suite: "gtest"`. It has no `seen`, `stopped`, `via`, `overlay` or `baselineFrom`, and may have these:

| Field         | Meaning                                              |
| ------------- | ---------------------------------------------------- |
| `engine?`     | The git tree of the engine before the mutation       |
| `diff?`       | The SHA-256 of the diff                              |
| `red?`        | The names of the tests that went red                 |
| `unexpected?` | The reds that no `--expect` or `--allow` label names |

### `gate`

```
FIREFORGE-VERDICT: PASS result=verified commit=<sha>
FIREFORGE-VERDICT: PASS result=pending commit=<sha> accept=visual scenes-changed=12
FIREFORGE-VERDICT: PASS result=verified commit=<sha> not-owed=lane:tiles deep-left=146 controls-owed=focus,order,width,+143
FIREFORGE-VERDICT: PASS result=feedback
FIREFORGE-VERDICT: FAIL result=failed reason=gate-failed failed=check,lane:tiles commit=<sha>
FIREFORGE-VERDICT: FAIL reason=gate-dirty-tree
```

`PASS` means that no entry failed. Only `result=verified` means that the commit is verified.

| Key                | Meaning                                                                                                  |
| ------------------ | -------------------------------------------------------------------------------------------------------- |
| `result`           | `verified`, `pending`, `failed` or `feedback`; see `outcome` below                                       |
| `reason`           | Why it failed; see below the table                                                                       |
| `failed`           | The failed entries, such as `check` or `lane:<id>`                                                       |
| `blocked`          | Those of them that could not judge the commit                                                            |
| `commit`           | The commit; absent for a feedback run                                                                    |
| `reused`           | Entries taken [from an earlier run](gate.md#resuming) of the commit                                      |
| `stood`            | Entries that [passed at an ancestor](gate.md#earlier-passes), as `<id>@<commit>`                         |
| `carried`          | How many controls did not run because [a proof stands](gate.md#controls-owed)                            |
| `rerun`            | Entries that ran twice because [the host was disturbed](gate.md#a-host-that-sleeps-or-loses-its-network) |
| `flaky`            | Test files whose red was [excused](gate.md#red-files-that-run-again)                                     |
| `accept`           | The acceptances to record with `fireforge gate accept <id> --note <text>`                                |
| `ref-moved`        | The ref that [left the commit behind](gate.md#gates-in-several-worktrees) and ended a red gate early     |
| `controls-skipped` | How many controls did not start because an entry before them was red                                     |
| `not-owed`         | Lanes and stress runs [the change does not owe](gate.md#lanes-owed)                                      |
| `deep`             | `ran`: the [deep entries](gate.md#the-deep-run) were part of the gate                                    |
| `deep-left`        | How many deep entries were left to a deep run                                                            |
| `scenes-changed`   | How many [scenes](gate.md#scenes) were changed, resized, added or removed                                |
| `scenes-renamed`   | How many scenes only took another name                                                                   |
| `scenes-small`     | How many scenes differ by too little to count as changed                                                 |
| `controls-owed`    | Declared controls without a standing proof                                                               |
| `duration-ms`      | How long the run took; only with `gate.budgetMinutes`                                                    |

`reused`, `stood`, `rerun`, `not-owed` and `controls-owed` name three IDs at most and then `+<n>` for the rest. The JSON document names all of them. A key whose list is empty or whose count is 0 is absent; `scenes-changed` is absent only when no lane compared scenes.

`reason` is `gate-failed` when an entry is red, and `gate-check-failed` when only the check is. When every failed entry is blocked, or an error stopped the gate, it is the `code` for that. [exit-codes.md](exit-codes.md#gate) lists the codes.

#### The gate document

| Field              | Meaning                                                                   |
| ------------------ | ------------------------------------------------------------------------- |
| `outcome`          | `verified`, `pending`, `failed` or `feedback`                             |
| `basis`            | Where the entries come from; see below                                    |
| `pass`             | Whether no entry failed                                                   |
| `commit`, `tree`   | What was judged; `null` for a feedback run                                |
| `entries`          | One [record per entry](#a-gate-entry)                                     |
| `check`            | The document of `check --json`, when this run made one                    |
| `pending`          | The acceptances that are owed and not recorded                            |
| `notOwed`          | The acceptances the change does not owe: `{ id, why }`                    |
| `recordedAt`       | When the run ended whose result was taken over                            |
| `durationMs`       | How long the run took with its waits, or since it last gave way           |
| `waited`           | Whether that run ended while this gate waited for it                      |
| `artifacts`        | The [directory of the run](gate.md#where-results-live)                    |
| `owed`             | The [controls without a standing proof](#an-owed-control)                 |
| `notRun`           | Declared entries that were left out: `{ id, state, why }`                 |
| `deep`             | `{ ran, commit }`: whether the deep entries ran, and the last deep pass   |
| `resume`           | `{ reused, why }`: what was taken from an earlier run, or why nothing was |
| `cleared`          | The document of `worktree clear`, when the gate cleared worktrees         |
| `runningElsewhere` | Gates of other worktrees that the move of the verified ref reached        |
| `refMoved`         | `{ ref, commit, why }`: the ref that ended a red gate early               |

`outcome`:

- `verified`: everything passed, and `refs/fireforge/verified` is at the commit.
- `pending`: everything passed, and an acceptance is still owed. The ref did not move.
- `failed`: an entry failed.
- `feedback`: the entries named with `--lane` ran. When one failed, `outcome` stays `feedback` and `pass` is false.

`basis`:

- `run`: this gate ran the entries.
- `recorded`: they come from a finished run of the same commit.
- `documents`: only documents or controls changed, so the check alone ran.
- `already-verified`: the commit was verified already.
- `feedback`: it was a `--lane` run.

`state` in `notRun` is `not-owed` or `deep`. Deep controls are not in `notRun`; those that need a run are in `owed`.

An entry of `runningElsewhere` is that of [`gate status`](#a-running-gate) with `descends`: whether its commit descends from the verified one. It is `null` when the gate does not say its commit.

A gate that an error stops writes the failure document instead of this one.

#### A gate entry

| Field         | Meaning                                                                              |
| ------------- | ------------------------------------------------------------------------------------ |
| `id`          | `check`, `build`, or a kind and an ID such as `lane:tiles` or `control:focus`        |
| `status`      | `pass`, `fail` or `skipped`                                                          |
| `detail`      | One line on how it came out                                                          |
| `durationMs`  | How long it ran, without its waits                                                   |
| `waitedMs?`   | How long it waited for locks                                                         |
| `ranAt?`      | When it ended                                                                        |
| `artifacts?`  | Its directory, relative to that of the run                                           |
| `blocked?`    | Why a failed entry could not judge: `lock-timeout`, `inconclusive`, `host` or `disk` |
| `hint?`       | What to do next                                                                      |
| `findings?`   | What its validator said when it rejected the run                                     |
| `control?`    | The outcome of a control                                                             |
| `baseline?`   | Where a control has its green from, as [`baselineFrom`](#the-document-of-a-control)  |
| `via?`        | `overlay` or `engine`, for a control that asked for a clone of the application       |
| `reused?`     | `true` for an entry taken from an earlier run of the commit                          |
| `carried?`    | The proof of a control that did not run: `{ tree, commit?, at, source }`             |
| `stood?`      | The pass of an entry that did not run: `{ commit, tree, at, why }`                   |
| `flaky?`      | The test files whose red was excused                                                 |
| `rerun?`      | The first run of an entry that ran twice: `{ detail, disturbed, artifacts? }`        |
| `disturbed?`  | What the host did during the run of an entry blocked by it                           |
| `notExcused?` | Why a red entry did not run again although the host was disturbed                    |
| `load?`       | How busy the host was, for an entry that did not pass                                |
| `scenes?`     | How the scenes of a lane compare: `{ baseline?, differing, counts, page? }`          |

- After a build that did not pass, every declared entry is `skipped`. After a red entry that is not blocked, a full gate skips the controls. When a ref ended the gate early, the entries that had not started are `skipped`. `detail` says which it was.
- An entry that ran twice reports its second run. Its `durationMs` covers both.
- `source` in `carried` is `shared` (from `refs/fireforge/controls`) or `local` (from this checkout).
- An entry with `carried` or `stood` is a `pass` with `durationMs` 0.
- `baseline` in `scenes` is what the scenes were compared with, and is absent when there was nothing. `counts` are those of the [scenes document](#scenes). `page` is relative to the directory of the run.

`disturbed` lists `{ kind, after, seconds? }`, at most 8. `kind` is `suspended`, `network-lost`, `display-asleep` or `input` (somebody used the keyboard or pointer). `after` says how many seconds into the run it began, and `seconds` how long it lasted. A network or display that was still away at the end has no `seconds`.

`load` informs and judges nothing:

| Field of `load`       | Meaning                                                                                                   |
| --------------------- | --------------------------------------------------------------------------------------------------------- |
| `cpus?`               | The logical CPUs of the host                                                                              |
| `start?`, `end?`      | The one-minute load average when the entry started and ended                                              |
| `peak?`, `peakAt?`    | A higher one in between, and how many seconds into the entry                                              |
| `busiest?`            | The busiest other process, when the load was above `cpus`: `{ pid, name, cpu }`                           |
| `others?`             | Other FireForge commands at work: `{ pid, command?, checkout?, workspace?, display?, build? }`, at most 8 |
| `idle?`               | With a window: the fewest seconds since somebody used the host                                            |
| `callMs?`, `limitMs?` | How long one `git status` took, and the `slowCallMs` it is held against                                   |

#### An owed control

| Field         | Meaning                                                                       |
| ------------- | ----------------------------------------------------------------------------- |
| `id`          | The control                                                                   |
| `reason`      | `never-run`, `changed`, `tree-changed`, `missed`, `wrong-red` or `not-caught` |
| `detail`      | The reason in one sentence                                                    |
| `inputs?`     | `tree-changed`: the first 50 inputs that changed, as `{ path }`               |
| `inputCount?` | `tree-changed`: how many inputs changed                                       |

[gate.md](gate.md#controls-owed) says when a control is owed.

#### `gate status`

| Field              | Meaning                                                                  |
| ------------------ | ------------------------------------------------------------------------ |
| `head`             | The commit checked out                                                   |
| `clean`            | Whether the working tree equals it                                       |
| `verified`         | The verified commit                                                      |
| `relation`         | `verified`, `ahead`, `diverged` or `unverified`: how HEAD stands to it   |
| `ahead`            | `relation` is `ahead`: by how many commits                               |
| `result`           | The recorded result of HEAD: `{ pass, finishedAt, durationMs, entries }` |
| `died`             | The run of HEAD whose process is gone and that left no result            |
| `running`          | The [gates running](#a-running-gate) in this checkout                    |
| `runningElsewhere` | The gates running from other worktrees                                   |
| `starting`         | A list of the detached gates that have yet to start: `{ pid, output }`   |
| `feedback`         | The last `--lane` run of each feedback directory, once it is over        |
| `waitedMs`         | `--wait`: how long it waited                                             |
| `accepted`         | The recorded [acceptances](#an-acceptance), by ID                        |
| `pending`          | The IDs of the acceptances that are owed                                 |
| `reopened`         | Recorded acceptances that are owed again: `{ id, why }`                  |
| `notOwed`          | Acceptances the change does not owe: `{ id, why }`                       |
| `controls`         | The [owed controls](#an-owed-control)                                    |
| `lanes`            | The lanes and stress runs: `{ id, state, why, commit? }`                 |
| `scenes`           | The scene comparisons: `{ lane, acceptance, baseline, differing, page }` |
| `deep`             | Where the [deep run](#the-state-of-the-deep-run) stands                  |

- HEAD is verified when `relation` is `verified`.
- `died` is `{ pid, startedAt, entries, ended, total }`. `entries` are the IDs it was at work on. `ended` of `total` entries had ended.
- `output` in `starting` is the file that says what the gate waits for. All detached gates of a checkout share it.
- `feedback` lists `{ dir, pid, startedAt, endedAt, pass, entries, total }`. `endedAt` is `null` when the process is gone without having ended its run.
- `controls` also lists each control whose proof could not be judged, with the reason `not-judged`. While the working tree has changes, no proof can be.
- `state` in `lanes` is `owed`, `stood`, `not-owed` or `deep`. A gate of HEAD runs those that are `owed`. `commit` is the commit of the pass that stands.
- `acceptance` in `scenes` is the acceptance the comparison decides. `page` is an absolute path.

#### A running gate

| Field      | Meaning                                                                                       |
| ---------- | --------------------------------------------------------------------------------------------- |
| `checkout` | The worktree it runs from                                                                     |
| `pid`      | Its process                                                                                   |
| `since`    | When it asked to run                                                                          |
| `kind`     | `full` or `feedback`                                                                          |
| `commit`   | The commit it judges; `null` for a feedback run                                               |
| `entry`    | The entry it is on: `{ id, position, total, since }`                                          |
| `entries`  | Every entry at work: `{ id, position, total, since, workspace }`                              |
| `onHead`   | Whether it judges HEAD; only in `running`                                                     |
| `reds`     | The [entries](#a-gate-entry) that are red so far, without the blocked ones; only in `running` |

A gate in several workspaces is on several entries at once. `entry` is then the first of them. `workspace` is `engine` in a patch-mode project, and `<name> (copy)` for a lane that runs [from a copy](gate.md#lanes-from-a-copy).

#### The state of the deep run

| Field       | Meaning                                                                      |
| ----------- | ---------------------------------------------------------------------------- |
| `scheduled` | Whether `gate.deep` is declared; without it no deep run is owed              |
| `entries`   | The IDs of the deep entries                                                  |
| `commit`    | The commit of the last deep pass                                             |
| `ahead`     | How many commits HEAD is ahead of it                                         |
| `passedAt`  | When that pass was made, or else the date of the commit                      |
| `ageDays`   | How many days ago that was                                                   |
| `owed`      | Whether a deep run is owed                                                   |
| `reasons`   | Why: `{ reason, detail }`                                                    |
| `error`     | Why the state could not be read; `owed` is then true and the rest is unknown |

`reason` is `failed`, `never-run`, `diverged`, `paths`, `entry`, `commits`, `days`, `pin` or `fireforge` ([gate.md](gate.md#the-deep-run)).

#### An acceptance

| Field     | Meaning                                                           |
| --------- | ----------------------------------------------------------------- |
| `by`      | Who decided                                                       |
| `at`      | When                                                              |
| `note`    | What was looked at and decided                                    |
| `commit`  | The commit that was checked out                                   |
| `scenes?` | What the person saw, per lane whose scenes the acceptance decides |

An element of `scenes` is `{ lane, baseline, changed, resized, added, removed, digests? }`. The four lists hold the names of the scenes that differed. `digests` has the SHA-256 of each changed, resized and added picture, by name. The acceptance [stands only for those pictures](gate.md#what-a-changed-scene-costs).

`gate accept --json` is `{ id, commit, tree, acceptance, pending, failed, deep, gateOutcome?, verified? }`. `failed` are the red entries of the recorded run, and `deep` says whether it was a deep run. `gateOutcome` and `verified` say how the gate of `--verify` ended.

#### `gate stop`

The document is `{ stopped }`, one `{ pid, kind, commit, killed }` per gate that was ended. `kind` is `full`, `feedback`, or `starting` for a detached gate or feedback run that had yet to start. `commit` is `null` for the last two. `killed` is true for a gate that did not end by itself in time.

#### `gate export-proofs`

The document is `{ file, verified, deep, lanes, passCount, redCount, controls, controlProofCount, acceptedTrees }`. `verified` and `deep` are the commits of the two refs, or `null`. `lanes` counts the entries with a pass, `controls` the controls with a proof and `acceptedTrees` the trees with an acceptance.

#### `gate import-proofs`

The document is `{ file, passesImported, redsImported, controlsImported, acceptancesImported, skippedMissingCommits, verifiedMoved, deepMoved }`. `skippedMissingCommits` counts the passes and proofs that were left out because their commit or tree is not here, and the acceptances whose tree is here without their commit. `verifiedMoved` and `deepMoved` are the commit `--refs` moved the ref to, or `null`.

### `scenes`

`scenes diff --json` prints this document. A gate writes the same one as `scenes.json` into the directory of a lane that declares [scenes](gate.md#scenes).

| Field              | Meaning                                                                             |
| ------------------ | ----------------------------------------------------------------------------------- |
| `lane`             | The gate lane; `null` for `scenes diff`                                             |
| `commit`, `tree`   | What a full gate judged, when the lane passed; else `null`                          |
| `baseline`         | The commit whose stored scenes were compared with; `null` for a directory or none   |
| `before`, `after`  | The directories compared; `before` is `null` when there was nothing to compare with |
| `tolerance`        | `{ channel, ratio }`, as it applied                                                 |
| `counts`           | `before`, `after` and `same`, and the length of each list below but `findings`      |
| `differing`        | `changed`, `resized`, `added` and `removed` together                                |
| `changed`          | `{ name, ratio, pixels, box, size, note?, from? }`, the largest change first        |
| `small`            | Differs by too little to be `changed`: `{ name, ratio, pixels, box, size, from? }`  |
| `resized`          | `{ name, before, after, from? }`, with two sizes                                    |
| `added`, `removed` | Names                                                                               |
| `renamed`          | The same picture under another name: `{ from, to }`                                 |
| `volatile`         | Scenes that match `volatile` and differ: `{ name, kind, ratio, box, from? }`        |
| `findings`         | Why a rename in `renames` did not apply, one line each                              |
| `page`             | The page that shows the scenes side by side                                         |
| `error?`           | Why a gate could not make the comparison; `differing` is then 0                     |

| Field of a scene | Meaning                                                                   |
| ---------------- | ------------------------------------------------------------------------- |
| `ratio`          | The share of the pixels that differ, from 0 to 1                          |
| `pixels`         | How many differ                                                           |
| `box`            | The rectangle that holds them: `[x, y, width, height]`                    |
| `size`           | `[width, height]`, like `before` and `after` of a resized scene           |
| `note`           | Why two files were compared byte for byte; the four above are then `null` |
| `from`           | The old name of a scene that `renames` lists                              |
| `kind`           | `changed`, `resized`, `added` or `removed`                                |

`scenes export --json` is `{ commit, lane, to, exported }`. `exported` lists the names of the scenes that were copied to `to`.

### `status`

| Field     | Meaning                                                       |
| --------- | ------------------------------------------------------------- |
| `mode`    | `source` or `patches`                                         |
| `owned`   | The paths the project owns: `{ path, group }`                 |
| `groups`  | Their groups, in the order they apply: `{ id, kind, paths }`  |
| `pending` | What is unaccounted for: `{ code, subject?, message, hint? }` |
| `clean`   | Whether `pending` is empty                                    |

`paths` is how many paths a group holds. A path that several patches change counts for each of them, and its `group` in `owned` is the first. `kind` is `patch`, `component` (upstream changes of a component in source mode), `created` (created files in source mode) or `furnace` (files a Furnace component deploys). The files of a `furnace` group are not in `owned`.

### `furnace validate`

```
FIREFORGE-VERDICT: PASS errors=0 warnings=2
FIREFORGE-VERDICT: FAIL reason=furnace-validation-failed errors=1 warnings=0
```

`reason` is `furnace-validation-failed` for an error, or for more warnings than `--max-warnings`. The document is `{ pass, judged, errors, warnings, findings, excepted }`. `judged` is how many components were checked. A finding is `{ component, severity, check, message, tags?, files? }`, and one in `excepted` also has the `reason` of its exception.

### `workspace`

`workspace list --json` takes no lock and changes nothing, so a script can poll it.

| Field        | Meaning                                                                                                                               |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `workspaces` | One [record per workspace](#a-workspace)                                                                                              |
| `unreadable` | Workspaces with a record this FireForge [cannot read](workspaces.md#several-fireforge-versions-on-one-host): `{ name, path, reason }` |
| `copies`     | The [test copies](testing.md#runs-from-a-copy) of the host: `{ name, path, leased, leases, unidentifiedHolders }`                     |
| `waiters`    | The commands that [wait for a workspace](#a-waiting-command), in order                                                                |
| `host`       | The [locks of the host](#a-host-lock): `{ display, build, quiet, browsers }`                                                          |
| `engine`     | The lock of `engine/` in a patch-mode project                                                                                         |

#### A workspace

| Field                 | Meaning                                                                                                                    |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `name`                | Its name                                                                                                                   |
| `path`                | Its directory                                                                                                              |
| `pin`                 | The Firefox it holds                                                                                                       |
| `commit`              | The commit of that Firefox in the pristine repository                                                                      |
| `built`               | Whether a build has configured it; that build may have failed                                                              |
| `static`              | Whether it is [never built](workspaces.md#static-workspaces)                                                               |
| `build`               | What its last good build was made from: `{ kind, builtAt, tree, checkout }`                                                |
| `clonedFrom`          | The workspace it was cloned from                                                                                           |
| `for`                 | The label of `workspace add --for`                                                                                         |
| `lessee`              | Who used it last: `{ checkout, root, at }`                                                                                 |
| `old`                 | Whether the project [has left its Firefox](workspaces.md#renewing-after-a-firefox-move): `{ renewable, standing, reason }` |
| `leased`              | Whether a command holds it                                                                                                 |
| `leases`              | Those commands: `{ pid, mode, since, checkout, command }`                                                                  |
| `holders`             | Their process IDs                                                                                                          |
| `unidentifiedHolders` | How many holders left no readable record                                                                                   |

- `kind` in `build` is `full` or `ui`. `tree` is the git tree of the engine it read. `checkout` is the project whose source it was.
- `checkout` in `lessee` is a key for the checkout, and `root` is the directory of the project.
- `mode` in `leases` is `exclusive` or `shared`. `checkout` and `command` are `null` when the holder did not say.
- `old` is `null` for a workspace the project still uses, and outside a source-mode project.

| `standing`        | What keeps an old workspace                              |
| ----------------- | -------------------------------------------------------- |
| `renewable`       | Nothing: `workspace renew` may replace it                |
| `leased`          | A command holds it                                       |
| `running`         | A process runs from it                                   |
| `pinned`          | A checkout of the repository still builds on its Firefox |
| `checkout-unread` | The Firefox of a checkout cannot be read                 |
| `unknown-owner`   | Nothing says that it served this repository              |
| `interrupted`     | It holds an unfinished change                            |
| `edited`          | Its engine holds work that FireForge did not put there   |

Only `workspace renew` looks for the last two. A workspace that the list calls renewable can therefore still stay.

#### A waiting command

| Field       | Meaning                                                      |
| ----------- | ------------------------------------------------------------ |
| `pid`       | Its process                                                  |
| `pin`       | The Firefox it needs                                         |
| `checkout`  | The project it runs in                                       |
| `command`   | The command                                                  |
| `since`     | When it began to wait                                        |
| `needs`     | `build` or `source` ([workspaces.md](workspaces.md#leasing)) |
| `workspace` | The workspace it named with `--workspace`                    |

#### A host lock

Every lock has `leased`, `leases` and `unidentifiedHolders`, as a workspace does, and `waiting`: how many commands wait for it. `engine` has these too, with `path` and `holders`.

`build` and `browsers` also have `slots`, the limit in `host.json`, and `inUse`. A slot is free while `inUse` is below `slots` and no lease is `exclusive`. `slots` of `browsers` is `null` on a host that sets no limit. The browser slots above the fifth are [for gates that can move the verified ref](workspaces.md#host-locks).

Compiles hold `quiet` as `shared`. The [quiet entries](gate.md#quiet-lanes) of a gate hold it, and every slot of `browsers`, as `exclusive`.

#### The other workspace commands

`workspace renew --json`; with `dryRun` it says what would happen:

| Field             | Meaning                                                            |
| ----------------- | ------------------------------------------------------------------ |
| `pin`             | The Firefox the project builds on                                  |
| `dryRun`          | Whether nothing was changed                                        |
| `removed`         | The old workspaces removed: `{ name, pin, built, static }`         |
| `left`            | The old workspaces that stay: `{ name, pin, standing, reason }`    |
| `created`         | Their replacements: `{ name, path, built, buildMs }`               |
| `notCreated`      | Replacements the limits of the host refused: `{ name, reason }`    |
| `pristineRemoved` | The pristine repositories removed, by directory name               |
| `pristineOrphans` | The unused ones that stay because `--prune-pristine` was not given |

- `workspace add` is `{ name, path, pin, built, static, for, buildMs }`.
- `workspace remove <name>` is `{ name, removed }`. With `--for` it is `{ for, removed, leased }`: the names removed, and those still in use.
- `workspace repair` is `{ name, repaired }`.

### `worktree`

`worktree list --json` is `{ verified, worktrees }`. `verified` is the verified commit. The command takes no lock and changes nothing.

| Field      | Meaning                                                                        |
| ---------- | ------------------------------------------------------------------------------ |
| `path`     | The top directory                                                              |
| `branch`   | The branch; `null` for a detached HEAD                                         |
| `head`     | The commit                                                                     |
| `main`     | Whether it is the main working tree                                            |
| `current`  | Whether the command ran in it                                                  |
| `prunable` | Whether its directory is gone                                                  |
| `locked`   | Whether `git worktree lock` holds it                                           |
| `landed`   | Whether `head` is the verified commit or an ancestor of it                     |
| `ahead`    | How many commits `head` has that the verified commit lacks                     |
| `clean`    | Whether the working tree equals `head`; `null` when it could not be read       |
| `running`  | FireForge commands: `{ pid, command, since, workspace, display, build, gate }` |

- `workspace` in `running` is the one the command holds, `engine` in patch mode, `<name> (copy)` for tests or lanes that run [from a copy](testing.md#runs-from-a-copy). Several are joined by `, `.
- `display` and `build` say whether it holds the display or a build slot.
- `gate` is `{ kind, commit, entry, entries }` of a [running gate](#a-running-gate).

`worktree clear --json` ([workspaces.md](workspaces.md#clearing-landed-worktrees)); with `dryRun` it says what would happen:

| Field           | Meaning                                                                               |
| --------------- | ------------------------------------------------------------------------------------- |
| `dryRun`        | Whether nothing was changed                                                           |
| `defaultBranch` | The branch that work has to be part of                                                |
| `idleForMs`     | How long a worktree must have been unused                                             |
| `worktrees`     | `{ removed, left }`: `{ path, branch, head }` and `{ path, branch, reasons, detail }` |
| `branches`      | `{ removed, left }`: `{ name, head }` and `{ name, reason, detail }`                  |

`detail` says in words what keeps an item, such as `dirty, 2 ahead of main, used 3h ago`.

A worktree stays for `main`, `current` (the command ran in it), `locked`, `detached`, `default-branch`, `dirty`, `ahead`, `recent` (used within the idle time), or for one of these:

| Reason      | Meaning                                                     |
| ----------- | ----------------------------------------------------------- |
| `missing`   | Its directory is gone                                       |
| `no-commit` | Its branch has no commit                                    |
| `unread`    | Its changes could not be read                               |
| `no-record` | Nothing readable says when it was last used                 |
| `running`   | A process runs from it                                      |
| `operation` | A rebase, bisect, merge, cherry-pick or revert is under way |
| `nested`    | Another worktree lies inside it                             |
| `engine`    | It holds a patch-mode `engine/`                             |
| `changed`   | It changed just before the removal                          |
| `failed`    | git refused the removal                                     |

A branch stays for `default`, `checked-out`, `in-use` (a rebase or bisect works on it), `ahead` or `failed`.

### `doctor`

`doctor --json` is `{ healthy, checks }`. A check is `{ id, title, status, detail, fix }`. `status` is `ok`, `warn` or `fail`, and `fix` says what to run.

The IDs are `config`, `git`, `pristine`, `engine`, `merge-driver`, `workspaces`, `storage`, `components`, `python`, `journals`, `locks`, `disk`, `speed`, `scanner`, `typing`, and `toolchain:<toolchain>/<tool>` for each tool of `externalToolchains`. A check that does not apply is left out.

### Other commands

| Command                 | Document                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------- |
| `setup`                 | `{ name, vendor, firefoxVersion, appId, binaryName, product, license, mode, files }`        |
| `config get`            | `{ key, value, default, type, doc }`                                                        |
| `config set`            | `{ key, value, changed }`                                                                   |
| `version`               | `{ version, build, node }`                                                                  |
| `download`              | `{ commit, pristine, engine, replaced, recovery }`                                          |
| `rebase`                | `{ status, pin, entries, conflicts }`                                                       |
| `build`                 | `{ workspace, kind, escalated, durationMs, unpackaged }`                                    |
| `run`                   | `{ exitCode, smoke, screenshot, profile }`                                                  |
| `package`               | `{ objDir, outputs, outputDir, materialized }`                                              |
| `lint`                  | `{ pass, errors, warnings, notices, findings, suppressed, waivers }`                        |
| `typecheck`             | `{ pass, errors, warnings, projects, owned }`                                               |
| `verify`                | `{ mode, problems, pass }`                                                                  |
| `export`                | `{ out, patches, digest }`                                                                  |
| `import`                | `{ patches, written }`                                                                      |
| `override`              | `{ path, record, driverInstalled }`                                                         |
| `override --update`     | `{ path, record, previous, updated }`                                                       |
| `restore`               | `{ path, wasDeletion, removedFile }`                                                        |
| `upstream`              | `{ path, commit, blob, mode }`                                                              |
| `upstream --list`       | `{ path, commit, entries }`                                                                 |
| `merge-driver install`  | `{ driver, changed, labelSupported }`                                                       |
| `token lint`            | `{ filesScanned, findings }`                                                                |
| `token coverage`        | `{ files, percent, tokenUsages, allowlisted, unknownVars, rawColors, foreignDeclarations }` |
| `furnace apply`         | `{ changed, components, written, removed, dryRun }`                                         |
| `furnace status`        | `{ current, components }`                                                                   |
| `furnace types`         | `{ paths }`                                                                                 |
| `furnace types --check` | `{ current, drift }`                                                                        |

What needs more than its name:

- **`build`**: `kind` is `ui` or `full`, and `null` when `--ui` found nothing to build. `escalated` says why `--ui` ran a full build. `unpackaged` lists changed front-end files that nothing packages.
- **`download`**: `pristine` is the pristine repository. `engine`, `replaced` and `recovery` are for patch mode: the directory `engine/`, whether it was replaced, and the snapshot of its earlier changes.
- **`run`**: `smoke` is `{ errors, allowedErrors, browserLines, entries, overCap, elapsedMs, timedOut }`.
- **`package`**: `materialized` lists `{ path, target }` for each link that became a copy of its target.
- **`rebase`**: `status` is `complete` or `conflicts`. `pin` is `{ version, product }`. `entries` has `{ subject, outcome }` per owned path; `outcome` begins with `kept`, `merged`, `retired` or `conflict`.
- **`lint`**: a finding is `{ rule, severity, message, path, line, group, measurement?, share? }`. A waiver is `{ group, rule, max, reason, share, files, measurement, state }`, and its `state` is `within`, `exceeded` or `removable`.
- **`typecheck`**: a project is `{ project, filesChecked, issues }`, and an issue `{ path, line, column, code, severity, message }`. `owned` lists `{ path, line, severity, message, group }`.
- **`verify`**: a problem is `{ code, subject?, message, hint? }`.
- **`export`** and **`import`**: a patch is `{ filename, files }` in the one and `{ patch, status, replaced? }` in the other. `written` lists the engine files that changed.
- **`upstream --list`**: `entries` are names. A directory ends with `/`.
- **`token lint`**: a finding is `{ check, file, line, token, message }`.
- **`token coverage`**: a file is `{ file, tokenUsages, allowlisted, unknownVars, rawColors }`.
- **`furnace`**: a component is `{ name, kind, status, reasons }`, and its `status` is `current`, `outdated` or `removed`. `paths` lists the files `types` changed. `drift` lists `{ file, detail }`.
