<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Testing

`fireforge test` runs Firefox's own test harnesses (mochitest, xpcshell, reftest) and its native googletest cases in the project's workspace, and judges the result. It is the same command in patch mode and in source mode.

```sh
npx fireforge test browser/base/content/test/sidebar/browser_focus.js   # one file
npx fireforge test browser/base/content/test/sidebar/                   # a directory
npx fireforge test browser/base/content/test/sidebar/browser.toml       # a test manifest
npx fireforge test 'browser/base/content/test/sidebar/browser_*.js'     # a glob
npx fireforge test --affected                                           # what your change can affect
npx fireforge test --gtest 'Layers.*'                                   # native tests
```

A build that is out of date is built first. The last line of the output says how the run came out.

| You want to                     | Read                                                                |
| ------------------------------- | ------------------------------------------------------------------- |
| understand a red run            | [The verdict](#the-verdict)                                         |
| run what a change can affect    | [Tests a change affects](#tests-a-change-affects)                   |
| run many files faster           | [Several browsers at once](#several-browsers-at-once)               |
| run only what was red           | [Running the red files again](#running-the-red-files-again)         |
| know why it builds first        | [Build freshness](#build-freshness)                                 |
| prove that a test can fail      | [Negative controls](#negative-controls)                             |
| run Gecko's native unit tests   | [Native tests](#native-tests)                                       |
| know why it waits for something | [What a run shares with the host](#what-a-run-shares-with-the-host) |

## What to run

Paths are relative to the engine; a leading `engine/` is ignored. FireForge looks the tests up in the test manifests and hands every file to the harness by name. A directory therefore never takes in a neighbour whose name starts the same way. It does take in the tests that a manifest up to four levels above it lists inside it.

These requests are refused before a harness starts (exit 1, `reason=preflight`):

| `note=`             | Meaning                                                                          |
| ------------------- | -------------------------------------------------------------------------------- |
| `not-a-test`        | The file is no test. For a support file, the message names the tests that use it |
| `test-path-missing` | The path does not exist                                                          |
| `no-tests`          | The path selects no test                                                         |

In source mode a path that exists nowhere is refused before the wait for a workspace. A glob is judged once the workspace is there.

## The verdict

Every run ends stdout with one line, also when you stop it with Ctrl+C. Only `--json` prints a document instead.

```
FIREFORGE-VERDICT: PASS checks=12 unexpected=0 log=<path>
FIREFORGE-VERDICT: FAIL reason=test-failures checks=12 unexpected=1 log=<path>
```

The lines above a red verdict name each red file and the assertions that failed in it. `log=` is the complete output of the run.

`reason=` says what kind of red it is:

| `reason=`                        | What happened                                                | What to do                                                              |
| -------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------- |
| `test-failures`                  | An assertion failed, or a file timed out or never ran        | Read the lines above the verdict                                        |
| `crash`                          | The browser or the harness died, or the browser hung         | Read the end of the log. The lines above name the file that was running |
| `no-tests`                       | No test ran, or every file was skipped                       | See [Skipped files](#skipped-files)                                     |
| `inconclusive`, `server-startup` | The run could not judge the tests                            | Run it again; see [Nothing was judged](#nothing-was-judged)             |
| `preflight`                      | Refused before the harness started; `note=` is the cause     | Follow the hint printed with it                                         |
| `lock-timeout`                   | A workspace, a slot, the display or a port did not come free | See [Waiting](workspaces.md#waiting)                                    |
| `control-…`                      | A negative control did not come out as expected              | See [The outcome](#the-outcome)                                         |

[machine-output.md](machine-output.md#test) lists every reason and every key of the line. [exit-codes.md](exit-codes.md#test) lists the exit codes.

### What counts as a pass

The harness writes a structured log, one record per event. FireForge judges that log. The harness's own summary and exit code do not make a pass.

A run passes when all of this holds:

- The log is complete: every suite that started has ended.
- Every requested file finished or was skipped, and none is red.
- No browser crashed, and no process leaked more than its threshold allows (`leaks=<n>` counts those).
- The harness exited with 0. One other exit is excused: `mach` ended by its own resource monitor after the tests (`note=exit-noise-ignored`).

So a crash is red even when the summary reads `Failed: 0`. Text that a test prints to the console does not turn a complete green run red. A file that several manifests list runs once for each, and one red run makes it red.

### A browser that hangs or ends early

Two kinds of hanging are judged differently:

- **A test that does not end.** The harness usually gives a browser test file 45 seconds, and more when the test calls `requestLongerTimeout`. Then it reports `Test timed out` and closes the browser. The run is `test-failures`. `--mach-arg --timeout=<seconds>` changes the 45 seconds.
- **A browser that stops answering.** The harness gives up after about six minutes without output. FireForge then ends the browser at once. The file that was running reads `TIMEOUT`, and the run is a `crash`. On Windows FireForge waits until the harness has ended the browser.

When several files share a browser, one that hangs, crashes or closes it takes the files after it with it. FireForge then runs the files that never started in a new browser, as part of the same run:

```
FAIL test-failures checks=3 unexpected=2  3 mochitest files
  browser/base/content/test/sidebar/browser_a.js: FAIL (expected PASS) test_that_hangs - Test timed out
(the browser ended before 2 of its 3 planned test files started, the first browser/base/content/test/sidebar/browser_b.js)
PASS checks=6 unexpected=0  in a new browser, as the one before never started it: 2 mochitest files
FIREFORGE-VERDICT: FAIL reason=test-failures continued=2 log=<path>
```

- `continued=2` is the number of files the second browser was given. Their results count like any other.
- The first browser stays red. Here only `browser_a.js` needs work.
- This happens once for each browser, only for mochitest files, and never in a negative control. A browser that started no file at all is not continued.

When files are still left after that, the verdict line says `started=<n>/<m>` and `first-unstarted=<file>`. FireForge lists them in `unstarted.txt` in the run's directory and prints the command that runs exactly those:

```sh
npx fireforge test --unstarted ~/.fireforge/workspaces/w1/test-runs/<id>
```

`--unstarted` takes the run's directory or the file itself.

### Running the red files again

A red run ends with the command that runs its red files again, on your source as it is now:

```sh
npx fireforge test --red ~/.fireforge/workspaces/w1/test-runs/<id>
```

`--red` takes a run's directory or its results document: the `results.json` in the directory of a run or of a gate lane, or a file that `--results` wrote.

- A file is red when it was unexpected, timed out, crashed the browser or never ended. A file that never started is one of them.
- **A pass covers only these files.** It says nothing about the rest of that run, and nothing about a lane. The verdict line says `only-red=<n>`.
- The files run with a window and share browsers as that run had them. `--headed`, `--shard`, `--no-shard` and `--standalone` overrule it. Give other options yourself, such as `--mach-arg`, `--env` and `--repeat`. A lane's `validate` command does not run.
- A file that is gone or no test any more is named and counted as `red-gone=<n>`. When none is left, the run is refused.
- A file that this run [skips](#skipped-files) is named and is not among the `only-red` ones.
- `--red` does not go with paths, `--affected`, `--unstarted`, `--gtest` or `--control`.

Some runs are red for something that no file carries, such as a validator that rejected or a leak after green files. A run that has red files too names it above the verdict. A run that has none is refused, and so are a run that passed and a run that [judged nothing](#nothing-was-judged).

### Skipped files

A skipped file ran no test, so it is not a pass. The verdict line counts such files as `skipped=<n>`. A run with green files beside them still passes, and a run whose files were all skipped is `no-tests`.

- The same holds for each part of a run that is spread over browsers: one whose files were all skipped takes nothing from the pass of the others, and its validator does not run.
- The harness skips a file when a condition of its manifest entry holds, such as `skip-if = ["os == 'mac'"]`. The mochitest harness does so only when it is given several files at once. For mochitest files that get a browser each, FireForge reads the conditions itself ([below](#files-left-out)).
- A browser test file also counts as skipped when its tasks skipped themselves (`add_task(...).skip(<condition>)`) and none ran. Setup tasks do not count. Single skipped tasks are counted as `skipped-tasks=<n>`.
- A test that cannot judge under some condition should skip its tasks this way. One that returns early counts as green.

#### Files left out

A run leaves out a mochitest file that would get a browser of its own when its manifest rules it out here. This includes a file that matches `test.runAlone` under `--no-shard`. They count as skipped, and a line above the verdict says how many there are of each kind:

- **Files for another build or system**, such as one with `run-if = ["os == 'mac'"]` on Linux. FireForge compares `skip-if` and `run-if` with the facts of the build in `mozinfo.json`. A condition on anything else, such as `os_version` or a variant the harness sets, rules nothing out.
- **Files that need a window**, with `skip-if = ["headless"]` or `run-if = ["!headless"]`. Run them with `--headed`. The opposite, a file only for headless runs, also runs with `--headed`.

When nothing else is left to run, the files you named one by one run anyway. A directory, a manifest or a glob that holds only files for another build or system is refused as `no-tests`.

### Nothing was judged

Exit 14 means the run says nothing about your tests. Run it again.

| Verdict line                               | Cause                                                                                   |
| ------------------------------------------ | --------------------------------------------------------------------------------------- |
| `reason=inconclusive`                      | A file of the engine changed while the tests ran                                        |
| `reason=inconclusive note=harness-startup` | The browser could not start; `port=` is the control port it was given                   |
| `reason=server-startup`                    | A server of the mochitest harness did not start, or refused a connection                |
| `reason=preflight note=checkout-moved`     | The checkout was edited while the run waited ([below](#the-checkout-while-a-run-waits)) |

When a launch fails in a way FireForge knows before any test has started, FireForge repeats it up to twice by itself. A browser that could not start gets another port each time. Nothing is repeated once a test has started.

- `test.harnessFailurePatterns` in `fireforge.json` adds output lines that count as such a failed launch. When the third launch fails that way too, the run is a `crash` (exit 5).
- Beside a browser or a server that could not start, a real red in another part of the run still makes the run red. A changed engine hides it: only the lines above the verdict show the red then.

`npx fireforge workspace list` shows what else is at work on the host.

### A red in the gate

`fireforge test` never repeats a red file. A full `fireforge gate` does, because a browser test can go red once for a reason that lies in the host:

- When a lane is red in a few named files and in nothing else, the gate runs each of those files by itself, three times, each time in a new browser.
- Three passes excuse the red. The lane passes, and the file is named as `flaky=<file>` on the gate's verdict line. One more red, a run that the validator of the lane rejects, or one that skips the file, and the red stands.
- At most five red files of a lane and eight of a gate run again. With more, the red stands at once.
- A crash, a leak, an error of the harness, a file that did not finish and a validator that rejected are never excused. Neither is a red of a stress run, a native test, a negative control or a lane with `scenes`.
- A file that was excused three times within 14 days is not excused again. Repair that test.

`npx fireforge test --red <directory of the lane>` runs the lane's red files by themselves ([above](#running-the-red-files-again); [gate.md](gate.md#where-results-live) has the directory). To see the lane's red as the lane runs it, use `npx fireforge gate --lane <id>`. It runs the files as the lane declares them, on your working tree, and repeats nothing. A file run by itself can stay green when the red came from a file before it in the same browser. `npx fireforge test <directory> --no-shard` keeps such files together.

Some tests judge what the files before them left behind, such as a check of leftover memory. Run by itself, such a test always passes. Mark it in its manifest, and the gate repeats it only together with its whole folder:

```toml
["browser_zz_memory_guard.js"]
tags = "judges-folder"
```

When another file of the folder runs again by itself, such a test does not judge those runs. Only the next full run of the folder does.

[gate.md](gate.md#red-files-that-run-again) has the full rule and says where the excuses are recorded.

### Logs and results

Each run has a directory of its own, `test-runs/<id>/`, in the workspace's state directory. That is `~/.fireforge/workspaces/<name>/` in source mode and `.fireforge/` in patch mode. A run [from a copy](#runs-from-a-copy) has it in the `.fireforge/` of the checkout. `output.log` in it is the complete output, and `results.json` its [results document](machine-output.md#the-document-of-a-test-run).

To keep a run for good, name your own files:

```sh
npx fireforge test browser/base/content/test/sidebar/ --keep-log sidebar.log --results sidebar.json
```

- `--keep-log <path>` also writes the complete output there.
- `--results <path>` writes the results document, the same one `--json` prints ([machine-output.md](machine-output.md#test)). It has one record per file, with its failures and how long each task took.
- The document and the printed lines hold the first 10 failures of a file, each cut to 400 characters. The log has all of them.
- When the document cannot be written, a green run fails with `reason=results-unwritable`. A red run keeps its own reason.

A run's directory is removed only when it is older than 24 hours and not among the 10 newest beside it. `keepRunsHours` and `keepTestRuns` in `~/.fireforge/host.json` change that ([configuration.md](configuration.md#host-configuration)). `workspace repair` also removes those of its workspace.

## Build freshness

A test must run against a build of the source it tests. Before the harness starts, `test` brings the engine and the build up to date:

1. It deploys the project's Furnace components into the engine.
2. It compares the engine with the last build and runs the smallest build that catches up.
3. It registers new test files with the build system, so the harness finds them. When that fails, the run is refused with `note=test-install-failed`.

Which build is needed depends on what changed since the last one:

| What changed                                                         | Needs        |
| -------------------------------------------------------------------- | ------------ |
| Compiled sources, and what the compiler or configure reads           | A full build |
| `configs/`, or the project's identity in `fireforge.json`            | A full build |
| Icons and installer files under a `branding/` directory              | A full build |
| A `moz.build`                                                        | A full build |
| A `moz.build`, only in the test manifests or script modules it lists | A UI build   |
| A `jar.mn` that is new, removed, or installs outside the usual place | A full build |
| Any other `jar.mn`                                                   | A UI build   |
| Front-end files that the build copies, or generates other files from | A UI build   |
| A file FireForge does not recognise                                  | A UI build   |
| Front-end files that the build serves as links into the engine       | Nothing      |
| Tests, documentation, dot files                                      | Nothing      |

- A build that failed or was killed leaves the workspace owing at least that build.
- In source mode another checkout may have used the workspace in between. Its build is then out of date for you, and `test` builds again.
- `--no-build` refuses instead of building (`reason=preflight note=build-stale`) and names the build that is needed.
- An edit made in the engine while the build ran is refused the same way, when it needs a build.
- `run` and `package` compare in the same way. They refuse an old build unless you pass `--build`.

**Files nobody accounts for.** In source mode you can change a file in the engine by hand to try something out, as long as neither your checkout nor a component supplies it (that one is refused as [drift](workspaces.md#when-a-workspace-reports-drift)). The tests run, but the result says nothing about a commit. The run warns and names the files, the verdict line carries `foreign-files=<n>`, the pass is not recorded, and a control run this way proves nothing for the gate. A gate that builds refuses such an engine. Take the changes back with git in the engine, or all of them with `npx fireforge workspace repair <name>`, after which the next full build takes long ([workspaces.md](workspaces.md#the-pool)).

## How tests are dispatched

| Option         | Mochitest files run                                                                                         |
| -------------- | ----------------------------------------------------------------------------------------------------------- |
| `--shard`      | each in a browser of its own. The default for paths you name                                                |
| `--no-shard`   | all in one browser. The default for `--affected` with more than one file                                    |
| `--standalone` | each in an invocation of its own, in the harness mode that tests marked `standalone` in their manifest need |

- Under `--no-shard`, files that match `test.runAlone` in `fireforge.json` still get a browser of their own.
- With several files in one browser, the ones a browser left behind run in a second one ([A browser that hangs or ends early](#a-browser-that-hangs-or-ends-early)).
- All xpcshell files go to one invocation, since that harness gives every file its own process. It runs several side by side and then reports one result per file. The verdict line says `files=<n>` in place of `checks=<n>`.
- All reftest lists (`reftest*.list`, `crashtests*.list`) also go to one invocation.
- A run that mixes harnesses has one invocation for each. The verdict line counts them as `shards=<passed>/<total>`.

### Several browsers at once

```sh
npx fireforge test browser/base/content/test/ --browsers 4
```

`--browsers <n>` spreads the files over up to `n` headless browsers that work side by side in one workspace. `test.browsers` in `fireforge.json` sets the number for every run; without either it is 1.

- The files are cut into chunks: each file is one, or with `--no-shard` each directory, so files that shared a browser still do. The xpcshell files stay in one chunk. A run with a reftest list is not split.
- A browser that is free takes the next chunk, the one that took longest lately first. With `--shuffle` the seed gives the order.
- A run has up to `n` browsers at work.
- Each chunk has its own control port, temporary directory and profile.
- The run has one verdict. A red one says `browsers=<n>`, names the red chunks as `chunk=<k>` and the first one's output as `chunk-log=<path>`.
- A run with `--headed` or `--coverage` uses one browser. It ignores `test.browsers` and refuses a higher `--browsers`.
- All chunks share the engine and the build. A test that writes a file of a fixed name into either can disturb another chunk.

On a host that limits test browsers, each chunk also needs a [browser slot](workspaces.md#host-locks).

### More options

| Option                  | Effect                                                                                   |
| ----------------------- | ---------------------------------------------------------------------------------------- |
| `--headed`              | Shows the browser and holds the host's display. The default is headless                  |
| `--repeat <n>`          | Runs everything `n` times. Every time must pass                                          |
| `--shuffle <seed>`      | Changes the order of the mochitest files. The verdict line repeats the seed              |
| `--env NAME=VALUE`      | Sets a variable for the harness. `FIREFORGE_*` names are reserved                        |
| `--mach-arg <arg>`      | Passes `--setpref=<name>=<value>`, `--timeout=<seconds>` or `--app-path=<absolute path>` |
| `--profile-file <path>` | Copies a file or directory of the project into the test profile. Mochitest only          |
| `--coverage <dir>`      | Writes per-test JavaScript coverage there. Not for reftest                               |
| `--throttle`            | Runs harness and browser at background priority. macOS and Linux                         |
| `--no-build`            | Refuses an old build instead of building                                                 |
| `--workspace <name>`    | Uses this pool workspace ([workspaces.md](workspaces.md#leasing))                        |
| `--wait-lock <seconds>` | How long to wait for a workspace or a lock ([workspaces.md](workspaces.md#waiting))      |

- **Prefs** under `marionette.` are refused, and so is a value that names a path.
- **A pref the manifest sets too.** The harness prefers the `prefs` of a test manifest over `--mach-arg --setpref`. When both name the same pref with different values, your value has no effect. The run warns and says `pref-pinned=<name>`.
- **Profile files** keep their base name, so a directory `chrome` with a `userChrome.css` lands as `chrome/userChrome.css`. The path must lie in the project and hold no symbolic link.
- **Temporary files.** Each xpcshell invocation gets a temporary directory of its own, which is removed afterwards. A `TMPDIR`, `TEMP` or `TMP` you set with `--env`, or in the `env` of a gate lane, is used instead. In a run split over several browsers it has no effect, since each chunk has its own directory.
- **Rebranded builds.** An xpcshell manifest may name its application directory for `firefox` only. For a build with another name FireForge passes `--app-path` itself.

**Without `mach`.** On a finished build, FireForge starts the mochitest and xpcshell harnesses directly, which saves the start of `mach` for each invocation. When such a start ends before any test, it says so and uses `mach`. That run is not recorded as green. `"directHarness": "off"` under `test` in `fireforge.json` always uses `mach`. Coverage and reftest always do.

### Runs from a copy

In source mode on macOS, a longer run does not keep its workspace. FireForge clones what the harness needs of the finished build into a **test copy**, gives the workspace back and runs the tests from the copy:

```
The tests run from a copy of the build; workspace "w1" is free again.
FIREFORGE-VERDICT: PASS shards=29/29 copy=yes browsers=2 log=<path>
```

Another command can take the workspace, edit it and build in it, and the run does not notice. It judges the source the copy was made from. The copy takes little space, because the clones share their content with the build. It is removed when the run ends. When a run was killed, the next one removes its copy and ends what still runs from it.

A run is made from a copy when all of this holds:

- It should take 45 seconds or more. FireForge adds up how long each browser test took lately, 5 seconds for one it does not know, and 6 seconds for each start of a browser. It divides that by the browsers that work side by side, which are no more than the host has slots for. The xpcshell tests count as their sum divided by the number of CPUs, or as the longest one if that is more. `--repeat` multiplies both. A shorter run is over sooner in the workspace.
- It holds only mochitest browser tests and xpcshell tests, and runs headless.
- It is no negative control, writes no coverage and names no `--app-path`.
- No argument, no `--profile-file` and no environment variable names a path in the workspace.
- `test.directHarness` is `auto`, and `~/.fireforge` and the Python environments of `mach` lie on one APFS volume.

Otherwise the run stays in the workspace. `--verbose` says why. A run from a copy leaves no record of its pass for a later negative control, which then runs its tests once more without the mutation.

There is no `mach` in a copy. When something the harness needs turns out to be missing there, or the harness ends before any test has started, the run ends with `reason=preflight note=test-copy-broken` (exit 14) and has judged nothing. Run it again. If that does not help, `"directHarness": "off"` under `test` in `fireforge.json` keeps every run in its workspace.

When the engine changes while the copy is made, no test runs, and the run ends with `note=engine-moved` (exit 14).

## Tests a change affects

`fireforge test --affected` finds the test files your change can affect and runs them. It gives quick feedback while you work. It is not a proof; the gate judges the whole.

```sh
npx fireforge test --affected                  # find them and run them
npx fireforge test --affected --list           # print them with the reasons, run nothing
npx fireforge test --affected --since main     # count the change from another revision
npx fireforge test --affected --max 40         # refuse when more than 40 files are affected
npx fireforge test --affected browser/base/content/test/sidebar/    # and these as well
```

**The change** is everything that differs between a revision and your working tree, new and uncommitted files included. The revision is where HEAD and the verified commit (`refs/fireforge/verified`) parted, or `--since <rev>`. Without a verified commit the command asks for `--since` (`note=affected-base-missing`). It needs a source-mode project in a git repository.

The files are found from the repository alone, before the command takes a workspace. `--list` prints each with its reasons:

| Reason                  | The test file is in because                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `changed`               | It changed, or it is new                                                                                            |
| `loads <file>`          | Something it takes changed: its part of the manifest, a support file, a head or script it loads, a file it names    |
| `loads <file> <name>()` | Only functions of a head or script it loads changed, and it reaches this one                                        |
| `control <id>`          | It is the test of a declared negative control, and a file that control's diff patches changed                       |
| `mapped <glob>`         | A `test.affected` entry in `fireforge.json` ties the changed path to it ([configuration.md](configuration.md#test)) |

When FireForge cannot tell what a test loads, every file beside the test counts. [gate.md](gate.md#controls-owed) has the exact rule for `loads`.

**A change inside a top-level function of a head** selects only the tests that mention the function's name, or the name of a function of their heads that mentions it, and so on. Any place counts as a mention: code, a property, a word in a string, or a page the test opens. A function that was added, removed or renamed counts under each name. A change of comments or layout alone selects nothing.

The change selects every test that loads the head, as `loads <file>`, when a test could reach it without that name:

- Something outside the top-level functions changed, or the head does not parse.
- Code outside the functions of a head mentions the function: it is called while the head loads, passed to `registerCleanupFunction` or `add_setup`, or put on an object.
- The function has the name of a function in another head, of a global, or of something the test harness calls.
- A head uses its scope without writing a name (`this[name]`, `SomeUtils.init(this)`), or uses `eval`.
- A head loads a script that your project does not hold, or loads one into an object it then reads by a computed name.
- The head's file name is written outside a load, so that a test may read its text.

When only a test does one of the last three, that test alone is selected. A test without a `head.js` of your project beside it is selected as well, because Firefox may bring one.

- Nothing affected is a pass: `PASS affected=0 note=nothing-affected`. A script that must know whether tests ran reads `affected=`.
- From 25 files on, the command also prints the reasons that pulled in the most files. `--max <n>` refuses a run of more than `n` files with `note=affected-limit`; it does not go with `--list`.
- Several affected files share one browser. `--shard` gives each its own.

**What it does not see:**

- Product code that no control and no `test.affected` entry names. A change to a module is not traced to the tests that import it. Add a `test.affected` entry for it. The command warns of such files by name.
- Test files that come with Firefox and that the project does not hold, unless a control or an entry names them.
- Reftest lists, and what a test loads through a name it computes at run time.
- The tests of a manifest with a name of its own, such as `eval.toml`, while your project does not hold the `moz.build` that lists it. The rule that leaves out lanes whose `paths` did not change does not see them either, and a control's proof does not see the files that such a manifest names outside the test's directory.

An entry or a control that selects no test, and a control whose diff cannot be read, is reported on stderr.

## Negative controls

A green test proves something only if it goes red when the behaviour breaks. A **negative control** checks that. You write a small diff that breaks the behaviour, a **mutation**. FireForge applies it, expects the tests to go red at the assertions you name, and puts everything back.

```sh
npx fireforge test browser/base/content/test/sidebar/browser_focus.js \
  --control controls/sidebar-focus.diff \
  --expect "focus moves to the first item"
```

1. FireForge checks the diff and the test before it waits for a workspace ([Before the wait](#before-the-wait)).
2. The tests run without the mutation and must be green. This step is skipped when the workspace has recorded a green run of exactly these tests on this engine and this build. It keeps the green runs of up to 200 different selections, until the engine or the build changes or one of the tests is red. On macOS a green run counts only in the same kind of login session: one on the desktop is no baseline over SSH. `baseline=run` or `baseline=recorded` on the verdict line says which it was.
3. The diff is applied to the engine, and what it needs is built.
4. The tests run again and must go red at every `--expect` label.
5. The engine is put back, and built again if step 3 built (`control-restore-build=done`). This also happens after an error. After Ctrl+C the engine is put back but not built; the next `test` or `build` does that. When FireForge was killed, the next command that takes the workspace puts the engine back first.

A mutation is not applied while the workspace's volume has less free space than `minFreeGb` ([configuration.md](configuration.md#host-configuration)). The control is then `inconclusive`.

### The outcome

| `control=`     | Meaning                                                       | Exit | `code`                 |
| -------------- | ------------------------------------------------------------- | ---: | ---------------------- |
| `caught`       | Red at every expected label                                   |    0 |                        |
| `missed`       | The tests stayed green with the mutation                      |    5 | `control-missed`       |
| `wrong-red`    | Red, but not at every expected label, or by a crash or a hang |    5 | `control-wrong-red`    |
| `baseline-red` | The tests were red without the mutation                       |    5 | `control-baseline-red` |
| `inconclusive` | A run could not judge the tests; run it again                 |   14 | `control-inconclusive` |

A `wrong-red` is a failed control. Running it again does not help. Correct `--expect`, or make the mutation or the test smaller. The message names what went red. In a [native control](#native-tests) a crash can be the expected red. `control-red=` on the verdict line lists the first test functions, and `control-red-msg=` holds the first 160 characters of the first message.

### Expected labels

A label names a red in one of two ways:

- **The assertion's message.** `"the stream settled"` matches `the stream settled` and `the stream settled - false == true`. The details that follow a dash or stand on later lines may be left out. Everything before them must match exactly, so a part of a message is no label.
- **The name of the test function** (the `add_task` function), one per label. It covers every assertion that fails in that function.

An uncaught exception, such as a `waitForCondition` that timed out, is named by its own message, with or without the harness's `Uncaught exception in test` prefix. An `Assert.throws` or `Assert.rejects` that saw no exception is named by the message you gave it, with or without `Missing expected exception`. When you are not sure of a label, run the control once and copy it from what the run says went red.

Repeat `--expect` for each label. Every one must go red. Reds that no label names are listed and do not count against the control.

`--allow <label>` names a red the mutation may cause as well. It need not go red, and it is not listed as unexpected. An `--allow` label may end in `*` and then matches everything that starts that way. `--expect` knows no wildcard. The same label cannot be in both.

An xpcshell file ends at its first failing assertion. Expect that one. A later assertion of the same file needs a control of its own.

### The end of the run

With one mochitest `.js` file, the mutated run ends as soon as every expected label has gone red. The rest of the file is not run, and the results say `stopped: true`.

Every other mutated run goes to its end. There, failing assertions must be the only thing wrong. A crash, a file that never ran or a file that timed out makes it `wrong-red`, also beside the expected reds. One case can be allowed: when the mutation leaves a file hanging, `--allow` the harness's own message for it, as in `--allow "Test timed out"`.

### The diff

Make the diff from a broken copy, with `git diff` or `diff -u`, and check it without waiting for a workspace:

```sh
npx fireforge test --control controls/sidebar-focus.diff --check-only
```

`--check-only` also checks the tests and labels you name. The usual forms of a unified diff all work: with or without git's `a/` and `b/`, reversed with `-R`, and with several sections for one file.

- **Paths** may be engine-relative or as the checkout holds them, so `src/browser/…` works in source mode. When a one-letter prefix can be read in two ways and the engine does not settle which, the control is refused with both readings.
- **Component files** (`components/custom/…`, `components/overrides/…`) are patched as the source you edit. FireForge then writes to the engine what a deployment of the changed source would write ([furnace.md](furnace.md#shared-css-fragments)). A diff written against the deployed file works too.
- **Shared fragments** (`components/shared/…`) are patched in every stylesheet that includes them. A fragment that no component includes is refused.
- **Refused** are renames, copies, binary changes, a changed line that belongs to no hunk, as below a malformed hunk header, and a mutation that leaves a JavaScript file with a syntax error. A browser that cannot load a script would only run into the timeout.

`skills/fireforge-negative-controls/SKILL.md` in the FireForge package shows how to find a good mutation.

### Before the wait

Without a workspace, FireForge checks that the diff can be read, that each file it names exists, that the hunks fit, and that each test file you name exists. In source mode it checks a test directory as well. A failure is refused with `negative-control` or `test-path-missing` (exit 1).

Some files exist only in a workspace: component files under their engine path, and a `jar.mn` or `customElements.js` that a deployment edits. Those are checked once the workspace is held, and `--check-only` lists them as not verified. A glob of tests is checked only then too, and `--check-only` does not mention it. In patch mode the engine's files are not read while another command writes to them.

### Once, or kept

Most controls run once. When you write a test, run its control, see it `caught`, and name the mutation and the label in the commit message. The test has then shown that it can fail, and there is nothing to keep.

A control declared in the project (`gate.controls`, or a file in `gate.controlsDir`) is kept. `fireforge gate --deep` runs it again when something it depends on has changed, or the pinned Firefox has ([gate.md](gate.md#controls-owed)). An ordinary gate only checks that its diff still fits, and runs it only as the evidence of an acceptance ([gate.md](gate.md#controls)). Declare one only when a silent loss of the test would be serious:

- it guards security or privacy;
- it guards people's data;
- it guards against a regression that came back once or reached people.

A project needs some dozens of these, not one per test. When no reason holds any more, remove the control and its diff.

A run of `test --control` also counts for a declared control when it repeats the control exactly:

- the same diff file, the same one test path, the same labels, allowed labels and window;
- nothing that changes how the tests run: no `--env`, `--mach-arg`, `--repeat`, `--shuffle`, `--standalone`, `--coverage`, `--throttle` or `--profile-file`, no `--no-shard` for several files, and no split over several browsers;
- the control is declared without a `lane`;
- the working tree was committed and clean, before and after, and the engine held no [file nobody accounts for](#build-freshness).

The command prints the IDs it counted for, and every worktree of the repository shares the proof. Each control run is also written to `.fireforge/gate/controls.json` in the checkout. To run every control that is owed, use `npx fireforge gate --lane control:owed`. To run all of them, use `npx fireforge gate --lane 'control:*'`.

For a control that a gate runs, a green lane can stand in for step 2. [gate.md](gate.md#the-baseline-of-a-control) says when. `test --control` never uses a lane's result.

### A clone instead of the engine

`--overlay on` applies the mutation to a copy-on-write clone of the built application. The engine and its build stay untouched, so nothing is rebuilt. It works for front-end files that the build serves as links, on macOS.

Only `caught` is accepted from the clone. Any other outcome, and any mutation the clone cannot carry, runs in the engine as usual. The verdict line says `via=overlay` or `via=engine`. The default is `gate.controlOverlay` in `fireforge.json`, which is `off` unless you set it. [gate.md](gate.md#controls-over-a-clone-of-the-application) says what this mode gives up.

### Green under a diff

The fix of a race is proven in two halves with one diff that shifts the timing. Without the fix, the tests go red under the diff: that is an ordinary control. With the fix, they stay green under it:

```sh
npx fireforge test browser/base/content/test/sidebar/browser_focus.js \
  --control controls/sidebar-delay.diff --expect-green
```

- Green is `control=held` (exit 0). Red is `reason=control-not-held` (exit 5), with the first red as `control-red=`. A run that could not judge is `control=inconclusive` (exit 14).
- The tests run only with the diff, never without it.
- `--expect-green` excludes `--expect`, `--allow` and `--overlay`. The run counts for no declared control.

## Native tests

```sh
npx fireforge test --gtest 'Layers.*'
npx fireforge test --gtest 'Layers.*-Layers.Slow*'
npx fireforge test --gtest Layers.Clip --gtest 'Gfx.Round*'
```

`--gtest <filter>` runs the engine's googletest cases, which are Gecko's native unit tests. A filter is test names of the form `Suite.Name` with `*` and `?`. Join several with `:`. After a `-` follow the names to leave out. Repeating `--gtest` adds filters; one with a `-` part must stand alone. A run takes either paths or `--gtest`.

FireForge first brings the build up to date, as for any test. Then it links the library that holds the native tests, which waits for a build slot ([workspaces.md](workspaces.md#host-locks)). The first run after a full build takes longest. This library never makes the build out of date. A build with `--disable-tests` has none, and the run ends with `build-failed`.

All selected tests run in one process and are judged one by one:

```
FIREFORGE-VERDICT: PASS tests=42 unexpected=0 log=<path>
FIREFORGE-VERDICT: FAIL reason=crash note=died-in-test tests=7 unexpected=0 unfinished=Layers.Radius log=<path>
```

| Verdict line                  | Meaning                                                             |
| ----------------------------- | ------------------------------------------------------------------- |
| `test-failures`               | A check failed. The lines above name it with its message and place  |
| `crash note=died-in-test`     | The process died in the test `unfinished=` names. No later test ran |
| `crash note=timeout`          | The process ran longer than 20 minutes                              |
| `crash note=never-started`    | The process ended before the first test                             |
| `crash note=never-ended`      | The process stopped after a test, without ending the test program   |
| `crash note=exit-after-tests` | Every test was green, and the process still failed                  |
| `no-tests`                    | The filter selects no test, or only disabled ones                   |
| `inconclusive`                | A file of the engine changed during the run. Run it again (exit 14) |

- A test that skipped itself counts as run, and as `skipped=<n>`.
- `--mach-arg --timeout=<seconds>` changes the 20 minutes. It is the only `--mach-arg` here.
- `--repeat <n>` runs the filter `n` times, each time in a new process.
- `--control` works with `--expect`, `--allow` and `--expect-green`, as [for test files](#negative-controls). With `--expect` it always runs the tests without the mutation first.
- A mutation may make the process die, as when it removes the check that an assertion of the engine relies on. The test that was running then counts as red, and naming it with `--expect Suite.Name` makes the control `caught`. It is `wrong-red` when the process died in a test no label names, at the time limit, by a `SIGKILL` or `SIGTERM` from outside, or with exit code 0. Tests after the crash never ran, so a label for one of them stays unmet.
- `--env`, `--results`, `--keep-log`, `--json`, `--workspace` and `--wait-lock` work as for test files. `--env` refuses the variables FireForge sets itself, such as `GTEST_FILTER`. The options that shape a browser, such as `--headed` and `--browsers`, are refused.

## What a run shares with the host

No other FireForge command uses the workspace while a run holds it. A few things belong to the whole host, and a run may wait for them. It says so while it waits.

- **Browser slots.** `browserSlots` in `~/.fireforge/host.json` limits how many test browsers work at once. Slots above the fifth are kept for gates that land a commit. With eight slots, for example, `fireforge test` starts a browser only while fewer than five are at work, even when three slots are free ([workspaces.md](workspaces.md#host-locks)).
- **The gate.** With `"yieldToGate": true` in `host.json`, `test` waits until a landing gate has ended. With `maxLoadFactor` it waits up to a minute for the load to fall ([configuration.md](configuration.md#host-configuration)).
- **The display**, for `--headed`.
- **Ports**, see below.

### The checkout while a run waits

In source mode the tests are chosen when you start the command, and the workspace gets your source after the wait. When a file that belongs in the workspace was edited in between, the run is refused with `checkout-moved` (exit 14) and names the files. This covers the source and its metadata, `components/`, `configs/`, `fireforge.json`, `furnace.json` and the diff of `--control`. Edits elsewhere, such as in documents, do not matter, and neither does an edit that was undone. To go on editing while a test waits, use another git worktree.

### Leftovers and sleep

**Leftovers.** After a run, FireForge ends the helpers that run started and counts them (`orphans-reaped=<n>`). What the harness of a killed run leaves behind, a browser or its servers, the next command that works in the workspace ends and names first, a `build` as well as a `test`. It never touches a process of anybody else.

**Sleep.** On macOS the host stays awake while `test` works. `"keepAwake": false` in `host.json` turns that off. `test` does not notice when the host slept anyway; only the gate does ([gate.md](gate.md#a-host-that-sleeps-or-loses-its-network)).

### Ports

Two harnesses that use the same port disturb each other, even from different workspaces. FireForge gives every run ports of its own:

- **The control port** (Marionette) of a mochitest run is one from 28300 to 28699.
- **The server ports** are three from 28700 to 29899. Tests still reach `mochi.test:8888` and `example.com`, because the harness configures a proxy. A test that names one of the usual ports 8888, 4443 or 9988 on `localhost` itself does not work.
- **A reftest run** always uses port 2828. Such runs wait for each other.

`"mochitestPorts": "fixed"` under `test` in `fireforge.json` keeps the usual server ports. FireForge does the same when the harness cannot use others. Such a run waits until no other mochitest or reftest run is at work, and the chunks of `--browsers` run one after another.

Browsers that start through `mach` or on the fixed ports take turns on the host. A turn lasts until the first test starts, two minutes at most.

A run that waits too long ends with `lock-timeout` (exit 15) when another FireForge run holds the port, and with `note=port-busy` (exit 1) when another program does. The message names the holder. A program that takes a port in the last moment shows as a browser that could not start ([Nothing was judged](#nothing-was-judged)).
