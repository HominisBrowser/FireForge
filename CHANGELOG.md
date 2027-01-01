# Changelog

## 0.77.0

Landings, checks and test runs take less time, and no check proves less than before. Passes, control proofs, stored scenes and recorded times of 0.75.0 and 0.76.0 still count.

**When upgrading**: give every directory of a `one-browser` lane with `browsers` above 1 what the lane's validator asks for when its command names `{artifacts}`. The validator now judges each directory by itself, where it used to judge several that shared a browser. A directory without a memory guard, which another one in its chunk covered, turns such a lane red.

### Gate and tests

- **No browser stands idle while a test waits**: The chunks of all lanes wait in one line, and a browser that is free takes the one that took longest lately. A lane used to be cut into as many fixed chunks as it had browsers, and to hold them all until its validator and the comparison of its scenes had ended; a lane that did not fit beside another waited for it. A chunk is now a directory in `one-browser` mode and a file in the others, so `chunk-<k>` and its log hold less than before, and there are more of them. `fireforge test --browsers` shares its browsers out the same way. A chunk whose files were all skipped does not make a run red, though the mochitest harness exits 1 for it, and its validator does not run. An entry that runs alone starts when its workspace is idle; a workspace is no longer emptied for it ([gate.md](docs/gate.md#several-browsers-in-a-workspace)).
- **`test --affected` follows the functions of a head file**: A change inside a top-level function of a head selects only the tests that reach the function by its name, also through other functions of the heads they load, and `--list` names it (`loads <file> <name>()`). It used to select every test that loads the head. Whatever cannot be told for certain still does ([testing.md](docs/testing.md#tests-a-change-affects)).
- **`test --red <run>` runs only the files that were red in a recorded run**, on the source as it is now. It takes a run directory, a gate lane's directory or a results document. A file that did not end counts as red. Its pass covers only these files, and the verdict line says `only-red=<n>`. A red run prints the command. A run keeps `results.json` in its directory, which also records `headed` and `dispatchMode`. Lane results that 0.76.0 left do not record them, so their files run headless and one browser each unless you ask otherwise ([testing.md](docs/testing.md#running-the-red-files-again)).

### Checks

- **A check step can stand on its last green run**: A step of `check.extraSteps` with `paths` is left out while the files it reads, its command, the lock file, FireForge and Node are what they were when it was last green on this host; with `engine: true` the engine counts too. The report says `stood` and when that run was. `check --fresh` and `gate --fresh` run every step. Name every file the step reads: a missing one lets it stand wrongly ([quality.md](docs/quality.md#paths)).
- **`lint` costs about half the processor time**: It reads each script and stylesheet once for all rules, takes the diffs of changed upstream files alone, and looks up the heads of a test once per directory. The findings are the same. Between files it lets the process do other work, where a gate could not look at its browsers for up to 10 seconds.
- **`lint` finds the type errors in test files that `typecheck` finds**: With `checkJsTestFiles` it also asks the `typecheck.projects` about your test files and reports their errors as `checkjs-type-error`. Until then a possible `null` from `window.getComputedStyle()` passed `lint` and failed `typecheck`. `lint` by itself takes a few seconds longer for this; a `check` that runs both steps does not.

## 0.76.0

Negative controls repeat fewer tests, changed scenes are taken again without their whole lane, and a test that waited never runs on source you edited meanwhile. No setting changes, and passes and control proofs of 0.75.0 still count.

This version also holds the result of an audit of the whole code base: about 180 defects are fixed, and duplicated, dead and needless code is gone.

**When upgrading**: some checks find more, or count differently, than before.

- `furnace validate`: `hardcoded-text` also reads text that starts on a new line. `no-keyboard-handler` no longer fires on native controls such as `<moz-button>`; remove `validationExceptions` that this leaves without a finding, since each is a warning.
- `token coverage`: names in `runtimeVariables` and `tokenAllowlist` no longer count as uses of project tokens, so the percentage can drop.
- `lint`: `forward-registration`, `unregistered-system-module`, `relative-import` and `test-needs-assertion` find cases they missed, and a waiver ceiling that another waiver replaces is reported as removable.
- The command line refuses what it used to ignore: `--version` beside a command, `run --console-allow` and `--console-allow-file` without `--smoke-exit`, and `test --check-only --repeat 1`.

### Gate

- **Controls take the results of the landing gate**: A control needs its test green without the mutation first. A deep run or a feedback run of a clean commit now takes that from a lane of the commit's last full gate in the same checkout, where it used to run the test again. The lane must have run in the same workspace, on the same build and engine tree, and must not have been red since. `--fresh` takes nothing. Records that 0.75.0 left are not used, so this starts with the first landing gate of this version ([gate.md](docs/gate.md#the-baseline-of-a-control)).
- **A lane of an earlier run counts only in the same kind of login session**: On macOS a lane that passed on the desktop gives no baseline over SSH. A test that needs the login keychain is red there without any mutation, and its control could read as caught. This also holds for the lanes a resumed gate reuses, and for the green runs a workspace remembers.
- **Controls over clones take only the workspaces they can use**: With `gate.controlOverlay` on, a gate takes no more workspaces for them than it needs to fill the browser slots of the host. A further one only repeated unmutated runs.
- **`scenes.recheckChanged` runs only the test files that wrote the changed scenes**: It used to run the whole lane again, and the second set of pictures alone counted. Now a scene that matches the baseline the second time is cleared and named in the lane's line (`scenes-unsteady=`), and any other keeps the picture the lane's validator judged ([gate.md](docs/gate.md#the-comparison)).
- **The gtest variant is compiled with the build**, so its compile no longer takes processors from lanes whose tests have time limits. One that does not compile makes the native tests red, as before.
- **`gate status --until-end`** waits for the end of a gate that is already red, where `--wait` returns at the first red entry.
- **Fewer ways to a wrong pass**: A landing gate that takes over a recorded deep pass leaves `refs/fireforge/deep` alone when a deep run or a control was red since. A control that an acceptance names as evidence runs when the state of the controls cannot be read. A damaged `refs/fireforge/flakes` excuses no more reds. A gate notices missing, extra and wrong-mode owned files also where git attributes can change contents. A smoke start whose browser is ended early by a signal is red.
- **What a commit owes is judged by the right files**: A lane that declares a directory counts that directory, where it used to count the one above it. Tests with paths of the same ending no longer hide each other's lanes. In a project below the top of its repository, a changed file outside the project is no longer taken for one inside. A `package.json` that does not name FireForge, or `gate.controls` added to a `fireforge.json` without a `gate` section, no longer makes every lane owed.
- **Control proofs follow their inputs more closely**: They now depend on a manifest that a `moz.build` lists outside its directory, on files loaded by an assembled address, and on every value of a manifest list. They no longer depend on `stock` and `tokenSiblingSheets` of `furnace.json`, or on how the path of the test is spelled. A proof made on another commit with the same tree no longer displaces a shared one.
- **Records survive errors**: A failed git call no longer erases the red deep runs in `refs/fireforge/deep-state`. `gate export-proofs` fails on an acceptance it cannot read, where it used to leave it out. `gate --detach` and `gate status --wait` fail when the records of running gates cannot be read; `gate status` and `gate stop` warn and go on with those they can read (`gate-lock-unreadable`).
- **Controls**: An interrupted control ends as interrupted. One that ran over a clone never takes a clone of an earlier build. A test server that failed to start after a red file makes a control inconclusive, not `wrong-red`.
- **Better reports**: Counts of changed scenes in a lane's line no longer contradict each other. `gate.budgetMinutes` lists only entries that ran. `--against <directory>` is printed whole. A damaged scene store is reported.
- **Gates beside each other**: A gate that only waits for the deep turn no longer holds back tests and deep runs. Workspaces still being prepared are given up before the smoke starts. Checks that run side by side no longer delete each other's logs.

### Workspaces and tests

- **A test that waited runs only on the source it was asked about**: When the checkout was edited while `fireforge test` waited for a gate or a workspace, it ends as `checkout-moved` (exit 14) and names the files. It used to test the edited source. Edits that no workspace takes, such as in documents, do not matter ([testing.md](docs/testing.md#the-checkout-while-a-run-waits)).
- **A native control can expect a crash**: When the mutation makes the process die in a test that `--expect` names, the control is `caught`. It used to be `wrong-red`. A death in another test, at the time limit or by a signal from outside still is.
- **A workspace remembers more than one green run**: It keeps the greens of up to 200 selections of tests for the engine and build it holds, so controls that take turns in a workspace no longer repeat each other's unmutated runs. A red run ends the greens of its tests. The run of a mutation changes none, and neither do the runs with which a gate excuses a flaky file. A gate with `--fresh` or with `gate.controlBaseline` set to `run` takes none of them.
- **Tests for another system are left out**: A run that gives each mochitest file its own browser now honours `skip-if` and `run-if`, such as `run-if = ["os == 'mac'"]` on Linux. It used to look only for `headless`. The files count in `skipped=` and are listed as `elsewhere` in the results document. A file you name alone still runs ([testing.md](docs/testing.md#files-left-out)).
- **`workspace add --from` waits for a workspace in use**, up to `--wait-lock`, and holds up no other command meanwhile. It used to refuse at once.
- **macOS keeps no records of deleted applications**: FireForge drops the record of each clone it deletes for a control, of each test copy, and of the build of a workspace it removes. It registers the helper applications of a build, a clone and a test copy, so page processes start without the delay of an unregistered one.
- **Helper applications in a test copy are folders**: `dist/bin/<name>.app` used to be a link there, which macOS refuses to register.
- **`worktree clear` keeps what it cannot judge**: A worktree stays when its records, the pool or the locks of running commands cannot be read. The command also copes with a branch without a commit, with a branch name that another extends by a dot, and with a ref lock of another git process.
- **Test files left out in every mode**: `standalone` runs, files that match `test.runAlone`, and a file that is alone in its directory when several browsers share the work are left out when their manifest rules them out ([testing.md](docs/testing.md#files-left-out)). Conditions over several lines of an `.ini` manifest and comments in it are read correctly.
- **Test runs**: Tests listed only through a `moz.build` can run again as flakes. xpcshell tests get their `--app-path` from every kind of manifest. A Python environment whose interpreter is gone falls back to mach. A red run with `--profile-file` keeps the recorded greens. `shards=`, `started=` and `results=` of the verdict line are right after a browser that ended early and in runs that start no test. Bad `--env`, `--mach-arg` and `--browsers` values are refused before a workspace is taken.
- **Workspaces**: `workspace renew` checks that the host has the pinned pristine commit before it removes anything. A static clone no longer holds up other waiting commands. `--wait-lock` also bounds the wait for a component deployment. `build`, `run`, `package` and `test` deploy the components once instead of twice. On macOS `workspace add --from` refuses a disk without clones, where it used to make a full copy.
- **Builds**: Changed files under `docs/`, `taskcluster/` or `gtest/` no longer ask for a build. New rooted support files and regenerated manifests are noticed. Quoted `--with-branding` paths are accepted. A release output directory inside the build is refused also through a symbolic link.
- **`download`**: A download that stalls after the server refused the partial file goes on from where it was. `--force` only warns when the replaced engine cannot be removed.

### Source and patches

- **`export --out` deletes nothing**: It refuses an existing file or symbolic link, which it used to replace.
- **Created files in place of a deleted upstream file**: A project can keep a directory of its own where it deleted an upstream file. Builds no longer stop there with `materialize-drift`, `override --delete` and `restore` leave the files alone, and `rebase` keeps them, which it used to remove when upstream deleted the file too.
- **Interrupted changes**: `import` undoes everything a killed command left in `engine/` before it reads it, and nothing judges a half-written engine. The undo no longer reports a conflict for a file whose directory the killed run had removed. A damaged journal is reported, and `doctor --recover` still undoes the others.
- **Patches**: Renames to a name git quotes and CRLF diffs are read. A hunk that inserts outside the file, or loses its no-newline marker, is refused, and so is a path with a nested `.git`. `status --groups` counts a file for every patch that changes it. `status` and `lint` work after `git gc` with a queue that only deletes files.
- **`rebase`, `upstream` and `scenes export`** handle paths such as `./browser/file`, and an empty or ambiguous commit prefix is refused.

### Components, lint and types

- **`@fireforge-include` stays in `components/shared/`**: A name that leads out of it is refused.
- **Registration**: A `customElements.js` with its module list on one line is no longer broken. `furnace validate` and `doctor` report `deployment-stale` when only `jar.mn` or `customElements.js` differ.
- **`furnace validate`** ignores code in comments and accepts a `<label>` with `data-l10n-id`. In patch mode it changes nothing in `engine/`, like `furnace status` and `furnace apply --dry-run`.
- **An unusable `furnace.json` or pristine source is reported** by `check` and `test`, which used to skip the checks that need it. Checks without a workspace read the files of Furnace overrides.
- **`typecheck`** works with `allowJs: false`, and `--project` finds its `projectOverrides` however the path is written. A `jsconfig.json` with comments fails as `furnace-jsconfig-invalid` (exit code 9).
- **`lint`** reads scripts with preprocessor lines and test shims without semicolons correctly.

### Command line and host

- **`--json` and `--verbose` may stand before any subcommand.** A command group alone with `--json` is refused.
- **`config set`** can start a list, refuses `["mode"]` like `mode`, and refuses a name where a list takes a number.
- **Interrupts**: An error during an interrupt no longer cuts off the rollback. An interrupt no longer deletes the compiled engine scanner. On Linux, running processes no longer look ended when the limit on open files is reached.
- **Build identity**: A development checkout of FireForge includes untracked files in its identity, and records no proofs when its git state cannot be read. A strict release pack stops when it cannot tell whether the tree is clean.
- **Files**: A file written in place of a symbolic link no longer becomes executable. A lock whose release failed in part can be released again.

### Dependencies

- `magic-string` 1.5.4; for development `fast-check` 5.0.1, `knip` 6.59.0, `typescript-eslint` 8.79.0, `vite` 8.4.6 and the minor updates of the lock file; `zizmorcore/zizmor-action` 0.10.0 with `zizmor` 1.34.0 in CI.

## 0.75.0

A repair release: verdicts that hold, state that survives a killed command, faster looks at the engine, and workspaces that are free sooner. Landing gates run no negative controls any more; the deep run before a release runs them all.

**When upgrading**: move every checkout that shares `~/.fireforge` in one go, since 0.74.0 refuses the component record this version writes. Then remove the keys that no longer exist, each of which is refused by name:

- `fireforge.json`: `gate.deepControlsOnChange`, `gate.flakeRerunOnLoad`, `check.minTokenCoverage`, the value `token-coverage` in `check.skip`, `patchPolicy.ranges`, `filenamePattern`, `requireDescription`, `allowGaps`, `reservedRanges[].from` and `to`, and the `wire` section.
- Negative controls (`gate.controls` and `gate.controlsDir`): `deep` and `expectCrash`.
- `furnace.json`: `componentPrefix`, `tokenHostDocuments` and `overrides.<tag>.baseCommit`.

Tag a test file that judges the files before it, such as a memory guard, with `tags = "judges-folder"` in its manifest. Push `refs/fireforge/reds` wherever you push `refs/fireforge/passes`. Let your release script ask for a verified commit with no lane owed, `deep.owed` false and an empty `controls` list ([gate.md](docs/gate.md)). The first `lint` and `typecheck` check everything once more, with TypeScript 7.1, which finds mistakes that version 6 let pass; settle those lines first. A `typescript` or `@typescript/typescript6` that the project installs only for FireForge can go. Since the rules for a pass are stricter, passes and control proofs of 0.74.0 do not count: the first landing gate runs every lane, and the first deep run every negative control.

### Gate

- **Landing gates run no negative controls**, except one that an acceptance names as evidence. `fireforge gate --deep` runs every control that is owed a run. Removed with it: the `deferred` state and its counters, and the `controls` basis of `gate --json`: a commit that changes only controls runs `check` alone.
- **Red files run again by themselves**: When a lane of a full gate is red only in a few named test files, each of them runs three times alone. Three passes excuse the red, one more red makes it stand. The lane's validator judges each of these runs, where it used to judge only what the red lane had left, and finds the path of the file in `FIREFORGE_RERUN`: one that asks for something only the whole lane writes must allow for that. At most five files of a lane and eight of a gate run again. Excused files are named in the summary, as `flaky=` on the verdict line and in `result.json`, and are recorded in `refs/fireforge/flakes`. A file excused three times within 14 days is not excused again. This also holds for a project in a subdirectory of its repository, where no file used to run again.
- **A red is remembered**: A lane that was red runs again until it passes, also on a commit that was verified before and in a deep run. An earlier pass of the same or older code, a recorded result or unchanged `paths` do not excuse it, and neither does a pass made under other rules or on another platform. Reds are kept in `refs/fireforge/reds`.
- **A red deep run makes a deep run owed again**, also at the commit of the last deep pass. `gate status --json` reports a deep run as owed when its record cannot be read, and every control as `not-judged` when their proofs cannot be judged.
- **A lane also runs when a file its tests load has changed**, such as a shared test head outside its `paths`. The gate used to leave the lane out and still call the commit verified.
- **Foreign files stop a gate**: A gate refuses an engine with files that neither the checkout nor a component put there, or in which a file of theirs is missing or changed, and lists them (exit 14). `fireforge test` still runs, names them and does not record the pass.
- **An engine that changed during or after the build is not judged**: In source mode a change during the build blocks the build. A lane, stress run, native test entry or control that ran on a changed engine is blocked, also when it ended with an error (exit 14).
- **A checkout that is switched or edited during a gate** ends it as `gate-tree-moved`. Nothing further starts, and the message names the files that changed or the commit HEAD is at.
- **An edit that git was told not to report** (`skip-worktree`, `assume-unchanged`) makes a checkout differ from its commit like any other. The gate used to run a script edited this way and call the commit verified, a control run by hand to count as its proof, and `worktree clear` to delete the edit with its worktree.
- **A check that cannot run** no longer discards the results of the lanes beside it. It is reported as a blocked entry.
- **A deep run that gave way to a landing** does not repeat the check it had already passed. `gate accept --verify` finishes a pending deep run, too, and moves `refs/fireforge/deep`.
- **One gate at a time in a checkout**: A gate of another commit waits for it.
- **A gate gives its workspace back before its last lanes have ended**: On macOS the headless lanes and stress runs of mochitest browser and xpcshell files run from one test copy of the build. Native tests, headed lanes, smoke starts and lanes whose validator names neither `{artifacts}` nor `{lane}`, or reads `FIREFORGE_ENGINE`, stay in the workspace and run beside them. Once these and `check` have ended, the workspace is free, and the quiet lanes of the copy follow. A gate that runs controls, or with `gate.laneWorkers` above 1, makes no copy, and a feedback run makes one when its lanes should take 45 seconds or more ([gate.md](docs/gate.md#lanes-from-a-copy)).
- **Quiet lanes that name their browsers share a workspace**: Quiet lanes with `"browsers": 1` run beside each other in one workspace, up to `gate.browsers` of them. Each used to need a workspace of its own, or its turn. A quiet lane without `browsers` still has its workspace to itself.
- **A gate of another FireForge version is refused**: A landing or deep gate, also that of `gate accept --verify`, ends with `gate-version` (exit 1) when the project's lockfile installs another version than the one that runs, as after a pull without `npm ci`. `gate --lane` warns.
- **`gate stop` waits until the gate has undone its work**, up to about five minutes, and names a gate it had to kill.
- **Every detached gate that has yet to start is known**: `gate status` and `gate stop` used to forget the first once a second one was started, and `gate stop --feedback` passed over a feedback run that was still starting. `starting` of `gate status --json` is a list now. `--detach` refuses `--against` without `--lane` before it starts anything.
- **`--all-lanes` and `--all-controls`** also work on a commit that is verified already.
- Browser slots above the fifth are left to full gates, and an idle browser of a partly busy workspace helps with the chunks of other lanes.
- `lint` and `verify` run at a lower priority while a landing gate is at work, and a deep run of the verified commit queues behind landing gates.
- `gate status` names the workspace of each entry when several run at once.
- Proof archives of `gate export-proofs` carry reds and red deep runs as well and must be exported again. `redCount` and `redsImported` in the JSON documents count the reds.
- An acceptance with `paths` is owed again by a commit that does not descend from the verified one, such as one that `--allow-rewrite` lets the ref move to.
- `gate import-proofs --refs` moves `refs/fireforge/deep` only to a commit that is verified there. It used to move it also where nothing was verified.
- `reason=gate-check-failed` on the verdict line when only the check is red.

### Tests & Negative Controls

- **A pass needs a complete, green log**: A non-zero exit beside it is excused only when mach reports that its own resource monitor ended the run. A process that leaked more than its threshold makes the run red (`leaks=<n>`), and so does a browser that died of a signal, even when the harness exits 0 and prints nothing of it.
- **A red beside a server that did not start is red**: A run with a red file ends `test-failures` (exit 5) also when a test server failed to start or another part ran no test. It used to end `server-startup`, exit 14, which reads as "run it again". A control that ran only in part is inconclusive.
- **Files that need a window are named**: What a headless run leaves out counts in `skipped=`, is listed as `leftOut` in the results document, and shows in the line of the gate lane.
- **A browser that hangs ends sooner**: It is ended as soon as the harness reports the timeout, and the file that was running is the one reported. The files it never started run once in a new browser (`continued=<n>`).
- **A harness that ends before any test** is started again through mach, with a warning, and a green of that run is not recorded.
- **An edit during the build is noticed**: `fireforge test`, also with `--gtest`, no longer reports a result for a build that may lack it, and says that the engine was edited meanwhile. A file nobody accounts for that appears during the build counts in `foreign-files`, also for a control, and neither the pass nor the proof is recorded.
- **Controls judge the engine their unmutated tests ran on**, native controls too, and are inconclusive when it changed meanwhile. A native control reports the same outcomes and codes as one over test files.
- **A control diff is refused** when it leaves a component script unparseable, when the header of a hunk is malformed or missing, or when changed lines follow a hunk whose header does not count them. Those changes used to be dropped without a word.
- `head = "a.js ../shared/b.js"` in a manifest is read as two files, so a change of either reaches its lanes, its controls and `test --affected`. A value in triple quotes counts as one FireForge cannot read, not as an empty one.
- A test manifest above a test's directory can list the test. A change of a `head` or support file it names reaches the test's lanes, its controls and `test --affected` now.
- `test --affected` and the proofs of controls know a test manifest with a name of its own, such as `eval.toml`, by the `moz.build` of the project that lists it, as `fireforge test` does. They used to miss what it names.
- A single xpcshell file logs each of its assertions also when it starts without mach.
- An xpcshell file that several manifests list is matched to its results, and one red run of it makes it red.
- `test --browsers` balances the browsers by how long each file took before, and every worktree of a repository shares those times. A run with server ports of its own no longer looks at 8888, 4443 and 9988.
- **Changed files without a test are named**: `test --affected` lists the changed files under the project's source that lead to no test.
- A control whose lane has `{lane}` in its `env` writes into its own output directory. The placeholder used to be left empty, so `{lane}/captures` became `/captures`.
- A control accepts the message a test gave `Assert.throws` or `Assert.rejects` as its label when nothing was thrown.
- When the `--results` document cannot be written, a red run keeps its verdict and a green one fails with `results-unwritable`.
- Removed: `test --continue-unstarted`, `--overlay-build` and `--expect-crash`.

### Speed

- **A scanner of its own on macOS**: FireForge finds changed engine files in one to three seconds instead of git's ten to twenty. The scanner is compiled once per host. Without a compiler, or in any doubt, git looks as before, and every full gate compares the two once. `fireforge doctor` says whether it is there.
- **Fewer looks at the engine**: A test run needs two instead of three, a control over a clone two or three instead of up to eight.
- **No build when nothing is owed**: `build --ui` and the gate's build start nothing when the build matches its engine, and an edit of a file that is only linked into the browser asks for none. `kind` of `build --json` is `null` when `--ui` started nothing.
- **Type checks take seconds**: On a fork with some 3,000 owned files the first strict pass takes about 12 seconds instead of close to three minutes, and 26 seconds of CPU time instead of 235. An unchanged tree costs it 2 seconds. Any edit runs the whole pass again, 11 seconds, where an edit of one test took 5. The three jsconfig projects take 5 seconds instead of 28. Lint parses each JavaScript file once.
- **A busy host holds a command back for one minute** instead of five.
- Bringing a workspace to the checkout writes its files as one batch, a lock that comes free goes to the next command within about a tenth of a second, and FireForge runs the developer tools' git directly on macOS.

### Builds & Workspaces

- **A long test run gives its workspace back**: On macOS a headless `fireforge test` of mochitest browser and xpcshell files that should take 45 seconds or more runs from a **test copy**, a clone of what the harness needs of the build. Another command can take, edit and build the workspace meanwhile without disturbing the run. The verdict line says `copy=yes`, and the log lies in the checkout's `.fireforge/test-runs/`. `workspace list` names each copy, with `copies` in its JSON, and a gate with `yieldToGate` waits for such a run as for any other. When no copy can be made, the run stays in the workspace. `test.directHarness: "off"` turns copies off ([testing.md](docs/testing.md#runs-from-a-copy)).
- **A killed deployment no longer blocks a workspace** with `materialize-drift`: its record is written in the same step as the files it describes.
- **More changes ask for a full build** instead of passing as up to date: shaders, version files, `confvars.sh`, compiled-in certificates, and code under `js/src`, `servo` and similar trees.
- **Output of a finished command is no longer lost**: While FireForge itself was busy for a second, a command that had ended well could be reported as "exited, but a process it left behind still holds its output", and a check or a gate ended on it.
- A build that stops at `KeyError: 'ALLDEFINES'` configures the workspace once more and builds again.
- A Python that ends without an answer reads as `python-unanswered` (exit 14), not as missing. A failed download names what the connection failed of, and the setting Node needs to use a proxy.
- **A single Ctrl+C under `npx` or `npm run`** no longer skips the rollback, and an interrupted FireForge starts no further child process.
- **A killed gate frees its turn at once**, even while its harness still runs, and a killed gate or test no longer keeps its workspace for up to two hours through the servers its harness left behind. The next command that works in the workspace, a build as well as a test, ends them first and names them; `orphans-reaped` counts only what the run itself left.
- Helpers of a harness that FireForge ended itself are no longer reported as leftovers, a control over a clone no longer warns of a process that survived SIGKILL, and Ctrl+C ends a test run without a word about running it again.
- After a full disk, a lock that several commands share, such as a build slot, can no longer be held shared and exclusive at once. A command that waits for such a lock no longer waits for itself, and one that lets go of it no longer keeps it until the command ends.
- `furnace status` and `furnace validate` say that a component is outdated while `customElements.js` still lists it after its `register` was turned off. They used to call it current.
- A command that had too many files open while it took such a lock no longer keeps it until it ends.
- Removing or correcting a component gives back Firefox's own file, `jar.mn` lines and `customElements.js` entry of the same name.
- In patch mode `check` deploys components only while no other command uses `engine/`. It used to write them while a `status` or `verify` beside it read the engine.
- In patch mode `furnace types` waits until no other command uses `engine/`. It used to write there while a `check` read the engine or an `import` changed it. The two undo what a killed one of them left half done, which used to end in `journal-conflict`.
- In patch mode a command that builds, tests or deploys components undoes a killed `import` first, and `import` a killed deployment. The one used to work in the half-imported engine, the other to refuse FireForge's own files as local edits.
- In patch mode a `check` ends when another command, such as `build`, begins to wait for `engine/`. The two used to wait for each other, for up to two hours.
- In patch mode `check` works with `--wait-lock 0` and `FIREFORGE_WAIT_LOCK=0`. Its own steps, which read `engine/` at the same time, used to refuse each other with `lock-timeout`, and two commands that read it could do the same.
- Two custom components with the same `targetPath` are refused (`furnace-config-invalid`), and so is an override that deploys the same file as another component (`furnace-component-overlap`). Such files used to replace each other at every deployment.
- A `targetPath`, `basePath` or `ftlBasePath` with a trailing slash means the directory without it. The files deployed there used to count as foreign to the engine.
- Renaming an owned file only in case no longer loses it, and a file that moves between `components/` and `src/` arrives as the checkout has it.
- `furnace types` waits as long as `--wait-lock` says for another writer of the owned files, instead of always 30 seconds.
- `@fireforge-include` works in the stylesheet of an override, and `setup` adds `node_modules/` to `.gitignore`.
- **`override`, `restore`, `rebase` and `furnace types` undo what a killed one of them left half done before they look at the files.** `override` used to report success with a record and no owned file, `restore` to overlook an uncommitted edit, `rebase` to refuse the checkout or to say it was done, and `furnace types` to write files that the next of them left without a record or stopped at with `journal-conflict`. After a killed `furnace types` the others changed files whose records the next `furnace types` then removed. `override` also refuses a declared file whose owned copy was deleted by hand.
- A command killed between two writes of the same file, or while it put a directory in the place of a file, no longer leaves the next one with a `journal-conflict` over a file nobody edited.
- Undoing a killed command stops with `journal-conflict` when somebody put a directory or another link where a symbolic link was. It used to delete that directory with its files.
- Undoing a command that was killed while it wrote its journal, as by a power cut, leaves alone a file that somebody created since. It used to delete that file.
- Undoing a `rebase` that was killed while it waited to write `fireforge.json` no longer takes back a setting made since, nor does undoing an `import` take back what was written to `.fireforge/state.json` since.
- Leftovers of killed workspace creations, removals and source imports are cleaned up by the next one. `workspace repair` refuses a workspace whose record it cannot read.
- Renewal keeps an old workspace when somebody added a git worktree to its engine, or told git with `skip-worktree` or `assume-unchanged` not to report edits of a file there. It used to delete what was staged in that worktree, and such edits.
- A build after a move to another Firefox removes the old workspaces only once the new Firefox is there. It used to delete them, with the old Firefox, and then stop with `pristine-missing`.
- An interrupted extraction no longer deletes a good source archive, and an engine reached through a symbolic link keeps its object directory.
- `rebase` moves between release candidates and from a candidate to its release, and `setup` can run again after it was cut short.
- `release.json` names the project's commit, whether the checkout was clean, and the FireForge version.

### Lint & Types

- **Both type checks run on the native TypeScript 7.1 compiler**, which is installed with FireForge. The `typescript` package of the project plays no part any more. npm installs the compiler as an optional dependency; where it is missing, `typecheck` and `lint` with `checkJs` end with `typescript-missing` (exit 7).
- **TypeScript 7.1 finds more in JavaScript than version 6 did**: a value used as a type, a type that refers to itself, `@returns` on a setter, `this` in a function that only a cast types, and types that version 6 lost and took for `any`. A name that an `@import` tag takes from a module which does not export it is an error as well.
- **TypeScript 7.1 lets three things pass that version 6 reported**: a value that does not fit its `@enum` tag; without `strict`, any wrong use of an object that `new` makes from a plain function (`function Point() { this.x = 1; }`), which is `any`; and reading a field that may not be set yet, when only a method sets it and `@type` stands on the line above.
- **A compiler that dies is a finding on the file it died on**, and the other programs are still checked: each jsconfig project is one, all created modules together are one, and each test is one. It used to end the whole command.
- **No outdated answer from the type caches**: A file, module or type package that is created later is checked at once. The results of the jsconfig projects are not kept any more. The check of owned files no longer follows a `/// <reference path>` to a file outside the engine, whose changes went unnoticed.
- **`ChromeUtils` is typed as Firefox has it**: `import`, `defineModuleGetter` and `isClassInfo` are errors. Helpers declared in `patchLint.checkJsTestShim` are judged by that declaration alone. A shim's `/// <reference path>` is followed also with a further attribute or a comment behind it.
- **`raw-color-value` knows `hwb()`, `lab()`, `lch()`, `oklab()`, `oklch()` and `color()`**, and accepts a colour made from custom properties alone.
- **`token lint` and `token coverage` judge the stylesheets of Furnace components in source mode**, too, as they are deployed. They used to leave them out without a word. The step `token-lint` of `check` may turn red for variables that a component uses and nothing declares: declare them, or list the ones a script sets in `runtimeVariables` of `furnace.json` before you upgrade.
- **A `moz.build` list with a longer name is read**, such as `EXPORTS.mozilla.widget` or `EXTRA_JS_MODULES.foo.bar`. `mozbuild-unsorted-list` and `forward-registration` used to pass over it, and `unregistered-system-module` called a module registered there unregistered. That rule counts only a list that installs the module where the import looks for it, no longer any list that names the file. A new script module in such a list asks for a UI build, as in any other.
- Files below `tests/` count as tests, and so do those below a `test/` at the top of the engine. Re-exports count as imports. A bare `isDeeply()` and `x?.ok()` of any object are no assertions in a browser test.

### Fixed Messages

- A Python that a loaded host held up is no longer reported as missing. The command ends as inconclusive (`python-unanswered`, exit 14), and the probe may take 60 seconds instead of 10.
- `doctor` judges Python by the version the project's mach accepts, and its Locks row covers every host lock.
- In patch mode `doctor --recover` undoes a killed deployment only while no other command uses `engine/`.
- Every wrong key of all control files is reported at once, with a next step, instead of one file at a time.
- `gate status` says when it could not judge whether controls are owed, and a lane that is not run again after a red says why.
- Creating a workspace says that it takes a few minutes, and `workspace repair` that the next full build is a long one.
- `furnace validate` and `check` report a missing component directory or CSS fragment, and an override that cannot be deployed, together with every other finding. They used to stop there, `furnace validate` without a report, a JSON document or a verdict line.
- `rebase` prints each conflict once. `pristine-missing` exits 3 in every command.
- `check` says for each step it could not judge why, and no longer rejects an expected assertion because it cannot find it in the test file.
- A command that waits for a lock says that landing gates go first. It used to speak of arrival order alone.
- Errors that stopped without a next step name one, and hints that named commands which do not exist name what works.

### Removed

- `fireforge watch`. Rebuild with `fireforge build --ui`.
- The token-coverage step of `check`. `fireforge token coverage --min` gives the same judgement.
- The reader of version-1 `patches.json` and the merge of inline `gate.controls`.
- Fields of `--json`: `dryRun` and `notes` of `furnace types`, `dropped` and `buildDropped` of `workspace repair`, `removed` of `merge-driver install`, and `history` of `scenes.json`.

### Documentation & Development

- The documents are rewritten to the present behaviour in a little over half the words, `docs/gate.md` in under a third, and a test checks their links, keys and defaults.
- `schemaVersion` stands for the frame of a `--json` document, not for its fields. The documents used to promise a new number for a field that is removed or changes its type; this file names those.
- A release waits for the CI run of its commit on `main`, every Node version included, and starts from `main` only. CI has no macOS job, since GitHub often has no free runner for it; `npm run release:check` on a Mac takes its place.
- Pull requests run the suite once. `deadcode:check` also finds exports that only tests use.
- Removed: the full Firefox integration script, the ruleset script, the proof replay and the project's own ESLint rules.

## 0.74.0

Ends a negative control as soon as it is decided, and recognises macOS file systems that clone on every Mac.

### Negative Controls

- **A control ends at its last expected red**: The mutated run of a control over one browser test file ends once every expected assertion has gone red. The rest of the file, the waits the mutation leaves to their timeout and the shutdown of the browser are not run. A control with an expected assertion that stays green, one over xpcshell or native tests or several files, and one that expects a crash run to their end as before. A crash or a hang after the expected reds therefore no longer makes a control `wrong-red`, and reds after them are not listed ([testing.md](docs/testing.md#the-end-of-the-run)). The results document and the control record of such a run carry `stopped: true`.

### Workspaces & Clones

- **Copy-on-write clones on every Mac**: Whether a volume is APFS was read from a number that macOS assigns at run time, so on some machines FireForge took APFS for a file system without clones: controls ran in the engine instead of over a clone of the application, and no workspace was made automatically. The volume is now recognised by the name of its file system. This also was the cause of the failing macOS test job in CI.

### Dependencies

- `magic-string` 1.5.0; for development the minor updates of the lock file; `github/codeql-action` 4.39.7 in CI.

## 0.73.0

Shortens the way to a verdict: a gate stops spending time on a commit that is already red, a landing runs only the negative controls its change can affect directly, and the deep run is separate from landings altogether.

**When upgrading**: remove `gate.deep.grace` from `fireforge.json`; the key no longer exists and is refused. A landing gate never runs the deep entries, so start `fireforge gate --deep` yourself, and have a release ask for it ([gate.md](docs/gate.md#before-a-release)).

### Gate

- **No controls after a red**: A full gate whose check, lane, stress run or native test entry is red starts none of its negative controls. Each is recorded `skipped` with the reds that stopped it, counted in one summary line and as `controls-skipped=<n>` on the verdict line. The lanes still all run, so one gate names every red lane. Blocked entries do not stop the controls.
- **`gate status --wait` ends at the first red**: The wait returns as soon as the gate of the checked-out commit has a red entry, instead of when the gate ends. `running[].reds` in `--json` (and the human output) names the red entries of a gate that is still running.
- **Landing gates leave indirectly affected controls to the deep run**: An owed control runs in a landing gate only when it is new, or its diff, declaration, test or a patched file changed since it was last caught (or FireForge or the pinned Firefox did). A control owed only for something it shares (a head, a support file, a manifest, another component) is `deferred`: it stays owed, is listed in `notRun` and counted as `controls-deferred=<n>`. `gate.deepControlsOnChange` follows the same rule.
- **`gate.deep.grace` is removed**: No landing gate runs the deep entries by itself any more. A deep run that is owed is reported, and a release asks for it. Gone with it: `deep=failed`, `deep-red` and `deep-accept` on the verdict line, `why`, `red` and `accept` of `deep` in `gate --json`, and `owedSince`, `grace` and `forced` of `deep` in `gate status --json`.
- **The deep run gives way to landings**: `fireforge gate --deep` on the verified commit runs beside the work of the day. With `yieldToGate` it starts no further entry while a landing gate is at work, gives its workspaces and its turn back, and goes on by itself afterwards; stopped and started again, it goes on where it was. `fireforge test` and feedback runs wait for landing gates only, no longer for such a deep run.
- **The deep run takes the deferred controls**: `gate --deep` runs every owed control and shares the proofs. `gate --lane control:owed --deep` runs only the controls; without `--deep`, `control:owed` selects what a landing gate would run. Entries of `owed` and of `controls` in `gate status --json` carry `deferred`.
- **`gate status` tells a stopped run from a red one**: A recorded run that ended early with nothing red is said to have stopped early, not to have failed.
- **A checkout that changes while a continued run waits loses nothing**: The passes of the earlier run stay for the next one.
- **A damaged deep-run record stops no landing**: Only `gate status` reports `gate-deep-state-unreadable`, and the next deep pass replaces the record.
- **Gates wait for running tests**: With `yieldToGate`, a full gate that has taken its turn waits up to 15 minutes for the `fireforge test` runs already holding a workspace, holding none itself, and then goes ahead.
- **A landing gate is seen from every clone**: `fireforge test`, feedback runs and deep runs give way to a landing gate anywhere on the host, no longer only to one of the same git repository. The line that says so names the gate (checkout, commit, PID and the entries it is on) and is repeated every minute.
- **`check` and `typecheck` leave the quiet lanes alone**: With `yieldToGate`, both wait while a landing gate runs its quiet lanes, and only then.
- **`gate status --wait` waits for a detached gate that has yet to start**: One that is held back by the host is named, also as `starting` in `--json`, instead of the wait ending at once.
- **What a validator found is shown with the entry**: A lane or a smoke start its validator rejected lists the validator's red lines below it, in the report, in `gate status`, and as `findings` (`validateFindings` in `results.json`).
- **`gate accept` on a red run says so**: It names the red entries (`failed` in `--json`) instead of asking for another gate, and `--verify` runs none.

### Negative Controls

- **Extra reds no longer fail a control**: A control is `caught` when every expected assertion goes red, in every repetition. Reds no label names are reported (`Also red with the mutation: ...`, `unexpected`) and judge nothing. `wrong-red` is left for an expected label that stayed green and for a run that crashed, timed out or did not finish. `allowed` stays valid, to keep known reds out of the report and to account for a file a mutation leaves to its timeout.
- **Stale `missed` and `wrong-red` reasons**: A control caught after a run that missed it, and owed again for a later change, now names that change as the reason instead of the settled miss.
- **Labels match a message by its first line**: An expected label also names a message whose details follow on the next lines, not only one that goes on with `-`.
- **`"allowed": []` is accepted** in a declared control.
- **Controls are one-time proofs by default**: The negative-control skill and `docs/testing.md` say to prove a new guard once with `fireforge test --control`, and to declare a permanent control only for security, people's data, or a regression that already happened.

### Lint & Tests

- **`fireforge lint` takes repository paths**: `src/browser/...` works like `browser/...`, and a path that holds no owned file is refused instead of passing clean.
- **Shared test files of other folders are installed**: A run that starts the harness directly also installs what a manifest names as `!/path` under `support-files`, and a `head` or `tail` of another folder, so the first run in a fresh workspace finds them.

### Documentation

- `docs/authoring.md` says how a project makes the shipped skills available to its coding agent.

### Dependencies

- `acorn` 8.19.2; for development `knip` 6.56.0, `prettier` 3.10.3, `dpdm` 5.0.0 and the minor updates of the lock file, with fixed versions of `glob` and `minimatch` (no advisory is left in `npm audit`); `github/codeql-action` 4.39.6 in CI.

## 0.72.0

Unlocks higher multi-workspace and multi-browser gate throughput on headless quiet lanes and long single-lane waves while enforcing strict host `browserSlots` bounds.

### Gate Scheduling & Concurrency

- **Opt-in multi-browser headless `quiet` lanes**: Decoupled `quiet: true` from hardcoded single-browser execution so headless `quiet` lanes can explicitly declare `browsers > 1` (e.g., `browsers: 2` on large `one-browser` suites), while headed lanes and quiet lanes without explicit `browsers` remain single-browser by default.
- **In-process `host.browserSlots` semaphore inside `withQuiet`**: Exclusive quiet holds still lock out all compiles and other processes on the host, while bounding concurrent quiet browsers inside the gate process to `host.browserSlots` so multi-browser quiet waves never oversubscribe the machine.
- **Multi-workspace chunk sharding for split lanes**: Lanes declaring `browsers > gate.browsers` now scale up to `min(lane.browsers, gate.browsers * workspaces)` chunks and request spare workspaces proportionally even when running alone; idle helper workspaces in the same wave dynamically steal waiting chunks (preparing helper engines on demand and verifying engine trees across every participating workspace), bounded by `host.browserSlots` to avoid self-wait contention on smaller hosts.

### Lint & Negative Controls

- **Skip fenced `@fireforge-include` expansions in CSS color/prefix lint rules**: `raw-color-value` and `token-prefix-violation` now ignore lines inside `/* @fireforge-include ... */` … `/* @fireforge-end-include ... */` blocks in deployed stylesheets so secondary component stylesheets match `furnace validate`'s unexpanded check on host component stylesheets (while `token-scale` continues checking the full deployed stylesheet).
- **Compose multiple mutated shared fragments in one control**: Controls mutating two or more `components/shared/*.css` fragments included by the same component stylesheet now compose all mutated fragments into one deployed engine target instead of failing with `"changes <path> twice"`.
- **Trailing `*` prefix matching on `--allow` / `allowed` labels**: Negative-control `--allow` / `allowed` entries ending with `*` (after a non-whitespace prefix) now match collateral reds by prefix (keeping `--expect` / `assertions` strictly exact), eliminating brittle exact-string lists for variable tripwire assertions.
- **Clarified exact `--expect` label matching in docs & skills**: Documented exact `--expect` matching (loop prefixes, browser `Error: ` prefix, `control-red-msg=`), `--allow` trailing `*` prefixes, and multi-fragment controls in `docs/testing.md` and `skills/fireforge-negative-controls/SKILL.md`.

## 0.71.0

Focuses on multi-branch landing throughput, merge-conflict elimination, cross-machine proof portability, smarter invalidation, scene comparison reliability, and host backpressure.

### Merge-Conflict Elimination, Proof Sharing & Host Backpressure

- **Per-control sidecar directory (`gate.controlsDir`)**: Added optional `gate.controlsDir` in `fireforge.json` to load per-control JSON files (`*.json`, defaulting `id` to the filename stem when omitted) merged with inline `gate.controls`, ending `fireforge.json` merge conflicts when parallel branches declare new negative controls. `lightChange` treats sidecar JSON edits identically to `gate.controls` edits so adding or modifying a sidecar reruns only that control.
- **3-way JSON merge for inline `gate.controls`**: Extended `fireforge`'s git merge driver (`runMergeDriver`) to automatically 3-way merge disjoint `gate.controls` additions/removals in `fireforge.json` while still refusing conflicting edits to the same control ID.
- **Shared clean feedback lane passes (`gate --lane`)**: Clean, unmoved `fireforge gate --lane` runs now record passing lane and stress runs into `refs/fireforge/passes` (copying output-bearing scene/evidence artifacts into `.fireforge/gate/feedback-passes/<commit>/` so later feedback runs do not overwrite them), allowing subsequent landing gates on the same commit or clean merge commits to reuse them via `stood=`. Dirty or moved checkouts never record passes and warn when proofs/passes were withheld.
- **Host backpressure (`yieldToGate` and `maxLoadFactor` in `host.json`)**: Added `yieldToGate` (default `false`) so standalone `fireforge test` and feedback `gate --lane` runs pause before leasing a workspace while a full landing or deep gate holds the repository turn, and `maxLoadFactor` (minimum `0.5`) to pause briefly while one-minute host load exceeds `maxLoadFactor × CPUs` (bounded so ambient load never deadlocks).
- **Portable proof transfer (`fireforge gate export-proofs` / `import-proofs`)**: Added `fireforge gate export-proofs <file>` and `fireforge gate import-proofs <file> [--refs]` to transfer `refs/fireforge/passes`, `refs/fireforge/controls`, `refs/fireforge/accepted/*`, and optionally fast-forward `verified`/`deep` refs across machines without pushing raw git blobs through tree-checking pre-push hooks.

### Gate, Controls & Scenes Improvements

- **Narrower `[DEFAULT] support-files` control proof reach**: Concrete single-file `[DEFAULT] support-files` entries in test manifests are now counted only for controls whose test file or loaded scripts actually reference them (own-table `support-files`, globs, rooted paths, `head`, and `tail` remain unconditional), cutting unrelated control invalidation when shared directories add single-test fixtures.
- **Parallelized engine-only controls across overlay workers**: Under `gate.controlOverlay: "on"`, statically engine-only controls (`gtest` and diffs targeting compiled/build/test files) now partition into a shared queue that drains in parallel across whichever workers finish their overlay waves first rather than parking serially on one worker's tail.
- **Scoped `--lane control:owed` to landing controls by default**: `gate --lane control:owed` now skips `deep` controls unless `--deep` is also passed (allowing `--lane` and `--deep` to combine).
- **High-load flake recovery for scenes lanes**: Enabled `gate.flakeRerunOnLoad` isolated single-file flake reruns for `scenes` lanes, re-capturing into the lane's artifact directory and re-running the validator once before scene comparison.
- **Scene baseline accuracy, gallery & instability tracking**:
  - `findBaseline` now verifies `refs/fireforge/verified` is an ancestor of `HEAD` before preferring it over stored ancestor scenes, preventing parallel builder branches from diffing against newer peer landings.
  - Added `--against <commit|dir>` on feedback `gate --lane` runs and generated browseable `scenes.html` galleries even when no baseline exists.
  - Retained the last `6` verified scene sets (up from `3`) and annotated differing scenes in `scenes.html` with historical instability counts across stored sets.
- **One-step `fireforge gate accept --verify`**: Added `--verify` to `gate accept` to advance `refs/fireforge/verified` immediately after recording the last pending acceptance.
- **Faster doc-only `checkAlone` & memoized `judgeControls`**: Pure doc-only commits in `gate` now skip code-only built-in `check` steps (`typecheck`, `furnace-validate`, `token-coverage`, `token-lint`, `controls`, and `lint` when no `lintReport` or `extraStep` depends on it), and `judgeControls` memoizes engine reads, manifest support maps, script loads, and assertion message extraction per run.

### Test Harness, `check` & Diagnostics

- **Passing `check.extraSteps` logs & exit-14 inconclusive handling**: Preserved stdout/stderr of passing `check.extraSteps` in `.fireforge/check/runs/<step>.log` (printed under `check --verbose`), treated exit `14` (`INCONCLUSIVE`) and `command-output-incomplete` errors in `check` steps as `inconclusive` with host-load attribution, and warned on dead `gate.lanes[].paths` globs matching zero tracked git files.
- **Actionable `control-wrong-red` verdict line**: Added `control-red-msg=` carrying the first failing assertion message on `control-wrong-red` verdicts.
- **Pre-test `Waiting for browser` stall retry & headless sharded skip filtering**: Classified pre-test no-output timeouts with `Waiting for browser` as `harness-startup` (triggering retry and `inconclusive` classification instead of red), and pre-filtered `skip-if = ["headless"]` / `run-if = ["!headless"]` mochitest files out of multi-file headless sharded plans.
- **Auto-continuation for unstarted files (`fireforge test --continue-unstarted`)**: Added `--continue-unstarted` to automatically run up to 2 continuation passes over remaining unstarted files after a mid-run crash/timeout while preserving the original failure verdict.
- **Build telemetry**: Appended per-build JSONL duration records to `~/.fireforge/builds.jsonl`.

### Tooling

- Bumped `typescript-eslint` from `^8.72.1` to `^8.75.0`.

## 0.70.0

A major simplification, correctness, and throughput release: replaces brittle AST-rewriting authoring subcommands with shipped `skills/` agent playbooks, removes dead code and `@clack/prompts`, fixes nine gate/control/build/cache correctness bugs, unifies parallel hot-join spare workspaces across phases, eliminates redundant `captureWorktree`, `buildStaleness`, `deployComponents`, `system_profiler`, and `ps axeww` overhead, and deduplicates shared Git-blob CAS stores and validator execution.

### Breaking Changes & Agent Skill Playbooks

- **Removed pre-agent authoring subcommands in favor of `skills/` playbooks**: Removed `fireforge register`, `fireforge wire`, `fireforge control new`, `fireforge furnace create|override|rename|remove|diff`, `fireforge token add|list|show`, `fireforge typecheck --explain`, and the interactive `@clack/prompts` wizard in `fireforge setup` (all `setup` CLI flags remain unchanged; `@clack/prompts` dependency removed). All enforcement, deployment, validation, linting, and typing commands (`furnace apply|status|validate|types`, `token lint|coverage`, `lint`, `typecheck`, `check`, `test --control`, `override`, `restore`, `upstream`, `gate`) remain intact.
- **Shipped agent skill playbooks (`skills/`)**: Added `skills/fireforge-register-and-wire/SKILL.md`, `skills/fireforge-furnace-authoring/SKILL.md`, `skills/fireforge-design-tokens/SKILL.md`, and `skills/fireforge-negative-controls/SKILL.md` to the npm package for direct editing of Firefox manifests, chrome wiring, Furnace components, design tokens, and negative-control diffs.

### Correctness Fixes

- **Atomic post-wave overlay control persistence**: Passing overlay controls no longer write to `.fireforge/controls.json` or resumable gate progress until the worker verifies its clean engine tree at the end of the overlay wave; verified waves commit in a single batched write (`recordControlRuns` + `completeMany`), while drifted or interrupted waves discard pending records completely and normalize cancelled parked controls with `control: "inconclusive"`.
- **High-load flake rerun scoping**: Excluded `stress:` runs from high-load flake auto-recovery and resolved the affected-test base against `refs/fireforge/deep` for deep lanes (refusing auto-recovery on an empty diff when re-gating an already-verified/deep commit).
- **`moz.build` reversion backend regeneration**: Reverting a `moz.build` change back to the last full build after a UI build now still triggers `backend: true` so the build backend stays in sync.
- **Pre-start crash rejection under `--expect-crash`**: `judgeCrashMutated` now rejects crashes that occur before any planned test starts as `wrong-red` even when a signal/crash signature is present.
- **Preserved plan metadata on early control refusals**: `ControlResult` now preserves `plan` on low-disk and baseline-refusal exits so recorded runs still derive `plain` and `headed` accurately.
- **Dangling `_test_files` symlink repair & rejection**: `installTestSymlinks` now checks symlink targets (`linksTo`) and repairs dangling/stale symlinks as well as verifying per-file existence for copy patterns; `resolveMochitest` verifies `realPath` to reject dangling test symlinks before direct launch.
- **`--all-lanes` resume hygiene**: Resuming with `--all-lanes` now rejects saved results containing prior `stood` entries.
- **`--lane control:owed` error surfacing**: `resolveLaneNames` now surfaces errors thrown by `owedControls` instead of silently treating them as zero owed controls.
- **Typecheck project cache pruning & error safety**: Full `typecheck` runs now prune per-workspace `cacheDir/projects/<view>` directories alongside owned caches (without wiping sibling workspaces) and skip reading/writing project caches when tsconfig parsing reported errors.

### Performance, Parallelism & Deduplication

- **Unified parallel hot-join spares & cross-phase pool hoisting**: Collapsed dual initial/late spare acquisition in `gateSpares.ts` into one parallel hot-join `SparePool` lifecycle (`withSparePool`), starting work immediately on the gate's own workspace while preparing multiple spares in parallel, and hoisting the spare pool across `buildAndRun` so spares leased for lanes carry directly into controls without re-leasing or re-preparing (trimming excess spares via `trimTo`).
- **Skipped redundant per-control `buildStaleness` in verified overlay waves**: Added `buildVerified` on `RunOptions` so overlay controls and session baselines reuse the session's verified build freshness instead of running two extra `captureWorktree` scans per control.
- **Fail-closed port bootstrap & private-port `harness-start` bypass**: `MOCHITEST_PORT_BOOTSTRAP` now exits non-zero if `mozprofile.DEFAULT_PORTS` cannot be patched (falling back cleanly to `./mach`), allowing direct mochitest launches with FireForge-leased private server ports to bypass the global `harness-start` lock.
- **Pipelined overlay control baselines**: Overlay workers no longer block already-baselined overlay groups behind upfront `proveBaselines` of unrelated groups, deduplicating concurrent in-flight baselines per `(engine, plan)` in `ControlSession`.
- **DAG `check` scheduling & shared `checkJs` findings**: Replaced the wave barrier in `runCheck` with dependency-completion scheduling (releasing `typecheck` as soon as `lint` finishes), reused `lint`'s `checkjs-type-error` findings directly inside `typecheck`, and skipped duplicate `deployComponents` calls in `check`, `gate` `buildEntry`, and `typecheck` in source mode.
- **Reduced host polling & hashing overhead**: Gated macOS `display` polling (`system_profiler SPDisplaysDataType` / `ioreg`) to headed entries only, filtered `selectProcesses` to plausible harness/browser/interpreter/workspace PIDs before running `ps eww`, and parallelized `outputDigest` file hashing with bounded concurrency.
- **Codebase deduplication & dead-code removal**: Extracted shared compare-and-swap Git-blob store (`src/git/refStore.ts`) used by both `gatePasses.ts` and `controlProofs.ts`, unified red and green validator execution (`runValidator` in `src/test/host.ts`), memoized static `controlPlan` calls per workspace, removed duplicate `overlay.ts` install-index caching, and removed dead exports across `queue/`, `mozbuild/`, `tokens/`, `furnace/`, `mode/`, and `source/`.

## 0.69.0

Fixes Furnace `jar.mn` ordering drift across spare workspaces, prevents `--wait-workers` from idling the gate's own workspace, and adds checkout-scoped `fireforge gate stop`.

### Gate Scheduling & Controls

- **Canonical Furnace `toolkit/content/jar.mn` ordering**: `planJar` now rebuilds all owned component entries in deterministic sorted order so incremental workspace builds produce byte-identical `toolkit/content/jar.mn` trees to freshly deployed spare workspaces, preventing spare workspaces from being rejected with engine-tree mismatches.
- **Non-blocking `--wait-workers` spare adoption**: When `--wait-workers` is passed and no spare workspace is immediately free, the gate now starts lanes and controls immediately in its own workspace while awaiting spare workspaces in the background (joining live queues/stealing control groups as spares free up and cancelling the wait as soon as the phase finishes).
- **Checkout-scoped `fireforge gate stop`**: Added `fireforge gate stop [--pid <n>] [--feedback]` to cleanly terminate running or starting gate processes belonging strictly to the current checkout by exact recorded process identity (`SIGTERM`, then `SIGKILL` after 15s grace) so workspace leases and control journals unwind safely without requiring raw `kill`.

### Other

- Dev tooling: `knip` 6.53.0, `prettier` 3.10.2, `eslint-plugin-jsdoc`, `lint-staged`. CI: `actions/setup-node` 7.2.0.

## 0.68.0

Eliminates multi-manifest mochitest server port collisions with FireForge-leased server ports, syncs `_test_files` symlinks automatically for direct harness runs, prioritizes full landing and deep gates on host locks and spare workspaces, adds high-load isolated flake recovery, and adds `--lane control:owed`, `test.runAlone`, and `fireforge test --unstarted`.

### Test Harness & Server Ports

- **Dedicated mochitest server ports (`28700–29899`)**: Under `test.mochitestPorts: "auto"`, each direct mochitest run now leases three distinct server ports (HTTP, ssltunnel, WebSocket) from `28700–29899` and injects them into `mozprofile.DEFAULT_PORTS` before `runtests.py` imports `mochitest_options`, preventing multi-manifest server restarts and concurrent runs from colliding on `8888 / 4443 / 9988` (renewing the lease on pre-test `server-startup` retries).
- **Inconclusive `server-startup` & `ssltunnel` classification**: Multi-manifest trailing `SERVER_STARTUP_FAILURE` lines and `ssltunnel` connection refusals (`could not open connection to the real server`) occurring inside a failing test's `TEST-START` window before a harness-level timeout now classify as `server-startup` with `ExitCode.INCONCLUSIVE` (exit 14) across `test`, `control`, `heldReport`, and `gate` (instead of false product reds).
- **Automatic `_test_files` symlink installation**: `ensureTestManifests` and direct Python harness launches now install missing direct and pattern symlinks (types 1 and 5, scoped by suite) from `_build_manifests/install/_test_files` into `objdir/_tests/` before checking test files, fixing missing newly added `support-files` in direct harness and spare-workspace runs while falling back to `./mach` if any non-symlink entry is missing.
- **Accurate incomplete-run counts & `fireforge test --unstarted`**: Incomplete runs no longer count manifest-skipped files toward `started=` (reporting the skipped count alongside), write all unstarted planned test files to `unstarted.txt` (`unstartedFile` in results JSON), and accept `fireforge test --unstarted <file|run-dir>` to rerun only the remaining files.
- **Per-file isolation config (`test.runAlone`)**: Added optional `test.runAlone` globs/paths in `fireforge.json` so sensitive mochitest files always run in their own browser even under `one-browser` dispatch (`--no-shard`, `--affected`, or gate lanes).
- **Surviving descendant diagnostics**: `command-output-incomplete` errors now list surviving descendant PIDs and executable basenames of the exited child process.

### Gate Scheduling, Controls & Flake Recovery

- **High-priority host locks & feedback spare caps**: Full landing and deep gates now queue ahead of normal waiters (`feedback` and `fireforge test`) on shared host locks, and feedback `--lane` runs cap spare workspaces to `0` while a full gate holds the repository gate turn (or at most `1` otherwise unless `--wait-workers` is passed).
- **High-load isolated single-file flake recovery (`gate.flakeRerunOnLoad`, default `true`)**: When a non-scene full-gate lane fails only in 1–5 untouched test files (outside the commit's affected set, with no unplanned/unattributed failures and a passing or absent validator) while host load peaked above `2 × CPUs`, FireForge reruns each failing file once in isolation under the lane's full environment; if all reruns pass, the lane passes with `flaky` recorded in `result.json` and `~/.fireforge/flakes.jsonl` while excluding those files from control baseline reuse.
- **`--lane control:owed` & smart owed hints**: Added `--lane control:owed` to run only currently owed declared controls (returning a clean empty feedback pass when none are owed), updated owed-control hints to point to `fireforge gate --deep` when all owed controls are deep-only, and clarified `--lane` help text to state that passing control proofs on a clean committed tree are shared.

## 0.67.0

Eliminates quiet/non-quiet gate phase thrashing, fixes `deepControlsOnChange` on rebased branches, adds xpcshell headless mode and `TestManifestBackend` staleness detection, bounds `scenes.recheckChanged`, and adds `--expect-crash`, mid-entry peak load sampling, clean `test --control` crediting, and `--affected --max`.

### Gate Scheduling & Correctness

- **Two-wave lane scheduling**: Queued gate entries now run non-quiet entries in a first wave (overlapping with `check`) and quiet entries in a second wave (sharing the gate's quiet lock once non-quiet entries finish), eliminating cross-wave `browserSlots` contention between quiet and non-quiet lanes.
- **Ancestor-aware control proof refusal**: When a rebased branch carries a newer non-ancestor proof alongside an older ancestor proof whose inputs or declaration changed, control standings now preserve the ancestor proof's diff/input refusal rather than returning an input-less non-ancestor refusal — fixing `gate.deepControlsOnChange: true` skipping modified deep controls after rebases.
- **Headless xpcshell default**: Non-headed xpcshell and generic test runs (direct and `./mach`) now set `MOZ_HEADLESS=1` (matching mochitest's headless default and preventing `-11` segfaults on `Services.appShell.createWindowlessBrowser`), while still honoring explicit `--env MOZ_HEADLESS=...` overrides.
- **`TestManifestBackend` staleness check**: Test preparation now regenerates `mach build-backend --backend TestManifest` not only for unknown test files, but also when a manifest listing a planned test is newer than `backend.TestManifestBackend` or lists an existing concrete `support-files` file missing from `_build_manifests/install/_test_files`.

### Negative Controls, Captures & Ergonomics

- **Bounded `scenes.recheckChanged` (`gate.lanes[].scenes.recheckChangedMax`)**: Added optional `recheckChangedMax` (default `15`; `0` = unlimited) so large pixel diffs no longer silently double-run the entire capture lane.
- **Parked engine-control wait accounting**: Controls parked behind the exclusive engine turn now credit both their parked duration and any lock waits inside the turn to `waitedMs` instead of inflating `durationMs`.
- **Crash-expecting negative controls (`--expect-crash` / `gate.controls[].expectCrash`)**: Negative controls can now expect a process crash (signal death, crash status, or crash markers) instead of named assertion labels, while rejecting timeouts, unstarted files, and plain JS exceptions as `wrong-red`.
- **Crediting clean `fireforge test --control` passes to declared controls**: Both browser (including single-file `one-browser`) and plain `gtest` (`repeat: 1`, default timeout, no `--env`) `test --control` runs on a clean committed tree now record and share proofs for all matching declared controls, printing which control IDs were credited or why a dirty working tree was skipped.
- **Mid-entry host-load sampling**: Gate entries now sample 1-minute host load every 15 seconds and record `peak` / `peakAt` on failed, blocked, or interrupted entries whenever a mid-entry spike exceeded both start and end load.
- **`--affected --max <n>` & fan-out summary**: Added `--max <n>` (mutually exclusive with `--list`) to refuse runaway `--affected` runs with the widest fan-out reasons (`affected-limit`, exit 1), and printed top fan-out reasons when `--affected` selects 25 or more files.
- **`fireforge lint` `check.extraSteps` note**: When `fireforge lint` passes on a project configuring `check.extraSteps`, it prints a one-line reminder that those steps run only in `fireforge check` and the gate.

## 0.66.0

Major negative-control throughput fixes, seamless 0.64 proof migration, narrower component proof reach, and `recheckChanged` / xpcshell / log-rotation fixes.

### Gate & Negative Control Speed

- **Removed serial early-overlay control drain**: Removed idle-worker early overlay draining from the lane queue, which previously ran controls 1-at-a-time per worker without `controlBrowsers`, file grouping, or lane baselines while leaving the last lane worker idle. All controls now run together in the control phase so `gate.controlOverlay: "on"` uses full `gate.controlWorkers × gate.controlBrowsers` concurrency.
- **Cross-workspace lane baseline adoption**: Within a gate invocation where workspaces share the verified clean engine tree, lane baselines are now adopted across workspaces (preferring same-workspace locality first, and excluding lanes reused from resumed runs or invalid builds), eliminating redundant unmutated baseline test runs during full gates.
- **Eliminated per-control post-run `captureWorktree` scans on overlay runs**: Read-only overlay control runs inside a `ControlSession` now skip per-control post-run engine-drift scans and verify the workspace engine tree once at the end of each worker's overlay wave (marking the wave's overlay controls inconclusive and withholding their proofs if the engine moved), cache build identity per session, and pass `knownEngineTree`/`skipLeftovers` on session baselines.
- **Fixed direct xpcshell harness (`--build-info-json=`)**: Direct xpcshell execution now passes `--build-info-json=` (instead of `--mozinfo=`) and forwards `--app-path=` to `runxpcshelltests.py`, stopping direct xpcshell runs from falling back to `./mach`. Also fixed `docs/configuration.md` and `docs/testing.md` to document `test.directHarness` as `auto | off`.
- **Seamless `0.64.x` proof carry**: Clean `0.64.x` control proofs and standing passes (excluding dirty development builds) are accepted under `PROOF_SEMANTICS_VERSION = '1'` when all recorded inputs, diffs, declarations, and pins match, avoiding full control re-proofs on upgrades from 0.64.
- **Direct component proof reach (`gate.controlComponentReach`)**: Added `gate.controlComponentReach: "direct"` (default `"transitive"`) so component controls track only the component directories patched by the diff and the shared fragments they include instead of crawling transitively across unrelated widgets mentioned in shared stylesheets.
- **Selective deep controls on landing (`gate.deepControlsOnChange`)**: Added `gate.deepControlsOnChange` (default `false`) so landing gates automatically run `deep` controls whose own diff, declaration, or inputs changed since their last proof while leaving untouched deep controls to `gate --deep`.

### Reliability & Ergonomics

- **Fixed `scenes.recheckChanged` rerun handling**: Scene rechecks now move the first capture directory aside (`recheck-first/`, or `<dir>-recheck-first` if `scenes.dir` equals the lane directory) before re-running the lane so appending JSONL writers do not duplicate rows, and update chunk logs, red validation, and `results.json` from the retry.
- **Rotated `detached.log`**: Starting a detached gate now acquires a checkout lock and rotates an idle `.fireforge/gate/detached.log` to `detached.prev.log` once no other detached gate is running or starting, preventing unbounded multi-hundred-MB log growth.
- **Cross-directory `support-files` label resolution in `check` (`controls` step)**: Control preflight now resolves relative `support-files` scripts installed from other directories in the test directory's manifests when collecting readable assertion labels.
- **Dry-run control diff check (`fireforge test --control <diff> --check-only`)**: Verifies that a control diff applies cleanly to the checkout's engine (and validates any named test paths and labels) without leasing a workspace or running tests, refusing if the engine cannot be read.

## 0.65.0

Landing gates, negative controls, and affected-test runs are dramatically faster, and FireForge itself is leaner and easier to maintain. Overlay negative controls reuse pooled copy-on-write application clones, start immediately on idle lane workers, bypass `./mach` via the object directory's Python harness when possible, and skip redundant tree snapshots and manifest re-reads. Standing lane passes carry across exact trees and cross-lane test-file edits, and proof/pass validity is decoupled from routine CLI patch bumps. Patch mode is simplified to public-repo export and apply-for-build (`download`, `import`, `build`, `run`, `package`, `status`), the obsolete pre-0.64 `migrate` upgrader is removed, and Windows CI is dropped.

### Upgrading from 0.64

- `fireforge migrate` (including `migrate --to-source`), patch-mode `rebase` (`--continue`/`--abort`/`--dry-run`), and interactive patch-authoring commands (`resolve`, `re-export`, `patch`, `discard`, `reset`) are removed. Source mode is the authoring workflow; patch mode remains supported for public patch-queue distribution (`export` in source mode; `download`, `import`, `build`, `run`, `package`, `status` in patch mode).
- `fireforge setup` now defaults `--mode` to `source` (pass `--mode patches` when initializing a patch-consumer repository).
- `fireforge test --affected` now defaults to `--no-shard` (`one-browser`) when selecting more than one test file so large affected sets avoid spawning a separate browser per file. Pass `--shard` explicitly if per-file isolation is needed.
- Proof and standing-pass invalidation now tracks an explicit `PROOF_SEMANTICS_VERSION` (qualified by dirty build identity during local FireForge development) rather than routine CLI package version bumps, so patch releases no longer invalidate all standing control proofs and lane passes.
- Windows CI jobs are removed from `.github/workflows/ci.yml` and `scripts/setup-rulesets.sh`. Re-run `scripts/setup-rulesets.sh` if updating repository branch rulesets.

### Gate and Test Speed

- **Fixed spare-workspace self-deadlock**: `withSpares` now excludes the gate's own held workspace (`ownWorkspace`) so single-workspace or saturated pools fail fast instead of stalling up to 10 minutes waiting on their own lease.
- **Pooled CoW application clones & independent control concurrency**: `OverlayPool` reuses persistent APFS/CoW `.app` clones across overlay controls by restoring only the mutated symlinks between runs (`<1ms`), and `gate.controlBrowsers` allows running more concurrent overlay controls than `gate.browsers`.
- **Idle-worker overlap for overlay controls**: When `gate.controlOverlay` is `"on"`, lane workers that finish early immediately start draining pending overlay controls while tail lanes wind down (holding off while a `quiet` lane is active).
- **Eliminated `captureWorktree` storms and redundant `ps` sweeps**: `ControlSession` caches clean `engineTree` and `buildFresh` state across overlay controls; `selectProcesses` runs platform `ps` queries in parallel and `sweepRun` skips the confirmation scan when no stray processes were signalled.
- **Direct Python harness bypass (`test.directHarness`)**: Defaults to `"auto"`, invoking `runtests.py` / `runxpcshelltests.py` directly via the object directory's virtualenv Python on already-built workspaces to cut ~4–8s of `./mach` startup per invocation, with automatic fallback to `./mach` if direct launch fails before tests start.
- **Duration-weighted chunking**: Per-file rolling EWMA test durations are recorded under `~/.fireforge/durations/` and used to balance multi-browser chunks by predicted runtime instead of equal file count.
- **Exact-tree & cross-lane test carry**: Non-deep lanes without `paths` record passes for exact-tree re-gates, and editing a test file owned by one lane no longer invalidates sibling lanes with broad `paths` globs.
- **Batched git/proof operations & smarter caches**: `affectedTests` batches blob reads, `shareControlRuns` batches ref updates, `readInstallIndex` caches parsed install manifests by mtime+size, `checkjs` hashes only resolved specifiers per unit instead of busting on any module change, and `typecheck` caches clean project results by content hash.
- **Front-end CoW overlay test runs (`fireforge test --overlay-build`)**: Tests changed symlinked front-end files over a CoW `.app` clone of a freshly built workspace without mutating `engine/` or rebuilding, falling back automatically to normal materialization when compiled, preprocessed, component, or test files changed.
- **Native `gtest --control`, declared `gtest` controls, lane `shuffle`, & scene tools**: `fireforge test --gtest <filter> --control <diff> --expect <label>` and declared `gate.controls[].gtest` run journaled negative controls with standing proofs against C++ googletest cases; `gate.lanes[].shuffle` / `gate.stress[].shuffle` permutes mochitest files with a logged per-run seed; `scenes.recheckChanged` enables one automatic stability re-capture on pixel-only diffs; `fireforge scenes export <commit> [scenes...] --to <dir>` copies stored scenes cleanly out of `~/.fireforge/scenes/`.
- **Ergonomics**: `fireforge test` automatically strips a leading `<source.root>/` prefix (such as `src/`) in source mode, `fireforge test --affected <paths...> --list` includes explicit paths alongside affected files, and `fireforge control new --replace` suggests `--neutered` when special characters or escapes miss.

### Reliability & Codebase Maintenance

- **Fixed `doctor --recover` lock mismatch**: Centralized journal and lock filenames (`JOURNALS` / `LOCKS` in `src/project/project.ts`) so `doctor --recover` acquires `furnace.lock` when recovering `furnace-deployment.journal` instead of the wrong lock.
- **Fixed `watch` ABA signature race**: `watch` now pins its applied input signature only after a confirming no-op refresh whose inputs did not change mid-flight, preventing missed deletions when files appear between `signature()` and `refresh()`.
- **Slimmer, modular codebase**: Consolidated `src/config/schema/` (17 → 4 files), `src/commands/` (33 → 12 domain files), `src/tokens/` (8 → 4 files), and small `project/` and `check/` helpers; dropped the `viaIndex` barrel rule (removing 19 pure re-export `index.ts` files) while keeping full `MODULE_IMPORTS` architectural layering and `dpdm` cycle checks.
- **Faster test suite**: Eliminated 5× `git config` spawns per test repo via direct `.git/config` writes and added per-worker pristine and synthetic-engine repo template caching in `src/testing/`.

## 0.64.0

Gates of several worktrees no longer undo each other, and a red gate no longer costs a whole gate on the fix. A gate waits for a gate of another worktree that could move the same ref, and a running gate stops as soon as a ref moves under it instead of finding out at its end. A lane that passed in full at an ancestor is not run again on a fix or merge commit that cannot have touched it. A lane can say that its environment and upload directory leave it a control's unmutated run. `fireforge check` keeps the whole output of a failed step, and `fireforge run --screenshot` takes a picture again.

Windows is a smoke-test platform: the suite runs there in CI, now in shards of its own, and no gate or browser run of this release was proven on it.

### Upgrading from 0.63

- Move every worktree of a repository to 0.64 together: a 0.63 gate takes no turn, so a 0.64 gate does not wait for it. It still sees that gate's ref move at its next entry boundary.
- Passes are recorded from 0.64 on, with the host's operating system and architecture. The first gate after the upgrade has none to stand on, and a pass made by another FireForge build never stands.
- A lane spread over browsers with `uploadDir` no longer gives a control's baseline unless it declares `neutral.uploadDir`; the same holds for each `env` variable, as before. Declare `neutral` on the lanes whose `env` and upload directory do not change what a test does.
- A documents-only gate waits for a full gate running from another worktree. `--allow-concurrent` goes ahead beside it.
- Push `refs/fireforge/passes` with the verified ref where passes should reach other checkouts of the same system.
- A parser that matches the verdict lines exactly sees new keys: `stood=` and `ref-moved=` on a gate's line, `log=` and `logs=` on a check's line.
- `.git/fireforge/` holds the turn locks (`gate-turn`, `gate-turn-deep`), and `.fireforge/check/runs/` appears after a red check.
- `fireforge run --screenshot` fails with `screenshot-missing` (exit 5) where it ended `browser-exited` before; name the page to load after `--`.

### Gate

- A gate that can move `refs/fireforge/verified` takes the repository's gate turn before it reads the refs: a gate running from another worktree is named in one line (checkout, commit, PID, entries) and waited for in arrival order (`--wait-lock`, `lock-timeout`, exit 15). The waiting gate is then judged against where that gate left the ref, so a commit left behind is refused with `gate-not-fast-forward` before any work.
- Each ref has a turn of its own (`.git/fireforge/gate-turn-deep` for the deep ref). A deep run of the verified commit and landing gates do not wait for each other; a deep run that can move the verified ref still waits for them.
- `--allow-concurrent` goes ahead at once beside a gate of another worktree instead of waiting for it.
- A running gate reads the refs it may move at each entry boundary. A ref that advanced to an ancestor of its commit is no conflict, and the gate still verifies. A ref moved anywhere else is said at once with the commit it now holds; no further entry starts (`skipped`, `not started: …`), what ended is recorded for the commit, and the gate ends `gate-ref-moved`. With a red entry it reports that red instead (exit 5, or 1 for the check alone) and names the move (`refMoved`, `ref-moved=`).
- `gate status` lists the gates running from every worktree of the repository: `runningElsewhere` in `--json`, and `checkout` on each `running` entry. `gate status --wait` waits for the checkout's own gate, also while that gate waits in line for HEAD's run slot.
- A gate that moves the verified ref names, in its closing lines and in `runningElsewhere` of its document, the gates of other worktrees still running or waiting, each with whether its commit still descends from the new verified commit.
- A lane or stress run with `paths` that passed in full at an ancestor is not run again when nothing it is owed by changed since that pass: the `not-owed` rule with the pass's commit as base, and besides nothing its test files take (read as `test --affected` reads it) and no file its `validate.command` or `env` names. Where that cannot be read, the entry runs.
- A pass counts only when made by the same FireForge build, pin, entry declaration, operating system and architecture, in a full run in the gate's own engine on a checkout still at the commit. Passes are kept in `refs/fireforge/passes` for every worktree. A gate that ends red or ends early keeps the entries that passed in full.
- The entry's line, the summary, the verdict line (`stood=<id>@<commit>`) and `gate status --json` (state `stood`, with `commit`) name what stood, and both choose the pass by one function. `--fresh` and `--all-lanes` run every entry.
- A scenes lane, or a lane an acceptance names as evidence, stands only with its output: it is copied into the new run and checked by digest, and its scenes are compared there with the verified commit. Deep entries keep their own rule.
- A file named in a lane's `validate.command` or `env` makes the lane owed when it changes, also against the verified commit, so a validator script needs no entry in `paths`.
- `neutral: { env, uploadDir }` on a lane or stress run names the environment variables and the upload directory that do not change what a test does. Such an entry can give a control's baseline (`baseline=lane:<id>`). `machArgs` always disqualify it.
- Lanes not started because the ref moved before the build say that, not "the build failed".

### Check, typecheck and run

- `fireforge check` writes the whole output of a failed or inconclusive step to `check/runs/<id>/<step>.log` in the project's state directory, where an extra step's report keeps only its last 30 lines. The step's row ends with `whole output: <path>`, the verdict line has `log=<path>` (and `logs=<directory>` when several steps have logs), and each step of `--json` carries `log` (`null` when there is none). Check runs are kept by `keepTestRuns` and `keepRunsHours`.
- `fireforge run --screenshot <file>` takes a picture again. It passes `--screenshot=<file>` and names a page: the first argument after `--` that does not start with `-`, otherwise `about:blank`. Before, Firefox's headless shell loaded the file path as the page, wrote nothing and aborted. A file already at the path is removed first, a directory there is refused, and a browser that ends without writing the file fails the command with `screenshot-missing` (exit 5).
- The test of the typecheck compiler failure also pins that it counts as an error of the run (0.62.0 already reports it on the file being checked).

### Maintenance

- CI runs the Windows suite as a job of its own in five shards (`windows-suite (1/5)` to `(5/5)`), because the whole suite no longer fits one 30-minute job there. `smoke (windows-latest)` keeps only the build and the smoke steps, and the ruleset does not require the new contexts until they are added to `scripts/setup-rulesets.sh`.
- Fixed: three failures of FireForge's own suite on Windows (paths in the overlay arguments, and the harness-timeout tree kill, which needs a process group and is skipped there).
- Tests that ordered their steps by elapsed time wait on state: the pool's waiter test, the merge-commit test of earlier passes and the `gate status --wait` test. The watch test no longer reaches a watchman the host has installed.

## 0.63.0

Commands on one host wait on each other far less, and a gate runs less of what a change cannot affect. A UI build takes no build slot and runs beside a quiet lane, one workspace runs several browsers at once under a host-wide browser budget, a control's proof falls only with what its test takes, a builder can run the tests a change affects, and `check` judges every declared control before a gate starts. The documents under `docs/` describe each feature in full.

Windows is a smoke-test platform: the suite runs there in CI, and no gate or browser run of this release was proven on it.

### Upgrading from 0.62

- Move every checkout on a host to 0.63 together: the browser budget and the retention of run directories only hold when every command on the host counts the same way.
- `fireforge check` has a new step `controls`. A project with `check.failOnSkipped` and no `gate.controls` fails on the skipped step: add `controls` to `check.skip`. An `assertions` label of a declared control that names neither a function of its test nor a message the test or what it loads can write is now a finding.
- A control's proof depends on fewer files, so the first gate after the upgrade judges every proof again by the new inputs; a proof whose inputs read differently is owed once.
- Test run logs and gate run records are kept by age with a count floor (`keepRunsHours`, default 24, beside `keepTestRuns` and `keepGateRuns` in `host.json`). A host that relied on the count alone keeps more for a day.
- A run of xpcshell tests gets a temporary directory of its own (`TMPDIR`, `TEMP`, `TMP`); `XPCSHELL_TEST_PROFILE_DIR`, which the harness never read, is no longer set.
- A browser that stops answering is ended once the harness reports `application timed out`, and its file is reported as timed out (`timedOut` in the results) instead of holding the run.
- `fireforge test` with `--affected` and nothing affected exits 0 (`affected=0 note=nothing-affected`); with neither paths, `--affected` nor `--gtest` it exits 8 as before.
- In a gate, `check` runs beside the build and the lanes. Its tools are load beside the lanes: a lane that times itself and is not declared `quiet` may need to be. A check that ends with an error (not a red step) now ends the gate after the build and the entries at work, where it ended the gate before the build.
- Output a script may branch on: `via=overlay|engine` on a control's verdict line and in its records, for a control that asked for a clone; `pref-pinned=<name>[,<name>]` on the verdict line of `test` and in a gate lane's line; `browsers=`, `chunk=` and `chunk-log=` on the verdict line of a run spread over browsers; `affected=<n>` first on the verdict line of `test --affected`; `scenes-small` in a lane's scene counts; `host.browsers` in `workspace list --json`; `pristineOrphans` in `workspace renew --json`.

### Gate

Waiting:

- A UI build (`mach build faster`) takes neither the build slot nor the quiet lock, and runs beside a quiet lane.
- A compile takes the quiet lock before its build slot, so it never holds a slot while it waits for a quiet lane. When the two are not free, a compile that `build`, `run` or `test` starts gives its workspace back while it waits, so other commands can lease it; it takes the workspace again, brought back to the checkout, before it compiles.
- A gate builds a further workspace whose build compiles nothing, and leaves out only one whose build would compile sources. A gate waiting for its workers (`--wait-workers`) goes on waiting after it left a workspace out; the line says which workspaces it does not take, so another command takes one of them at once.
- `gate.browsers` lets one workspace of a gate run several browsers at once: lanes and stress runs are cut into chunks (a lane's `browsers` caps it, `1` opts out) and run beside each other up to that number. Headed, quiet and native test entries run alone in their workspace. Default 1.
- A lane spread over browsers gives each chunk its own output directory (`chunk-<k>`): `{artifacts}` names it, `{lane}` names the lane's own, a validator that names `{artifacts}` runs once per chunk, and a red chunk is named with its log in the lane's line. The time such an entry waited (`waitedMs`) counts only the time none of its browsers was at work.
- `check` runs beside the build and the lanes of a gate. A full run and a controls-only run start `check` together with component deployment, the build and the lanes. The verdict is unchanged: a red check fails the gate (`gate-check-failed`, exit 1 when it alone is red) and nothing is verified. The check stays the first entry of the result, and its lines are printed as one block when it ends. The controls and `quiet` entries start once the check has ended. The staging file of a write another command has under way in the engine (a build replacing `mozconfig`) is no unmanaged change to `status`, which the check would otherwise report red beside a build.
- Fixed: two component deployments of one process into one workspace follow each other instead of the second waiting for the first's deployment lock.
- A gate entry with a window notes the least time since the host's last input (macOS) beside the load of a red, treats input during the entry as a disturbance, and runs such a red once more as it does for sleep.

Controls:

- A declared control's proof falls with what its test takes, not with its whole directory: the part of the directory's manifests that applies to the test, what that part installs, the scripts it loads (`head.js`, `head` entries, `loadSubScript` targets followed statically) and the files they name. A test added to the manifest, another test's table, or a head the test does not load no longer makes every control of the directory owed. Whatever cannot be read statically keeps the directory-wide inputs.
- A control on one component's file depends on that component, the fragments it includes and the components it names, not on every component.
- `gate.controlBaseline` (`invocation` by default, `file`, `run`): under `file` a lane that ran a control's test file among others in one browser or call stands as the control's baseline, in lane order; `run` makes every control run its own baseline.
- `fireforge check` judges every declared negative control without a workspace in the step `controls`: the diff reads, its paths are engine files, its hunks fit, its test exists.
- `fireforge control new <path>` writes a negative-control diff from the working tree (one asserted replacement or a neutered file), checks it the way `test --control` does, and never edits the checkout.
- A load from the running test's directory is placed among the support files installed beside the tests, and a load addressed by a top-level constant or passed into a `SpecialPowers.spawn` callback is followed, instead of counting the whole directory.
- A `moz.build` change counts for a control only where an entry can reach its test (a manifest list entry in its directory or above) or a module its diff patches. A module added to or removed from a list no longer owes the controls of tests that only import it.
- A `furnace.json` change counts only where it can reach the patched component; validation, token and typing keys and entries of unreached components that deploy elsewhere do not.
- Each owed control says which of its inputs changed and of what kind (its test, a manifest's own table or shared part, a loaded or named script, a support file, `moz.build`, `furnace.json`, a component, or the fallback with its reason). `scripts/replay-proofs.mjs` counts owed controls by cause per commit and over a range, as text and `--json`.
- Proof judgements and `--affected` read each directory and each script once per run.
- The declared controls are judged eight at once, in the `controls` step of `check` and before a gate waits for a workspace; findings and refusals keep the declared order.
- `gate.controlOverlay` (`off` by default, `on`) and `fireforge test --control <diff> --overlay <off|on>`: a negative control whose mutation changes only files the build installs into the application as links runs against a copy-on-write clone of the built macOS application bundle with the mutated files in place of their links. The engine is not written, nothing is built and nothing is put back, and a workspace of a gate runs up to `gate.browsers` such controls at once. Every other control, and every platform or volume without clones, runs in the engine as before; a full copy is never made. Only `caught` is taken from a clone: any other outcome runs once more in the engine. The way is recorded as `via=overlay|engine` on the verdict line, in the gate's entry, the results document and the control record.

Scenes:

- A scene that differs below the changed threshold is listed as a small difference in `scenes.html` and counted (`scenes-small`); a difference that is dense in one region counts as changed (64 pixels and 5 percent of their box).
- `gate.lanes[].scenes.renames` compares a scene renamed and changed at once as one changed row; entries that do not apply are findings.
- A lane that fails its validator writes its scene comparison, and no longer leaves the previous run's behind as the only one.

### Tests

- `fireforge test --browsers <n>` (and `test.browsers`) spreads the tests over up to `n` headless browsers at work at once in the one workspace the command holds. Each browser works through a chunk of the files with its own Marionette port, temporary folder, test list, upload directory and log; the run keeps one verdict. Default 1.
- `fireforge test --affected [--since <rev>] [--list]` runs the test files the change since `<rev>` (default: the merge base of HEAD and the verified commit) can affect, found without a workspace: files that changed, files whose manifest part, support files, heads and loaded scripts changed (the rule a control's proof uses), files a declared control that patches a changed file selects, and files a project maps with the new `test.affected` (a list of `{ paths, tests }`). `--list` prints them with the reason each is in and runs nothing; `--json` gives the same as data. A manifest change lists only the tests whose part differs (a new table lists only its test; `[DEFAULT]` lists all), and a `moz.build` change only the tests it can reach. It is feedback for builders; the gate's lanes remain the judge.
- `fireforge test` and a gate lane name a `--mach-arg --setpref` that a selected mochitest's manifest pins to another value: a warning, and `pref-pinned=` on the verdict line or the lane's line.
- Fixed: two xpcshell runs at once no longer share one profile folder.
- Fixed: two test runs of one process that asked for the shared port locks in the same instant could refuse each other with `lock-timeout` when the run did not wait.

### Workspaces and the host

- `host.json` takes `browserSlots`, a budget of test browsers at work at once on the host, over every project and checkout: each browser of a `fireforge test`, a control, a lane or a native test run holds one slot and waits in line when none is free. A gate lane declared `quiet` takes every slot, so no other browser runs beside it. Without the key nothing counts browsers.
- `workspace renew` and `--dry-run` name pristine repositories that no workspace and no worktree uses; `--prune-pristine` removes them.
- A source archive download that stalls or breaks is continued with a range request (up to three transfers per command, and by a later command), held to the same file by `If-Range`; the checksum still decides. The body of a transfer is held from the moment its answer is read: a runtime that collects an unread response could end it early, and the download then failed its checksum as an empty file.

### Build, Furnace and check

- A `moz.build` that only lists other test manifests or script modules no longer needs a full build: a UI build regenerates the build backend (`mach build-backend`) and installs them.
- `furnace remove` also removes the component's `customElements.js` entry and `jar.mn` lines, and `--dry-run` lists them.
- `fireforge check` writes each step's row when the step ends, also when stdout is a file or a pipe; the summary follows.

### Maintenance

- Fixed: sixteen test failures of FireForge's own suite on Windows (paths, regular expressions built from paths, git configuration values with backslashes, executable bits, process identity, signals). `userExcludesFile` returns a native path; `checkoutLacks` takes any path over 1,024 characters as a list the shell did not split, on every host.
- github/codeql-action 4.39.4 to 4.39.5.

## 0.62.0

Parallel sessions on one host stop reddening and delaying each other, and a gate spends its time on what a change can affect. Browser runs get ports of their own, the wait for a workspace is in arrival order, static checks get workspaces of their own, the lanes and controls of one gate run in several workspaces, a caught negative control is not run again while its inputs stand, slow entries move to a deep run, and a host that sleeps, fills its disk or is overloaded blocks an entry instead of failing it. The documents under `docs/` describe each feature in full.

### Upgrading from 0.61

- Move every checkout on a host to 0.62 together. Once a 0.62 command has made a static workspace, a 0.61 command refuses the whole pool; `fireforge workspace remove s1` from a 0.62 checkout lets 0.61 commands run again.
- Run `fireforge merge-driver install` once per repository: the driver command changed, and `doctor` warns until it is rewritten.
- `test` builds a stale build before it runs. Pass `--no-build` where the refusal (`build-stale`) is wanted.
- A test that judged nothing is no longer a pass. A file its manifest skipped, and a browser test file whose test tasks were all skipped with `add_task(...).skip(…)`, count as skipped (`skipped=`, `skipped-tasks=` on the verdict line; `files[].skipped`, `files[].skippedTasks` and the `summary` counts in the results document). A `test` run or a gate lane whose files were all skipped is red (`no-tests`, exit 5), and a run with a skipped file is no green baseline. The mochitest harness ignores `skip-if` for a file it runs alone, so a test that cannot judge skips its tasks with `.skip(…)` instead of returning early.
- A run of several xpcshell files reports `files=<n>` in place of `checks=<n>`: the harness keeps no per-assertion output for files it runs in parallel.
- `test.mochitestPorts` defaults to `auto`. A test that names a mochitest server port on `127.0.0.1` or `localhost` itself needs `"mochitestPorts": "fixed"`.
- A full gate runs only the declared controls without a standing proof. A proof, a recorded gate pass and the run `--resume` continues stand only for the FireForge build `fireforge version` prints, so the first gate after the upgrade runs every control once. `gate --all-controls` runs every control in the gate's scope. Push `refs/fireforge/controls` beside `refs/fireforge/verified` if other machines gate.
- Every declared control is judged before a gate waits for a workspace, the deep ones a landing gate leaves out included: a diff that no longer fits its file, or that leaves a JavaScript file unparseable, refuses the gate, in one refusal that names every such control.
- The controls of a gate run in two workspaces at once when a second built workspace is free, and the gate then holds two leases. `"controlWorkers": 1` under `gate` keeps them in turn.
- A second `gate` on a commit whose running gate ends red reports that result and runs nothing. Use `--resume` or `--fresh` to run.
- `gate`, `test --control` and `workspace add --build` start no work on a volume with less than `minFreeGb` free (`host.json`, default 10), and a gate starts none on a host whose short processes are slow (`host-slow`, exit 14; `slowCallMs` in `host.json`, `0` turns it off).
- On a file system with copy-on-write clones, the first `check` or `typecheck` clones a built workspace into a static workspace `s1`. `"staticWorkspaces": 0` in `host.json` turns that off; a `check.extraSteps` entry that reads the object directory needs it off, or `check --workspace <a built one>`.
- After a project moved to another Firefox, the first command that needs a build removes the pool workspaces left on the old one, and says so. `"workspace": { "renew": "manual" }` leaves that to `fireforge workspace renew`.
- A lane key `quiet` exists again with a new meaning (no compile on the host beside the lane). `migrate` still drops a `quiet` key from a 0.56 configuration.
- Stricter rules that can turn a project red: `observer-topic-naming` wants a topic that carries the binary name to start with it and be `<name>-<noun>-<verb>` to its end; `unlabelled-form-input` of `furnace validate` counts an `id` as a label only when a `<label for>` with text names it; a `patchLint.waivers` entry with `share` needs `max` and the rule `large-patch-lines`; a `# max-hits:` line of a console allow file needs a positive integer and an entry directly after it.
- The moz.build editor (`register`, `furnace remove`) refuses a multi-line list in which an item shares its line with other code, and a removal from a list holding anything but quoted strings; `jar.mn` insertion refuses an entry whose only place is inside a preprocessor conditional. `migrate --to-source` refuses (`migrate-destination-occupied`, exit 8) a `src/` or `.fireforge-sources/` that is not an empty directory and a `patches/` holding anything but the queue's own files.
- `config set`, `override` and `restore` take `--wait-lock` and wait up to two hours for their lock by default, where they gave up after 30 seconds.
- Exit codes and output a script may branch on:
  - `source-mode-required` exits 8 instead of 2; `engine-missing` exits 1 and `queue-blob-missing` 4 wherever they are raised.
  - A `test` start that gets no harness turn exits 15 (`lock-timeout`) and is not retried.
  - `check` exits 14 when no step failed and one could not judge (`check-inconclusive`), or when its workspace holds what a killed command left.
  - With `gate.deep` declared, a deep pass whose record cannot be written fails the gate and moves neither ref, and a gate or `gate status` that cannot read or write where the deep run stands stops with the error.
  - A command line of `check`, `test`, `gate` or `furnace validate` that does not validate writes `FIREFORGE-VERDICT: FAIL reason=invalid-argument`; the red verdict of `furnace validate` carries `reason=furnace-validation-failed`.
  - The `test`, control and gtest documents carry a boolean `pass` beside `verdict`.
  - On the gate's verdict line `reused`, `rerun`, `not-owed` and `controls-owed` name at most three IDs and then `+<n>` (`controls-owed=a,b,c,+143`); the JSON document lists every one.
  - `worktree clear` lists the new reason `nested`; `package --jobs` needs `--release`; a source-mode `export` refuses the patch-mode options; `--version` prints the version only beside `--verbose`.

### Gate

Landing gate and deep run:

- `"deep": true` on a lane, a stress run, a native test entry or a control leaves it out of a landing gate (`deep-left=<n>` on the verdict line). `fireforge gate --deep` runs the deep entries as well, also on a verified commit, and moves the new ref `refs/fireforge/deep` when it ends verified; `gate-deep-not-fast-forward` (exit 4) guards it as the verified ref is guarded.
- `gate.deep` says when a deep run is owed: `paths`, `commits`, `days`, a changed file that a deep lane or stress run covers (reason `entry`), a changed pin or FireForge, and while none has passed. `gate status` reports it (`deep` in JSON). `gate.deep.grace` is the number of days after which a landing gate runs the deep entries itself.
- A landing gate that runs the deep entries only because the grace ran out judges them as a deep run does: the commit is verified on its landing entries (exit 0), and a red deep entry leaves `refs/fireforge/deep` and the deep run owed (`deep=failed deep-red=<ids>` on the verdict line). `gate --deep` stays red on a red deep entry, and after such a gate runs only the deep entries that did not pass.
- `gate.lanes[].paths` and `gate.stress[].paths` name the repository paths that can affect a lane. A lane with `paths` runs only when a path changed since the verified commit matches; otherwise it is `not-owed`. `--all-lanes` runs every lane, and a `--lane` run ignores `paths`.
- `gate.acceptance[].paths` makes an acceptance owed only when a matching path changed. An acceptance that stands on a deep entry is owed only by a gate that ran the deep entries.

Controls that are carried:

- A caught control stands while its inputs are unchanged: its diff and declaration, the files the diff patches, its test and the head, support and manifest files in and around the test's directory, the FireForge build and the pinned Firefox. A gate does not run a control whose proof stands and lists it as `carried`. Proofs are shared by every worktree through `refs/fireforge/controls`; `gate status` names the changed inputs of a control that is owed.
- A control of a full gate takes a lane's green run of exactly its test file, in the same workspace and on the same build, as its baseline (`baseline=lane:<id>`).

Several workspaces:

- `gate.controlWorkers` (default 2) and `gate.laneWorkers` (default 1) are the most workspaces the controls, and the lanes, stress runs and native test entries, of one gate run in at once. A further workspace takes an entry only when its engine, prepared and built, is the same tree as the gate's own. Lanes are handed out longest first by their last recorded time, and each entry's output is printed whole when it ends.
- A gate that runs in fewer workspaces than configured says so in one line with who holds the others. `gate --wait-workers` waits for them in arrival order, bounded by `--wait-lock`.
- `"quiet": true` on a lane or stress run keeps every compile on the host away while it runs, through the host lock `quiet`; the quiet entries of one gate share it.

Scenes:

- A lane key `scenes` compares the PNG files a lane writes with those of the verified commit (`dir`, `tolerance`, `masks`, `volatile`). Each scene is same, changed, resized, added, removed or renamed; the lane's output gets `scenes.json` and a page `scenes.html`, and the verdict line carries `scenes-changed` (and `scenes-renamed`). The comparison never makes a lane red. A verified gate stores the scenes under `~/.fireforge/scenes/`.
- `scenes.acceptance` names an acceptance the comparison decides: it is owed exactly when a scene differs, `gate accept` records what was looked at, and the acceptance is owed again when the comparison in force names other scenes or files.
- `scenes.variants` lists the name suffixes of a scene's looks (`dark`, `forced`), and the page then shows a scene and its looks in one row. `fireforge scenes diff <before> <after>` makes the same comparison between two directories.

The host:

- `gate` and `test` hold the host awake while they work (`"keepAwake": false` in `host.json` turns it off). The gate watches for sleep, a lost network and a display that went off; an entry that ends red on a disturbed host runs once more and the second run decides, with a red on a host disturbed again `blocked` (`host`, `gate-host-disturbed`, exit 14). A red whose failing test files had all ended before the first disturbance stands and is not run again (`notExcused`).
- An entry is `blocked`, not red, when its browser could not start for the harness, a workspace setup step failed, the volume fell below `minFreeGb`, or the check could only not judge. A red, blocked or interrupted entry lists the other FireForge commands on the host and how slow the host was (`load.others`, `load.callMs`).

Running and following a gate:

- `gate --detach` starts the gate as the leader of a new session with its output in `.fireforge/gate/detached.log`, so it outlives the shell and the session that started it. `gate status --wait` follows a gate of the commit or a `gate --lane` run to its end; `gate status` names a run whose process is gone without a result (`died`), how the last `--lane` run ended (`feedback`) and every entry at work with its workspace.
- A plain `gate` continues the last run of the commit when that run judged nothing red (killed, or every failed entry blocked); `--fresh` continues none. A gate that waited for a running gate of the same commit reports what that gate recorded. A gate a signal ends records its entry as interrupted.
- An entry's `durationMs` is the time it ran, with its wait for a lock beside it as `waitedMs`. `gate.budgetMinutes` makes a gate that took longer say so with its three longest entries, and puts `duration-ms` on the verdict line.
- A `--lane` value may be a glob over `kind:id` (`'control:sidebar-*'`), and a `--lane` run replaces only the output directories of the entries it runs.
- A lane's `validate` also runs when the lane's tests ran to their end and some were red.
- `gate.gtest[]` declares native test entries. `gate.controls[].headed` runs a control's test with a window, and `gate.controls[].lane` gives it a declared lane's dispatch, environment and window.
- `gate accept` takes as evidence only an entry that ran in the recorded run under the gate as declared now, and records `user.name` as git resolves it.
- Fixed: a tree is no longer dirty for a file only the user's global ignore file excludes; a gate whose checkout changed while it waited records no pass; an ID that is also the name of an object property (`constructor`) works; a controls-only change is recognized in a project below the repository's top directory.

### Negative controls

- A control diff is read in any form tools write it (git's prefixes, swapped, none, `--relative`, plain `---`/`+++`), and a diff written against component sources or a shared CSS fragment is applied to the sources and deployed.
- `test --control` judges what needs no workspace before it waits for one: the diff, its paths, its hunks, the test files, a label that lists several test functions in one entry, and a mutation that leaves a JavaScript file unparseable.
- `--expect` and `gate.controls[].assertions` match an assertion's message or the name of the test function it failed in, the message of an uncaught exception (a timed-out `waitForCondition`), and an error an xpcshell task throws. A `wrong-red` control lists what went red per file (`control-red=`).
- `--allow <label>` and `gate.controls[].allowed` name reds the mutation may also produce, an xpcshell file's `Test timed out` included.
- `test --control <diff> --expect-green` runs the tests under the diff alone and passes when nothing is red (`control=held`): the fixed half of a race proof with one timing injection.
- A control is `caught` only when its failing assertions are all that went wrong; a crash, a timeout or an unfinished file beside them makes it `wrong-red`.
- An ad hoc `test --control` counts for a declared control only under the gate's plan of it, and a proof is shared only from a clean checkout.
- A mutation a killed command left applied is put back by the next command that takes the workspace, and a restore puts back file modes and removes the directories the mutation created.

### Tests

- Every run with mochitest files leases a Marionette port of its own, and each browser harness start takes a turn on the host, so two runs in two workspaces no longer race for ports or drive each other's browser. `--standalone` runs each mochitest file in an invocation of its own.
- A browser that could not start for the harness is retried on another port and then reads `inconclusive` (exit 14, `note=harness-startup`). Only a failure before any test started is retried; a crash after a test started runs once.
- `test --gtest <filter>` runs the engine's native googletest cases in a leased workspace, judged per test from the records the process writes.
- `test --throttle` runs the harness at background priority, and `test --profile-file <path>` copies a project file or directory into the mochitest profile.
- The results document times each task of a browser test file (`files[].tasks`), says when a file ended (`files[].endedAt`), and keeps a red's harness message for mochitests.
- A planned test file the object directory does not install yet has the test backend generated first (`test-install-failed` when it cannot be).
- The snapshot of an engine's working tree is made from a capture index kept in the engine's git directory, about two to three times faster on a Firefox tree.
- A test path that does not exist is refused before the wait for a workspace, and one argument that holds several paths is named as a list the shell did not split. A `MOZ_UPLOAD_DIR` the environment names is created before the harness starts.
- Fixed: a structured log counts as complete only with matched suite markers and no damaged line; a run that names a test by its full path no longer passes on another file of the same name; a run is recorded green only when every invocation passed at its first launch; a directory request takes the tests a manifest above it lists inside it.

### Workspaces

- The wait for a pool workspace is first come, first served, and the progress line says the place in line (`2nd of 5 waiting`); `workspace list --json` lists the `waiters`.
- A command leases by what it needs: `build`, `run`, `test`, `watch`, `package` and `gate` take a built workspace first; `typecheck`, `check`, `bootstrap` and `furnace validate` take a static one first. `workspace add <name> --static` creates a workspace that is never built (`staticWorkspaces` in `host.json`, default 2).
- `workspace.setup` in `fireforge.json` declares steps that run once in the engine of each workspace and again when their command or `inputs` change (`workspace-setup-failed`, exit 14).
- `workspace add --build` creates and builds a workspace within `maxWorkspaces` and `minFreeGb`; `--for <label>` records who asked, and `workspace remove --for <label>` removes every free workspace with that label.
- `fireforge workspace renew [--dry-run] [--no-build]` replaces the workspaces left on a Firefox the project no longer builds on, keeping any that is in use or holds work of its own; `workspace list` marks them `old`. `workspace.renew` (`auto` by default) lets a command that needs a build do it.
- `fireforge worktree list` shows every git worktree with its branch, whether it has landed, and the FireForge commands running from it. `fireforge worktree clear [--dry-run] [--idle-for <duration>]` removes the worktrees that are clean, idle and landed, with their merged branches; `worktree.clear: "after-gate"` runs it after a verified gate.
- A component deployment a killed command left half made is undone by the next command that takes the workspace.
- A pool workspace whose record this version cannot read is listed as `unreadable` and passed over instead of stopping every command; an unknown key in `host.json` is a warning.
- Fixed: a workspace name is validated before a path is built from it; `workspace add` and `renew` honour `--wait-lock`; a lock is released on a full disk; `workspace remove` keeps the lease's lock directory and removes a directory whose record is gone.

### Build and release

- A build marks its workspace as building until its record is written, so output a failed or killed build partly replaced is never tested as the earlier build.
- `package --release` replaces a symbolic link whose target is not collected with it by a copy (`materialized`), and fails on a dangling one (`release-output-dangling-link`).
- The post-build audit reads the locale sources of `jar.mn`; a failed build with `--disable-bootstrap` no longer hints at `fireforge bootstrap`; `download --force` carries the old engine's recovery snapshots into the new one.

### Source mode, Furnace and lint

- `fireforge upstream <path>` prints an upstream file as the pinned Firefox holds it, without a workspace; `--out <file>` writes it byte for byte and `--list` names a directory's entries.
- `override --update` changes the component, classification or decision record of an existing override record.
- A CSS fragment may include other fragments, each expanded once per stylesheet and a cycle refused.
- `furnace validate` reports a component file that deployment does not copy (`undeployed-file`) and a `chrome://global/content/elements/` URL nothing packages (`unpackaged-element-url`); it accepts a class derived from `MozLitElement` through the engine's `lit-utils.mjs`, and reads a tag a formatter wrapped.
- A `patchLint.waivers` entry takes `files`, globs that narrow the waiver to matching files of the group.
- A `check.extraSteps` step that ends on its timeout while the host was overloaded is `inconclusive`, not failed.
- The owned-files type pass gives a test the heads its manifest installs from another directory, reports a compiler exception as one error naming its program, and its shims know xpcshell's `add_task(properties, task)` and Lit's `mapped` option.
- `doctor` checks the merge driver git would run, and the driver falls back to git's own text merge when the FireForge it finds cannot merge.
- Fixed: `lint <paths>` judges waivers over the whole change set; a composite TypeScript project no longer fails with TS6379; `token-scale-vacuous`, multi-line `var()` references, commented-out `@import` and media queries are read correctly; a source-mode rebase takes a file mode one side changed; `register` and `wire` find the right `moz.build` and chrome package.

### Patch queue, CLI and migration

- `patch delete` and `retire` keep the patch when the applied record cannot be written; an export with `--order` and `patch compact` keep every patch where it belongs; a deleted file a patch created reads `missing`.
- `--json` written before a subcommand's name reaches the subcommand (`gate --json status`), and `reset --json` writes its document also when the answer is no.
- An interrupt waits for a running `git` up to two minutes before it undoes and releases; a command writing to a slow pipe exits without a ten-second wait; `doctor --recover` recovers a journal whose writer's PID was reused.
- `migrate --to-source` keeps the configured `patchLint.waivers`, and both migrations judge a clean tree as the gate does.

## 0.61.0

Negative controls and the gate cost less when several sessions share a host, and a round of fixes from two code reviews and an audit of parallel work.

### Gate and negative controls

- `gate --lane 'control:*'` (and `lane:*`, `stress:*`, `run:*`) runs every declared entry of a kind in one workspace with a verdict per entry. The restored engine is built once for all controls instead of after each.
- Every negative control run (the gate, a feedback run, `test --control`) is recorded in `.fireforge/gate/controls.json`: the diff, the tests and assertions, the tree it ran against and what went red. `gate status` and every gate summary list the declared controls that are owed a run, each with its reason (`never-run`, `changed`, `tree-changed`, `missed`, `wrong-red`, `not-caught`), as `controls` and `owed` in JSON and `controls-owed=` on the verdict line. This informs and never changes an exit code.
- A commit that changes only documents, declared control diff files and `gate.controls` keeps the proof of the product code: the gate runs `check`, the build and the changed controls, reports `basis=controls`, and moves the verified ref when they pass.
- `gate --resume` skips the entries that passed in the last full run of the same commit, tree, version and gate declaration, a killed run included, and marks them `reused` in the report, the verdict line and JSON. `check` and the build always run again.
- A recorded pass stands, and `--resume` reuses entries, only while every control diff and console allow file the gate names holds what it held, so a file git ignores cannot change under a proof.
- `gate status` shows each gate running in the checkout: its PID, since when and the entry it is on (`running` in JSON). A running gate records each entry in `progress.json` beside its artifacts as it ends.
- A second `gate` on a commit that already has a running gate waits for it and reads its recorded result, and two gates no longer delete each other's logs. A feedback run uses `feedback-1/` and so on while `feedback/` is in use.
- A gate entry that could not run because a lock did not come free, or whose engine changed under it, is reported as `blocked`, and a gate with nothing else red exits 15 or 14 instead of 5.
- A red, blocked or interrupted gate entry notes the host load against the CPU count and, when the load was high, the busiest process outside the command.
- The documents-only gate fails with `gate-tree-moved` (exit 14) when the checkout moved while its `check` ran.
- `workspace list --json` reports for each workspace, the patch-mode engine, the display lock and the build slots who holds them (PID, checkout, command, since when) and who waits, without taking a lock.

### Tests

- A green run of a requested `.html` or `.xhtml` test is no longer failed as "nothing ran under that path".
- Console text that looks like a harness failure no longer turns a run red when the structured log is complete and green and the harness exited 0.
- A run whose structured log never ended its suite no longer passes on recognised teardown noise or on a green summary beside a non-zero exit; it is a crash.
- A red run lists each file's failing assertions and messages, up to 10 per file and 400 characters each, and the harness's message for a file that ended unexpectedly, in the results document and the printed lines.
- A leftover holding a harness port is terminated only when it is a harness process of this workspace or carries the engine marker. One that cannot be terminated refuses the run with `port-busy` instead of waiting forever.
- A smoke start passes only when the browser printed a line after mach logged starting it. Python warnings and tracebacks of the launcher no longer count as the browser having started.

### Furnace

- A source-mode `furnace apply --dry-run`, `furnace status`, `furnace diff` and `furnace override` no longer deploy the components into the workspace before answering.
- A checkout without `furnace.json`, or with fewer components, takes away what another checkout deployed into the shared pool workspace, its `jar.mn` and `customElements.js` entries included.
- A file that moves between components with identical bytes is no longer deleted when its old component is removed.
- `furnace diff` shows pending removals: a dropped file, a component no longer in `furnace.json`, and an override file going back to upstream.
- A `--dry-run` of `furnace create`, `rename` and `remove` lists the same files as the real operation, the generated tag map and jsconfig included.

### Registration and editing

- `register`, `wire` and `token add` read and plan under the edit lock, in both modes, so two commands started together both land in the same file. An edit planned over a file that has since changed is refused with `tracked-file-moved` and writes nothing.
- moz.build edits refuse a list that holds anything but quoted strings (a variable, a call, a concatenation) instead of dropping it, and keep each existing literal's quotes and a trailing comment. moz.build and test-manifest edits refuse a value containing a quote, a backslash or a line break.
- `wire` finds the subscript loader and the init and destroy methods from the syntax tree, refuses an ambiguous `onLoad` or `onUnload` and a reserved-word expression such as `class.init`, and checks that the edited script still parses.
- Import discovery ignores import-looking text in strings and takes only the values of a `defineESModuleGetters` map.

### Lint and typecheck

- `typecheck` reports a relative import that names no file as an error and an unresolved package import as a warning. URL imports (`resource:`, `chrome:`, `moz-src:`) stay unreported.
- A missing file named by a `/// <reference path>` inside a configured shim fails the run, naming the file and the shims that led to it.
- A project that inherits `checkJs: false` through `extends` is skipped with a warning and reports zero files checked.
- A configured `paths` mapping wins over matching a created module by file name.
- An unreadable or unwritable lint cache is a cache miss with one warning.

### Queue, recovery and storage

- `doctor --recover` undoes an interrupted run only while holding the lock of what it changed, and lists the journals it left alone.
- Queue and engine commands undo an interrupted earlier transaction before they read the queue.
- Recovery after a crash refuses to overwrite a file edited by hand after a build or git step of the interrupted transaction had completed.
- Applying a queue state that turns a directory into a file, or a file into a directory, works.
- `export` refuses an output directory holding files the generated queue does not account for, keeps the previous queue until the new one is in place, and puts it back when the replacement fails.
- A cached pristine source is used only while what was recorded at its import meets the project's pin; otherwise commands stop with `pristine-unsatisfied` and `download` verifies it again from the cached archive.
- `rebase --to --dry-run` applies the queue with the same reduced context as the real rebase and lists each patch as `applied-clean`, `applied-fuzz` or `failed`.
- `rebase --to` counts a deleted queue-owned file as an unexported edit and checks again under the exclusive lock just before it replaces `engine/`.
- `watch` retries a failed refresh with growing pauses without another edit, and follows executable-bit changes.
- A release collects every declared output before it touches the output directory, places outputs and `release.json` together, refuses an output directory inside its object directory, and records the pin's candidate.
- A command that exits before its timeout is no longer reported as timed out because its cleanup ran long. Stream downloads write every byte when the file system accepts a write in pieces. A `__proto__` key in a JSON document is kept as data. Adding a scoped lint ceiling to a patch keeps the ceiling of the other share.

### Docs

- `docs/gate.md` covers a gate that outlives the session that started it, `--resume` and the control record; `docs/workspaces.md` covers landing parallel work through one integrating session.
- The `lint` help and `docs/quality.md` state that `lint` runs FireForge's own rules and not ESLint or `mach lint`; the `furnace create` help states that registration is written at deployment.

### Maintenance

- CI, Security and Dependency Review run for merge queue candidates.
- The release workflow never runs twice at once, skips the publish when the version is already on npm, skips the tag when origin has it, and pushes the version commit and the tag in one atomic push, so a failed release can be run again.

## 0.60.1

A rework of the whole tool. The two ways of storing a fork stay (patch mode and source mode), and the daily commands (`status`, `lint`, `typecheck`, `check`, `build`, `test`, `run`) mean the same and take the same flags in both. Source mode no longer routes work through a host daemon: there are no jobs, slots, supervisor or proof ledger. The code base is about 49,000 lines instead of 164,000, and the command line has 66 commands and subcommands with 94 distinct flags, against 126 and 261. Upgrading needs configuration changes and one full rebuild; [Upgrading from 0.56](#upgrading-from-056) lists every removed command, flag and key with its replacement, and the steps for each mode.

### Upgrading from 0.56

`fireforge.json` keys that no longer exist are refused (exit 2) with the nearest known key, so a project does not run until `fireforge migrate` converts it. The tables say what replaces each command, flag and key.

#### Commands

| 0.56                                                       | 0.60.1                                                                                                               |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `config <key> [value]`                                     | `config get <key>`, `config set <key> <value>`                                                                       |
| `source set --version ... --product ... --sha256 ...`      | `rebase --to <version> [--product ...] [--sha256 ...] [--candidate ...]`, which also downloads and moves the changes |
| `export-all`                                               | `export --all --name <name>`                                                                                         |
| `park`                                                     | none; `discard` saves a recovery snapshot of what it throws away                                                     |
| `tree create\|exec\|list\|remove`                          | none; use git worktrees of a source-mode project ([docs/workspaces.md](docs/workspaces.md))                          |
| `patch tier <patch> <tier>`                                | `patch set <patch> --tier branding\|none`                                                                            |
| `patch lint-ignore`                                        | `patch set <patch> --lint-ignore <rule> [--max <n>] [--reason <text>]`, `--remove-lint-ignore <rule>`                |
| `patch staged-dependency`                                  | `patch set <patch> --staged-dependency <file>:<creates>`, `--remove-staged-dependency`                               |
| `patch body`                                               | none; `git -C engine diff` shows the engine against pristine                                                         |
| `patch stage`                                              | none; `git add patches/`                                                                                             |
| `patch reserve`                                            | none; `patch retire` keeps a deleted patch's order taken                                                             |
| `lint cache clear`                                         | none; the type-check cache validates every entry against file digests                                                |
| `furnace deploy`                                           | `furnace apply`; `build`, `run`, `test`, `package`, `watch` and `gate` deploy on their own                           |
| `furnace init`                                             | none; `furnace.json` is created on the first Furnace edit                                                            |
| `furnace list`, `furnace scan`                             | `furnace status`                                                                                                     |
| `furnace refresh`, `furnace sync`                          | none; `furnace validate` reports `override-base-version-drift`, `furnace diff` shows the override against stock      |
| `furnace preview`, `furnace chrome-doc create\|remove`     | none                                                                                                                 |
| `authored capture`, `authored validate`, `authored prune`  | none; commands read the working tree directly and keep no snapshots                                                  |
| `authored materialize`                                     | none; every workspace command materializes before it starts                                                          |
| `authored status`, `authored delta`                        | `status`; `status --groups` lists the groups by ID                                                                   |
| `authored lint`, `authored typecheck`, `authored verify`   | `lint`, `typecheck`, `verify`                                                                                        |
| `authored override`, `authored restore-upstream`           | `override`, `restore`                                                                                                |
| `authored export-queue --snapshot ... --out <dir>`         | `export [--out <dir>]`                                                                                               |
| `authored migrate --out ... --verify`                      | `migrate --to-source` (in place, on a committed tree)                                                                |
| `authored refresh ...`                                     | `rebase --to <version>`                                                                                              |
| `authored pristine fetch`                                  | `download`                                                                                                           |
| `authored merge-install`, `authored merge-driver`          | `merge-driver install` (git runs the driver itself)                                                                  |
| `host init`                                                | none; the first workspace command creates workspace `w1`; `workspace add` adds more                                  |
| `host status`                                              | `workspace list`, `doctor`                                                                                           |
| `host prune`, `host upgrade`                               | none                                                                                                                 |
| `slot create [--from <slot>]`                              | `workspace add <name> [--from <name>]`                                                                               |
| `slot list`                                                | `workspace list`                                                                                                     |
| `slot remove`                                              | `workspace remove <name>`                                                                                            |
| `slot restore`, `slot audit`                               | `workspace repair <name>`                                                                                            |
| `slot prepare`, `slot qualify-native`, `slot refresh-deps` | none; leasing materializes, `bootstrap` installs toolchains                                                          |
| `job run --check`                                          | `check`                                                                                                              |
| `job run --build ui\|full`                                 | `build --ui`, `build`                                                                                                |
| `job run --test <path>`                                    | `test <path>` (`--build` to build first)                                                                             |
| `job run --run`                                            | `run`                                                                                                                |
| `job run --release`                                        | `package --release`                                                                                                  |
| `job watch`                                                | `watch`                                                                                                              |
| `job submit\|wait\|status\|list\|logs\|cancel\|host-clear` | none; commands run in the foreground, Ctrl+C stops them, `test` prints its log path                                  |
| `prove`, `prove run`                                       | `gate`                                                                                                               |
| `prove accept`                                             | `gate accept <id> --note <text>`                                                                                     |
| `prove status`                                             | `gate status`                                                                                                        |
| `prove publish`                                            | none; a passing `gate` moves `refs/fireforge/verified` itself                                                        |
| `prove plan`, `prove waive`                                | none; `gate --lane <id>` runs entries for feedback                                                                   |

The global `--ignore-corrupt-tree-marker` is gone with `tree`.

#### Flags of commands that remain

Flags not listed kept their name and meaning. Every command that works in a workspace takes `--workspace <name>` and `--wait-lock <seconds>`; the default wait is two hours.

| Command                        | 0.56                                                                                                                                                                                                                                                                 | 0.60.1                                                                                                          |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `setup`                        | `--force`, `--yes`                                                                                                                                                                                                                                                   | removed; setup refuses a directory with `fireforge.json`. `--mode patches\|source` added                        |
| `config`                       | `--force`                                                                                                                                                                                                                                                            | removed                                                                                                         |
| `download`                     | `--yes`                                                                                                                                                                                                                                                              | removed; `--force` replaces `engine/` after a recovery snapshot                                                 |
| `build`                        | `--brand`                                                                                                                                                                                                                                                            | removed; select branding with `--with-branding` in `configs/common.mozconfig`                                   |
| `build`                        | `--keep-log`, `--refuse-unexported-drift`, `--rewrite-mozinfo`, `--wait-browser`                                                                                                                                                                                     | removed; an object directory configured for another path is removed and the build starts from nothing           |
| `run`                          | `--no-purge-caches`                                                                                                                                                                                                                                                  | removed. `--build` and `--screenshot` added                                                                     |
| `package`                      | `--recipe release`                                                                                                                                                                                                                                                   | `--release`                                                                                                     |
| `package`                      | `--brand`, `--allow-stale-build`                                                                                                                                                                                                                                     | removed; `--build` builds first. `--out` and `-j, --jobs` added                                                 |
| `test`                         | `--headless`                                                                                                                                                                                                                                                         | the default; `--headed` shows the browser                                                                       |
| `test`                         | `--negative-control`                                                                                                                                                                                                                                                 | `--control <diff> --expect <assertion>`                                                                         |
| `test`                         | `--restart-between-tests`                                                                                                                                                                                                                                            | `--standalone`                                                                                                  |
| `test`                         | `--shard-size <n>`                                                                                                                                                                                                                                                   | `--shard` (default, one browser per file) or `--no-shard` (one browser)                                         |
| `test`                         | `--auto-ports`                                                                                                                                                                                                                                                       | `test.mochitestPorts: "auto"`                                                                                   |
| `test`                         | `--reap-orphans`, `--kill-stale-marionette`, `--wait-port`                                                                                                                                                                                                           | removed; leftovers of the workspace are reaped and foreign port holders waited for automatically                |
| `test`                         | `--allow-stale-build`, `--allow-stale-components`, `--furnace-apply`, `--no-furnace-apply`, `--build-only`                                                                                                                                                           | removed; components are always deployed, a stale build is refused or built with `--build`; `build` builds alone |
| `test`                         | `--auto`, `--canary`, `--doctor`, `--extend-coverage`, `--full-output`, `--generic-mach-test`, `--harness-retries`, `--jobs`, `--marionette-port`, `--perf-samples`, `--pgid-file`, `--profile-file`, `--refuse-unexported-drift`, `--shared-lock`, `--wait-browser` | removed. `--env NAME=VALUE` added                                                                               |
| `status`                       | `--fail-on`, `--allow`, `--fail-on-unknown`                                                                                                                                                                                                                          | `check.status.failOn` and `check.status.allow`; `status --check` fails on anything pending                      |
| `status`                       | `--raw`, `--summary`, `--ownership`, `--include-ownership`, `--unmanaged`, `--lock`, `--patches`, `--test-coverage`                                                                                                                                                  | removed; `status --json` lists every owned path with its group                                                  |
| `lint`                         | `--report <path>`                                                                                                                                                                                                                                                    | `--json`, or `check.lintReport` inside `check`                                                                  |
| `lint`                         | `--patches`, `--since`, `--only-introduced`, `--notices`, `--no-cache`                                                                                                                                                                                               | removed                                                                                                         |
| `verify`, `check`              | `--patches`                                                                                                                                                                                                                                                          | removed                                                                                                         |
| `check`                        | `--jobs`                                                                                                                                                                                                                                                             | removed. `--workspace` and `--wait-lock` added                                                                  |
| `typecheck`                    | `--source-files`                                                                                                                                                                                                                                                     | removed; the owned files are always checked                                                                     |
| `doctor`                       | `--repair-patches-manifest`, `--repair-files-affected`, `--repair-furnace`, `--allow-metadata-loss`, `--clear-resolution`, `--post-rebase-audit`, `--dry-run`, `--wait-lock`                                                                                         | `--recover` undoes interrupted changes; the rest removed                                                        |
| `import`                       | `--dry-run`, `--yes`                                                                                                                                                                                                                                                 | removed; `verify` checks that the queue replays                                                                 |
| `discard`                      | `--dry-run`, `--to-upstream`, `--yes`                                                                                                                                                                                                                                | removed; a recovery snapshot keeps what is discarded                                                            |
| `reset`                        | `--dry-run`                                                                                                                                                                                                                                                          | removed                                                                                                         |
| `resolve`                      | `--yes`                                                                                                                                                                                                                                                              | removed                                                                                                         |
| `export`                       | `--category`                                                                                                                                                                                                                                                         | the first word of `--name` is the category                                                                      |
| `export`                       | `--lint-ignore`                                                                                                                                                                                                                                                      | `patch set --lint-ignore`, or `patchLint.waivers`                                                               |
| `export`                       | `--dry-run`, `--skip-lint`, `--allow-overlap`, `--allow-stale-furnace`, `--exclude-furnace`, `--force-unsafe`, `--supersede`, `--yes`                                                                                                                                | removed. `--all` and, in source mode, `--out` added                                                             |
| `re-export`                    | `--tier`, `--lint-ignore`                                                                                                                                                                                                                                            | `patch set --tier`, `patch set --lint-ignore`                                                                   |
| `re-export`                    | `--scan-file`, `--scan-files`                                                                                                                                                                                                                                        | `--scan`                                                                                                        |
| `re-export`                    | `--files`, `--exclude-hunks`, `--hunks-from`, `--expect*`, `--adjacent-ignore*`, `--allow-shrink`, `--allow-stale-furnace`, `--declarations-out`, `--force-unsafe`, `--no-cache`, `--refuse-adjacent-unmanaged`, `--refuse-foreign-drift`, `--skip-lint`, `--yes`    | removed; an edit to a file several patches change goes to the last re-exported one                              |
| `rebase`                       | `--max-fuzz`, `--yes`                                                                                                                                                                                                                                                | removed. `--to`, `--product`, `--sha256` added                                                                  |
| `patch rename`                 | `--to <name>`, `--category`, `--description`, `--order`                                                                                                                                                                                                              | `patch rename <patch> <name>`; `patch set --description`; `patch reorder`                                       |
| `patch reorder`                | `--to`, `--from`, `--through`, `--shift`, `--map-out`                                                                                                                                                                                                                | `--order <n>`, `--before <patch>`, `--after <patch>`                                                            |
| `patch split`                  | `--files`, `--category`, `--declarations-out`, `--map-out`, `--skip-lint`                                                                                                                                                                                            | files as arguments: `patch split <patch> <files...> --name <name>`                                              |
| `patch move-files`             | `--file`, `--scan-file`, `--create`, `--category`, `--description`, `--order`, `--retire-empty`, `--declarations-out`, `--skip-lint`                                                                                                                                 | `patch move-files <from> <to> <files...>`; an emptied source is removed                                         |
| `patch delete`, `patch retire` | `--delete-created`                                                                                                                                                                                                                                                   | removed; `discard` the files afterwards                                                                         |
| `patch *`                      | `--dry-run`, `--force-unsafe`, `--yes`                                                                                                                                                                                                                               | removed; operations that would change the produced tree are refused                                             |
| `furnace apply`                | `--force`, `--watch`                                                                                                                                                                                                                                                 | removed; `watch` follows component edits                                                                        |
| `furnace create`               | `--with-tests`, `--xpcshell`, `--test-style`, `--test-dir`                                                                                                                                                                                                           | `--tests browser-chrome\|mochikit\|xpcshell`                                                                    |
| `furnace create`               | `--allow-prefix-mismatch`                                                                                                                                                                                                                                            | removed; change `componentPrefix` instead                                                                       |
| `furnace override`             | `--type css-only\|full`                                                                                                                                                                                                                                              | `--css-only`                                                                                                    |
| `furnace remove`               | `--yes`                                                                                                                                                                                                                                                              | removed; `--dry-run` shows what would change                                                                    |
| `furnace validate`             | `--fix`                                                                                                                                                                                                                                                              | removed                                                                                                         |
| `wire`                         | `--subscript-dir`, `--target`                                                                                                                                                                                                                                        | `wire.subscriptDir`, `wire.domTarget` in `fireforge.json`                                                       |

#### Configuration

| 0.56                                                                                                     | 0.60.1                                                                                                                     |
| -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `sources: { schemaVersion, mode: "authored", root, metadataRoot, pristineCommit }`                       | `"mode": "source"` and `source: { root, metadataRoot, pristineCommit }`                                                    |
| no `sources` block                                                                                       | `"mode": "patches"` (the default; may be left out)                                                                         |
| `proof.gate.{build, lanes, stress, controls, runs, acceptance}`                                          | `gate.{build, lanes, stress, controls, runs, acceptance}`                                                                  |
| `proof.noneRoutes`                                                                                       | `gate.documents`                                                                                                           |
| `proof.mainBranch`, `proof.consumerLimit`, `proof.gate.mode`, `proof.gate.check`                         | removed                                                                                                                    |
| lane `owns`, `quiet`, `args`, `keepAwake`, `holdFront`, `throttle`; `validate.footprint`                 | removed                                                                                                                    |
| stress `context`                                                                                         | removed                                                                                                                    |
| control `compiled`, `always`                                                                             | removed; a control builds what its mutation needs and always runs                                                          |
| run `args: ["--smoke-exit", "20", "--headless", "--console-allow-file", "f", "--", "-url", "about:"]`    | `{ "smokeExit": 20, "headless": true, "consoleAllowFile": "f", "args": ["-url", "about:"] }`                               |
| run `quiet`, `env`, `uploadDir`, `keepAwake`                                                             | removed                                                                                                                    |
| acceptance `owns`                                                                                        | removed                                                                                                                    |
| `slots` (`dependencyCaches`)                                                                             | removed                                                                                                                    |
| `test.canaryPath`, `test.canaryTimeoutSeconds`, `test.reapOrphans`, `test.lockMode`, `test.furnaceApply` | removed; `test.mochitestPorts` stays, `test.harnessFailurePatterns` added                                                  |
| `check.extraSteps[].command` as a shell string, `cwd`, `footprint`                                       | `command` as an argument vector run from the project root without a shell; `engine: true` for a step that reads the engine |
| `check.extraSteps[].timeout` unbounded by default                                                        | default 600 seconds                                                                                                        |
| `check.timeout`, `check.timeouts`, `check.status.failOnUnknown`                                          | removed                                                                                                                    |
| `check.skip` steps                                                                                       | adds `token-lint`                                                                                                          |
| `patchLint.jsdocClassMethods`                                                                            | `patchLint.rules["jsdoc-class-method"]`                                                                                    |
| `patchLint.chromeScriptJsDoc`                                                                            | `patchLint.rules["chrome-script-jsdoc"]`                                                                                   |
| `patchLint.testAssertionFloor`                                                                           | `patchLint.rules["test-needs-assertion"]`                                                                                  |
| `patchLint.forwardRegistration`                                                                          | removed; `forward-registration` always runs in patch mode, its severity set in `patchLint.rules`                           |
| `patchLint.prettier`                                                                                     | removed; run Prettier as a `check.extraSteps` entry                                                                        |
| `<metadataRoot>/waivers.json` (source mode)                                                              | `patchLint.waivers`, and `exportQueue.componentTiers` for tiers                                                            |
| `<metadataRoot>/policy.json`, `cutover-map.json`, `legacy-manifest.json` (source mode)                   | removed; a scope rule `policy.json` retired is dropped, and created files are judged file by file, not by group size       |
| `history.path`                                                                                           | removed                                                                                                                    |
| `patchPolicy.mutationMode: "force"`                                                                      | `"error"`                                                                                                                  |
| no `license` key (it meant `MPL-2.0`)                                                                    | `"license": "MPL-2.0"`, written out; the default is `EUPL-1.2`                                                             |
| `patchPolicy.scopeRules[].category`, `.filenamePattern`                                                  | `patchPolicy.scopeRules[].group`, a regular expression over group IDs                                                      |
| `wire` with `subscriptDir`                                                                               | adds `domTarget`                                                                                                           |

The severity keys take `off`, `warning` or `error` in 0.56 and `off`, `notice`, `warning` or `error` in `patchLint.rules`.

A `scopeRules` entry with `category: "ui"` becomes `{ "group": "^\\d+-ui-", "files": [...] }`; one with `filenamePattern: "X"` becomes `{ "group": "X", ... }`. The expression runs over group IDs: patch file names in patch mode, and in source mode the names `status --groups` lists ([docs/source-workflow.md](docs/source-workflow.md#groups)).

A source-mode override record carried `schemaVersion`, its own `path` and the archive digest `base.pin`. A record holds `kind`, `base` (`commit`, `blob`, `mode`), `component`, `classification` and `adr`; the path is the record file's location. The component is kept as written. The merge driver `fireforge-authored` is `fireforge`.

#### Steps

1. With 0.56, let running jobs finish (source mode) or finish any paused import or rebase and capture every edit (patch mode), and commit everything.
2. Install 0.60.1 (`npm install --save-dev @hominis/fireforge@0.60.1`) and run `npx fireforge migrate`. In source mode it also applies the decisions of `policy.json`, turns `waivers.json` into `patchLint.waivers` and `exportQueue.componentTiers`, and deletes `waivers.json`, `policy.json`, `cutover-map.json` and `legacy-manifest.json`. A scope rule `policy.json` retained as a path scope is a blocker.
3. When no checkout uses the old merge driver any more: `git config --remove-section merge.fireforge-authored`.
4. Finish the configuration by hand where the old keys had no mechanical equivalent:
   - `check.extraSteps`: set `"engine": true` on every step that reads engine files; it then runs holding a workspace, with `FIREFORGE_ENGINE` naming the engine. A command that used shell syntax runs as `["sh", "-c", "..."]`.
   - `gate` validators: the harness uploads into `{artifacts}/upload`, so an argument that names an uploaded file needs that directory (`migrate` names each such validator).
   - `gate`: lanes that `owns` restricted to some paths, and acceptances with `owns`, apply always; use `gate.documents` for the commits that need `check` alone.
   - `patchLint.prettier` is gone: run Prettier as a `check.extraSteps` entry.
   - A patch-mode project that had no `license` key: add `"license": "MPL-2.0"` to keep the header `lint` expects.
5. Build. In source mode the first build creates a workspace and builds it in full; `workspace add` adds more. In patch mode replace `engine/` with a checkout of the pin and convert the manifest at once:

   ```sh
   npx fireforge download --force
   npx fireforge import
   npx fireforge build
   npx fireforge re-export --all --stamp
   ```

   The old `engine/obj-*` directory can be deleted.

6. Host state. 0.56 kept its coordinator, slots, job artifacts and frozen toolchains under `~/.fireforge/host/` and `~/.fireforge/toolchains/`, and the download cache in each project's `.fireforge/cache/`. A pristine repository 0.56 left under `~/.fireforge/pristine/` serves the pin as it is, so nothing is downloaded and `source.pristineCommit` does not change (a release-candidate pin 0.56 filed without its `candidate` is used when its record and `firefox.sha256` name the same archive). Builds held in slots are not reused. To keep a download on a host without the pristine repository, move the archive together with its `<archive>.json` record from the project's `.fireforge/cache/` to `~/.fireforge/cache/`: the cache takes an archive only with a record that describes it, and otherwise downloads it again. Once no 0.56 command or supervisor runs on the host and the first build has passed, delete `~/.fireforge/host`, `~/.fireforge/toolchains` and any pristine donor created with `authored pristine fetch --out <dir>`.

### Workflow

- `fireforge.json` takes `"mode": "patches"` (the default) or `"mode": "source"` with a `source` block (`root`, `metadataRoot`, `pristineCommit`). `setup --mode` creates either.
- `download` imports the pinned archive as one commit into a pristine repository per pin under `~/.fireforge/pristine/`, the same commit on every host, and checks the archive's SHA-256 against `firefox.sha256` or Mozilla's `SHA256SUMS` every time. In patch mode `engine/` is a checkout of that commit.
- Source mode builds and tests in workspaces from a per-host pool under `~/.fireforge/workspaces/`. A command leases one for its duration (preferring the one its checkout used last, so the object directory stays warm), brings it to the checkout's `src/` by writing only the paths that differ, and releases it. Parallel sessions are git worktrees, each leasing its own workspace. When all are leased a command waits, naming the holders, up to `--wait-lock` (default two hours).
- Materialization changes an engine file only when it holds bytes FireForge can account for; anything else is reported as `materialize-drift` with `workspace repair <name>` as the fix.
- Commands that read owned changes (`status`, `verify`, `lint`, `export`) read `src/` and the pristine repository directly, with no capture, snapshot or slot.
- Two host locks apply in both modes: `display` (one browser window at a time) and `build` (`buildSlots` concurrent compiles, from `~/.fireforge/host.json`, default 1).
- Every lint, policy and typecheck rule is defined over the owned changes, so a rule means the same whichever mode produced them. In source mode the files Furnace deploys are judged with the owned files, one group per component, and the patch-size rules judge components of upstream changes; created files answer to `file-too-large`.
- Leasing a pool workspace deploys the checkout's components after materializing it, and `typecheck` reads its projects with the engine at `engine/` beside the project's files, so a `jsconfig.json` in the engine that names project files (the paths Furnace writes among them) resolves wherever the workspace is.
- A pristine repository an earlier version stored for the same archive is used as it is; the archive imports as the same commit in both versions.
- `gate` replaces `prove`: on a clean committed tree it runs `check`, a build, and the declared lanes, stress runs, negative controls and smoke starts in one workspace, reports every entry, and moves `refs/fireforge/verified` fast-forward only when all pass and every declared acceptance is recorded. A commit that changes only `gate.documents` paths needs `check` alone.
- The object directory is `obj-fireforge` inside every engine and belongs to the path it was configured at. `workspace add --from` clones a workspace's engine without its builds, and `build` removes an object directory configured for another path and builds from nothing; `build --rewrite-mozinfo` is gone, because a relocated object directory keeps reading and linking from the directory it was built in.

### Commands

- `migrate` upgrades a project of the previous format in place, in either mode: the `fireforge.json` keys, the override records, `waivers.json` and `policy.json`, the merge driver and `MOZ_OBJDIR` lines, as one journaled change on a committed tree that ends with `verify`. It lists everything it rewrote or dropped and stops before writing when anything needs a decision. `migrate --to-source` is the conversion of a patch queue to source mode.
- `status --groups` lists every group by the ID that waivers, scope rules and reserved exceptions name it by. In source mode an ID is the component, the `exportQueue` group, `created-<directory>` or the Furnace component, used as written; nothing is prefixed, and an export's numbering is no part of it.
- New: `workspace list|add|remove|repair`, `override`, `restore`, `migrate`, `merge-driver install`, `gate`, `gate accept`, `gate status`, `patch set`, `config get|set`, `version`.
- `export` captures edits into a new patch in patch mode (`--all` replaces `export-all`) and writes the generated patch queue in source mode (`--out`), proven to replay to the tree the checkout builds.
- `rebase --to <version>` downloads the version, writes the pin and moves the project: patch mode re-applies the queue with reduced context (`--continue`, `--abort`, `--dry-run`, `--force`); source mode merges every owned file three ways and leaves conflicts as git leaves them. It replaces `source set`, `download --force` plus `rebase`, and `authored refresh`.
- `test` dispatches mochitest files one browser each by default (`--no-shard`, `--standalone`), runs negative controls with `--control <diff> --expect <assertion>`, and takes `--env`. Leftovers of earlier runs of the workspace are reaped and foreign port holders waited for without a flag.
- `check` gains a `token-lint` step and runs its engine steps in one workspace. `check.extraSteps` commands are argument vectors with a default 600-second timeout and an `engine` flag.
- `patch set` edits a patch's description, tier, lint waivers and staged dependencies in one transaction.
- `furnace apply` replaces `furnace deploy`; `furnace create --tests <harness>` and `furnace override --css-only` replace their previous flags.
- `doctor --recover` undoes changes an interrupted command left half-made.
- Exit code 143 (`TERMINATED`) for SIGTERM and SIGHUP.

### Configuration

- `sources` becomes `mode` plus `source`. `proof` becomes `gate` with `build`, `documents`, `lanes`, `stress`, `controls`, `runs` and `acceptance`; a smoke start in `runs` is structured (`smokeExit`, `headless`, `args`, `consoleAllowFile`, `validate`).
- `patchLint.rules` sets the severity of any rule and replaces `jsdocClassMethods`, `chromeScriptJsDoc` and `testAssertionFloor`. `patchLint.waivers` declares waivers per group in either mode. `patchPolicy.scopeRules` selects groups by a `group` regular expression.
- `exportQueue.groups[].tier` and `exportQueue.componentTiers` carry size tiers into a generated queue. `wire.domTarget` names the chrome document `wire --dom` includes into. `test.harnessFailurePatterns` names output that means the browser failed before any test ran.
- `license` defaults to `EUPL-1.2`. `patchPolicy.mutationMode` takes `error` or `warn`. `history` is removed. `doctor` probes `externalToolchains`.
- `patches/patches.json` is written as version 2 (file names, categories and touched files derived; one Firefox stamp for the queue). A version 1 manifest is read and converted on the next write.
- A mozconfig template that sets `MOZ_OBJDIR` is refused.

### Removed

- `authored` (every subcommand), `host`, `slot`, `job`, `prove`, `tree`, `park`, `export-all`, `source set`, `lint cache`, `patch body|stage|reserve|tier|lint-ignore|staged-dependency`, `furnace deploy|init|list|scan|preview|refresh|sync|chrome-doc`.
- `slots`, `proof`, `test.canaryPath`, `test.canaryTimeoutSeconds`, `test.reapOrphans`, `test.lockMode`, `test.furnaceApply`, `check.timeout`, `check.timeouts`, `check.status.failOnUnknown`, `patchLint.prettier`, `patchLint.forwardRegistration`.
- Most flags of the remaining commands, among them `test --headless` (the default), `--reap-orphans`, `--auto-ports`, `--furnace-apply`, `--canary`, `--perf-samples`, `--pgid-file`, `status --fail-on`, `lint --report`, `--since`, `export --category`, `--lint-ignore`, `--skip-lint`, every `--force-unsafe` and `--yes` on queue operations, and the `doctor --repair-*` family.
- The `.fireforge/logs/` run logs of `build`; `test` keeps its latest ten run logs in the workspace and `--keep-log` copies one.

### Fixes

- Regenerating a patch body in `resolve`, `import --continue` and `rebase` keeps the patch's deletions, and writes only that patch's own work where other patches change the same file.
- `re-export` puts an edit to a file several patches change into the last selected patch and adjusts the later patches so they still apply; a patch whose files hold no edit keeps its body byte for byte.
- Resuming an import no longer replaces files of the patches before the failed one, and an import refuses a queue that changed since the paused run.
- Engine writes of import, discard, reset and rebase happen in one transaction, so an error, a signal or a crash leaves the old state or the new one. Undoing a journal no longer writes through symlinks.
- `workspace repair` and `workspace add --from` carry or reset the materialization ledger with the engine, so a repaired or cloned workspace never skips a write.
- The build baseline is captured before the build runs, so an edit made during a build is not recorded as built.
- Patch bodies are byte-exact on every host: files that are not valid UTF-8 are written as binary sections, Latin-1 and CRLF patch files round-trip, and git's C-quoted paths are read correctly.
- A crash, a hang, a cut-off suite or a file that never started or finished never reads as a test pass, whatever mach's exit code or summary says.
- `jar.mn` entries inserted after a flagged entry keep the surrounding indentation, test manifests are recognised by name and by the `moz.build` that lists them, and conditional `moz.build` lists are edited in place.
- Lint no longer reports false findings on real fork code in the JavaScript and CSS rules; one parser setup serves both languages.
- A changed file that FireForge does not recognise by name counts as a build input: it needs a full build under a `branding` directory (icons, installer scripts) and a UI build elsewhere, so an image, a font or a data file never leaves a build "fresh". Python build scripts need a full build. Tests, documentation, dot files and `.orig`/`.rej` leftovers never make a build stale.
- A negative control repeats its unmutated run unless the recorded green run was made the same way: the same invocations, window, repetitions, shuffle seed, mach arguments, harness environment and validator.
- A raw log, a test manifest or `mozinfo.json` that exists and cannot be read is an error, not read as absent. A failed write to a run's `output.log` is reported once as a warning.
- Content that should have been read from a repository and was not is an error, never an empty file, and a `git cat-file` answer that ends early is refused as `git-truncated-output`.
- A command waiting on a lock does not fail when the lock directory is deleted by hand while it is being recreated.
- On Windows, git is given its own name for the empty file, files are flushed through a handle that may write, and repository paths are compared in native form.

### Docs

- New `docs/getting-started.md`, `source-workflow.md`, `workspaces.md`, `quality.md`, `gate.md`, `authoring.md` and `migrating.md`. `authored-sources.md`, `jobs-and-slots.md`, `proof.md`, `verification-trees.md` and `run-logs.md` are removed. The process lifecycle for contributors is `contributing/lifecycle.md`.

### Maintenance

- CI runs the whole suite on Linux, macOS and Windows, and on the lowest supported Node version.
- GitHub Actions are locked in `.github/workflows/actions.lock`, transitive ones included, and the workflows are linted with zizmor. The release workflow grants write access and the publishing identity to the publish job only. Dependabot waits seven days before proposing a release.

## 0.55.0

### Test harness

- A compiled negative control with `--repeat`, or a mixed-harness request, no longer refuses its own later runs with `note=control-built` or `note=stale-compiled`. Runs after the first accept the `controlBuild` stamp their own invocation's control build wrote and ignore the fresh mtimes the restore leaves on the control's files. A stamp from any other build still refuses.
- A `note=coverage-replaced` verdict carries `build-paths=<path>,…`: every path the refusal says to rebuild, uncapped, with forward slashes, and `%`, `,` and whitespace inside a path percent-encoded. A script can retry with `fireforge test --build <paths>` without parsing the refusal text. The key is absent when the whole suite is uncovered.

### Patch queue

- Under `--refuse-foreign-drift`, a multi-patch `re-export` judges every selected patch before writing any. A drift refusal in one patch leaves the clean ones unwritten too, and the summary names them as held back. Without the flag each patch is still written or refused on its own.
- `re-export --hunks-from` and `--exclude-hunks` accept a plain unified diff (`diff -u`, no `diff --git` lines). A section whose two sides name different paths is keyed on the side that is a file the patch owns. A `/dev/null` section for a file the patch already creates is refused.
- New `fireforge patch body <patch> <file>` prints a file as the patch leaves it: engine HEAD, or nothing for a file HEAD lacks, with the patch's section applied. For a patch-created file, `diff -u <(fireforge patch body <patch> <file>) engine/<file>` gives `--hunks-from` the hunks changed since the last export.
- `re-export --scan --scan-files <manifest>` takes positional patches. The run refreshes the manifest's patches plus the positionals, once each in queue order; a positional the manifest does not name refreshes without a scan. Only `--all` is still refused.
- `--refuse-adjacent-unmanaged` names a backup-shaped file (`*-E`, `*.bak`, `*.orig`, `*.rej`, `*~`) as a stray backup to delete, such as the copy macOS `sed -i -E` leaves, instead of suggesting `--scan-file`.
- A staged registration's line matches regardless of inner spacing, as its help says, so a `--line` typed with one space before `(` discharges a `jar.mn` line aligned with two. `patch staged-dependency --add --kind registration` warns when `--line` matches no line the patch adds to `--file`.
- `re-export` ends a run that wrote a patch with per-patch checkJs files with a line saying the project pass of `fireforge typecheck` is still owed.
- `patch lint-ignore --add` and `--from` say in their help that a run outside a terminal needs `--yes`, and the `lint-ignore-removable` remedy includes it.

### Lint and tokens

- The per-patch lint cache key covers everything a patch's checkJs programs read: the queue order, the content of other patches' modules, test heads, unmanaged companions, `checkJsCompilerOptions.paths` targets and the TypeScript version. Restoring a file another patch's program reads restores the cached verdict; editing it or reordering the queue misses. The cache schema is 5, so older entries are discarded.
- A type-member reference through a URL import that a per-patch program cannot resolve (`import("…").Type`, `typeof import("…").member`) types as `any` there, like the whole-module import, instead of failing with TS2694. The project pass still reports it unless the jsconfig `paths` resolve the URL.
- New `patchLint.litTypes` types Lit in the per-patch checkJs programs, as `typecheck.litTypes` does for the project pass.
- The license-header rules accept Mozilla's dashed MPL block (`/* - This Source Code Form …` with `   - License, v. 2.0 …` continuations), so an edit to an upstream stylesheet such as `preferences.css` no longer draws `modified-file-missing-header`.
- `relative-import` judges a modified upstream file on the lines the patch adds, so a patch can carry an upstream module whose own imports are relative. A file the patch creates is still judged whole.
- `patchLint.tokenScales[].allowValues` (`{ property, value, reason }`) accepts a reviewed declaration in every file the scale governs, so a reviewed raw value can move to a seam sheet without a per-file `exclude`.

### Gates and policy

- An `addOnly` entry of `patchPolicy.upstreamAllowlist` takes `retiredPaths`: a removed line that names one of them does not fail `add-only`, so a reviewed retirement can drop its `jar.mn` registration.
- `fireforge check` records the host's 1-minute load average at the start and end of each step: `load1Start` and `load1End` in `--json`, and a `LOAD` column (`12.3→18.0`) in the table, so a step that timed out under host load reads as such. Windows shows `-` and omits the fields.

### Typecheck

- `typecheck --explain <file>` prints, without checking, which configured projects list the file and with which shim settings, and whether a per-patch checkJs program checks it: owning patch, root kind, heads, resolvable modules and the imports typed `any`.
- `typecheck --project` keeps `litTypes`, `undefinedIdentifiers`, `extraShim` and the project's `projectOverrides` entry, and a `projectOverrides` key matches by the file it names, so `./a/jsconfig.json` and absolute paths find `a/jsconfig.json`.

### Furnace

- `furnace deploy --owner <patch>` names the patch being exported. A deployed file the deploy would overwrite that a different patch owns refuses the whole deploy before any file is written, naming each file and its owners. Without `--owner` such overwrites stay warnings.
- `furnace.json#typecheckJsconfig` accepts a list. Each jsconfig gets its own `paths`, relative to its own directory, and drift is reported per file.
- New `furnace.json#typecheckTagMap`: `deploy` and `sync` write a declaration file with an `HTMLElementTagNameMap` entry for each registered component that defines an exported element class. `furnace validate` reports `tag-map-drift`, and `typecheck` regenerates a stale one before it runs.

### Build

- `fireforge build --ui` removes the objdir dev profile's startup cache and says how the rest stay stale: a UI build keeps the build id the startup cache is keyed on, and mach's `.purgecaches` purges only the first launch after a build, so a reused profile started later needs `-purgecaches` (which `fireforge run --profile` passes).

### Other

- Docs: lock waits. A writer without a budget waits about one second before exiting 15, `re-export --dry-run` takes no lock, and `FIREFORGE_WAIT_LOCK` sets the budget for a whole session; the shared-engine `re-export` examples show `--wait-lock`. `docs/patch-workflow.md` lists the accepted license-header shapes.
- Dev tooling: `eslint` 10.13.0, `eslint-plugin-jsdoc` 65.4.1, `knip` 6.42.1, `typescript-eslint` 8.72.0 and `vite` 8.3.5. CI: `github/codeql-action` 4.39.1.

## 0.54.0

### Test harness

- The browser and port checks that follow work a `fireforge test` already did under the lock wait out `--wait-browser` and `--wait-port` again, instead of probing once: the checks after a `--build` run's pre-test build, and those of every later run of a `--repeat` or `--negative-control` sequence. The pre-lock pass spent the budgets and the in-lock checks only probed, so a peer's browser that started during the build ended the run `reason=preflight note=browser-busy` (`control=inconclusive` for a control) and threw the build away.
- A negative-control diff that names one file in more than one section (a generator that writes one section per edit) is applied as one section with its hunks in file order, instead of being refused. Sections whose hunks overlap are still refused, naming both hunks and the one-section remedy.
- Windows: the `stale-compiled` refusal names the linked binary with forward slashes (`engine/obj-x/dist/bin/libxul.so`), not with mixed separators.

### Patch queue

- `patch staged-dependency --remove` without `--kind` takes the kind from its matcher: `--specifier` selects imports and `--line` registrations. A selection with neither, such as `--creates` alone, searches both kinds, as the flag's help says. It used to search imports only, so removing a stale registration by `--creates` was refused until `--kind registration` was added. A miss lists the patch's declarations of every kind it searched.
- `re-export --expect-removed` combines with `--scan`, so one call can retire a widget's files from one patch while `--scan-file` adopts a new module into another. The retired path leaves its owner's file list before the scan, which cannot adopt it back. `--files`, `--all` and an implicit selection are still refused.

### Run

- `fireforge run` passes the arguments after `--` to the browser, after the profile ones: `fireforge run --profile <dir> -- -marionette -remote-allow-system-access` drives a headed session on a kept profile, with `-purgecaches`, from chrome-context Marionette.

### Other

- Tests: the `git diff --no-index` negative-control test no longer fails when the temp root's random suffix ends in `b`, which its fixture rewrite matched inside the old side's absolute path. The `application.ini` path test compares native paths on Windows.

## 0.53.0

### Test harness

- `test --jobs` gives each harness instance its own `MOZ_UPLOAD_DIR` (`<MOZ_UPLOAD_DIR>/job-<n>`, created up front) when the caller sets one, so instances no longer overwrite each other's fixed-name artifacts such as the `modifiedPrefs.json` pref census. The verdict names the directories as `upload-dirs=`.
- `test --jobs` holds the mochitest HTTP, ssltunnel and WebSocket ports (8888, 4443, 9988) for the whole parallel run, so each instance's harness falls back to server ports of its own instead of racing for 8888. Each `FIREFORGE-SHARD:` line names the ports its instance took as `ports=http:N,ssl:N,ws:N`.
- A harness whose mochitest server never starts (`could not start server on port`, `Timed out while waiting for server startup`) is an infrastructure failure, not `no-tests`: it is retried within `--harness-retries` and reports `reason=server-startup` once the budget is spent. A `--results` record for a harness-level result (`automation.py`) carries `shardFiles`, plus `file` when its shard has one file.
- `test` refuses with `note=stale-compiled` when C++, Rust, IDL, WebIDL, IPDL or YAML sources changed after the binary under test was linked (the newer of the binary and its `libxul`). `--allow-stale-build` turns the refusal into a warning, and `test --build` escalates to a full `mach build`. Every run that reaches dispatch stamps `build-id=<BuildID>` from `application.ini` on its verdict.
- A negative control on a header (`.h`, `.hh`, `.hpp`, `.ipdlh`) counts as compiled even when an `EXPORTS` manifest installs it, so it is applied before a full pre-test build instead of reporting `control=missed`.
- After a compiled negative control is restored, `test` rebuilds the binary under the same lock hold and adds `control-restore-build=done|failed` to the verdict. A binary that still carries a control (the run was killed, or the restore build failed) is refused with `note=control-built` until `fireforge build`, and `test --build` escalates to a full build.
- A scoped `test --build <dir>/` no longer leaves a baseline the next plain `test` refuses: coverage paths are recorded normalized, and non-ASCII dirty paths are fingerprinted unquoted. An invalid baseline's refusal names the failing field and its value, and offers `--build` when the field belongs to the coverage claim.

### Patch queue

- Every `patches.json` write puts every row and the manifest's own keys in the one canonical order, not only the rows it changed. A re-export no longer leaves an older writer's rows (`sourceProduct` after `filesAffected`) in the working copy while `patch stage` stages them canonical, so commits stop flipping key order on hundreds of rows. The `re-export --dry-run` purity guard hashes rows in canonical order.
- `patch reorder --shift <n> --from <order> [--through <order>]` renumbers a run of patches up by `n` in one transaction, to open room for inserts. Retired and reserved slots inside the run move with it, a shift onto an occupied order past the run is refused, and under `patchPolicy.allowGaps: false` the opened orders are recorded as reservations, which the inserts that follow fill. `--map-out <file>` on `reorder` and `split` writes the old-to-new filename map as JSON.
- `patch move-files --scan-file <path>` adopts new, unowned engine files into the destination in the same transaction, and both sides are linted as the transaction leaves them. `--retire-empty` lets a move empty the source: the declarations it owns re-point to the destination and its slot is retired as by `patch retire`. Without the flag, the refusal names it.
- The projected lint of `patch move-files`, `patch split` and a placed `export` uses the queue's whole lint configuration. With `forwardRegistration: "extended"`, a shared test manifest's suite entries (`["browser_*.js"]`) are projected and written to the `--declarations-out` report instead of surfacing only after the move.
- A refused `move-files --create` or `split` report names the patch the rerun creates as `owner`. The declarations `move-files` and `split` write, and every report entry, carry a `reason` naming the move, so the printed `--add --from` call needs no `--reason`.
- A per-patch size refusal from `move-files` or `split` names a tier change behind it, for example "the source becomes test tier (it was general tier): 9634 lines against 6000".
- `patch staged-dependency --add`, single or `--from`, on a declaration already present with a different `reason` replaces the reason in place, keeping the entry's position. The summary reports updated reasons apart from additions.
- `re-export --expect-removed` drops every staged registration and forward import, in any patch, whose `creates` path it retires, names each one (`would drop` on a dry run) and records `re-export-staged-prune`. Before, the stale declaration waited for the next `lint --per-patch`.
- A re-export keeps a staged registration whose `creates` file exists in `engine/` or is an `--expect-new` path of the run, and says so ("kept: file exists but no patch owns it yet"), instead of pruning the declaration the next scan needs.
- `fireforge register` inserts an xpcshell section ahead of the `#` comments that introduce the next entry, never between a comment and its entry. `--after <entry>` now works for `xpcshell.toml` and places the section after that entry's whole block.
- `--patches` on `lint --per-patch`, `status`, `verify` and `check` splits a list on whitespace as well as commas, so a list in one zsh word works. An unmatched name is refused with its nearest matches and the queue size instead of every patch in the queue.

## 0.52.0

### Test harness

- `test --jobs` gives each harness instance its own mochitest test list (`--testrun-manifest-file`). On the shared default `tests.json` the second instance ran the first shard's file and the verdict passed, or it found no file at all. A `--jobs` run now always reads each dispatch's mozlog raw log, and a dispatch whose raw log starts none of its requested files fails with `started=0/<m>` instead of passing on another shard's results.
- A negative control on compiled source escalates its pre-test build to a full `mach build`, with a notice that names the control's files. `mach build faster` compiles nothing, so under `--build` such a control still tested the previous binary and reported `control=missed`.
- A `coverage-replaced` refusal names who wrote the coverage record: its invocation, when, and the writing process's pid (marked `still running` while it is), `FIREFORGE_SESSION_ID` and invocation id. Every build baseline now records that `recorder`, and `status --test-coverage` shows it.

### Furnace

- A `validationExceptions` entry can name a `file` of the component, as one can name a `tag`. `hardcoded-text` judges each module on its own and lists the modules in `files`, so a vendored bundle whose bytes are pinned can be accepted while the authored modules beside it keep the check. A `furnace-ignore: hardcoded-text` comment now covers only the file it is in.

### Typecheck

- `typecheck.litTypes` declares the global type `MozLitElementWith<Extra>`. A widget casts its `MozLitElement` base to it to type query getters and members declared only in `static properties`. Without `litTypes`, and under per-patch checkJs, the type is `any`, so the same source checks in both.

### Other

- CI: `github/codeql-action` 4.39.0.

## 0.51.0

### Test harness

- `started=` counts start lines as the output streams, or reads the mozlog raw log when the run wrote one. A suite printing more than 2 MB, or any `--full-output` run, no longer reports files that ran as unstarted. A refusal names its evidence with `started-source=`.
- Sharded runs print a `FIREFORGE-SHARD:` line per shard and `failed-shards=` on the verdict. New `--shard-size <n>` runs n files per mach invocation, judged per file. New `--results <path>` writes per-file JSON (status, expected, duration, log offset) from mozlog and adds `results=` to the verdict.
- Negative controls accept a plain unified diff, and a `git diff --no-index` against an edited copy. A control on compiled source is refused without `--build`. With `--build` it goes in before the build and is restored afterwards (`control-build=compiled`). A build-less control on stale packaging is refused before the lock.
- Mid-run engine edits the running browser cannot see no longer make a run inconclusive (`drift-tolerated=<n>`). A scoped `--build` of one file keeps its manifest siblings' coverage, and packaging refusals arrive before the lock.
- `--furnace-apply all|reached|none` and `test.furnaceApply` scope the pre-test Furnace apply; components left out are named in `furnace-skipped=`. The default stays `all`.

### Locks

- New opt-in `--shared-lock` and `test.lockMode: "shared"` let build-less test runs with auto ports overlap on one objdir; builds, re-exports and every other writer stay exclusive. New `test --jobs <n>` runs a request's shards on n harness instances inside one hold, each on its own ports, with `[job i]`-prefixed output.
- `--wait-lock` and `FIREFORGE_WAIT_LOCK` accept up to 86400 seconds.

### Patch queue

- Added `patch reserve <order>`, which holds a claimed order under `allowGaps: false`; default allocation skips it, and the export that takes it fills it. Added `patch stage <name>...`, which stages only the named patches' rows of `patches.json` (validated) and their patch files. Every writer emits one canonical `patches.json` key order, so the first full save may reorder keys once.
- Added `re-export --hunks-from <diff>` and `--exclude-hunks <diff>`, which export a shared file hunk by hunk. Added `fireforge park`, which sets a session's edits to a patch's files aside and merges them back three-way, warning about Fluent ids and files still referenced outside the patch.
- `re-export --dry-run` takes no engine lock and runs on a private git index. Its purity guard covers only the selected patches, their rows and the engine files they own, and names a concurrent writer instead of calling a peer's write a FireForge bug.
- Refused `re-export --scan`, `patch move-files` and `patch split` write one `--from`-ready declaration report (`--declarations-out`) and name one `staged-dependency --add --from` call per holding patch. `--refuse-adjacent-unmanaged` combines with `--scan`.
- `staged-dependency --remove` accepts `--creates` alone, matches registration lines regardless of whitespace, and exits 8 when nothing matches. Re-export drops a staged registration whose `creates` path no patch owns. An `--expect-removed` path owned by an unselected patch names that owner.
- `patch delete` and `retire` name created files still on disk and gain `--delete-created`. A description-only `patch rename` needs no `--yes`.
- An unscoped `verify`, and so `fireforge check`, also reads unexported engine files for imports of unregistered `resource:///modules` modules.

### Lint and tokens

- `lintIgnore` ceilings take a free-form `meta` object and `share: "test"|"product"`, and a notice no longer exceeds a ceiling. `lint --report` adds `lintIgnoreWaivers` for bare waivers. `patch lint-ignore` gains `--add <rule>=<max>`, `--share` and `--from <json|report>`.
- `patchLint.tokenScales` skips `@font-face` and other descriptor at-rules. Each scale also takes a `prefix` list, `allowInCalc`, `offsetCap`, `exclude` globs and a `minFiles` floor (`token-scale-vacuous`). `token lint` treats a `var()` with a fallback as optional and resolves tokens declared by sibling sheets: from document links, from `@import`, or from `furnace.json#tokenSiblingSheets`.
- A test script's per-patch checkJs resolves modules created by earlier patches. Opt-in `typecheck.litTypes` types `LitElement` and `MozLitElement`. A scoped `lint --per-patch --patches` keeps stale staged declarations. `discoverPatches` follows symlinked patch files.
- The API exports `measurePatchSize`, `isPatchSizeRegistrationFile`, `codeLineMask` and `evaluatePatchPolicyContentForQueue`.

### Gates

- `fireforge check` gains `check.timeout` and `check.timeouts.<step>` for built-in steps, `check.failOnSkipped`, `check.lintReport` (passed to extra steps as `FIREFORGE_CHECK_LINT_REPORT`), and `extraSteps[].after`. The verdict line names `skipped-steps=`.

### Furnace

- `furnace validate`: an exception no longer suppresses an error (`validation-exception-on-error`), and an exception can name a `tag`. `minComponents` sets a floor (`component-floor`). `panel-item` counts as natively interactive, and the accessibility checks judge the host module together with its companion modules.
- `furnace deploy` and `furnace rename` edit `jar.mn` lines in place instead of re-sorting the widget's block.
- The `icon-button-label` check scans a button's content for text outside tags instead of stripping tags with a regex. A `>` inside a quoted attribute no longer ends the tag.

### Other

- Windows: when two commands race to migrate the legacy history log, the loser stands down instead of failing on a claim the other command holds. The `check` process test no longer assumes a POSIX shell, and the `build` and `test` pre-lock tests no longer assume POSIX paths.
- Dev tooling: `@types/node` 26.6.5, `@vitest/coverage-v8` and `vitest` 5.0.5, `eslint-plugin-jsdoc` 65.3.6, `knip` 6.41.0, `prettier` 3.9.10, `typescript-eslint` 8.71.2 and `vite` 8.3.4. Runtime: `acorn` 8.19.0 and `magic-string` 1.4.3. CI: `actions/setup-node` 7.1.0 and `github/codeql-action` 4.38.3.

## 0.50.0

### Size budget

- New `patchLint.fileSizeMetric` (`raw` or `code`), `patchSizeMetric` (`diff` or `addedCode`), per-tier `patchSizeThresholds` and `patchSizeRegistrationFiles`. Added code skips comments, blank lines and Furnace fragment copies. Defaults are unchanged. Size messages name their unit, and a notice no longer claims to fail `--max-warnings 0`.
- `lintIgnore` entries can carry a size ceiling (`{ rule, max, reason }`). Size helpers are exported, and `lint --report` rows carry the metric.

### Gates and policy

- Added `fireforge check`, which runs status, verify, per-patch lint, typecheck, Furnace validation, token coverage and `check.extraSteps` with one verdict. `status` gains `--fail-on ownership-conflict`, `--allow`, `--fail-on-unknown` and `--patches`; `verify` gains `--patches`.
- Opt-in `patchPolicy` rules (`upstreamAllowlist`, add-only marker mode, `scopeRules`, `verifyDocumentPaths`), `patchLint.tokenScales` and `fireforge token lint`. `furnace validate` gains `--json`, `--max-warnings` and `validationExceptions`.

### Test harness

- Packaging coverage is kept per staged path, so a peer's scoped build no longer replaces it. The stale-build check ignores edits the packaged runtime already serves.
- Mixed xpcshell and browser paths, `--repeat <n>` and `--negative-control <diff>` run under one lock hold. A truncated exit-0 run is `FAIL`. The binary, checkJs and browser/port waits run before the engine lock.
- Added `--keep-log`, `--auto-ports`, `--no-furnace-apply` and `--restart-between-tests`. A path after an optional-value flag such as `--wait-lock` is read as a test path.

### Locks and history

- File locks are granted in arrival order, and crashed or stopped waiters are skipped.
- The patch history log moves to `.fireforge/history.jsonl` (configurable as `history.path`) and is migrated on first write. Records carry an invocation id, and staged-dependency records log only the delta.

### Patch queue

- `--refuse-foreign-drift` counts removed lines and combines with `--scan`. `--scan-file` accepts `<patch>:<path>`. `--refuse-adjacent-unmanaged` judges only files a re-export would capture, and gains `--expect-new` and `--adjacent-ignore`. Arguments are checked before the lock, and `--expect-from` is new.
- Added `patch retire`, which keeps the retired patch's order as a slot. `staged-dependency --add --from` takes a lint report. `move-files --create` and `split` keep staged declarations in step. Refusals name the earliest legal order and the exact commands.

### Furnace

- `--wait-lock` works on every leaf. `deploy` takes several names, and `rename` rewrites registrations in place and gains `--dry-run`. `apply` no longer duplicates jar lines and says why it skipped. The unexported-drift belt and `furnace diff` compare against the fragment-expanded source.

### Other

- Config writes keep `fireforge.json`'s formatting. `rebase` labels the move from the committed pin. `doctor` tolerates the `esr` suffix and names `./mach npm ci`. `Cu` is typed in the shim. `run --profile` purges caches, and `--smoke-exit` fails a silent early exit.
- Dev tooling: `eslint` 10.12.0 and `eslint-plugin-jsdoc` 65.0.2.

## 0.49.0

### Furnace and builds

- Safer Furnace deployment and objdir cloning protect component sources and peer checkouts from shared files and directory aliases. Failed copies finish before rollback; cloned build metadata is relocated and verified.
- `furnace create --localized` no longer scaffolds a `connectedCallback`/`disconnectedCallback` pair that calls `l10n.connectRoot(shadowRoot)` and `disconnectRoot`. `MozLitElement` already registers its shadow render root with `document.l10n`, so the generated pair registered the same root twice, which `DOMLocalization::ConnectRoot` asserts against in debug builds. The scaffold keeps the module-level `window.MozXULElement?.insertFTLIfNeeded(...)` call.
- Build and test preflight detect broken partial configuration, stale artifacts and invalid build baselines. Scoped builds retain coverage only while their inputs remain unchanged, and builds remove dangling test links.
- Objdir relocation on Windows rewrites both the backslash and the forward-slash spelling of the old root in dependency metadata (mozbuild writes both), and replaces a directory link that `rename` refuses with `EPERM` in two steps.

### Test harness

- Added `test --wait-browser [seconds]`, `--wait-port [seconds]` and repeatable `--profile-file source=destination`. Browser ownership checks protect running builds; orphan cleanup waits for process and port release.
- Test verdicts include host load and perf power-source information. Power changes make perf results inconclusive. Seeded shuffle reproduces shard order; native file shuffle remains unseeded.

### Typecheck and lint

- Project typecheck uses fresh diagnostics with consistent cached and uncached results. Gecko constructor shims support instance narrowing and pen input; selected test scripts receive configured checkJs checks before pre-test builds.
- Improved Lit accessibility checks and token category parsing. Doctor checks engine source pins and reports missing engine-local ESLint setup early.

### Patch queue

- Added `re-export --expect-removed <path>` for safely retiring deleted patch-created files. Patch deletion rechecks the approved queue under lock.

### Command reliability

- Fixed leaf-command `--wait-lock` handling, JSON error reporting and watch retries. Process tracking and independent cleanup preserve the original run outcome through cancellation and cleanup failures.
- Diff header parsing splits a rename/copy header with `indexOf` instead of a lazy regex, and token-category parsing strips CSS strings in one pass, so both run in linear time on pathological input.

### Tooling

- Full-Firefox integration preserves existing workspace files and Git index state, and fails on incomplete recovery. Build identity includes untracked contents and binary changes. Release checks enforce the pinned toolchain and additional module coverage floors.
- Dev tooling: `eslint-plugin-jsdoc` 65.0.1, `@types/node` 26.6.4, `knip` 6.39.0 and `prettier` 3.9.9. Transitive `source-map-js` 1.2.2 (GHSA-68fv-2mgg-jv7q) and `smol-toml` 1.9.0 (GHSA-r4xh-jqrq-34v2) clear `npm audit`.

## 0.48.0

### Engine lifecycle

- `download --force` asks before it discards work. It replaced `engine/` and deleted the backup without checking for applied patches, unexported edits or local commits. When the engine has changed paths or a HEAD off the recorded base commit, it now names the loss (changed paths, how many match the patch queue) and prompts. A non-interactive run refuses with exit 8 and prints the `--yes` form. A clean engine is replaced silently, as before.

### Builds

- `fireforge build` regenerates `engine/mozconfig` before its auto-configure, and a mozconfig that differs from the last successful build's is itself a configure trigger. Configure used to read the previous mozconfig, so a fix in `configs/*.mozconfig` (such as pinning `--with-macos-sdk` after the Xcode 27.0 update) could never take effect. The notice names the trigger. A baseline without `mozconfigHash` falls back to whether this run rewrote the file.

### Smoke runs

- **Default change:** `run --smoke-exit` launches on a fresh temporary profile unless `--profile <path>` names one. It ran against the developer's live profile, so leftover profile state could fail the release gate with nothing wrong in the tree.
- New `run --profile <path>` and `run --temp-profile`, with or without `--smoke-exit`. FireForge creates the temporary profile, seeds the prefs `mach run` would, and removes it when the run ends, including on failure and SIGINT/SIGTERM. The next `run` sweeps one left by a SIGKILLed run.
- For the record: mach's own flags are not forwarded. Desktop `mach run` has no `--profile`, and its `--temp-profile` leaks a directory in the objdir on every run.

### Rebase

- `rebase --dry-run` is real. It printed a patch count and exited 0 without testing a hunk. It now replays the queue onto the engine's HEAD in a throwaway index, walking the real run's context ladder, prints a verdict per patch (clean, reduced context, or reject with the files) and a tally, and exits 6 on any reject. `engine/` is never written.
- The "from" version is the semantically oldest patch stamp, not the lexically smallest, so `153.10.0esr` no longer counts as older than `153.2.0esr`. A queue with several stamps prints the spread.
- The header warns when `state.json`'s `downloadedVersion` is not the pinned target, meaning the download step has not run yet.

### Performance

- The worktree ownership scan behind `status`, `verify`, `doctor`, `import` and `discard` runs four git processes instead of one or more per managed file. `status --ownership` went from 13 to 16 s down to 5.7 s, and `verify` from 15 s to 7.6 s. Output is byte-identical to 0.47.1.
- The batched untracked listing uses `ls-files -z`, so a non-ASCII name inside a collapsed directory is no longer expanded to a quoted path that names no file.

### Typecheck and checkJs

- The per-test-file checkJs programs share one parse of each lib, shim and helper file per run. The pass went from 66 to 85 s down to 22 to 25 s, with identical findings. This speeds up `typecheck` and every `lint --per-patch`, `export` or `re-export` that misses the lint cache.
- `fireforge typecheck` keeps incremental build info per project in `.fireforge/typecheck/`, keyed so a shim, compiler or FireForge change never replays a stale verdict. New `typecheck --no-cache` checks from scratch and writes nothing. Nothing is written under `engine/`.
- `typecheck` went from 93.8 s to 30.2 s.
- For the record: the projects are not run in a worker pool. They took 6 of the 93.8 s; the per-file checkJs pass was the cost.

### Re-export

- A one-patch `re-export` roots its checkJs program at the patches it re-exports, as `lint --per-patch --patches` already did, instead of type-checking the whole queue. Cross-patch imports still resolve. A cold `re-export <patch> --dry-run` went from 76.7 s to 8.0 s.
- The queue lint context parses each patch once instead of once per created file: 3 to 4.4 s down to 0.3 s on 401 patches. Shared by `lint --per-patch`, `re-export`, `export` and `typecheck`.
- `re-export` names its lint scope before the wait and prints a line when it builds a checkJs program. The elapsed time now includes the context build.

### Patch queue and lint

- New opt-in `patchLint.forwardRegistration: "extended"` widens `forward-registration` beyond test-manifest `support-files` to jar.mn lines, moz.build path tokens, test-manifest sections and `head`, and `customElements.js` chrome URLs. The default (`"support-files"`) is unchanged. Each finding prints a `patch staged-dependency --add --kind registration` command, tested to quiet the queue without leaving `staged-dependency-unused` behind.
- New public `findForwardRegistrations(patchesDir, { scope })` returns the same census as structured records.
- New `lint --per-patch --notices summary|full`. `summary` prints one line per check instead of every NOTICE row. `full` stays the default and is unchanged. Errors, warnings and `--report` JSON are unaffected.

### Programmatic API

- New public `filesMeasuredByFileTooLarge(patchText)`: the files the `file-too-large` rule measures, which the rule itself now uses. A size-waiver audit can use the rule's own predicate. It covers the JS files a patch creates, not every created file, so `detectNewFilesInDiff` was not exported for this.

### Doctor

- New macOS `doctor` check: can the bootstrapped clang link against the SDK the build will use? Xcode 27.0 ships a `libSystem.tbd` the Mozilla clang/lld 21.1.8 rejects, and `mach configure` died with exit 5 without naming the cause. The check resolves the SDK from `engine/mozconfig` the way mach does, links a one-line C program, and on failure warns with clang's first error and the installed SDKs. It does nothing off macOS or without a bootstrapped clang.

## 0.47.0

### Test preflight

- The mochitest httpd preflight no longer calls another checkout's live harness "debris from an interrupted run" and prints its `kill -9`. It recognized the harness by `server.js` plus any objdir path, never asking whose objdir; a peer's suite in a sibling worktree matched and both printed remedies would have killed it. The holder's command line is now classified against this project's engine directory: only a `server.js` under it is offered for termination or reached by `--kill-stale-marionette`. One from another checkout is refused with that checkout's objdir named and no kill hint at all.

### Builds

- The pre-build Furnace sync prints the patch-owned overwrite warnings it computes. `applyAllComponents` already recorded "overwriting deployed X, its engine content differs from the components/ source" on every apply, and `furnace apply` printed it, but `fireforge build` and `test --build` read only the applied and error lists, so an engine-side edit to a Furnace-managed file (a negative control, say) was replaced silently and the control passed against the shipped code. The warnings now print on both paths, followed by one NOTICE saying how many engine files were REPLACED before the build and that the edit did not run.

### Patch queue

- A plain `re-export` (unchanged file set, new content) projects the rewritten body through the cross-patch queue rules before writing and refuses on new errors, the way `--files` and `--scan` already did. An earlier owner that gained a forward import of a later patch's module used to re-export green and surface a slice later as `errors already present in the queue` at the next `export` placement. The refusal prints the same `patch staged-dependency --add` remedy as the scan gate; `--force-unsafe` downgrades it to a warning; `--dry-run` refuses identically. The `--all` loop's in-memory queue projection now also refreshes `createdFiles`, which it left stale.
- `patch delete` under `patchPolicy.allowGaps: false` names the numeric gap it is about to open, in `--dry-run` and at the prompt, with both remedies: `export --order <n>` to refill or `patch compact` to renumber. It had the manifest and the policy in hand and reported nothing; the operator learned the consequence from the next unrelated command's `numeric-gap` error.

### Smoke runs

- `run --smoke-exit` honours a `# max-hits: N` comment directly above a `--console-allow-file` entry: an allowlisted shape that fires more often than its ceiling is reported next to its attribution row (`hits×/N`) and fails the run with exit 12 like an unallowed error. The allowlist was count-blind, so an allowlisted error firing a thousand times in one boot exited 0. A directive that no entry follows is refused rather than dropped.
- For the record: `Missing chrome or resource URL:` has been a smoke error since 0.45.0.

### Furnace

- A targeted `furnace deploy <tag>` refreshes every other deployed includer of a shared CSS fragment the target expands, when their expansion is stale against the fragment source, and prints a NOTICE naming them. It used to refresh only the named component, so a fragment edit followed by a targeted deploy left the remaining includers carrying the old expansion with no output saying so, and a re-export at that point would have shipped it. An includer whose refresh fails is listed as still stale with the deploy-all remedy, and fails the deploy: the engine must end consistent. `furnace apply <name>` has the same gap and is not changed here.

### Test harness

- `fireforge test` owns the kill path of every mach dispatch. The harness announces what it launches (`runtests.py | Server pid: <n>`, the websocket server, the SSL tunnel, the websocket/process bridge, the browser as `Application pid`); FireForge tracks those pids and, after mach has exited for any reason (clean finish, harness crash before a retry, no-output timeout, forwarded SIGTERM), terminates any still alive, after re-reading each from `ps` and requiring it to still be anchored to this objdir and still be the thing that was launched. One helper is never announced (mozserve starts `moz-http2` in its own session and logs no pid); for it FireForge snapshots the same-objdir helpers before the dispatch and reaps any helper-shaped process under this checkout's absolute objdir that is new since the snapshot and reparented, so an earlier run's survivor stays the census's call. The reap runs inside the exec layer's close path so the signal handler's child-shutdown wait covers it. Before this, a run killed at its bound could leave the mochitest httpd reparented to launchd at 100% CPU for hours (2026-09-13), and every later run on the objdir competed with it. The group sweep already existed but never reached the browser, which mozprocess puts in a group of its own.
- New parent-exit watchdog. A supervisor that SIGKILLs the process above `fireforge test` signals nothing below it: FireForge's stdout pipe merely breaks, the EPIPE handler swallows that on purpose, and the detached mach tree runs on unsupervised. That was the actual shape of the incident. FireForge now polls its own parent while a dispatch runs; when the parent is gone it writes `FIREFORGE-VERDICT: FAIL reason=killed signal=parent-exit`, reaps the mach process group and the tracked helpers, and ends the run instead of classifying the killed harness as a crash and retrying it. Off on Windows.
- `test.reapOrphans: "report" | "reap"` in `fireforge.json` sets the repo's posture for the preflight orphan census; `--reap-orphans` remains the per-invocation form. Default `report`, unchanged behaviour. The reaper counts only processes confirmed gone after its SIGTERM → grace → SIGKILL sequence, and warns about one that is still alive after SIGKILL.
- The census now matches a helper structurally (the executable is a helper binary, or an interpreter whose script argument is a helper script) and never considers an ancestor of FireForge's own process. It used to match the helper names anywhere in a command line, which also caught an editor opened on `server.js`, a `grep` over the objdir, or the operator's own shell when its command text quoted the path; report-only that printed a misleading `kill`, and under the new reap posture it terminated the shell running FireForge (found while proving the posture on 2026-09-13).
- Fixed `fireforge test --doctor` exiting 0 with no `Marionette preflight:` result and no verdict line. The preflight's waits (the spawn settle window, the 400 ms poll gap, the SIGTERM→SIGKILL escalation gap) were unref'd around a detached browser child, so whenever the child was the only other thing on the event loop Node exited mid-probe. Both the working tree and the pinned 0.47.0 reproduced it; the waits are now ref'd, all of them bounded.
- New `fireforge test --pgid-file <path>` publishes the harness process-group id (mach is the group leader) on every spawn and removes the file when the run ends under FireForge's control. A supervisor that had to SIGKILL FireForge takes mach and every helper in its group afterwards with `kill -- -$(cat <path>)`. `docs/testing.md` now states what was true but unwritten: mach runs in its own process group, so a supervisor killing its own group never reaches it.
- New additive verdict key `orphans-reaped=<n>`: the sum of what the preflight census and the teardown reaps terminated, across attempts and shards. Absent when nothing was reaped, so a green on a quiet machine prints the line it always did and a green after a reap is distinguishable from it. A line written by the signal handler or the parent-exit watchdog precedes the teardown reap and cannot carry it; that reap reports on stderr.
- New `fireforge test --shuffle [seed]` runs a mochitest selection in a seeded random file order: it forwards mach's `--shuffle`, exports `FIREFORGE_SHUFFLE_SEED=<seed>` to the harness (a fresh seed when omitted), prints the seed, and stamps `shuffle=<seed>` on the `FIREFORGE-VERDICT` line as an additive key. Mach's own shuffle is an unseeded `Math.random` pass, so a red found by shuffling could not be replayed. Reordering tasks inside a file is harness code that reads the exported seed. Mochitest-only: an xpcshell-only or generic dispatch is refused.

### Locks

- A contended wait writes its due progress line before it declares the timeout, not after. The deadline check ran first, so on a slow host (a cold Windows CI runner) whose first poll iteration alone outlasted a short budget, the wait timed out having reported nothing about the holder, and an advance that probe would have seen could not extend the deadline it was about to miss. `smoke (windows-latest)` failed on exactly this in `file-lock.test.ts`.

## 0.46.0

### Packaging audit

- The post-build audit no longer warns about files it was never going to package. It now skips unselected branding trees, directories gated off-platform by an ancestor `moz.build`, Storybook `*.stories.mjs`/`*.stories.js` files, and paths declared in `buildAudit.unpackaged` in `fireforge.json`. The `Packaged:` line counts every skip reason so the numbers can be checked.
- A declared carve-out that does resolve to a packaged artifact is reported as stale rather than hidden. `**` in a carve-out path is refused.

### Patch queue and lint

- New `forward-registration` lint error: a test manifest that registers a file only a later patch creates. On a 338-patch queue this finds 48 real cases in three shared manifests. Each message prints the `patch staged-dependency --add --kind registration` command that fixes it.
- The command that rule prints now quotes the manifest line the way the patch actually writes it, including multi-line and multi-entry arrays. Before this it produced declarations that immediately warned as unused.
- The `staged-dependency-unused` warning prints the full removal command instead of one that refuses without its arguments.
- `lint --per-patch --patches 102` accepts a bare order number, padded or not.
- Staged-dependency registration checks now see binary files. A patch creating a binary through `GIT binary patch` used to be invisible to the resolver.
- `patch compact` refuses if the queue changed between the confirmation prompt and the lock, the same gate `patch reorder` already had.

### Patch bodies

- Fixed corruption of new non-UTF-8 text files on export. The body was built from a UTF-8 decode while the blob hash came from the real bytes, so the patch wrote different bytes than the tree held and drift detection flagged the file forever. Text vs binary is now decided by a NUL byte or invalid UTF-8, and the binary arm forces a byte-faithful `GIT binary patch`.
- Worktree-side renames no longer produce a phantom status entry. Git emits an unstaged rename as ` R new\0old\0`, and the old path was parsed as its own entry.

### Integrity

- Checksum verification fails closed. An unreachable `SHA256SUMS` used to accept the tarball on TLS alone. Ways out: fix connectivity, pin `firefox.sha256`, or set `firefox.allowUnverifiedDownload: true`. The checksum request now uses the same timeout and retry as the tarball fetch.
- Archive extraction rejects any member with a `.git` path segment. `.gitmodules` and `.gitignore` still pass.
- The mach `PYTHONPATH` shim directory is now per-user, created `0700`, and checked for ownership and mode before it joins `PYTHONPATH`. It used to be a fixed shared temp path any local account could pre-create.
- Run logs are redacted. `KEY=value` pairs matching `TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|AUTH`, `--password=` style flags, and `Authorization:` headers are masked in the log file only. `docs/run-logs.md` states what is and is not masked.

### Locks

- A failed owner-record write no longer lets two builds into the critical section. The write is verified, and on failure the lock directory is removed and the run refuses.
- A recycled PID no longer keeps a dead lock honoured. On Linux the owner record carries the holder's start tick from `/proc`, so a different process with the same PID reads as stale. macOS and Windows keep PID-only liveness.

### Exit codes

- Commander usage errors exit 8 as documented, with a JSON envelope under `--json`. `--help`, `--version`, and a command group with no subcommand still exit 0.
- `GitNotFoundError` exits 7 like its siblings. A contract test now checks every error class against the table in `docs/exit-codes.md` in both directions.
- Manifest invariant failures raise `InternalInvariantError` and render as a bug report instead of a bare stack.

### Diagnostics

- A timed-out command keeps what it captured. `ExecTimeoutError` carries stdout, stderr, and a truncation flag, and shows the last 20 lines.
- `exec()` used to accept `processGroup` and `mirror` and ignore both. The options type is split so it cannot admit them.
- `test --help` lists all seven verdict reasons.

### Tooling

- `@types/node` moves to `^22` to match the supported Node floor, and a `node-floor` CI job runs the suite on Node 22, 24, and `.nvmrc`.
- Three copy-pasted mach test wrappers became one `runMachTestSuite(kind, options)`. Several other duplicated helpers collapsed the same way.
- `ReturnType<typeof X>` on local imports is now a lint error; every site uses the named exported type.
- Two new lint rules: `no-unnecessary-type-conversion` and `prefer-object-has-own`. Both were already satisfied when they landed.
- The spawned-CLI test helper settles on `'close'` and rejects on `'error'`.
- Wall-clock test budgets replaced with ratio checks and fake timers.

### Dead code

- Twenty-two exports that only tests referenced are gone, along with those tests and the barrel lines. `deadcode:check:production` resolves from the two real entry points and runs in `release:check`, so it cannot come back.
- Three impossible-state fallbacks removed rather than documented.
- `fireforge import --stop-at` is removed. It was an alias added in the same commit as `--until`.

### Duplication

- One `sleep(ms, { unref })` replaces nine copies that disagreed on whether the timer keeps the event loop alive.
- Eight `--order` parsers now share `parsePositiveIntegerFlag`, so `--order 12abc` is refused instead of becoming 12.
- `normalizePatchArtifact` was an identity function on every patch write path; it is gone and its warning moved to the export write site.
- `ensureGit()` is memoised and called inside `git()` instead of before 32 of the 38 call sites.
- Single helpers now cover repeated shapes: `sha256Hex`, `normalizePathSlashes`, `formatPatchOrder`, `appendHistoryBestEffort`, `proceedAfterDecision`, `deriveTestStem`, and others.
- `--dry-run`, `--yes`, and `--force-unsafe` are documented once each through five option mixins.

### Test suite

- Eleven test files and about 5,600 lines are gone with no assertion lost. They tested barrels, layers, and coverage thresholds rather than behaviour.
- Twenty-one full-text help snapshots became one inventory snapshot of commands and sorted flag names.
- `process-boundary.test.ts` is replaced by the lint rule that already enforced it.
- Four tests that asserted less than their titles claimed now assert what they say.

## 0.45.0

### Patch bodies

- A new binary file can be vendored into a patch. The export was always correct; the forward-import projection refused to decode the binary body. The five duplicated projection loops became one helper that skips binary sections.
- New-file conflict recovery handles binary targets by removing the blocking file and letting `git apply` recreate it. Saved originals are buffers now, which also fixes a latent corruption on the existing path.

### Refusals

- The `--expect` "showed no drift" warning now says what it compares and when, and names the two cases that legitimately produce no drift.
- The coverage refusal names the test manifests that changed since the recorded build.
- New `--expect-unmanaged <path>` records an approved exception to `--refuse-adjacent-unmanaged`. Approved paths are always listed, and one that is never met is reported.

### Diagnostics

- `run --smoke-exit` treats `Missing chrome or resource URL:` as a smoke error. It used to exit 0 on a build that hung every browser-chrome run.
- The no-output-stall triage records the real mechanism: the crash lands in a content process with no crash reporter, so the harness log carries only the timeout. The census names the `.ips` diagnostic report to look for.
- The green-suite teardown belt names the first condition that rejected a run.
- The undefined-identifier hint recognises an unmanaged companion file loaded by a managed head and points at `re-export --scan --scan-file` instead of the globals shim.
- A failing test now raises `TestFailureError` with test-shaped remedies. Exit code stays 5; the `--json` code moves to `test-failure`.
- The build path prints a recognised teardown traceback verbatim with one labelled line naming it, rather than filtering it like the test path does.
- `fireforge doctor` reports the configured source pin beside the engine's actual `version.txt` and warns when they disagree.

### Builds

- The jar-only full-build escalation is narrowed to a new `jar.mn` or a jar declaration with a bracketed base directory. Everything else stays incremental. Probe failures still escalate.
- Post-build packaging notices name the owning patch, or mark the file `unmanaged`.

### Test harness

- Every `fireforge test` runs a preflight census of leftover harness processes anchored to this objdir, naming each with its elapsed time and the kill command. `--reap-orphans` terminates them. It never refuses a run.

### Patch lint

- `patchLint.prettier` (off by default) runs Prettier over patch-owned `.sys.mjs` modules with `cwd` set to `engine/`, which is the only place the check is meaningful.
- `patchLint.fileSizeThresholds` makes the file-size bands configurable. The message drops the soft/hard wording and says a gate at `--max-warnings 0` treats a warning as a failure.

## 0.44.0

### Gates

- `release:check` runs once per release instead of twice. `prepublishOnly` is the single gate.
- Branch-protection contexts are stable, and `setup-rulesets.sh` reconciles instead of blindly POSTing.
- All workflows read the Node version from `.nvmrc`. The old pin was one patch below the floor `eslint-plugin-jsdoc` requires, and `npm ci` only warns about that.
- A test repo now sets `user.name` as well as `user.email`, so it stops failing only on CI runners. Its git calls reject on non-zero instead of continuing against an empty repo.

### Multi-session contention

- `--wait-lock` is a budget against a stalled queue. Each improvement in queue position grants a fresh budget, up to four times the request and one hour. The refusal names the position reached.
- `FIREFORGE_WAIT_LOCK=<seconds>` supplies the budget for any lock-taking command without an explicit `--wait-lock`.
- SIGTERM and SIGINT emit `FIREFORGE-VERDICT: FAIL reason=killed signal=…` before the shutdown drain, but only if a test run was in flight.
- The signal sweep releases every lock this process holds, not just furnace ones.
- Binary-patch staging writes to a private git index. It used to touch the shared index, which made a concurrent `fireforge test` see files flapping between `A` and `??` and fail as inconclusive.
- `--wait-lock` now reaches both locks a furnace mutation takes. The furnace file lock always used a fixed 30 s, so `deploy --wait-lock 1800` died at 30 s. The refusal names which lock it is and how to raise the budget.

### Exit codes

- `reason=inconclusive` exits 14 instead of sharing 1 with real failures. `LockContentionError` moves to 15, since the run never started.

### Diagnostics

- A stale mochitest httpd on port 8888 is detected at preflight and named. It used to stall runs into a 370 s timeout with nothing pointing at a port.
- The stale-browser refusal reports elapsed time and the full command line, and offers `--kill-stale-marionette` only for a marionette-driven browser. A bare launch may be someone else's live window.
- The `--wait-lock` progress line reports the budget currently in force and announces extensions.
- `status --lock` reports the holder's CPU time, so a wedged holder looks different from a healthy long build. It is an observation, never a verdict.
- The inconclusive refusal names what moved in `engine/`: the HEAD SHAs and up to five worktree entries.
- A `moz.build` sort violation is translated instead of arriving as a Python traceback. Mozbuild lowercases before comparing, which is the opposite of the intuitive rule.
- A run whose only unexpected results are the time-driven `lastColdStartupCheck`/`globalprivacycontrol` pair says so and suggests halving the chunk.
- The packaging-coverage refusal offers `--extend-coverage` and states when it applies.
- The no-output-stall census hoists the known-good control step above the list and gives cause 3 a probe that separates it from the others.
- `test` and `build` write their full output to `.fireforge/logs/<command>-<timestamp>.log` as they stream, 20 deep per command kind. The path rides the verdict line as `log=<path>`. Opened before any preflight, so refusals are logged too.
- Failure diagnosis no longer promotes recognised teardown noise over the real assertion. The selector runs a pass that excludes known noise first.
- `fireforge test --full-output` unsets `CLAUDECODE` for test dispatches only, so mozbuild's agent output limiter stops hiding the lines the classifier reads.

### Build output resolution

- A second `obj-*` directory no longer refuses every command when `engine/mozconfig` declares `MOZ_OBJDIR`. Genuinely ambiguous cases still refuse.

### Correctness

- The failure-line classifier no longer matches the English word "assertion" or `TEST-KNOWN-FAIL`. Both arms are harness-shaped and case-sensitive now. A green run could previously be turned red by its own diagnostic.
- `fireforge test --build` accepts `--refuse-unexported-drift` and forwards it to the pre-test build. It is refused without `--build`.
- A `--wait-lock` waiter no longer gets a free extension on its first probe, so a stalled queue starves on exactly the budget asked for.
- `re-export` no longer rewrites a tracked binary patch into an un-appliable stub. `--binary` now covers every diff path, a new `binary-body-not-reconstructable` lint fails closed on a payload-less binary section, and classification no longer trusts a stub's index hash.
- `re-export` reports `Unchanged` for a patch whose body did not move, and does not rewrite the file.
- `fireforge test --doctor` no longer orphans a browser tree on Ctrl+C.
- Failures during a patch-queue mutation keep their own class, stack, and exit code instead of all rendering as a patch-compatibility problem.
- Esc or Ctrl+C at a confirmation exits 130. Answering "no" exits 0.
- `furnace validate` checks that the engine exists.
- `furnace create` escapes quotes, newlines, and `*/` in generated modules.
- The signal-time furnace lock sweeper checks ownership before removing a lock.
- `killProcessTree` falls through to a direct kill when the group kill fails.
- A deletion of an upstream file can now be captured through `re-export`. All three paths filtered absent files out of the diff scope; a tracked absent path is kept and produces a real `deleted file mode` section. `--files` refuses against the full requested list, so a path that produces no hunk is reported.
- `token add --mode override` writes qualified blocks such as `:root[data-theme="light"]:not([data-private])`. It used to write dark and silently skip light. The selector is parsed structurally, and the qualifier is reported in a warning.
- `token add --variant` no longer requires `--category`, explains the create-then-variant order, and reports an already-present token with its location instead of a silent no-op.
- Mozilla's CC0 dedication is recognised as a license header in both the modified-file and vendored-file checks. Without it, `export -y` would have prepended the project header onto public-domain code.

### Security

- Six `tokens.css` scanners were super-linear in the length of a single line. One took 8.2 s on 4,000 repeated characters. Fixed by removing ambiguous adjacent quantifiers and anchoring unanchored prefixes; four became index arithmetic. Regression tests assert wall-clock, and the file now runs in about 26 ms.
- The prototype-chain guard on `config --force` moved to the point each segment is used as a property name.
- Two `replace` calls that read as incomplete escaping were rewritten as index arithmetic and the shared `escapeRegex`.

### Manifest repair

- `doctor --repair-patches-manifest` no longer drops `stagedDependencies`. The row is built by spreading the existing entry and overriding only `filesAffected` and `order`, so any future field survives too.
- An unparseable `patches.json` is no longer rebuilt into an invented one. Doctor refuses, names the parse error, and requires `--allow-metadata-loss`.
- Doctor prints what it wrote before the summary, including on a failing run.
- New narrow `doctor --repair-files-affected` recomputes only the drifted lists. Both repairs gained `--dry-run`.

### Performance

- `getAllDiff` batches its `git hash-object` calls instead of one spawn per untracked file. Output bytes are unchanged and now pinned by a test.
- `last-build.json` carries content hashes for dirty `jar.mn`, `moz.build`, `moz.configure`, `Makefile.in`, and `mozbuild.in`, so a permanently dirty worktree stops escalating every build to a full one and re-running configure. `build --ui` records which kind of build it was.

### Cleanup

- The engine-precondition refusal was written out 15 times across 13 files; it is now `assertEngineGitReady` or `assertEngineExists`.
- The furnace two-rung ladder, the 15-line rollback catch, the four manifest registrars, and five legacy scanners all collapsed to shared helpers.
- `bootstrap.ts` uses the canonical bootstrap-issue scanner instead of a second copy whose regexes had drifted.
- Content-equality now goes through one `normalizeForChecksum`, so `furnace status` and `furnace validate` cannot disagree with `apply` on a CRLF checkout.
- 18 open-coded TTY checks became `stdioIsInteractive()`.
- Modules renamed for clarity: four `manifest-*.ts` became `moz-manifest-*.ts`, the `Furnace manifest sync` check became `Furnace config sync`, and the lint modules joined the `patch-lint-*` family.
- `furnace-validate-helpers.ts` was a 572-line spill file; each block moved to the validator that uses it and 16 exports turned out to be module-private.
- Fifteen `await import()` calls became static imports.

### Types

- `DoctorCheck` encoded one ternary result in three fields. `severity` is now required and the only field.
- Three string unions are derived from their member lists through `makeEnumGuard`, so a stale allowlist is a compile error.
- `src/index.ts` no longer publishes 32 unreachable types, and gained `ApplyAllComponentsResult`.
- The per-component apply helpers take `Pick<ComponentApplyContext, …>` instead of four interchangeable strings in three different orders.
- `lintExportedPatch` takes its optional arguments in an options object.
- Twelve runtime flag checks raise `InvalidArgumentError` (exit 8) like the other 191.
- The CLI boundary walks the error `cause` chain under `--verbose`.

### CLI

- `patch tier`, `patch lint-ignore`, and `patch staged-dependency` honour `--wait-lock` instead of claiming they take no lock. All seven patch-directory commands honour it now.
- `import` and `setup` accept `-y, --yes`. On `import` it waives the prompt but keeps the integrity gate armed.
- `test --doctor` prints its preflight line once.
- `status --json` outside a project writes one JSON envelope to stdout and the guidance to stderr.
- `token add --variant` accepts every selector the matcher can find, using the matcher's own parse rather than a second grammar.
- `tree list --json` emits the same failure envelope as `status --json`.

### More correctness

- `furnace create`'s tag prompt shows the rule inline instead of dying on a typo. The message-returning validators are now named `describe*Problem`.
- `register --after` says so when a file type cannot honour it, instead of ignoring the flag.
- `RebasePatchEntry` is a discriminated union, so a status flip cannot strand the previous status's payload. Older session files still load.
- A `patches.json` from a newer FireForge is refused by name instead of being reported as malformed.
- `furnace create --test-dir` is honoured by the dry-run plan and the success note, not just the scaffolder.

### Windows

- `fireforge lint`'s checkJs pass reported zero findings, silently: the path maps were keyed with backslashes while TypeScript hands out forward slashes. `typecheck` had the same defect.
- `furnace diff` reported every overridden file as new, because `git show ref:path` only understands forward slashes.
- Engine-relative paths were recorded in two spellings at once; normalised at the five producing sites.
- `build-audit` collapsed to one path segment, `removeTree` refused every removal, and `initRepository` never pinned `core.autocrlf`, which shifted every blob hash.
- `furnace init` accepted `--ftl-base-path ../escape/path`, because the traversal guard normalised to backslashes before testing for `../`.
- `furnace` jsconfig sync did nothing and reported a clean summary while doing it.
- On the test side: path expectations go through `nativePath()` and `nativeAbsPath()`, fixture repos pin `core.autocrlf=false`, platform branches are forced rather than inherited, and POSIX-only suites are skipped explicitly with a paired win32 refusal test.

### Test infrastructure

- `createLoggerMock()` and `createFsMock()` replace hand-rolled `vi.mock` factories at 110 sites. Each old factory listed a subset of the real module, so adding an export broke a hundred suites at once. The new ones are typed, so `tsc` reports a missing export in one file.
- `test.test.ts` was 2,943 lines held together by a 190-line mock header. The header moved to `test-command-mocks.ts` and the file split into six. The split exposed a real isolation bug in a Marionette preflight test.
- Fourteen verdict assertions passed only because writing to a filesystem root fails on POSIX. They state the precondition now via `createRunLogMock()`.
- A lock-wait test decided its result on a `readdir`; its retirement and release are synchronous and its timing constants scaled.

### Documentation

- README's reference material moved to `docs/`, split by task: `patch-workflow.md`, `testing.md`, `furnace.md`, `verification-trees.md`, `configuration.md`, with `docs/README.md` as the index.
- New `docs/run-logs.md` states the `.fireforge/logs/` contract.
- `machine-output.md` and `lifecycle-invariants.md` were stale against the code and now match it.
- The published package ships `docs/`, so the README's relative links resolve after install. A smoke test asserts the tree is packed.
- The four environment variables FireForge reads are tabulated in `configuration.md`.

## 0.43.0

### Verdict correctness

- A suite that ends clean and then dies in the known mozsystemmonitor teardown traceback is a PASS with a note. Every hard-evidence veto still fails the run.
- `engine/mozconfig` is written only when its content changes, so mach stops re-running configure on every invocation. Consumers who raised hang-canary bounds for this can restore them.
- `verify`, `lint --per-patch`, and `typecheck` no longer write the primary engine checkout. They run git plumbing against a private `GIT_INDEX_FILE`, so they stop tripping a concurrent test run's inconclusive refusal.

### Diagnostics

- An xpcshell SIGSEGV with no test evidence names its known cause: an `.sys.mjs` imported from a packaged module with no `EXTRA_JS_MODULES` registration.
- `fireforge verify` resolves every `resource://` specifier the queue-owned modules import, including lazy `defineESModuleGetters` ones, and names unregistered targets.
- A headed stall probes the display power state on macOS and reports it, and lists the three recorded causes of that signature. The old `caffeinate` advice was wrong: it prevents sleep, it cannot wake a display.
- FireForge's own escalation notices carry a `[FireForge] NOTICE:` prefix at warning severity, so agent output filters keep them.

### Messages and refusals

- The stale-build refusal suggests `--build` first and says plainly what `--allow-stale-build` accepts.
- `--refuse-foreign-drift` stops calling the operator's own additions foreign, and tags each file by whether it changed since their last export.
- Unknown patch identifiers suggest the nearest matches instead of printing the whole manifest.
- `patch move-files` and `patch split` refuse a prompt-less non-TTY run up front, naming `--yes`.

### Features

- `--wait-lock` is accepted by every command. Lock-free commands accept and ignore it and say so.
- `status --lock` reports the engine session lock without acquiring it: holder, command, hold time, liveness, and queue depth. The wait progress line now states queue position.
- An export refused by projected cross-patch lint prints the working adopt-then-split sequence with real arguments.
- `fireforge typecheck` runs the per-patch checkJs pass, so a green typecheck means export-clean types.
- The per-patch lint cache records the waiver set that produced each entry and refuses a replay under a different one.
- Internal invariants are checked at runtime and exit 11 with a stack trace. Nothing an operator can misconfigure reaches this path.

### Hardening

- `build-prepare` warns before overwriting engine content matching neither a patch body nor the baseline, and `build --refuse-unexported-drift` makes it a hard stop.
- A furnace mutation that throws now rolls back the engine, not just one that is interrupted. A rollback that itself fails leaves a `pendingRepair` marker and keeps the original error.
- The unexported-drift guard expands collapsed untracked directories, so it stops false-positiving on any wholly-untracked directory. It and `status --unmanaged` now answer about the same tree.

### Release hygiene

- The composed macOS bundle identity is pinned end to end: `MOZ_MACBUNDLE_ID` plus `--with-distribution-id` must equal the configured `appId`.

## 0.42.0

- `MOZ_MACBUNDLE_ID` carries only the leaf segment of `appId`, and the mozconfig emits `--with-distribution-id=<prefix>`. Upstream composes the two, so writing the full reverse-domain name double-prefixed the shipped bundle id.

## 0.41.0

### Release and build integrity

- Release publishing commits version bumps before building and enforces a clean tree.
- Builds stamp `dist/build-info.json`; `--version` includes the commit and dirty-content hash.
- Build baselines keep deletion tombstones, so removed files cannot look fresh.
- `test --build` uses a full build for new `jar.mn` registrations.
- `--extend-coverage` unions scoped coverage only while HEAD, packageable inputs, and mozconfig are unchanged.
- Shared build and engine preflights reject incomplete builds and unborn engine repositories consistently.

### Tests and verification trees

- Tests emit exactly one final `FIREFORGE-VERDICT:` line with the right reason, including sharded, lock-timeout, crash, and inconclusive runs.
- `tree exec` preserves the child verdict as the last stdout line.
- Browser preflight detects stale apps from the same objdir even after they release Marionette.
- Mach commands use process groups and reap surviving descendants.
- `tree create --with-objdir` supports build-less tests, with relocation and reconfiguration checks.
- Tree creation refuses symlinked objdirs, cleans failed clones, and handles unreadable locks fail-closed.
- Verification trees permit `re-export --dry-run`; mutating operations stay blocked.

### Status and diagnostics

- Status classification reuses one patch context and runs through a bounded pool.
- `status --json --summary` returns counts and offenders without the file payload; `--include-ownership` adds ownership without a second scan.
- JSON output drains fully through slow pipes, and machine-mode refusals go to stderr.
- Multi-owner files stay conflicts even when Furnace-managed or branding-generated.

### Patch, export, and lint workflow

- `export-all --exclude-furnace` keeps its scope after license-header repair.
- `re-export --expect <path>` permits intended drift and reports paths skipped by earlier refusals.
- Missing drift baselines fail closed, binary patches compare by content, and partial re-exports exit non-zero.
- Re-export builds checkJs once per run and reuses the per-patch cache.
- Patch lint rejects new imported system modules with no projected `moz.build` registration.
- Export placement refusals print projected errors and name renumbering consequences.
- `patch rename` can recategorize and renumber atomically.
- `patch move-files` and `patch split` use whole-queue projection lint.
- Queue-mutating patch commands support `--wait-lock`.

### Furnace and validation

- Furnace computes checksums once per apply and warns before overwriting divergent patch-owned files.
- Manifest-sync failures are visible, and repairs run under the Furnace lock.
- `furnace validate --fix` changes only reported components and detects missing custom-element registrations.
- Localization validation recognizes non-Latin text while exempting emoji and punctuation.
- `furnace rename` uses single-pass, boundary-aware substitutions.
- Rollback failures leave repair breadcrumbs for `doctor --repair-furnace`.

### Safety, performance, and maintenance

- Nano ID 3.3.18 resolves a high-severity audit finding.
- Rebase loading distinguishes absent from corrupt sessions; `rebase --abort` can recover invalid state.
- PID liveness treats `EPERM` as alive.
- The moz.build parser handles comments, quoted brackets and apostrophes, and unterminated lists.
- Parser failures no longer silently certify validation success.
- Toolchain probes, baseline fingerprints, and manifest reads use bounded concurrency.
- Four local ESLint rules prevent unsafe error casts, duplicate regex escaping, and empty JSDoc.
- The release gate pins weak critical modules so aggregate coverage cannot hide local regressions.

## 0.40.0

- Adopted all five open dependabot PRs after a TypeScript 6 compatibility review. Production: `acorn` 8.18.0 and `magic-string` 1.1.0 (a major that only drops the CJS/UMD builds). Dev tooling and SHA-pinned actions bumped alongside. knip 6.29's stricter re-export tracking found seven dead type re-exports, now removed.
- New `fireforge tree`: copy-on-write verification clones for concurrent read-only work. `tree create <name>` snapshots the project into `.fireforge/trees/<name>` via APFS clonefile or btrfs/XFS reflink, taken under the engine session lock. Read-only commands run inside a tree unmodified; every mutating command is refused through a default-deny table. Filesystems without CoW refuse honestly, with `--force-copy` as the explicit opt-in. `tree list`, `tree remove`, and `tree exec` round it out. Windows is not supported.
- Concurrent xpcshell runs no longer collide on Firefox's fixed profile directory. Every dispatch that can run xpcshell exports a fresh `mkdtemp` profile dir and removes it afterwards. An operator-supplied `XPCSHELL_TEST_PROFILE_DIR` is respected and never deleted.
- Per-patch lint can typecheck patch-adopted test `.js` files through `patchLint.checkJsTestFiles` and `patchLint.checkJsTestShim`. Test files were never in the checkJs program at all before, so a harness global that does not exist could not fail at the patch boundary.
- Patch size metrics are on the public API (`countNonBinaryDiffLines`, `resolvePatchSizeTier`, `getPatchSizeThresholds`), and `lint --per-patch --report <path>` writes a machine-readable per-patch report.
- A size finding waived by `lintIgnore` still reports its measurement as a NOTICE, so a waived patch's current size can be read back from the tool that enforces it.
- Smoke-run summaries attribute allowlist hits per entry and flag zero-hit entries as removal candidates.
- `lint --per-patch <patch…>` accepts positional arguments through the same alias resolution as `--patches`.
- `patch staged-dependency --remove` accepts `--file` plus `--specifier` and infers `--creates` from a unique match. Error messages name the missing flag instead of restating the command.
- `token add` can no longer strand or skip a token when its category is wrong. Category banners match exactly, idempotency is checked per category, and `--variant` validates `--category` instead of discarding it.
- Patch-lint `raw-color-value` no longer fires on hex colors inside comments that open on a context line and close on an added one.
- `export --name ui-foo --category ui` lands manifest `name: "foo"` in one step, and a `.patch` suffix no longer trips the dot validator.
- New `status --check` and `--fail-on <class,…>` turn classification drift into a non-zero exit, so CI no longer has to parse `--json` and reimplement the rules.
- `status --json` file entries carry a `patch` field naming the owning patch.
- The scan-less `re-export` adjacency notice is classification-aware, and `--refuse-adjacent-unmanaged` upgrades it to a refusal that skips the write.
- `re-export` retries once after 300 ms on transient git `index.lock` contention.
- `export --before/--after` no longer refuses placements whose renumber never reaches a reserved range.

## 0.39.0

- `fireforge discard` restores patch-claimed paths to their patch-applied baseline and re-materializes patch-created files. It used to return upstream Firefox artwork and drop every fork line from `jar.mn`.
- New per-patch check `mozbuild-unsorted-list` catches unsorted `EXTRA_JS_MODULES` before any build is dispatched.
- Forward-import detection catches a bare getter line added to an existing `defineESModuleGetters` map, and every refusal names the `patch staged-dependency` command to paste.
- `patch move-files <from> <to>` into an existing patch is a real transaction rather than a printed preview with the two commands in the wrong order.
- `patch lint-ignore --add` warns that the waiver is subject to the project's patch-policy review.
- The mixed-harness refusal runs before the pre-test build instead of after it.
- `token add --mode override` also writes existing `:root[data-theme="dark"]` and `:root[data-theme="light"]` blocks.
- A `.patch` extension on a patch-name argument no longer double-suffixes, and `patch rename` explains its no-ops.
- xpcshell-only runs skip the Marionette port preflight and the mochitest client flags.
- New `fireforge status --test-coverage` reports the last build baseline's packaging coverage.
- `typecheck` and the checkJs pass no longer suppress undefined free identifiers (TS2304/TS2552).
- `reset` and `import` warn when `components.conf` diverged from the last full build.
- The forward-import "closest legal ordinal" hint is suppressed when no legal ordinal exists.
- `export` never offers to prepend the project license header onto a vendored third-party file.
- Signal-shaped configure and build exits are labeled as external interruptions.
- Headed macOS no-output timeouts hint at display sleep.

## 0.38.0

- `status --ownership` reports a furnace-deployed file whose owning patch body went stale as drift.
- Scoped `test --build` and build-less runs refuse a `components.conf` changed since the last full build, since those entries bake into the compiled static component table.
- Per-patch size lint agrees with `wc -l` and fires only above the soft limit.
- Patch lint accepts both established upstream MPL header wraps.
- The packaged-test coverage guard accepts same-manifest siblings instead of demanding the exact recorded path set.
- Positional inserts refuse with one actionable error when they would renumber a reserved range, `patch move-files --create --order <n>` bootstraps a split in one step, and `re-export --scan` refuses forward-import adoptions.
- Engine-mutating commands can wait for the engine lock instead of failing fast.
- `furnace validate` credits the implicit wrapping `<label>` association.
- `furnace create --shared-ftl <path>` validation is pinned by tests.
- `source set --candidate <buildN>` fetches release-candidate archives.

## 0.37.0

- `fireforge test --build` records the stale-build baseline, so a plain `test` right afterwards is not refused.
- Every non-`--build` test run tracks packaged-runtime coverage, not just tree state.
- `export` and `re-export` refuse to capture a stale furnace deploy, with `--allow-stale-furnace` to downgrade it to a warning.
- `stagedDependencies` gains a registration-kind entry shape for jar.mn lines, customElements registrations, and actor registrations.
- `furnace validate` accepts `kind: "library"` components.
- The failure summary echoes the first five `TEST-UNEXPECTED-*` lines with their assertion text.
- The known mozsystemmonitor teardown traceback is collapsed to one labeled line.
- Mach dispatches reap their whole process group, and `doctor` detects pre-existing orphaned harness workers.

## 0.36.0

- `fireforge test` with no path requires `--auto`, `--doctor`, or `--canary`, and stale packaged-engine drift fails fast unless `--build` or `--allow-stale-build` is given.
- A SIGSEGV-truncated run is no longer reported as PASSED.
- The build toolchain preflight probes the cbindgen mach actually resolves, which is the mozbuild state directory first.
- Exact-directory test selection was cosmetic on Firefox 153's mach and its exclusion echo was wrong; both fixed.
- Verbatim upstream MPL-2.0 block headers are accepted on non-JS files too.
- `rebase --max-fuzz` was dead code: `git apply` has no `--fuzz` flag, so every escalation failed with a swallowed usage error. Reimplemented, and the flag now rejects invalid numbers.
- A corrupt `patches.json` is no longer silently destroyed on the next export.
- `furnace apply <name>` no longer wipes every other component's checksum state.
- Ordinary `config <key> <value>` no longer deletes `--force`-written keys.
- Downloads verify against Mozilla's published SHA256SUMS by default, failing closed on mismatch.
- Archive-safety preflight streams tar listings instead of scanning a truncated capture, and `--dry-run` exports are genuinely read-only.
- `applyPatchIdempotent` checks git exit codes, chunks pathspecs against `E2BIG`, and threads a protected-files set through both apply loops.
- File locks are race-hardened: PID plus per-acquisition token, rename-aside stale reaping, and a stale probe that re-runs while waiting.
- The bin signal handler waits up to 12 s for spawned children, making the SIGTERM to SIGKILL escalation reachable. Windows smoke-run cleanup kills the whole tree.
- `writeFileAtomic` retries its final rename on transient Windows errors.
- `status --json` and `--raw` own stdout exclusively; every diagnostic goes to stderr as plain text.
- All captured child output decodes through `StringDecoder`, and patch parsing is CRLF-tolerant through one shared diff walker.
- `--version` works alongside other root flags, and option parse errors print one clean line.
- `furnace remove` deletes only the files the component deployed, and `furnace rename` journals the new-name side.
- `validatePatchIntegrity` batches HEAD-existence checks through one chunked `ls-tree`.
- `doctor --repair-patches-manifest` runs under the patch-directory lock.
- All GitHub Actions are SHA-pinned, and `coverage.include` closes the Vitest 4 hole where never-imported modules were invisible to thresholds.

## 0.35.0

- The patch symlink-escape guard was dead code: it normalized the path text but never followed the link. Target validation now resolves the link.
- `stampPatchVersions` runs under the shared patch-directory lock.
- Authoritative-state probes use `pathExistsStrict`, so an EACCES surfaces as an error instead of "missing".
- `extractTarXz` validates the archive listing before writing anything, rejecting absolute members, `..` segments, and escaping link targets.
- The CI matrix gained a cross-platform unit-test subset on macOS and Windows. The README's "never tested on Windows" claim was replaced with what CI actually covers.
- New `docs/lifecycle-invariants.md` records the six invariants the destructive-operation contract upholds.
- `discard <directory>/` no longer produces doubled slashes, which also broke the Furnace fallback.
- The installed-package smoke tests skip with a clear message when npm is unavailable.
- The release workflow installs the exact npm version pinned in `packageManager`.
- New toolchain preflight for Firefox source hops, after a build died 8 s into configure on an out-of-date cbindgen.
- The per-patch Firefox-globals shim is extensible: `ChromeUtils` and `Localization` are named interfaces a project can add to.
- `fireforge test <directory>` selects exactly that directory. Mach matches test paths by string prefix, so a bare directory used to sweep in prefix-named siblings.
- Per-file test sharding announces itself, and `--no-shard` runs a single combined instance.
- A headed smoke run on a non-CI host warns that input during the window contaminates the console capture. New `fireforge run --headless`.
- The verbatim upstream MPL-2.0 header is accepted on new JS files regardless of the project license.

## 0.34.0

- The macOS resource-monitor crash mitigation is now an in-process guard installed into every discovered mach virtualenv before each dispatch.
- Every mach build dispatch goes through one protected path with a uniform recognized-crash retry budget.
- Fixed the degraded-psutil fallback crashing mozsystemmonitor on itself, and taught the crash classifier its two signatures.
- A fully green run is no longer marked `CRASH (N attempts)`: a completed green summary vetoes signature-based classification.
- `fireforge test <directory>` dispatches xpcshell-only directories to `mach xpcshell-test`.
- New `fireforge register --create-manifest` scaffolds a directory `moz.build` and wires the parent `DIRS` chain.
- `re-export <patch> --files` accepts the space-separated path shape, with clearer dry-run previews.
- `furnace deploy` no longer leaves a stale toolkit `jar.mn` line after a helper file rename.
- New `furnace scan --track` persists discovered untracked components non-interactively.
- New `furnace chrome-doc create --browser-window` scaffolds a browser.xhtml-like main window document.
- New `furnace create --test-dir <dir>` redirects the test scaffold, and all test scaffolds are collision-safe.
- Fixed the degraded-psutil guard wedging `mach build` at exit and failing a build after a fully successful compile.

## 0.33.0

- `furnace deploy` and `apply` prune a dangling per-widget locale `jar.mn` entry for a `sharedFtl` widget, which used to fail the build outright.
- New `fireforge token add --variant '[data-skin=precision]'` authors a declaration inside an attribute-keyed `:root` block, creating it if absent.
- `fireforge register` sorts `EXTRA_JS_MODULES` case-insensitively, matching mozbuild's rule.
- `fireforge typecheck` regenerates the Furnace-managed jsconfig before running, so a stale shim stops reporting phantom errors.
- `patch split --dry-run` models the forward edge the split introduces, so the preview matches the real gate.
- `fireforge test <one xpcshell .js>` recognizes the xpcshell result-summary block as an execution signal.
- `fireforge build` injects a resource-monitor degrade shim so a host `psutil` failure warns instead of aborting the build.
- New per-project `typecheck.projectOverrides` to override or opt out of the shared shim.

## 0.32.0

- `fireforge lint <files>` evaluates `large-patch-files` against each file's owning patch instead of the file-list size.
- The ad-hoc `lint <files>` path honours each file's owning-patch `lintIgnore`, so all three lint modes agree.
- New `lint --per-patch --patches <name…>` lints a named subset of the queue.
- The per-patch checkJs pass builds the queue-wide program once per run instead of once per patch.
- Cross-patch `resource:///` and `chrome://` imports resolve during export and re-export lint.
- `furnace sync` emits `./`-prefixed relative `compilerOptions.paths` values.
- `fireforge test` auto-dispatches a single-suite run to the suite-specific mach command.
- The crash classifier and `--harness-retries` budget cover the pre-test `--build` step.

## 0.31.0

- `patch compact` is range-aware: each configured category range compacts independently.
- Staged-dependency `owner` references are rewritten during every renumber instead of dangling.
- New `fireforge patch split <source> --files <paths…> --name <name>` moves files into a new patch as one transaction.
- Plain `re-export --scan` is scoped to the patch's exact directory footprint. Git pathspecs recurse, so a shallow claimed file used to sweep the whole subtree.
- The per-patch checkJs pass resolves imports of patch-owned modules to their real sources, so JSDoc type guards and generics survive module boundaries.
- Added `ChromeUtils.getClassName`, `ChromeUtils.defineLazyGetter`, and the `Localization` constructor to the shipped shim.
- The JSDoc `@param` extractor scans balanced braces, so nested generics parse.
- `observer-topic-naming` parses balanced multi-line call sites and inspects the actual topic argument, with a known-Firefox-topics allowlist.
- `fireforge test` classifies harness runs from their output rather than trusting exit codes.
- Multi-path test runs are sharded into sequential single-file runs with per-shard retries. `--no-shard` restores the combined invocation.
- New `fireforge test --perf-samples <path>` publishes the artifact path to the harness.
- Named `furnace deploy <component>` runs the same pipeline as deploy-all, so renames and deletions prune their engine copies.
- Shared CSS fragments for Furnace widgets through a `/* @fireforge-include <fragment>.css */` directive.
- Automatic jsconfig `paths` maintenance for multi-file components.
- `token add` no longer double-prefixes a name that already starts with the configured prefix.
- New `token add --create-category` declares the banner and inserts the token in one write.
- Two new release gates: `deadcode:check` (knip) and `cycles:check` (dpdm).
- Internalized 45 exports with no outside consumers and untangled seven type-only import cycles.
- Refactored the twelve functions above cyclomatic complexity 30 and now enforce the limit.
- `process.exit()` is restricted to `bin/fireforge.ts` by lint.
- TypeScript `target`/`lib` moved from ES2022 to ES2023.

## 0.30.0

- Added repo-local per-patch lint result caching, with `--no-cache` and `lint cache clear`. Warm hits skip diff generation as well as rule execution.

## 0.29.0

- `test --build` failure reporting names the rebuild command, requested paths, and first failure line separately from stale-artifact advice.

## 0.28.0

- Restored mach lint compatibility by materializing a `.hgignore` copy of `.gitignore` when Firefox's ignorefile linter config is present.
- `source set` prints the resolved archive URL so a pinned checksum can be verified before download.
- `re-export --dry-run` takes a lock so parallel previews serialize instead of racing on `.git/index.lock`.
- New `re-export --scan --scan-files <manifest>` for bulk generated-file assignment.
- Better `fireforge test` diagnostics for harness startup failures and zero-tests-run.
- Build failure summaries put real make and mach failures above trailing warnings.
- Blank context lines keep their unified-diff marker, so generated patches stop producing false drift warnings.
- Partial `re-export` writes preserve legacy source metadata on unselected rows.

## 0.27.3

- `firefox-devedition` downloads resolve against `/pub/devedition/releases`.
- `download --force` keeps the existing `engine/` tree until the replacement extracts successfully.
- Checksum mismatch diagnostics include the resolved URL and product.

## 0.27.0

- First-class `firefox-devedition` support and atomic `fireforge source set`.
- `source set --version` accepts both space and equals forms without colliding with the root version flag.
- New `sourceProduct` and `sourceVersion` patch metadata; `sourceEsrVersion` stays as a deprecated alias.
- Unified status, ownership, doctor, and verify worktree classification, including an explained patch-owned drift state.
- Build diagnostics carry exit codes, tails, log hints, and verbose rerun suggestions.
- Progress output for git indexing, archive validation, extraction, and rebase refreshes.
- New `re-export --files --allow-shrink`, so ownership shrinkage must be acknowledged.
- Preserved patch-owned branding `configure.sh` settings during build preflight.
- Custom element registration support for Furnace validate and apply.
- Improved rebase conflict summaries and new `doctor --post-rebase-audit`.

## 0.26.0

- New targeted `re-export --scan --scan-file <path>` for reviewed single-patch new-file assignment.
- A FireForge-owned whitespace gate excludes generated `patches/*.patch` diff syntax from repository whitespace checks.

## 0.25.0

- Kept `MOZ_APP_VENDOR` in `browser/moz.configure` for Firefox ESR 140 trees instead of generated branding `configure.sh`.
- Added a regression for stale xpcshell install symlink repair.

## 0.24.0

- Moved branding vendor identity into generated branding configure scripts.
- Added metadata-backed staged forward-import declarations and `patch staged-dependency`.
- Added stale xpcshell `_tests` symlink repair with a single safe retry.
- Added `patch move-files` for previewable ownership-transfer plans.

## 0.23.0

- Improved xpcshell argument filtering and mixed-harness diagnostics.
- Locked pre-test build phases and improved stale harness diagnostics.
- Fixed binary-safe re-export for new untracked files.
- Improved additive `re-export --files` and lint warning guidance.

## 0.22.0

- Added `doctor --clear-resolution` with verify-backed safety checks.
- Shared patch queue health checks between `verify` and doctor recovery.
- Improved Furnace repair for empty custom orphan directories.
- Enforced patch policy during `patch compact`.

## 0.21.0

- Added chrome-doc dry-runs and cleanup.
- Added versioned `status --json` output.
- Added configurable patch queue policy.
- Hardened export, Furnace deploy, and UI build preflights.

## 0.20.0

- Added pinned Firefox archive checksums.
- Added `fireforge patch compact`.
- Added Furnace xpcshell scaffolding.
- Locked download and archive-cache mutation paths.
- Hardened atomic writes, stale locks, and Furnace refresh.

## 0.19.0

- Added stricter patch `checkJs` options.
- Added ambient `resource:*` and `chrome:*` module shims.
- Fixed Mozilla licence-header detection.
- Fixed Marionette port forwarding for mixed test suites.
- Restored browser-chrome as the default Furnace test harness.

## 0.18.0

- Kept existing 0.17 patch queues compatible.
- Fixed aggregate lint and `export-all` directory crashes.
- Improved doctor ownership classification.
- Fixed localized Furnace remove and rename registration.
- Hardened Furnace concurrency, rollback, and validation paths.

## 0.17.0

- Improved fresh-project setup and branding output.
- Added `patch tier` and per-patch lint-ignore editing.
- Fixed `export-all` ownership and Furnace exclusion cases.
- Improved build, test, and status diagnostics.

## 0.16.0

- Hardened release and config security paths.
- Fixed `config --force` read and write behaviour.
- Improved download, status, and setup feedback.
- Added safer Furnace init, create, preview, and chrome-doc behaviour.
- Improved lint, build audit, and rebase reliability.

## 0.15.0

- Added `re-export --stamp` and per-patch lint ignores.
- Added `lint --per-patch`, `--since`, and introduced-only checks.
- Added xpcshell appdir handling and test diagnostics.
- Added `run --smoke-exit` for unattended chrome smoke checks.
- Expanded Furnace localisation, chrome-doc, build, and validation support.

## 0.14.0

- Made patch and state writes transactional.
- Hardened rebase, import, and download recovery.
- Improved Furnace apply, rename, deploy, diff, and validation.
- Added broader input validation across setup, config, wire, register, and test.
- Improved status output and watch/run preflights.

## 0.13.0

- Improved bootstrap checks after `mach bootstrap`.
- Added tiered lint severity for large files and patches.
- Added raw-colour allowlists and inline suppression.
- Added `fireforge patch compact`.
- Improved register support for XHTML and CSS.

## 0.12.0

- Made JSDoc linting AST-based and stricter.
- Added optional patch-owned `checkJs`.
- Hardened path validation and symlink handling.
- Improved stale-lock recovery.
- Expanded forward-import detection and Furnace repair diagnostics.

## 0.11.0

- Added `verify`, `patch delete`, and `patch reorder`.
- Added export, import, status, and Furnace workflow flags.
- Expanded Furnace refresh, apply, remove, scan, diff, and status.
- Added cross-patch lint rules.
- Improved doctor, rollback, build preparation, and packaging reliability.

## 0.10.0

- Tightened patch export and re-export validation.
- Added raw-colour linting for patch diffs.
- Improved Furnace accessibility checks.
- Improved build-artifact and git failure handling.
- Updated package metadata and install guidance.

## 0.9.0

- Published the npm package.
