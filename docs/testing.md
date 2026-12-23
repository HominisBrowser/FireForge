<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Testing

`fireforge test` runs Firefox's own test harnesses (mochitest, xpcshell, reftest) and its native googletest cases through `mach` in the project's workspace and judges the result. It is the same command in patch mode and source mode.

```sh
npx fireforge test browser/base/content/test/sidebar/browser_focus.js
npx fireforge test browser/base/content/test/sidebar/
npx fireforge test browser/base/content/test/sidebar/browser.toml
npx fireforge test 'browser/base/content/test/sidebar/browser_*.js'
```

## What to run

Paths are engine-relative test files, directories, test manifests or globs; at least one is required, unless `--gtest` selects native tests instead ([Native tests](#native-tests)) or `--affected` finds the files a change can affect ([Tests a change affects](#tests-a-change-affects)). FireForge resolves them through the manifests to the exact test files, each with the harness that runs it, and hands every file to `mach` by name, so a directory never sweeps in a sibling that shares its prefix.

- A named file that is not a test is refused before anything runs. When a manifest lists it as a support file, the refusal names the tests that read it.
- A path that does not exist, or that selects no test, is refused. In a source-mode project a path that the source root, the files the components deploy and the pinned Firefox all lack is refused before the wait for a workspace; a glob, and a path this host cannot judge without a workspace, is judged once the workspace is held. In both modes an argument too long to be a path, which is several paths the shell did not split, is refused before the wait.
- A directory also takes the tests that a manifest a few directories above it lists inside it.
- The selected reftest lists (`reftest*.list`, `crashtests*.list`) run together in one `mach test` invocation.

## Tests a change affects

`fireforge test --affected` runs the test files a change can affect, so nobody builds that list by hand. It is a builder's feedback while a branch is made, before the gate's lanes judge the whole. It finds the files from the repository alone: no workspace is leased and nothing is built until the files are run, and then the run is `fireforge test <those paths>` in every way (the same build rule, the same verdict line, `--browsers`, `--no-build` and the other options apply).

```sh
npx fireforge test --affected                  # find what the change affects, then run it
npx fireforge test --affected --list           # print it with the reasons and run nothing
npx fireforge test --affected --since main     # count the change from another revision
npx fireforge test --affected browser/base/content/test/sidebar/    # the union with paths of your own
```

**The change** is what differs between a revision and the working tree, uncommitted and new files included. The revision is `--since <rev>`, or by default the merge base of HEAD and the verified commit (`refs/fireforge/verified`); where there is no verified commit, and no merge base with it, the command refuses (`reason=preflight note=affected-base-missing`) and asks for `--since`. Only a source-mode project in a git repository has one: a patch-mode project keeps its changes in the patch queue, where no file stands for one test, and the command refuses there.

**A test file is affected** when one of these is so, and `--list` names it as the reason:

| Reason          | The test file is in because                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `changed`       | The file itself changed, a new one included.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `loads <file>`  | A file it takes changed, by the rule that carries a negative control's proof ([gate.md](gate.md#controls-owed)): the part of the manifests of its directory that applies to it, the support files that part installs, the heads and scripts it loads, `loadSubScript` targets followed statically, the files these name, and a change to a `moz.build` of its directory or above it that can reach it (an entry that lists its manifest or a directory above it; a module added to a list cannot). A manifest change counts for a test only where the part that applies to it differs: a new table names only the new test, a `[DEFAULT]` change names every test the manifest lists. Where the reading cannot be made (a name computed at run time, a manifest that does not read), every file beside the test counts. |
| `control <id>`  | A file that a declared negative control (`gate.controls[].diff`) patches changed, and the control's `test` selects the file. The declarations are the one place a project says which product file a test guards.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `mapped <glob>` | A path matched the `paths` of a `test.affected` entry, which names the file in its `tests` ([configuration.md](configuration.md#test)). It is for product code that no control reaches.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

A file can be in for several reasons; the line lists them. Only test files that a test manifest of the project lists are run: a head or a support file never is, a deleted test is left out, and a test file no manifest lists is no test. Paths are the engine-relative paths `fireforge test` takes. With paths of its own the command runs the union of both.

**Nothing affected** (a change to documents only, say) exits 0: the line `No test file is affected by …` and the verdict line `FIREFORGE-VERDICT: PASS affected=0 note=nothing-affected`; no workspace is leased and no harness starts. That is a pass and not `no-tests`, so a script that runs it after every edit does not read a change to documents as red; a script that must tell a run that tested from one that did not reads `affected=0` (or the absence of `checks=` and `files=`).

`--list` prints one line per file, `<path>  (<reason>, <reason>)`, on stdout, and the count on stderr, and ends with `FIREFORGE-VERDICT: PASS affected=<n> note=list`. With `--json` the document is `{ schemaVersion, verdict, pass, tests, note, affected }`; a run's own document gains the same `affected` key ([machine-output.md](machine-output.md#test)). When `--affected` selects 25 or more files, stderr also prints the top fan-out reasons that pulled them in. `--max <n>` (mutually exclusive with `--list`) refuses the run before leasing a workspace (`affected-limit`, exit 1) if more than `n` affected files were selected, listing the widest fan-out reasons so you can narrow the run or inspect with `--list`.

**What it cannot see.** It is feedback and not a proof: the gate's lanes remain the judge.

- Product code that no control and no `test.affected` entry names: a change to a module is not traced to the tests that import it.
- A test in another directory that a changed module, a shared harness or a pref breaks, unless a control or a mapping names it.
- A test file the project does not hold: it comes with the pinned Firefox, and only a control or a mapping that names its file can select it.
- A manifest of a name the planner knows from a `moz.build` only, and a reftest list.
- What a head or a script loads through a `resource://` module, a page it includes, or a name built entirely at run time from parts none of which is written out.

A control or a mapping that selects no test the project holds, and a control whose diff cannot be read, are told on stderr and in the `notes` of the document.

## How tests are dispatched

| Option         | Mochitest files run                                                                                                                                                                          |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--shard`      | each in a browser of its own; default for explicit paths, and opts back into per-file browsers under `--affected`                                                                            |
| `--no-shard`   | all in one browser (except files matching `test.runAlone` in `fireforge.json`, which always get a browser of their own); default under `--affected` when more than one test file is selected |
| `--standalone` | each in an invocation of its own, started with the harness's restart-between-tests mode, so a test whose manifest asks for `standalone` runs                                                 |

When an incomplete run stops before every planned file has started, FireForge writes the remaining paths to `unstarted.txt` in the run directory; `fireforge test --unstarted <file|run-dir>` runs exactly those files.

xpcshell runs every file in a process of its own, so all xpcshell files go to one invocation. It runs several files in parallel and then logs one result per file and no assertion: the verdict of such a run reports `files=<n>` in place of `checks=<n>`, the line above it says so, and a file run by itself reports its checks. A run that mixes harnesses runs one invocation per harness.

### Several browsers at once

`--browsers <n>` spreads the tests over up to `n` headless browsers that work at the same time in the one workspace the command holds; `test.browsers` sets the number for every run of the project, and the default is 1, one harness at a time. The planned files are cut into chunks that follow each other in plan order, and each chunk is worked through by one browser at a time, the way the whole run is without the option:

- Under `--shard` and `--standalone` the cut falls between files. Under `--no-shard` it falls between directories, so the files that share a browser without the option still do. The xpcshell files stay together, since their harness runs them side by side itself. A run with a reftest list is not split, and neither is one with a single file or, under `--no-shard`, a single directory. There are `n` chunks, or as many as there are files (or directories) to cut between. Chunks are balanced by rolling EWMA file runtimes recorded under `~/.fireforge/durations/` (falling back to equal file count when no history exists yet) so slow files do not pile into one tail chunk.
- Each chunk's harness gets what no other may share: a Marionette port leased for it, a temporary folder (`TMPDIR`, `TMP` and `TEMP`, removed when the chunk ends, so the profile the harness makes lies in it), a test list of its own in the object directory (`--testrun-manifest-file`), a run marker, and a directory `chunk-<k>` under the upload directory when the run has one. An `--env TMPDIR=...` does not reach a split run's harnesses.
- A run whose harness cannot move away from a busy server port (`test.mochitestPorts: "fixed"`, or an engine whose harness has no fallback) works through its chunks one after another: only one browser can bind those ports.
- `--headed` and `--coverage` refuse a number above 1 and ignore `test.browsers`: a window holds the display, and coverage of several harnesses would land in one directory.
- The run is still one run with one verdict. A red in one chunk is the run's red: the verdict line says `browsers=<chunks>`, names the chunks that are not a pass as `chunk=<k>` and the output of the first of them alone as `chunk-log=<path>`; the lines above it name the chunk of every invocation. The run's directory holds `chunk-<k>.log` for each chunk, and `output.log` holds every line with `[chunk <k>]` before it. `--repeat` repeats each chunk; `--shuffle` permutes the files within each.

Each browser of a run holds one of the host's browser slots while its chunk runs, on a host that sets `browserSlots` in `host.json` ([workspaces.md](workspaces.md#host-locks)): a run asked for four browsers on a host with two free slots starts two chunks and the others as slots come free. A run that is not split holds one slot.

What two browsers of one workspace still share is the object directory and the engine: a test that writes into either under a fixed name can meet another chunk's. A negative control run with `--browsers` does not count for a declared control.

Other options:

- `--repeat <n>` runs everything that many times; every repetition must pass.
- `--shuffle <seed>` permutes the mochitest files with that seed; the verdict line repeats the seed.
- `--headed` shows the browser and holds the host display lock ([workspaces.md](workspaces.md#host-locks)). The default is headless (including `MOZ_HEADLESS=1` on non-headed xpcshell and generic runs, unless overridden via `--env MOZ_HEADLESS=...`).
- `--mach-arg <arg>` passes `--setpref=<name>=<value>` (a value that names no path, outside `marionette.*`), `--timeout=<seconds>` or `--app-path=<absolute path>` to mach. FireForge owns the log, the profile, the control port, the test list and the run shape. A `--setpref` whose pref the `prefs` of a selected mochitest's manifest pins to another value has no effect, because the harness applies the manifest's value over the command line's. The run still goes ahead, since a `--control` diff may remove the pin, and says so: a warning on stderr names the manifest, the line and both values, and the verdict line ends with `pref-pinned=<name>[,<name>]`. The manifests are read as the engine is before any control's mutation; a pin inherited from a manifest that includes the one listing the test, and the xpcshell harness, are not judged.
- `--env NAME=VALUE` sets a variable in the harness environment. `FIREFORGE_*` names are reserved.
- `--coverage <dir>` writes the harnesses' per-test JavaScript coverage under that directory (mochitest and xpcshell).
- `--throttle` runs the harness, and the browser under it, at background priority: under `taskpolicy -b` on macOS, which also throttles its disk and network use and keeps it off the performance cores, and under `nice -n 19` on Linux. FireForge itself and a build the run starts are not throttled. Other platforms refuse the option.
- `--profile-file <path>` copies a file or directory of the project into the root of the test profile under its base name; repeat it for several. A directory named `chrome` holding `userChrome.css` therefore lands as `chrome/userChrome.css`. The path must lie inside the project once every symbolic link on the way is followed. Neither it nor anything inside a named directory may be a symbolic link, and no two may share a base name. The run must hold mochitest files only: the xpcshell and reftest harnesses take no profile file.
- `--overlay-build`: in source mode on APFS/macOS, when the only uncommitted or branch changes since a workspace's last build are front-end files the build installs as symlinks inside the `.app` bundle, runs the tests over a copy-on-write clone of the application without mutating `engine/` or rebuilding; falls back automatically to normal materialization and build when compiled, preprocessed, component, or test files changed.
- `--check-only`: with `--control <diff>`, verifies that the control diff applies cleanly to the checkout's engine (and validates any named test paths and labels) without leasing a workspace or running tests.
- `--workspace <name>` and `--wait-lock <seconds>` as for every workspace command.

**Direct harness bypass (`test.directHarness`).** By default (`"auto"`), on already-built workspaces, mochitest and xpcshell runs invoke the object directory's Python virtualenv (`_virtualenvs/common/bin/python`) directly on `runtests.py` / `runxpcshelltests.py` instead of booting `./mach` (~4–8 seconds faster per invocation). If direct launch fails before any test starts, FireForge automatically deletes the partial log and falls back to `./mach`. Set `test.directHarness` to `"off"` in `fireforge.json` to always route through `./mach`.

A rebranded build's application name is not `firefox`, so the `firefox-appdir` key of an xpcshell manifest does not apply to it. When a manifest has only that key, FireForge passes `--app-path` itself so `resource:///modules/...` imports resolve. Each xpcshell invocation also gets a temporary directory of its own (`TMPDIR`, `TEMP` and `TMP` name it, and it is removed afterwards), because the harness makes the profile of a single-file run at a fixed place under it and two runs at once would otherwise remove each other's. A `TMPDIR`, `TEMP` or `TMP` that `test.env` or `--env` sets is used as it is, and then the runs share it.

## Build freshness

A test must run against a build of the source it is testing. Before the harness starts, `test`:

1. Deploys the project's Furnace components into the engine.
2. Compares the engine with the last build. Compiled sources and build definitions are compared with the last full build, except a `moz.build` that differs from the last full build's only in the test manifests and script modules it lists (`*_MANIFESTS`, `EXTRA_JS_MODULES`, `MOZ_SRC_FILES`, `TESTING_JS_MODULES`, entries added or removed, whole such statements added or removed): that needs a UI build, which runs `mach build-backend` first, and is compared with the last build of any kind; a `moz.build` FireForge cannot read that way, a new or a removed one, and any other change to one needs a full build; packaged front-end files with the last build of any kind (and do not count while the object directory serves them by symlink); a `jar.mn` counts only when the build backend has never seen it or it installs outside the default chrome root; tests, documentation and dot files never make a build stale; any other file is assumed to be packaged, needing a full build under a `branding` directory (icons, installer scripts) and a UI build elsewhere. A build that failed or was killed before it was recorded as successful leaves its workspace stale whatever the tree says: it needs at least that build, a full one where a full build failed, and no recorded green run is taken for it, since its output may be partly replaced.
3. Builds a stale build first, with the smallest build that catches up: `build --ui` when it is enough, a full build otherwise. In a pool every lease brings the engine to the checkout's source, so a workspace another checkout used in between is stale for this one; building first is what makes a second run from the same checkout work. `--no-build` refuses a stale build instead, with `FAIL reason=preflight note=build-stale`, naming the build that catches up.
4. Installs a planned test file or updated test manifest the object directory does not know yet. The test backend lists every test file and support file it installs under `_tests`, and test files never make a build stale: when a planned test file is missing from `_test_files`, or a manifest listing a planned test is newer than `backend.TestManifestBackend` or lists an existing concrete `support-files` file missing from `_test_files`, `test` generates the test backend again (`mach build-backend --backend TestManifest`) and the harness then installs the files. A backend that cannot be generated refuses the run with `note=test-install-failed`.

`run` and `package` compare the engine with the build the same way; they refuse a stale build unless `--build` is passed.

## The verdict

Without `--json`, every run ends stdout with one line, written on every way out, including Ctrl+C ([machine-output.md](machine-output.md#the-verdict-line)):

```
FIREFORGE-VERDICT: PASS checks=12 unexpected=0 log=/Users/me/.fireforge/workspaces/w1/test-runs/<id>/output.log
FIREFORGE-VERDICT: FAIL reason=crash started=2/8 first-unstarted=browser/base/content/test/sidebar/browser_keys.js log=...
```

A test result is not the harness's exit code or its summary line. The verdict keys on what the harness itself writes: start and end markers for each file, the suite summary, crash markers, and the structured log each invocation writes. So:

- A crash, a hang, or a browser that quit mid-suite is a failure, even when mach exits 0 or the summary reads `Failed: 0`.
- A browser that stops answering is ended at once. When the harness reports that the application timed out (`application timed out after <n> seconds with no output`, the line the harness writes itself), FireForge kills the mach process group of that invocation (the harness and every process of its tree this run owns) without waiting for the harness's own kills, which can take half a minute for each process it cannot end. The file the harness names, else the one that was running, is reported as `TIMEOUT` with the message `application timed out after <n> seconds with no output` (`timedOut: true` in the results document), and the run is a `crash` as before: what the harness had not yet written is lost. A negative control whose mutated run ends this way is not caught, and its `wrong-red` names the file as timed out; a label allows it only when it is that message. A platform without process groups (Windows) waits for the harness as before.
- A structured log counts as complete only when a suite started in it, every suite end closed a suite that was open, and no line before the last is anything but a record. A last line cut off mid-write is not held against it.
- A structured log whose last suite never ended is a crash, whatever went red or green before it: a clean exit, a green summary, or teardown noise FireForge otherwise ignores does not make it a pass, and the expected reds of a control whose harness never finished do not make it caught.
- When the structured log is complete, reports every test passed and the harness exited 0, text a test printed to the console cannot make the run red, whatever it looks like. Only lines the harness wrote, a crash and a harness failure still do.
- Every planned file must start and finish. A file that never started or never finished is a failure.
- A skipped file ran none of its tests, so it is not a pass. A file is skipped when the harness skips it because a condition of its manifest entry holds for the run (`skip-if = ["headless"]` in a run without `--headed`, say), and when the browser harness skipped test tasks of it (`add_task(...).skip(<condition>)`) and no test task ran; setup tasks do not count, and a file with a task that ran is judged by that. A skipped file is counted as skipped (`skipped=<n>` on the verdict line, `skipped` in the summary of the results document, a line naming the files) and never as passed, and a run with one is not recorded green. A run with files that passed beside it stays a pass; a run whose planned files were all skipped is `no-tests` (exit 5). Skipped tasks are named per file in the results document and counted as `skipped-tasks=<n>`.
- A test that cannot judge under the run's conditions (it needs a window and the run is headless, say) skips its tasks with `.skip(<condition>)` rather than returning early; FireForge then reports it as skipped. A manifest condition does not do that for a browser test under the default dispatch: the mochitest harness runs a file it is handed alone whatever its manifest says, so it skips a mochitest file only in an invocation of several (`--no-shard`), not under the default dispatch or `--standalone`. xpcshell skips a file in any invocation; the tasks an xpcshell file skips are not counted.
- An engine that changed while the harness ran makes the result `inconclusive` (exit 14): run again.
- A harness failure FireForge recognizes before any test ran (mach's resource monitor failing at startup, for instance) is retried up to twice, because it says nothing about the tests. Nothing else is retried: a crash after a test started is not run again, and its report says so. `test.harnessFailurePatterns` adds output lines that mean the browser failed before any test ran.
- A browser that could not start for the harness is not a test result. Before any test started, `Could not bind to port`, `Marionette server failed to start` and `Could not install Add-on: ERROR_FILE_ACCESS` say that another process held the browser's control port, or that the harness reached a browser that was not its own. Whether a test started is read from the output and from the structured log alike: an invocation whose structured log holds a started or ended test is judged by that, and is never tried again as a browser that could not start. The invocation is retried up to twice, each time on another Marionette port, and when it still cannot start the run is `inconclusive` (exit 14) with `note=harness-startup` and the `port=` in question, never `no-tests`, `crash` or a red. A negative control whose run ends that way is `inconclusive`, and a gate entry is `blocked`. When another invocation of the same run failed its tests, the run keeps that red.

[machine-output.md](machine-output.md#test) lists every `reason` and key of the verdict line and the shape of the results document. [exit-codes.md](exit-codes.md#test) lists the exit codes.

### Logs and results

Each run writes its complete output to `test-runs/<id>/output.log` in the workspace's state directory (`~/.fireforge/workspaces/<name>/` in source mode, `.fireforge/` in patch mode); the verdict line names it as `log=`. A run split over browsers also writes each chunk's output alone to `chunk-<k>.log` beside it. A workspace keeps every run of the last 24 hours and, beyond that, its 10 latest runs: a run's directory is removed only when it is both older than `keepRunsHours` and not among the newest `keepTestRuns` (`~/.fireforge/host.json`, [configuration.md](configuration.md#host-configuration)), so a pool shared by several sessions does not lose a log within the day. The cost is the logs of every run of a day: a log is the whole output of the harness, usually some megabytes, so a pool that runs a few hundred files a day holds a few hundred megabytes of them per workspace; `"keepRunsHours": 0` goes back to the count alone. To keep one for good:

```sh
npx fireforge test browser/base/content/test/sidebar/ --keep-log sidebar.log --results sidebar.json
```

- `--keep-log <path>` also writes the complete output there.
- `--results <path>` writes the per-file results document (the same document `--json` prints): the planned tests, each invocation with its exit code, attempts and verdict, one record per file with its failures and, for a browser test, how long each of its tasks ran (`tasks`), and a summary. A red run lists, for each file, its failing assertions with their messages (the first 10, each clipped to 400 characters) in this document and in the lines `test` prints; the complete output has the rest.

## The host around a run

While a command holds the workspace, no other FireForge run uses its engine. `test` uses that to keep the host clean without touching anything else:

- **Before**: harness processes an earlier, killed run of this workspace left behind (their parent died, or they carry this engine's marker) are terminated by exact process identity. The verdict reports `orphans-reaped=<n>`.
- **Ports**: a browser harness binds a Marionette port and the mochitest server ports, and ports belong to the whole host, not to a workspace ([Ports](#ports)). A leftover of this workspace holding one is terminated. A leftover is a process that carries the engine's marker, or a harness process naming this workspace whose parent has died; one that cannot be terminated refuses the run with `port-busy`. A process of anyone else is never signalled.
- **After**: helpers this run started that escaped its process group (xpcshell's HTTP/2 server, for instance) are found by the run marker in their environment and terminated.

Apart from `test.mochitestPorts`, nothing about this is configurable; it is what a correct run needs.

### Ports

A harness checks that a port is free and binds it seconds later, when its browser or server is up. Two runs in two workspaces that look in the same moment both find the port free; one browser then fails to bind it, and its harness may drive the other run's browser. So FireForge keeps the runs of a host apart with host locks under `~/.fireforge/locks`, whatever project or checkout they belong to:

- **Marionette.** Every run with mochitest files leases a Marionette port of its own for the whole run, the first free one from 28300 to 28699, and passes it to every browser it starts. No other FireForge run uses that port while the run lasts, also between two browsers of the run, when nothing is bound to it. The range lies below the ports an operating system hands out by itself, so a harness that picks a free port on its own never lands in it. A reftest list runs through `mach test`, which takes no port: such a run holds the lock of Marionette's default port, 2828, and waits for a process outside FireForge that holds it.
- **Server ports** (8888, 4443, 9988). With `test.mochitestPorts: "auto"`, the default, and an engine whose mochitest harness moves away from a busy server port by itself, each direct mochitest run leases three dedicated server ports (HTTP, ssltunnel, WebSocket) from 28700 to 29899 for its whole length so concurrent runs and multi-manifest server restarts never collide on 8888 / 4443 / 9988 (renewing the lease on a pre-test server-startup retry). Such a run still holds the locks of the three usual ports shared so it never overlaps a fixed-port run. Tests reach the servers through the proxy the harness configures, so `mochi.test:8888` and `example.com` keep working on other ports; a test that names a server port on `127.0.0.1` or `localhost` itself does not. A server that fails to start, or an `ssltunnel` connection refusal (`could not open connection to the real server`) occurring inside a failing test's window before a harness-level timeout with no other failure, ends with `reason=server-startup` and exit 14 (`inconclusive`).
- **Fixed server ports.** With `"fixed"`, or with a harness that cannot move, a run holds the lock of each server port alone for its whole length: it waits for every browser run on the host that holds them, moving or not, and those wait for it. Runs that keep arriving cannot starve it: once it waits, no new run takes the locks before it. The run waits for the locks, and for a process outside FireForge holding one of the ports, up to `--wait-lock`, then ends with `lock-timeout` (exit 15) for a FireForge holder or `port-busy` (exit 1) for another process, naming the holder. It looks for such a process again in its start turn, immediately before each harness starts; while it waits for one it gives the turn back, so other runs keep starting.
- **One start at a time.** Each browser harness start takes a turn on the host: from just before mach starts until the first test starts, the invocation ends, or two minutes pass. Inside that turn the harness checks and binds its ports alone. The two minutes are a cap, not a judgement: a browser that needs longer to come up gives the turn to the next start, and from then on only its own Marionette port and, for a fixed run, its port locks keep it apart from the others. A start waits for its turn for as long as `--wait-lock` allows, and at least ten minutes. One that gets no turn in that time starts no harness, and the run ends with `lock-timeout` (exit 15).

A process that is not a FireForge run can still take a port between the check and the bind. That shows as a browser that could not start, which is retried and then reads `inconclusive` ([The verdict](#the-verdict)).

`test` also holds the host awake while it works, from before it leases its workspace, as the gate does ([gate.md](gate.md#a-host-that-sleeps-or-loses-its-network)); `"keepAwake": false` in `~/.fireforge/host.json` turns that off. Only the gate watches the host and runs a red entry again: `test` reports a run as it saw it.

## Negative controls

A green test proves something only if it would go red when the behaviour breaks. A negative control checks that: apply a reviewed mutation, require the tests to fail at the expected assertions, and put everything back.

```sh
npx fireforge test browser/base/content/test/sidebar/browser_focus.js \
  --control controls/sidebar-focus.diff \
  --expect "focus moves to the first item"
```

1. The control is judged as far as it can be without a workspace, so one that cannot run is refused before the wait for one ([Before the wait](#before-the-wait)).
2. The tests run unmutated and must be green. This is skipped when the workspace recorded a green run of exactly these tests on exactly this engine state and build; a run is recorded green only when every invocation passed at its first launch and no file was skipped, and never for a run with `--profile-file`. A red baseline fails the control as `baseline-red`, and the mutation is not applied. `baseline=` on the verdict line says which it was: `run` or `recorded`. A control that a full gate runs can also take the green of a lane of that gate, only when the lane ran exactly the control's test files in one invocation, in the same workspace on the same engine tree and build, with the same display mode ([gate.md](gate.md#the-baseline-of-a-control)); `test --control` never does.
3. The diff is applied to the engine inside a transaction, and what the mutation needs is built ([The diff](#the-diff)).
4. The tests run again. They must go red at every `--expect` label ([Expected labels](#expected-labels)). Reds at other assertions are reported and change nothing. Repeat `--expect` for each label. Over one browser test file the run ends as soon as every label has gone red ([The end of the run](#the-end-of-the-run)).
5. Every byte is restored, whatever happened: an error or Ctrl+C puts the engine back at once, and after a crash or a kill the next command that takes the workspace does, before it looks at the engine. When the mutation needed a build, the restored engine is built again so the workspace does not keep a mutated binary (`control-restore-build=done|failed`).

`--overlay on` first lays the mutation over a copy-on-write clone of the built application instead of applying it to the engine, where everything the build installs of the mutated files is a link into the engine source: steps 3 and 5 then touch neither the engine nor the build, and the tests of step 4 start the clone. Only `caught` is taken from a clone; a control that reads anything else there, and a mutation that cannot travel that way (a compiled or preprocessed file, a test file, a build that left no macOS application bundle, a file system without copy-on-write clones), runs in the engine as above, and that run is the one judged. The verdict line then ends with `via=overlay` or `via=engine`, and for `via=engine` the output says why. Without the flag the choice is `gate.controlOverlay` of `fireforge.json` (default `off`); `--overlay off` keeps one command in the engine. What decides whether a mutation travels over a clone, and what a control run that way gives up, is in [gate.md](gate.md#controls-over-a-clone-of-the-application). `--expect-green` always runs in the engine.

A control puts the engine back by writing to the workspace's volume. While that volume has less free space than `minFreeGb` of `~/.fireforge/host.json` ([configuration.md](configuration.md#host-configuration)), the mutation is not applied and the control ends `inconclusive`.

### Once, or kept

Most controls are run once. When you write a guard, run its control with `fireforge test --control`, see it `caught`, and say in the commit message or the review which mutation was caught at which label. The test then has shown that it can fail, and nothing has to be kept.

A control declared in the project (`gate.controls`, or a file in `gate.controlsDir`) is kept: gates run it again whenever something it depends on changes, and every one of them after a change of the pinned Firefox. Declare one only for a guard whose silent loss would be serious and which a later change could make blind:

- a security or privacy boundary;
- the loss or corruption of people's data;
- a regression that already happened once and came back or reached people.

A project needs some dozens of these, not one for every test. Remove a declared control together with its diff when none of the reasons holds any more.

### The diff

A control diff is a unified diff in any form tools write it:

- with git's `a/` and `b/` prefixes, with them swapped as `git diff -R` writes them, with none (`--no-prefix`), or as `git diff --relative` writes it;
- with or without a `diff --git` line: `---` and `+++` lines followed by hunks are enough, and a timestamp after the path is ignored;
- with several sections for one file, which apply one after another.

A path in it names an engine file: engine-relative (`browser/base/content/browser.js`), under `engine/`, absolute inside an engine, or as the checkout holds it, so the output of `git diff` works as it is (`src/<path>` in source mode, and a component's `components/custom/<tag>/<file>` or `components/overrides/<name>/<file>` in either mode). A control edits text in place: a rename, a copy and a binary change are refused. A diff that names no file is refused with the paths that were read from it.

A path under a component's directory names the component's source, and its hunks are read against the source as the checkout holds it, not against the engine's copy. The engine then gets what a deployment of the changed source would write ([furnace.md](furnace.md#shared-css-fragments)): a stylesheet of a custom component with its fragments inlined, a module or an override's file as it is, a Fluent file in the Fluent directory. A hunk may therefore add, drop or change an `@fireforge-include` line, and its context lines are the source's. A diff of a component file that was written against the engine's copy, with a fragment's text inlined, is accepted too: the hunks are tried on the source first and on the deployed form when they do not fit the source, and a diff that fits neither is refused with both reasons.

A path under `components/shared/` names a shared fragment. Its hunks are read against the fragment, and every stylesheet that includes the fragment is changed in the engine, each with the changed text inlined. A control may mutate several shared fragments included by the same stylesheet together — all mutated fragments compose into each including stylesheet once. A fragment no component stylesheet includes changes no engine file and is refused, as is a component file deployment does not copy, a change that removes a component source, and a diff that reaches one engine file through a component stylesheet (or engine path) together with a shared fragment that includes into it. This holds in both modes, since both keep components in the project.

A section whose two sides carry the same one-letter prefix (`--- a/file.js` and `+++ a/file.js`) reads two ways: `git diff -R --relative` writes it for `file.js`, and a tool that writes no prefixes writes it for a file in a directory `a`. It names whichever of the two files the engine holds. When the engine holds both or neither, the control is refused with both readings: write the section with `a/` and `b/`, or with no prefix.

A mutation that leaves a JavaScript file (`.js`, `.mjs`, `.sys.mjs`, `.jsm`) unparseable is refused, naming the file, the line and the parser's message: a browser that cannot load a script starts no test, and the run would end only at the harness's timeout. A file whose unmutated text FireForge's parser does not read is not judged.

### Writing the diff of a negative control

Generate a minimal unified diff targeting the engine-relative path (or component source path under `components/`) — for example with `git diff` or `diff -u` against a temporary neutered copy (see `skills/fireforge-negative-controls/SKILL.md`), then verify it applies cleanly without waiting for a workspace via `fireforge test --control <diff> --check-only`.

### Before the wait

Before `test --control` waits for a workspace, it checks what needs none: the diff reads, each path in it names a file the checkout's engine holds (the owned file, else the pinned Firefox's), each hunk fits that file and leaves a JavaScript file parseable, and each test named as a file exists. A failure is a refusal (`negative-control` or `test-path-missing`, exit 1) and nothing waited. A path under `components/` is judged here in full, from the checkout's component sources: the hunks fit the source or its deployed form, and the change reaches an engine file. A diff that names such a file by its engine path, or a `jar.mn` or `customElements.js` a deployment edits, is judged once the workspace holds the file, as are test directories, manifests' contents and globs. In patch mode the checkout's engine is `engine/` itself: while another command holds it for writing, or a change a killed command left applied waits to be undone, its files are not read, and only the diff and its paths are judged before the wait.

### Expected labels

A label names a red in either of two ways: by the assertion's message, or by the name of the test function (the `add_task` function) the assertion failed in. Both work for browser tests and for xpcshell tests. `--expect` / `assertions` matching is exact (never substring or glob): a message matches whole, or up to the ` - <details>` a harness or `Assert` appends (`"the stream settled"` matches `the stream settled - false == true`), or up to the end of its first line when the details follow on the next ones, so dynamic prefixes such as loop indices must match verbatim. The red of an uncaught exception, such as a timed-out `waitForCondition` (`Uncaught exception in test - <its message> - timed out after 50 tries`), is also named by the exception's own message, matched the same way; for a browser test that throws `new Error("...")`, the harness logs `Uncaught exception in test - Error: ...` and the label keeps the `Error: ` prefix. An error an xpcshell task throws (a `waitUntil` that timed out, say) is a red of that task: the test function names it, and so does the exception's message without its error name and its ` at <file>:<line>` (`"waitUntil timed out: the row is gone"`). When a control lands `wrong-red`, `control-red-msg=` on the verdict line gives a compact preview (whitespace-normalized and truncated to 160 characters); copy the full exact failing label from the per-file refusal summary or the control record.

The control is caught when every `--expect` label names at least one red. Reds no label names are listed (`Also red with the mutation: …`, `unexpected` in the control's record) and are not held against it: a mutation that also breaks a neighbouring assertion was still caught. A label that is a test function's name therefore covers every assertion that failed in that function, and a label that is a message covers that assertion alone.

`--allow <label>` (repeat for several; `"allowed"` in a declared control) names a red the mutation is known to produce as well. It is left out of the reds listed as unexpected, and it does not have to go red: the control is judged by its `--expect` labels alone, each of which must go red, in every repetition under `--repeat`. It also accounts for a file the mutation leaves to its timeout (below). It fits an assertion the same mutation breaks that the run cannot be relied on to reach or that is not the point of the control, such as a later test function of an xpcshell file, a browser test that fails downstream of the expected one, or a tripwire assertion whose trailing message varies across runs. An `--allow` / `allowed` label ending with `*` (after a non-whitespace prefix, e.g. `"no unprefixed token:*"`) matches any red whose test function, assertion message, or uncaught-exception message starts with that prefix; `--expect` / `assertions` never treats `*` as a wildcard. A label cannot appear verbatim in both expected and allowed, and `--allow` needs `--control`.

### The end of the run

A control is caught by its expected reds and by no later one. The mutated run of a control over one browser test file (a `.js` file the mochitest harness runs) therefore ends as soon as every expected label has gone red, over a clone of the application or in the engine: FireForge ends the harness and its browser there, and spends no time on the rest of the file, on the waits the mutation leaves to their timeout, or on the shutdown of the browser. A crash or a hang after those reds is not judged, and reds after them are not listed. The output says so, and the results document and the control's record carry `stopped: true`.

Every other run goes to its end: the unmutated one, a control over xpcshell or native tests or over several files, one under `--expect-crash`, and one with a label that never goes red.

In a run that goes to its end, failing assertions must be the only way it failed. A file that crashed, timed out, never started or never finished, a subtest that timed out or crashed, a file that ended red with no failing assertion, and an invocation that ended as anything but failed tests are not explained by a label, so a run that has one is `wrong-red`, naming the file and how it ended, even when every expected assertion failed as well. One of them can be named: a file that ended `TIMEOUT` is accounted for when an `--allow` label is what the harness said of that end, as `--allow "Test timed out"` is for an xpcshell file that a task left hanging after the expected red.

When a mutation is expected to crash the test process instead of failing named assertions (such as a `MOZ_CRASH` or signal death), pass `--expect-crash` in place of `--expect` (mutually exclusive with `--expect`, `--allow`, `--expect-green`, and `--gtest`). The control is `caught` only when the mutated run actually crashes (crash verdict, signal/minidump/crash marker, or `CRASH` file status) and not on timeouts, unstarted files, or plain JS exceptions, which remain `wrong-red`.

An xpcshell file ends at its first failing assertion. A label for a later assertion or test function of the same file cannot go red in the same run: expect the first one, and give the later one a control of its own when it matters. Several xpcshell files in one control are judged file by file.

The verdict reports how the control came out:

| `control=`     | Meaning                                                                                                                                                                                                                                                                                                                                                                                                           | Exit | `code`                 |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---: | ---------------------- |
| `caught`       | Red at every expected assertion                                                                                                                                                                                                                                                                                                                                                                                   |    0 |                        |
| `missed`       | The tests stayed green with the mutation                                                                                                                                                                                                                                                                                                                                                                          |    5 | `control-missed`       |
| `wrong-red`    | Red with the mutation, but not as expected: an expected label stayed green, or a run judged to its end failed some other way than by failing assertions (a crash, a timeout, a file that never ran), alone or beside the expected reds. The message names the expected labels and, per file, the test functions and assertion messages that went red; `control-red=` on the verdict line lists the test functions |    5 | `control-wrong-red`    |
| `baseline-red` | The tests were red without the mutation                                                                                                                                                                                                                                                                                                                                                                           |    5 | `control-baseline-red` |
| `inconclusive` | One of the two runs could not judge the tests (the engine changed under it, or the browser could not start for the harness), or the mutation was not applied because the workspace's volume is below the free-space floor: run again                                                                                                                                                                              |   14 | `control-inconclusive` |

A `wrong-red` control is a failed control, not a result to retry: correct `--expect`, or narrow the mutation or the tests until the expected assertions fail without a crash or a timeout. [gate.md](gate.md) declares controls under `gate.controls` so every gate run repeats them.

A control needs only that its diff applies to the engine the workspace holds. It is judged the same whatever the project otherwise changes, and whether or not the file it mutates is one the project changed.

Each run is also written to the checkout's control record, `.fireforge/gate/controls.json`: the diff by path and content hash, the tests, the `--expect` and `--allow` labels (or `--expect-crash`), the commit and tree it ran against when the working tree was clean, the engine state, the outcome, and what went red including unexpected reds (each with its file, test function and assertion message). `fireforge gate status` lists the declared controls that are owed a run ([gate.md](gate.md#controls-owed)); a `test --control` run counts for every declared control whose diff, test, assertions (or `expectCrash`) and allowed labels it repeats when it ran them as the gate does (no `--env`, `--mach-arg`, `--repeat`, `--shuffle`, `--coverage`, `--throttle` or `--profile-file`, the default dispatch or single-file `one-browser`, no split over browsers, and the declared window), and when it caught the mutation on a tree that was clean and committed before the run and after it, its proof is shared with every worktree of the repository. To run every declared control at once, in one workspace with a verdict each, use `fireforge gate --lane 'control:*'`.

### Green under a diff

A race fix is proven in two halves with one timing injection: the tests go red under it without the fix, and stay green under it with the fix. The first half is a control. The second is `--expect-green`:

```sh
npx fireforge test browser/base/content/test/sidebar/browser_focus.js \
  --control controls/sidebar-delay.diff --expect-green
```

The diff is judged before the wait, applied, built and put back exactly as a control's is. The tests run under it and are not run without it: the claim is about the mutated engine alone. A run with nothing red is `PASS … control=held` (exit 0). A red is `FAIL reason=control-not-held … control=not-held` (exit 5), with the first red in the message and as `control-red=`, and a run that could not judge the tests is `inconclusive` (exit 14). `--expect-green` takes neither `--expect` nor `--allow`. The run is not written to the control record and counts for no declared control. Its artifacts are kept as any run's, so a capture test run under a mutation leaves pictures that `fireforge scenes diff` compares with those of an unmutated run.

## Native tests

```sh
npx fireforge test --gtest 'Layers.*'
npx fireforge test --gtest 'Layers.*-Layers.Slow*'
npx fireforge test --gtest Layers.Clip --gtest 'Gfx.Round*'
```

`--gtest <filter>` runs the engine's googletest cases, Gecko's native unit tests (`mach gtest`), instead of test files. A run takes either paths or `--gtest`. A filter is test names of the form `Suite.Name` with `*` and `?`, several joined by `:`, optionally followed by `-` and the names to leave out. Repeating `--gtest` joins the filters with `:`; a filter with a `-` part stands alone. A filter googletest would not read as given is refused before the wait for a workspace.

A run has three steps, in the leased workspace:

1. The workspace's build must match the engine, as for any test ([Build freshness](#build-freshness)).
2. The gtest variant of the engine's library is built. It holds the native test code and is linked only for this: `mach build recurse_gtest`, a compile of its own that holds a host build slot ([workspaces.md](workspaces.md#host-locks)). Make decides what is out of date, so a variant that is current costs only that check, and the first run after a full build links it. The variant sits beside the library the browser loads and is no part of what `build` records, so it never makes a build stale for `test`, `run` or `package`. A build configured with `--disable-tests` has no gtest variant, and the run ends with `build-failed` (exit 5).
3. The selected tests run in one process (`mach gtest --combine-suites`), holding no build slot and no display. The process writes one record per test to a structured log of its own.

The verdict is per test, read from those records and never from the exit code alone:

- A failed test is `test-failures`. The lines above the verdict name each failed check with its message and its `file:line`. A test with a failed check on record is failed whatever its end record says. The records are read from the structured log and from the process's output; the fuller of the two decides what ran and what ended, and a failure either of them holds makes the run red.
- Every test that started must have ended. A process that died inside a test is a `crash` with `note=died-in-test` and `unfinished=<Suite.Name>`; no later test ran, because all tests share the process.
- The test program must end after its last test and exit 0. One that stopped between tests is a `crash` (`note=never-ended`), as is one that ended every test green and exited non-zero (`note=exit-after-tests`), and one that exited before googletest started a test (`note=never-started`).
- A filter that selects no test, or only disabled ones, is `no-tests`, never a pass.
- A test that skipped itself counts as run; the verdict line counts them as `skipped=<n>`.
- One process may run for 20 minutes. `--mach-arg --timeout=<seconds>` sets another deadline; past it the process is ended and the run is a `crash` with `note=timeout`, naming the test that was running.
- An engine that changed while the tests ran makes the result `inconclusive` (exit 14).

```
FIREFORGE-VERDICT: PASS tests=42 unexpected=0 log=<path>
FIREFORGE-VERDICT: FAIL reason=crash note=died-in-test tests=7 unexpected=0 unfinished=Layers.Radius log=<path>
```

`--repeat <n>` runs the filter that many times, each in a process of its own, and every repetition must pass. `--control <diff>` with `--expect <label>` (and optional `--allow` / `--expect-green`) runs a journaled negative control against the selected googletest cases: the diff is applied, the gtest library is rebuilt, the filter runs, and the engine is restored. Plain `--gtest --control` runs (single repeat, default timeout, no `--env`) are recorded in `.fireforge/gate/controls.json` and, when caught on a clean committed tree, shared for every matching declared `gtest` control just like browser controls. `--env`, `--results`, `--keep-log`, `--json`, `--workspace` and `--wait-lock` work as for test files; the run's directory holds `output.log` and the structured log of each process, `run<n>.gtest.jsonl`. `--mach-arg` takes only `--timeout=<seconds>`. The options that shape a browser harness (`--headed`, `--shard`, `--standalone`, `--browsers`, `--shuffle`, `--coverage`, `--throttle`, `--profile-file`) are refused with `--gtest`, and `--env` refuses the names the run sets itself (`GTEST_FILTER`, `GTEST_TOTAL_SHARDS`, `GTEST_SHARD_INDEX`, `MOZ_GTEST_LOG_PATH`).
