<!-- SPDX-License-Identifier: EUPL-1.2 -->

# The gate

`fireforge gate` is the judgement before a push: `check`, a build, and every test lane, stress run, negative control and smoke start `fireforge.json` declares, run on a clean committed tree. When everything passes and every declared acceptance is recorded, the git ref `refs/fireforge/verified` moves to the commit. A pre-push hook can then refuse any push whose tree is not the verified tree.

```sh
git commit -am "Sidebar: keyboard navigation"
npx fireforge gate
```

The gate works the same in both modes. It leases one workspace for the whole run ([workspaces.md](workspaces.md)), and further built workspaces that are free for its lanes, where the project asks for that ([Lanes in several workspaces](#lanes-in-several-workspaces)), and for its negative controls ([Controls in several workspaces](#controls-in-several-workspaces)).

Not every declared entry runs in every gate. A lane that declares the paths that can affect it is left out while none of them changed ([Lanes owed](#lanes-owed)), and is not run again while none of them changed since it last passed at an ancestor ([Earlier passes](#earlier-passes)), a control whose proof stands is not run again, and one the change does not affect directly is left to the deep run ([Controls owed](#controls-owed)), and an entry declared `deep` runs only in a deep run ([The deep run](#the-deep-run)).

## Configuration

Everything the gate runs besides `check` is declared under `gate` in `fireforge.json`:

```json
{
  "gate": {
    "build": "ui",
    "documents": ["docs/**", "*.md"],
    "lanes": [
      {
        "id": "sidebar",
        "files": ["browser/base/content/test/sidebar/browser.toml"],
        "dispatch": "shards",
        "paths": ["src/browser/base/content/sidebar/**", "src/browser/base/content/test/sidebar/**"]
      },
      {
        "id": "captures",
        "files": ["browser/base/content/test/captures/**/browser_*.js"],
        "headed": true,
        "uploadDir": true,
        "env": { "CAPTURE_DIR": "{artifacts}/captures" },
        "machArgs": ["--setpref=layout.css.devPixelsPerPx=2"],
        "validate": { "command": ["node", "scripts/check-captures.mjs", "{artifacts}/captures"] },
        "scenes": { "dir": "{artifacts}/captures", "acceptance": "visual" }
      }
    ],
    "stress": [
      {
        "id": "sidebar-x5",
        "files": ["browser/base/content/test/sidebar/browser.toml"],
        "repeat": 5
      },
      {
        "id": "sidebar-soak",
        "files": ["browser/base/content/test/sidebar/browser.toml"],
        "repeat": 200,
        "deep": true
      }
    ],
    "gtest": [{ "id": "layers", "filters": ["Layers.*"] }],
    "controls": [
      {
        "id": "sidebar-focus",
        "diff": "controls/sidebar-focus.diff",
        "test": "browser/base/content/test/sidebar/browser_focus.js",
        "assertions": ["focus moves to the first item"]
      }
    ],
    "runs": [
      {
        "id": "startup",
        "smokeExit": 20,
        "headless": true,
        "consoleAllowFile": "configs/console-allow.txt"
      }
    ],
    "acceptance": [
      {
        "id": "visual",
        "reason": "The sidebar matches the design at 2x",
        "evidence": ["lane:captures"],
        "paths": ["browser/base/content/sidebar/**", "browser/themes/**"]
      }
    ],
    "controlWorkers": 2,
    "controlOverlay": "on",
    "laneWorkers": 2,
    "deep": {
      "paths": ["src/browser/base/content/sidebar/**"],
      "commits": 30,
      "days": 7
    }
  }
}
```

### `build`

`ui` (the default) or `full`. A workspace that needs a full build gets one either way.

### `documents`

Globs of repository paths that change nothing the gate tests. A pattern without a slash matches a file name at any depth. A commit whose every change since the verified commit matches these needs `check` alone.

### `lanes`

A lane is a group of tests run as declared. It is data, not a shell line; its keys are in [configuration.md](configuration.md#gate). `dispatch` is `shards` (a browser per mochitest file, the default), `one-browser`, or `standalone`, an invocation per file in the harness's restart-between-tests mode, which tests can ask for. `machArgs` refuses `marionette.*` prefs. A `--setpref` of a lane that a manifest of one of its mochitests pins to another value never reaches those tests, since the harness applies the manifest's value: the lane says so in a warning and with `pref-pinned=<name>[,<name>]` on its line, as `fireforge test` does ([testing.md](testing.md)), and runs. `quiet` is explained under [Quiet lanes](#quiet-lanes), `scenes` under [Scenes](#scenes), `paths` under [Lanes owed](#lanes-owed), `deep` under [The deep run](#the-deep-run) and `neutral` under [The baseline of a control](#the-baseline-of-a-control). A lane whose files were all skipped, by a condition of their manifest or with every test task skipped, ran no test and is red (`reason=no-tests`), as that run of `fireforge test` is ([testing.md](testing.md#the-verdict)).

`env` refuses names FireForge, the build or the toolchain owns: anything starting `FIREFORGE_`, `MOZ_`, `MACH`, `NODE_`, `GIT_`, `PYTHON`, `CARGO`, `RUST`, `LD_`, `DYLD_`, `XDG_`, `LC_` and similar, and names such as `PATH`, `HOME`, `TMPDIR`, `DISPLAY`, `CC`, `CFLAGS`. A value is one line of at most 4096 characters, and a path in it must stay inside the workspace or start with `{artifacts}`.

`browsers` is explained under [Several browsers in a workspace](#several-browsers-in-a-workspace), with what `{artifacts}` and `{lane}` name in a lane spread over browsers.

`validate.command` runs after the harness exits clean, and a nonzero exit reads red. It also runs when the lane's tests ran to their end and some were red (`reason=test-failures`), over what they wrote, so one run reports both kinds of red: the lane stays red whatever the validator says, and its line names the tests' red first and then the validator's verdict (`reason=test-failures; its validator exited 2`, or `its validator passed`). What a rejecting validator found is printed below that line, in the gate's report and in `gate status`: the lines of its output that begin with `red`, `fail`, `error` or `not ok` (in either case, at most 20), or its last ten lines when none does. It does not run after a harness that crashed, could not start its servers or ran no test, nor after an inconclusive run. It is an argument vector run from the project root: `node <script> [arguments]`, or a committed script by its path. `{artifacts}` expands to the lane's output directory, and no argument may name a path outside the workspace. The validator's environment names the project directory (`FIREFORGE_PROJECT_ROOT`) and the engine of the workspace the gate runs in (`FIREFORGE_ENGINE`). With `uploadDir`, what the harness uploaded is in `{artifacts}/upload`.

The validators of one gate never run at once, also while its lanes run in several workspaces ([Lanes in several workspaces](#lanes-in-several-workspaces)): each runs from its start to its end before the next starts, though the test runs of the lanes overlap. A validator reads its `{artifacts}` and the committed files of the project; a scratch path it writes outside `{artifacts}` is its own only while it runs, and it must not leave a file for another lane's validator to read.

### `stress`

A lane with `repeat`: it runs that many times, and every repetition must pass.

### `gtest`

A native test entry runs googletest cases of the engine, as `fireforge test --gtest` does ([testing.md](testing.md#native-tests)): `filters` are joined into one run, `repeat` runs it that many times, `env` sets the environment of the test process under the rules of a lane's `env` (a value starting `{artifacts}` names a path in the entry's output directory), and `deep` leaves the entry to a deep run. The entry compiles the gtest variant of the engine library under a host build slot before its tests, and is judged per test. Its ID in reports and for `--lane` is `gtest:<id>`.

### `controls`

Most negative controls are run once, by hand, and are not declared; which ones are worth keeping is in [testing.md](testing.md#once-or-kept). A negative control proves a test catches what it claims to ([testing.md](testing.md#negative-controls)): `diff` is a committed diff (project-relative) holding a mutation, `test` the engine-relative test that must catch it, and `assertions` the labels of the reds it must produce, every one. Reds at other assertions are reported and not held against it. A label is an assertion's message or the name of the test function it fails in ([testing.md](testing.md#expected-labels)), one per entry: an entry that lists two or more functions of the test file, separated by `;` or `,`, is refused before anything runs (`negative-control`), by the gate and by `test --control`. `allowed` lists labels of further reds the mutation is known to produce: they are left out of the reds listed as unexpected, none of them has to go red, and one that names a timeout accounts for a file the mutation leaves hanging. A control that goes red without one of its expected labels, or whose run crashes or times out, fails its entry as `wrong-red`, naming the expected labels and the test functions and messages seen. The diff may be in any form `fireforge test --control` reads ([testing.md](testing.md#the-diff)). `headed` runs the control's test with a window, and `deep` leaves the control to a deep run. `lane` names a declared lane whose way of running a test the control's own test takes: its `dispatch`, `env` (with `{artifacts}` the control's own output directory), `machArgs`, `uploadDir` and window, as for a test that only runs in that lane.

A control is judged the same however wide the change around it is and whether or not the change touches the file its diff mutates: it needs only that the diff applies to the engine the workspace holds.

A full gate runs the controls that have no standing proof for the commit and that the change affects directly; a deep run also runs those it does not ([Controls a landing gate leaves to the deep run](#controls-a-landing-gate-leaves-to-the-deep-run)). A control whose proof stands is not run: it is in the result as a pass with `carried` (the tree and time it was caught on, and whether the proof came from the shared ref or this checkout), counted in one line of the summary and as `carried=<n>` on the verdict line. Only a control this gate would otherwise run is carried or counted, so a landing gate carries none of the deep controls and counts against the landing controls alone (`28 of 28 declared control(s) stand as caught` for 28 landing controls whose proofs stand, whatever the deep ones are). A control that an acceptance names as `evidence` always runs, since a person is to look at what this run of it produced. Whether a proof stands is asked again by every gate: `--resume` and a continued run never take a carried control from the run they continue, and a recorded pass in which controls were carried stands only while each of those proofs still stands. `--all-controls` runs every control in the gate's scope, which is every landing control for a landing gate and every declared control together with `--deep`: it takes the full run also for a commit that would need only part of the gate, accepts no recorded result in which a control of that scope did not run (one that was carried, reused, skipped or is not in it), and reuses no control from an earlier run. A recorded result of a landing gate that lists a deep control as carried is not taken as it stands whatever the gate asks for: the gate runs. On a commit that is already verified the gate has nothing to decide and runs nothing, with or without the flag: there, `fireforge gate --lane 'control:*'` runs every control as feedback.

Before a gate waits for a workspace (a full run, or the shorter run of a controls-only commit), every declared control is judged as far as that needs no workspace ([testing.md](testing.md#before-the-wait)), also the deep ones a landing gate leaves out and the ones whose proof stands: a diff that cannot be read, that names no file of the engine, whose hunks do not fit or that leaves a JavaScript file unparseable, and a test file that does not exist, stop the gate there instead of hours into the run, in one refusal that names every such control with what it reports. A landing that moves the lines a deep control's diff patches is therefore refused itself, instead of the deep run after it. A `--lane` feedback run judges every declared control the same way when it names a control, and none when it names none. The judging reads the diffs and the files they patch from the checkout, and takes no workspace.

The controls of a run that share a workspace run in turn: each applies its mutation, builds what that mutation needs, runs its test, and restores. A control that is red does not stop the next. The tests of the controls run unmutated before the first mutation (a control whose tests were red there runs them again itself before it is judged), and the build of the restored engine is left to the next mutation's build, so _n_ controls whose mutations need a build cost _n_ builds plus one for the engine put back, not two each.

#### The baseline of a control

A control means something only when its test is green without the mutation. In a full gate, that green is taken from a lane or a stress run of the same gate instead of running the test file again, only when all of this holds:

- the entry passed as a whole in this gate, or in the run of the commit this gate continues ([Resuming](#resuming)), and the engine did not move under it;
- it ran in an invocation of exactly the control's test files: the same suite and the same paths, and nothing else in that invocation. The invocation passed in every repetition at the first attempt, with every file run to its end, none skipped and nothing unexpected. A lane that runs many files in one browser, or many xpcshell files in one call, therefore gives no baseline for any of them, since a control runs its own file by itself: for a mochitest file that is a browser of its own, the `shards` dispatch, and only a lane of exactly the control's xpcshell file gives one. With `gate.controlBaseline` set to `file`, such an invocation counts too when it ran every test file of the control, in the same suite and restart mode, and passed as above (see below for what that gives up);
- it ran the tests as a control does: no `machArgs`, no `env` variable and no `uploadDir` of its own but those the entry declares neutral (below), and with the same display mode, headed or headless, as the control, since a test can pass with a window and fail without one. In a lane spread over browsers, each chunk is held to the same;
- it ran on the same engine tree: either in the workspace the control is about to mutate (with the exact build that workspace holds when the control is about to run), or in another workspace of the same gate invocation on a valid build (not reused from a continued run and not `interrupted`/`unbuilt`) when both workspaces hold the exact same verified engine tree. A build made after the lane ran in the same workspace replaces the build the lane tested and ends its same-workspace baseline. A lane kept from a run being continued gives a baseline only in its own workspace when that workspace still holds the same engine tree and build (never across workspaces). A lane record that does not say which build it tested or whether it had a window is not eligible.

`gate.controlBaseline` says which of these passes count: `invocation` (the default) as described; `file` also an invocation that ran the control's files among others; `run` none, so every control runs its tests unmutated itself (a green recorded for exactly these tests in the workspace still counts). Under `file` the baseline is weaker: the control's file passed in lane order, after the files before it in that browser or call, not alone. A test that passes only when an earlier file left the browser or the profile in some state, and fails alone, then has a lane green and a red under the mutation that is not the mutation's doing; what keeps that from counting as caught is the control's expected assertion message, which must be among the failures. Set `run` to have each baseline run alone again.

A lane or a stress run declares what it sets that does not change what a test does under `neutral`: `env` names the variables of its `env` that only say where to write, such as a report the tests leave for a validator, and `uploadDir: true` says the same of its upload directory. A name `neutral.env` gives that its `env` does not set, and `uploadDir: true` on an entry without `uploadDir`, are refused when the configuration is read. Without `neutral`, every variable and the upload directory disqualify the entry, as before. `machArgs` always disqualify it, since a pref changes what the tests run against. A variable declared neutral that does change what a test does makes the control's baseline the green of another run than the control's: declare only those that do not.

```json
"lanes": [
  {
    "id": "tiles",
    "files": ["browser/base/content/test/tiles/browser_*.js"],
    "env": { "MEMORY_GUARD_JSON": "{artifacts}/memory.json" },
    "uploadDir": true,
    "neutral": { "env": ["MEMORY_GUARD_JSON"], "uploadDir": true }
  }
]
```

Otherwise the control's test runs unmutated as described above. That is always so for a feedback run and for `fireforge test --control`, where no lane of a gate stands behind the control, and for a control that runs in another workspace than the lane ran in, whose build is another one than the lane tested. Where the green came from is in the control's entry as `baseline` and at the end of its line (`baseline=lane:<id>`, `baseline=stress:<id>`, `baseline=run`, or `baseline=recorded` when the workspace had recorded a green run of exactly these tests on this engine and build), in its results document as `baselineFrom`, and in the control record. A lane keeps what it passed as `green.json` in its output directory. A control never takes a baseline from an entry that was red: it runs its test itself, and a test that is red there ends the control as `baseline-red`.

#### Controls in several workspaces

A source-mode project builds in a pool of workspaces, and the controls of one gate use the built ones that are free. `gate.controlWorkers` (default 2) is the most workspaces the controls of a gate run in at once: the gate's own, and further ones it leases as any command leases a workspace, without waiting. A gate that finds no second built workspace free runs its controls in turn in its own; so does a patch-mode project, which has one engine. Other sessions keep their place: a workspace an earlier waiter could use is not taken. `--wait-workers` waits for the further workspaces instead, as it does for the lanes ([Lanes in several workspaces](#lanes-in-several-workspaces)).

Each further workspace is brought to the checkout's tree. One whose build is behind that tree gets the build that catches up when that build compiles nothing (a UI build, with the build backend regenerated first when a `moz.build` lists other test manifests or script modules, [testing.md](testing.md#build-freshness)), and is left out with one line when its build would compile sources. The gate's own workspace is the reference for every further one: its engine tree, captured after its build, is the tree a further workspace must hold once it is prepared and built, and one whose engine differs (an upstream file edited by hand, component output written for another commit) runs no control. A control records the engine tree it ran against: when a further workspace's engine changed after it was prepared, the control is `blocked` (`inconclusive`), and nothing of it is recorded or kept as a proof. The controls are dealt to the workspaces by test file before the first runs, so the controls of one test stay together: controls with the same tests go to the same workspace; a workspace takes first the groups whose baseline a lane that ran in that workspace gives it (preserving locality), then remaining groups adopt cross-workspace lane baselines from the same gate invocation (where verified engine trees match) balanced by smallest share, and every worker's session is pre-populated with cross-workspace lane baselines so stolen groups do not repeat unmutated runs. Each workspace runs any remaining unmutated tests of its controls before its first mutation, and a workspace that has run its share takes the last group it has not started from the workspace with the most such groups, whole: a group a workspace has started stays with it. The gate checks that the checkout is on the commit it judges right before a workspace is prepared from it and again once it is, as it does at the end, and in source mode compares what the preparation wrote into the engine with the files of the commit, read from git's object store: the owned files by blob and mode, and the paths an override record deletes. For its own workspace a checkout that moved, or an engine that does not hold the commit's files, is `gate-tree-moved`, and a further workspace for which either fails runs no control of the gate, with one line saying so. A file whose git attributes could change its bytes when committed (`text`, `eol`, `filter`, `ident`, `working-tree-encoding`) is left out of the comparison, as are the contents of override records; a patch-mode engine is not prepared from the checkout's files, so only the checkout is checked.

The host locks apply as they do to controls run in turn: a mutation's build takes the host build slot, so compiles stay one at a time unless `buildSlots` allows more, and a headed control holds the display. Every workspace has its engine restored and built before its lease ends, also after a red control, and a mutation a killed gate left applied is put back by the next command that takes that workspace. The verdict of each control, the control record, the proofs and what `--resume` takes are those of a run in turn.

While more than one workspace runs controls, the output of each control is held back and printed whole when the control ends, so the controls appear in the order they ended; the summary lists them in the order declared.

#### Controls over a clone of the application

With `gate.controlOverlay` set to `on`, a control leaves the engine alone where the build allows it. A development build installs most front-end files (modules, chrome scripts, stylesheets, the files of widgets) into the application as links into the engine source. For a control whose mutation changes only such files, the gate borrows a copy-on-write clone of the built application bundle from the session's `OverlayPool` under the workspace's state directory (`overlays/`), replaces the links of the mutated files in the clone with files that hold the mutated content, and points the control's harness at the clone: `--appname=<clone>/Contents/MacOS/<binary>` for mochitest, `--xpcshell=<clone>/Contents/MacOS/xpcshell` for xpcshell, with the `--app-path` FireForge passes for a rebranded build ([testing.md](testing.md#how-tests-are-dispatched)) named inside the clone. The engine is not written, nothing is built and nothing is put back. Between overlay controls in the same session, only the replaced links are restored (`<1ms`) so the same APFS clone is reused across controls of the same build; pooled clones are removed when the session closes, and any clone a killed command left behind is removed by the next test run of that workspace.

Whether a mutation can travel that way is read from what the build installed, never from a file's name. Every place the object directory's install manifests name for a mutated file must be a link inside the application, and the application bundle must hold each of those places as a link to that file; a file the application holds in two places is replaced in both. A control runs in the engine, exactly as without the setting, when:

- the build copies or preprocesses a mutated file (a `*` entry of a `jar.mn`, a file with `#include` or `#ifdef`), so the application holds a regular file;
- no install manifest names a mutated file: a compiled source, a generated file, a file the build does not install;
- the build installs a mutated file outside the application too (under `_tests`, where a harness or a test reads it from the object directory), or it is a test file;
- the application does not hold one of the places as a link to the file, so a copy would stay without the mutation;
- the mutation adds or removes a file;
- one file of the diff is any of the above: a mutation travels whole or not at all;
- the control's test runs in a harness FireForge does not point at another application (anything but mochitest and xpcshell), or the run names its application directory itself (`machArgs` with `--app-path`);
- the build does not match the engine, or still holds the mutation of an earlier control of the same workspace;
- the build left no macOS application bundle (the clone is a bundle: on other platforms every control runs in the engine);
- the file system makes no copy-on-write clone there (not APFS, the state directory on another volume than the object directory, or the clone call fails). A full copy is never made in its place.

The diff of a control may be written against the checkout, as for any control ([testing.md](testing.md#the-diff)): a file of the source root or of a Furnace component is judged and laid over as the engine file it deploys to.

Only `caught` is taken from a clone. A control that reads anything else over a clone (`missed`, `wrong-red`, or a run that judged nothing) is not reported from there: it runs once more in the engine, and that run is the one judged, recorded and kept as a proof. A mutation the clone does not carry to the browser (a file the browser reads from the source tree or the object directory by path and not through the application, or one included into a preprocessed file) therefore costs a second run and never gives a wrong `caught` or a wrong `missed`.

How the mutation of the judged run reached the browser is in the control's entry as `via` (`overlay` or `engine`) and at the end of its line (`via=overlay`), in its results document and in the control record; for a control judged in the engine the results document and the control record also say why under `overlay` (`not laid over a clone of the application: the build copies or preprocesses <file> …`, or `over a clone of the application it read missed …`). A gate without the setting records neither. The verdict, the proofs, what `--resume` takes and the baseline of a control are those of a control run in the engine.

A clone links into the engine source for everything the mutation does not name, so no clone is at work while the engine holds a mutation. Within one workspace the controls over clones run beside each other, up to [`gate.controlBrowsers`](configuration.md#gate) (defaulting to [`gate.browsers`](#several-browsers-in-a-workspace)) at once, each with a browser of its own that takes a browser slot of the host ([configuration.md](configuration.md#host-configuration)). A control that takes the engine waits until no other control of its workspace is at work and none is left to start, here or in a group another workspace has not begun, and then the waiting ones run in turn as described above. With the setting on, the output of each control is held back and printed whole when the control ends, also with one workspace. Controls run in the control phase after lanes finish, using `gate.controlWorkers` workspaces, up to `gate.controlBrowsers` concurrent overlay controls per workspace, file-level grouping, and cross-workspace lane baselines; once a worker's overlay wave finishes, FireForge verifies the clean engine tree once per worker and marks the wave's overlay controls inconclusive if the engine changed.

What the setting gives up, against a control run in the engine:

- The unmutated run of a control starts the built application, and the mutated run starts a clone of it. A red that the clone itself causes, and not the mutation, is judged against the expected labels like any red. A label that is an assertion's message is not met by such a red; a label that is only the name of a test function is met by any failure in that function. Before turning the setting on for a project, run its controls both ways on one commit and compare the outcomes (`fireforge test <test> --control <diff> --expect <label> --overlay on` and `--overlay off`).
- A control over a clone proves the test against the application as built, with the mutated file in place of its link. It does not prove that a build of the mutated engine succeeds. For a linked file a build does nothing but link it, so nothing else differs; a mutation that touches anything a build processes runs in the engine.
- A proof of a control caught over a clone stands like any proof ([Controls owed](#controls-owed)). The control record says which way each run went.

### `runs`

A smoke start of the built browser, as `fireforge run --smoke-exit` does it; its keys are in [configuration.md](configuration.md#gate). Without `headless` it holds the display lock. `validate` judges what the run wrote, such as `{artifacts}/console.txt`.

The start passes only when no console error is left that the allowlist does not accept, and the browser printed a line of its own after mach logged starting it: output before that line, and Python warnings and tracebacks, are the launcher's and show nothing about the browser. A browser that exits cleanly and early passes when it printed such a line. A window that elapses without such a line fails with `smoke-launch-failed` (exit 13), as does an early exit that is not clean or printed nothing; an unaccepted console error fails with `smoke-console-errors` (exit 12).

The console allow file holds one regular expression per line; blank lines and `#` comments are skipped. A `# max-hits: <n>` comment caps the entry on the line right after it: that entry matching more than _n_ lines fails the start as an unaccepted error does (exit 12). A directive without a positive integer, or not followed directly by an entry, is refused (exit 8).

### `acceptance`

Decisions only a person can make, such as a visual check. `reason` says what is decided; `evidence` lists the declared entries (`lane:<id>`, `stress:<id>`, `gtest:<id>`, `control:<id>`, `run:<id>`) whose outputs the person looks at.

`paths` limits when the decision is owed: globs of repository paths, matched as `gate.documents` is (a pattern without a slash matches a file name at any depth). An acceptance with `paths` is owed only when a path that changed since the verified commit matches one of them, so a change that touches nothing the person would look at moves the ref without waiting for them. Without `paths` it is owed by every commit that is not documents-only or controls-only. While no commit is verified there is nothing to compare against, and it is owed.

An acceptance that a lane names in `scenes.acceptance` is decided by what that lane's screenshots show instead of by `paths`: it is owed exactly when a scene differs from the verified commit's ([Scenes](#scenes)).

An acceptance that stands on a deep entry (its `evidence` names one, or a deep lane names it in `scenes.acceptance`) is owed only by a gate that ran the deep entries: a landing gate produced nothing of it to look at, and lists it as not owed. Its `paths` are matched against what changed since the last deep pass instead of since the verified commit, because the deep run is the first to show it: a landing gate that verifies a change to `src/ui.ts` leaves the acceptance with `"paths": ["src/**"]` to the deep run of that commit, which owes it. With no deep pass, or one that is not an ancestor of HEAD, it is owed.

### `controlWorkers`

The most workspaces the controls of one gate run in at once, an integer from 1 (default 2). `1` runs them in turn in the gate's own workspace ([Controls in several workspaces](#controls-in-several-workspaces)).

### `controlOverlay`

How the mutation of a control reaches the browser: `off` (the default) applies it to the engine, builds what it needs and puts the engine back; `on` lays it over a copy-on-write clone of the built application where everything the build installs of the mutated files is a link, takes `caught` from that run, and runs every other control and every other outcome in the engine. See [Controls over a clone of the application](#controls-over-a-clone-of-the-application), also for what `on` gives up. `fireforge test --control` takes the same choice from this key, and `--overlay <off|on>` overrides it for one command.

### `laneWorkers`

The most workspaces the lanes, stress runs and native test entries of one gate run in at once, an integer from 1 (default 1, which runs them in turn in the gate's own workspace). See [Lanes in several workspaces](#lanes-in-several-workspaces).

### `flakeRerunOnLoad`

Boolean (default `true`). When a non-scene lane of a full gate fails only in up to 5 untouched test files (outside the commit's affected set) with a passing validator and no unplanned or unattributed failures while host load peaked above `2 × CPUs`, FireForge reruns each failing file once in isolation under the lane's environment. If every isolated rerun passes, the lane passes with `flaky` recorded in `result.json` (and appended to `~/.fireforge/flakes.jsonl`) while excluding those files from control baseline reuse; if any isolated rerun fails, the lane remains red.

Full landing and deep gates also queue ahead of normal feedback and `fireforge test` waiters on shared host locks (browser slots, build slots, display, and workspaces) so concurrent sessions do not starve a landing gate; under back-to-back full gates, normal waiters may wait longer or hit `lock-timeout` (exit 15).

### `browsers`

The most browsers one workspace of a gate has at work at once, an integer from 1 (default 1: one harness at a time in a workspace, as without the key). See [Several browsers in a workspace](#several-browsers-in-a-workspace).

### `budgetMinutes`

The minutes a full gate may take, a number above 0. A full run that took longer says so in one line of its summary: its time by the clock, the budget, and the three entries that ran longest in it. Nothing else changes: not the verdict, not the exit code. With the key declared, the verdict line of a gate that ran ends with that time as `duration-ms`; the JSON documents carry it either way ([machine-output.md](machine-output.md#gate)).

### `deep`

When a deep run is owed ([The deep run](#the-deep-run)): `paths`, `commits` and `days`, every one optional, are in [configuration.md](configuration.md#gate).

Without `gate.deep` no deep run is ever owed and no landing gate runs a deep entry.

## What a gate run does

`fireforge gate` decides, in this order:

1. **Clean tree.** There must be a commit (`gate-no-commit`, exit 4), and the working tree must equal it (`gate-dirty-tree`, exit 1). Untracked files that are not ignored count. Ignored means by the repository's ignore rules or by the ignore file you keep for every repository: the `core.excludesFile` of your global git configuration, else `$XDG_CONFIG_HOME/git/ignore` or `~/.config/git/ignore`. Nothing else of the global configuration is read. `gate status` judges cleanliness the same way.
2. **Already verified.** When `refs/fireforge/verified` is at HEAD, the result is `verified` at once. A deep run (`--deep`) of such a commit still runs, until `refs/fireforge/deep` is at HEAD too.
3. **Fast-forward only.** When the verified commit is not an ancestor of HEAD, the gate refuses (`gate-not-fast-forward`, exit 4). A verified commit that was rebased is a new commit the ref does not know: merge the verified commit, or the branch that holds it, into yours instead of rebasing, and the ref stays an ancestor. `--allow-rewrite` moves the ref to a commit that does not descend from it.
4. **Recorded pass.** When this checkout recorded a passing full run for this commit, with the same tree, the same FireForge build and the same `gate` declaration, that result stands and nothing runs again. The declaration is compared with the contents of the files it names (each control's diff, each `consoleAllowFile`), so a file git ignores cannot change under a recorded pass. A pass that left a lane out as not owed stands only while that lane is still not owed, one that carried or deferred a control only while a gate would still not run it, and a pass without the deep entries does not answer a gate that runs them.
5. **Documents only.** When every path changed since the verified commit matches `gate.documents`, only `check` runs.
6. **Controls only.** When what changed since the verified commit is documents, the diff files of declared controls, and `fireforge.json` differing only inside `gate.controls`, the product code, the lanes and every control that did not change stand as the verified commit proved them. The gate leases a workspace and runs `check`, beside it the build, and then the controls whose diff file or declaration changed or that a commit added. A control diff that the build reads (a file under the source root, `components/`, `patches/` or `configs/`) or that another declared entry names, an acceptance whose `evidence` names a control that would run again, and anything else in the change take the full run instead. When no control changed, `check` alone runs, as for documents.
7. **Full run.** Otherwise the gate leases a workspace and starts `check` and, at the same moment, component deployment and the build, followed by every lane, stress run and native test entry the commit owes (in several workspaces at once where [`laneWorkers`](#lanes-in-several-workspaces) asks for it); the build and those entries do not wait for the check ([The check beside the build and the lanes](#the-check-beside-the-build-and-the-lanes)). The controls the commit owes run once the check and the last of those entries have ended, and then every smoke start. A lane whose `paths` no change matches is left out as `not-owed` ([Lanes owed](#lanes-owed)), a lane that passed at an ancestor with nothing it is owed by changed since stands on that pass and does not run ([Earlier passes](#earlier-passes)), and a deep entry is left out as `deep` unless this is a deep run ([The deep run](#the-deep-run)). A red lane does not stop the others, so one run names every red lane. A red check, lane, stress run or native test entry keeps the controls from starting: they are many, the commit does not land, and what they would prove is proven by the gate of the next commit. Each is recorded `skipped` with `not started:` and the red entries, and the summary counts them in one line (`controls-skipped=<n>` on the verdict line). An entry that is `blocked` does not stop them. After a red build the rest is skipped. The result is recorded for the commit.

`--all-controls`, `--all-lanes` and `--deep` each ask for entries a shorter run would leave out, so a gate with one of them takes the full run also for a commit that would need only part of the gate (steps 5 and 6).

Every run that did work ends the same way: HEAD and the working tree must be unchanged (`gate-tree-moved`, exit 14), checked before any result is recorded or the ref moves. A controls-only run records no result for the commit, since it proves only what it ran; the commit stands through the ref, like a documents-only one.

One gate runs on a commit at a time in a checkout. A second gate on the same commit says it is waiting for a running gate of the same commit (`--wait-lock` bounds the wait), and then reports the result the first recorded, whatever it was: `verified`, `pending`, or `failed` with the recorded entries and the exit code the first gate had. It says that it ran nothing itself, so it never deletes logs a running gate is writing and never starts the work twice. After such a wait only `--resume` or `--fresh` runs anything. A gate of another commit whose hash shares the first two characters waits the same way and then judges its own commit.

Of the gates that can move one ref, one runs in the repository at a time, whichever worktree it runs from: before step 2 reads the refs, a gate takes the repository's turn of each ref it can move, and a gate that waited for one is judged against where the gate before it left the refs ([Gates in several worktrees](#gates-in-several-worktrees)). A gate of the verified commit that runs no deep entry moves nothing and takes no turn.

Before a full run, a feedback run or the check of a documents-only commit starts work, and again before each entry, the gate reads the free disk space ([Disk space](#disk-space)); before such a run it also reads how fast the host runs git ([A slow host](#a-slow-host)).

Then:

- Anything red: the result is `failed`. Exit 5 when the build or a declared entry is red, exit 1 when only `check` is (`gate-check-failed`).
- An entry that could not judge the commit is `blocked`, not red: a lock it needed did not come free (`lock-timeout`, exit 15), the engine changed while it ran (`gate-inconclusive`, exit 14), the host slept, lost its network, had no display awake or (for an entry with a window) had input during both of its runs (`gate-host-disturbed`, exit 14; [A host that sleeps or loses its network](#a-host-that-sleeps-or-loses-its-network)), or a volume had too little free space to start it (`disk-low`, exit 14; [Disk space](#disk-space)). When every failed entry is blocked the gate exits with that code and its hint, as `test` does, instead of reading the commit as bad; run it again, and what passed is not run again ([Resuming](#resuming)). A red entry beside a blocked one keeps exit 5.
- Everything passed, but acceptances the commit owes are not recorded for this tree: the result is `pending`, exit 0, and the ref does not move. The next `gate` reuses the recorded pass. A documents-only or controls-only commit needs no acceptance, an acceptance with `paths` is owed only by a change that matches them, and one a scene comparison decides is owed only when a scene differs ([Scenes](#scenes)); the summary lists each acceptance that is not owed, with why.
- Everything passed and every acceptance the commit owes is recorded: the ref moves to the commit by compare-and-swap against the value it had when the gate started, or against the ancestor of the commit it advanced to while the gate ran. If another gate moved it anywhere else, the gate leaves it there (`gate-ref-moved`, exit 4); a running gate finds that out at its next entry boundary and starts no further entry ([Gates in several worktrees](#gates-in-several-worktrees)). When gates of other worktrees run or wait as the ref moves, the gate's closing lines name them. The result is `verified`. The scenes of each lane that declares them are then stored for the commits after this one. A gate that ran the deep entries then moves `refs/fireforge/deep` to the commit as well.

An entry that was left out (`not-owed` or `deep`) ran nothing, takes no time and counts for nothing in any of this: it is listed after the entries that ran, with why, and never keeps the ref from moving.

A gate that exits 0 has not necessarily moved the ref: read `result=` on the verdict line ([machine-output.md](machine-output.md#gate)).

With `"worktree": { "clear": "after-gate" }` in `fireforge.json`, a full gate that ends `verified` then clears the repository's landed worktrees and merged branches as its last step, exactly as `fireforge worktree clear` does with its default idle window ([workspaces.md](workspaces.md#clearing-landed-worktrees)). It prints what it removed before the verdict line, and the JSON document carries the clearing as `cleared`. The step never changes the verdict or the exit code: a clearing that cannot run is a warning on stderr. A `--lane` run, a `pending` gate and a failed one clear nothing.

### The check beside the build and the lanes

A full run and a controls-only run start `check` and the rest of the run together. While the check is at work the gate deploys the components, builds, and runs the lanes, stress runs and native test entries, so the time of the check is no longer spent before the first lane starts. Nothing about the verdict changes:

- A red check is the gate's red as before: the result is `failed`, the ref does not move, and the exit code is 1 with `gate-check-failed` when the check alone is red, whatever the lanes came to. A red check stops no lane, so one run still names every red of the lanes; it keeps the controls from starting, as a red lane does.
- The check stays the first entry of the summary, of the JSON document and of the record, whenever it ended.
- The lines the check prints are held back and written as one block when it ends. They stand after the lines of the build and of the entries that began while it was at work, never between them.

Two kinds of entry wait until the check has ended, each with a line that says so (`Gate: <entry> held until the check has ended.`):

- The controls. A control changes the engine's source, which the check reads.
- A [quiet](#quiet-lanes) lane or stress run. It measures a host at rest, and a check at work is load on the host.

The check runs in the workspace the gate holds. It reads the engine's source and writes none of it; the build writes the object directory. Both begin with a component deployment into that workspace, and the gate makes the two one after the other, so the second finds what the first wrote.

What this gives up against a check that runs first:

- The tools of the check (the type check, the linters, the audits and the extra steps) run beside the compile and beside the test browsers of the lanes. A lane that goes red under that load is a lane that times itself: declare it `quiet`, and it starts once the check has ended.
- A check that ends with an error instead of a result (an interrupt, a failure outside its steps) used to end the gate before the build started. The build and the entries at work now end first, and the gate then ends with that error.

There is no setting for the earlier order: a gate never used the check's result to decide whether the build and the lanes run.

### Lanes owed

A lane or a stress run that declares `paths` says which repository paths can affect it:

```json
{
  "id": "sidebar",
  "files": ["browser/base/content/test/sidebar/browser.toml"],
  "paths": ["src/browser/base/content/sidebar/**", "src/browser/themes/**", "*.ftl"]
}
```

The globs are matched as `gate.documents` and an acceptance's `paths` are: against the repository paths that differ between the verified commit and HEAD, and a pattern without a slash matches a file name at any depth. They are paths of the repository, not of the engine: a source-mode project names its owned files where they lie under the source root. The lane is **owed**, and runs, when at least one changed path matches. Otherwise it is listed as `not-owed` with the reason, runs nothing, and does not keep the ref from moving: the verified commit proved it, and nothing it names changed since. A lane without `paths` is always owed.

The paths say nothing, and every lane is owed, when:

- no commit is verified yet, or the verified commit is not an ancestor of HEAD;
- `fireforge.json` changed outside `gate.controls` since the verified commit. That covers the gate's own declaration, the pinned Firefox, the patch policy and every other key; a change that only adds, edits or removes entries of `gate.controls` is an input of the controls alone and leaves the lanes as they are;
- the FireForge the project pins changed: what a `package.json` in the repository asks for under FireForge's package name, or what `package-lock.json` or `npm-shrinkwrap.json` resolves it to. A `pnpm-lock.yaml`, `yarn.lock` or `bun.lock` is not read: it counts whenever it changed and names the package;
- `--all-lanes` is passed.

One lane is owed whatever its own paths name when:

- a file in the directory of one of its `files` changed, where the checkout holds that directory as engine files: under the source root of a source-mode project, or in a component's directory. A lane's tests, head files and manifests therefore need no entry in `paths`. The directory is that of the declaration as the test planner reads it, so `engine/browser/...` names `browser/...`. A patch-mode project keeps its changes in the patch queue, where no path names one engine file, so its lanes name `patches/**`, or the patches that can affect them;
- a repository file that its `validate.command` or its `env` names changed: a word of the command or a value of the environment, or the value of a `--name=value` word, that is a path of the repository, relative to the project's root (where the validator runs) or absolute. A named directory counts with everything below it, and a word with `{artifacts}` or `{lane}` names the entry's output, not a file of the checkout. So the script a validator runs and the baselines it reads need no entry in `paths`;
- an acceptance the commit may owe stands on it (its `evidence` names the lane, or the lane names it in `scenes.acceptance`), since a person can only accept on what this gate produced. An acceptance that is recorded for the tree (and, for a scene acceptance, covers the scenes in force), or whose own `paths` no change matches, asks for nothing.

A deep lane with `paths` is judged the same way against the commit of the last deep pass instead of the verified commit, since only a deep run ever proved it.

`fireforge gate status` lists which lanes a gate of HEAD would run ([Status](#status)). A `--lane` feedback run runs the entries it names whatever their `paths` say. What this cannot see is a change outside the declared paths that reaches the lane anyway: `paths` is the project's promise, and `fireforge gate --all-lanes` runs every lane, for example before a release.

### Earlier passes

A lane that is owed since the verified commit may have passed since, in a gate of an earlier commit of the branch that was red for another lane, or that ended when the verified ref moved under it. A gate of the fix, or of the merge that brings in the new verified commit, does not run such a lane again when nothing it is owed by changed since that pass. It **stands** on the pass:

- The pass was recorded by a full gate or by a clean, unmoved `--lane` feedback run, in which the entry ran whole on the engine of the workspace and passed, by its rules for a pass: an entry that was blocked, inconclusive or skipped is no pass, and neither is one taken from an earlier run or one that stood on a pass itself. The run it was part of may have ended red, been killed, or ended because the verified ref moved: each entry is recorded as it ends, on a checkout still at the commit.
- It was made under the same proof semantics version (`PROOF_SEMANTICS_VERSION`, qualified by dirty build identity during local FireForge development so routine CLI patch bumps do not invalidate standing passes), on the same pinned Firefox, on a host of the same operating system and processor architecture (as Node names them: `darwin` and `arm64`, say), and under the same declaration of the entry: its own keys, and `gate.build` and `gate.browsers`, which change how it runs. A pass that does not say its operating system and architecture stands for nothing.
- Its commit is an earlier/distinct commit (`commit !== HEAD`, or `commit === HEAD` for a clean `--lane` feedback pass not superseded by a newer failing full gate on that commit, since a second full gate of the same commit without `--resume` is a retry, [Resuming](#resuming)), and still has the tree the pass names. Non-deep lanes without `paths` also record passes for exact-tree carry (matching `tree` on another commit, such as a reworded amend or identical-tree merge), and editing a test file owned by one sibling lane does not invalidate another lane whose broad `paths` glob happens to match that test file.
- Nothing the entry is owed by changed between that commit and HEAD, by exactly the rule of [Lanes owed](#lanes-owed) with the commit of the pass in place of the verified commit: a path its `paths` match, a file in the directory of its tests, a file its validator or its environment names, `fireforge.json` outside `gate.controls`, the pinned Firefox, the FireForge the project pins, and an acceptance that stands on it whose `paths` match a change since the pass (or that has none) and is not recorded for the tree.
- Nothing any of its test files takes changed between that commit and HEAD, by the rule that decides when a control's proof falls and what `fireforge test --affected` lists ([Controls owed](#controls-owed), [testing.md](testing.md#tests-a-change-affects)): the test file itself, the part of its directory's manifests that applies to it, what that installs unconditionally or what the test, its loaded scripts, or referenced support fixtures name (concrete single-file `[DEFAULT] support-files` other than `head.js` count only when referenced directly or transitively), and the manifests and `moz.build` files above it. Against the verified commit `paths` remains the project's promise of what reaches a lane from elsewhere; a pass stands in place of a run that the change since the verified commit owes, so it is held to what its tests take as well. Where that cannot be read the entry runs: a test file the entry names that the checkout does not hold, in a project with a source root; a glob, directory or manifest that selects no test file the checkout holds; a declaration the test planner refuses; or what git cannot read. A project without a source root keeps the engine's changes in its patch queue, so there a change anywhere in the queue makes every entry run.
- HEAD descends from the verified commit. While no commit is verified, or the verified commit is not an ancestor of HEAD, the paths of a lane say nothing ([Lanes owed](#lanes-owed)), and no entry stands on a pass either.

Of the passes of an entry that fit, the newest stands. An entry that stands is a pass of the gate, in `entries` with `stood` (the commit and tree of the pass, when it ended, and why nothing changed since) and `durationMs` 0; its line ends `[stood on its pass at <commit> (<time>): <why>]`, the summary names it with the commit, and the verdict line carries `stood=<id>@<commit>` ([machine-output.md](machine-output.md#gate)). This is apart from `not-owed`, which is about the verified commit and runs nothing, and from `reused`, which takes an entry from an earlier run of the same commit. `gate status` says before a gate which lanes would stand, as `stood` with the commit ([Status](#status)).

**Output a person looks at.** A lane that declares `scenes`, and an entry an acceptance names as `evidence`, stand only with their output: the pass records where its output directory is and a digest of its files, and the gate copies that directory into its own run directory and checks the copy against the digest. A lane that declares scenes then has them compared for HEAD there, against the baseline in force, as a lane that ran would ([Scenes](#scenes)): `scenes.json` names HEAD and its tree, the acceptance the comparison decides is owed exactly when a scene differs, and a verified gate stores those scenes as HEAD's. When the output is gone (its run directory was removed, or it lies on another machine), was changed since, or cannot be copied, the entry runs. A person who accepts therefore looks at pictures made at the commit of the pass, on a tree that differs from HEAD's only in paths neither the lane nor the acceptance names; an acceptance whose `paths` match a change since the pass makes the lane run, so no acceptance is recorded or carried for pictures of a tree whose inputs to them differ. The run directory the output lies in is kept while a gate brings it; the newest-five rule can remove it later, and the lane then runs again.

**What takes no part.** An entry without `paths` is always owed, so it always runs: the native test entries and the smoke starts declare none. A deep entry takes no part either way, records no pass and stands on none: the deep ref says that the deep entries passed together on one commit, and a deep run is owed by commit count and age as well as by paths, so that soak and performance runs are repeated whatever the paths say ([The deep run](#the-deep-run)). Controls have their own proofs ([Controls owed](#controls-owed)).

`--fresh` and `--all-lanes` stand on no pass, and every owed entry runs. Whether a pass stands is asked again by every gate: a resumed or continued run never takes an entry that stood from the run it continues.

The passes are kept for every worktree of the repository as one JSON blob behind the ref `refs/fireforge/passes`: the newest few per entry, each with its commit, tree, FireForge build, pin, operating system and architecture, declaration, when it ended, its detail, and for an entry whose output a person looks at the absolute path of that output and its digest. The ref moves by compare-and-swap, and a writer that lost the race adds its passes to the winner's. A blob that cannot be read stands for nothing, every entry runs, and the next pass replaces it; one written by a newer format is left as it is.

### The deep run

Some entries are too slow or too disruptive to run for every landing: performance and soak tests, many repetitions of a timing-sensitive file, headed captures that take over the screen, controls of lesser weight. `"deep": true` on a lane, a stress run, a native test entry or a control marks it as one (when `gate.deepControlsOnChange` is `true`, a landing gate still runs a `deep` control whose own diff, declaration or inputs changed since its last proof):

```sh
npx fireforge gate          # a landing gate: deep entries are left out
npx fireforge gate --deep   # a deep run: they run as well
```

- A **landing gate** leaves the deep entries out. Each is listed as `deep`, ran nothing, and does not keep `refs/fireforge/verified` from moving.
- A **deep run** runs everything a landing gate of the commit runs and the deep entries. The rules for what a control and a lane with `paths` owe apply to both kinds of entry, and `--all-controls` and `--all-lanes` still force all of them. A deep run of a commit this checkout already gated takes the passes of that run instead of repeating them, as a continued run does ([Resuming](#resuming)); `--fresh` runs everything. A deep entry never stands on a pass of an earlier commit ([Earlier passes](#earlier-passes)); a landing entry of a deep run may.
- When a deep run ends `verified`, it also moves `refs/fireforge/deep` to the commit, after the verified ref and under the same rules: by compare-and-swap against the value it had when the gate started, and fast-forward only. A gate whose result would move the ref while the last deep pass is not an ancestor of HEAD refuses before the verified ref moves (`gate-deep-not-fast-forward`, exit 4): one that is about to run the deep entries refuses before it runs anything, and one that takes a recorded result of the commit that ran them refuses when it reads it. `--allow-rewrite` moves the ref there anyway. A deep ref another gate moved meanwhile is left where that gate put it, with a warning.

A `--lane` feedback run runs a deep entry it names like any other.

**When a deep run is owed** is for the project to say, under [`gate.deep`](#deep). With it, a deep run is owed for HEAD when any of this holds:

| Reason      | Meaning                                                                                                |
| ----------- | ------------------------------------------------------------------------------------------------------ |
| `never-run` | No deep run has passed yet                                                                             |
| `diverged`  | The commit of the last deep pass is not an ancestor of HEAD                                            |
| `paths`     | A path `gate.deep.paths` names changed since the last deep pass                                        |
| `entry`     | A path a deep lane or stress run is about changed since the last deep pass (below)                     |
| `commits`   | HEAD is more than `gate.deep.commits` commits ahead of it                                              |
| `days`      | The last deep pass is older than `gate.deep.days` days                                                 |
| `pin`       | The pinned Firefox changed since the last deep pass                                                    |
| `fireforge` | The FireForge the project pins changed since the last deep pass, read as for [Lanes owed](#lanes-owed) |

A deep lane or stress run is about the repository paths its `paths` match and the test files its `files` select, as engine files under the source root or a component's directory; in a patch-mode project the tests are not files of the repository, so only `paths` count there. The reason names the first such entry and path. A deep control's diff or test does not owe the run: a control whose proof no longer stands is listed by itself ([Controls owed](#controls-owed)).

Without `gate.deep` nothing is ever owed, and a deep run happens only when someone asks for one.

Being owed runs nothing by itself: `gate status` reports it ([Status](#status)), and a release waits for it.

#### Beside the landings

Run `fireforge gate --deep` on the verified commit. It then moves only `refs/fireforge/deep`, takes what the landing gate of the commit passed, and holds up nobody:

- Landing gates take another turn ([Gates in several worktrees](#gates-in-several-worktrees)), and `fireforge test` does not wait for it.
- With `yieldToGate` in `~/.fireforge/host.json` it gives way: while a landing gate is at work on the host it starts no further entry. It gives its workspaces and its turn back, waits for that gate to end, and goes on with what is left. An entry at work is let finish, so a long lane delays that by its own length.
- What it passed until then stands. A deep run that is stopped goes on the same way when the command is given again on the commit, as any run that judged nothing red does ([Resuming](#resuming)).
- With `--fresh` or `--all-controls` it does not give way, since going on would take the passes it was asked not to take.

A deep run of a commit that is not verified yet is the landing gate of that commit too: it moves both refs, and landing gates and tests wait for it.

#### Before a release

A release asks for two things of `fireforge gate status --json` on its commit: `deep.owed` is `false`, and no entry of `controls` has the `reason` `missed`, `wrong-red` or `not-caught`. The first says that a deep run passed recently enough by what `gate.deep` declares; the second, that no control is known to have failed since. `fireforge gate --deep` settles both, and runs only what is owed since the last one.

#### The record of the last deep pass

When the last deep pass was made is kept as a JSON blob behind the ref `refs/fireforge/deep-state`, which every worktree reads as it reads the other refs. A deep pass moves `refs/fireforge/deep` and the record in one ref transaction, so two deep passes at once leave the record of the one that moved the ref; one whose record cannot be written moves neither ref and is an error, and the next `gate --deep` of the commit finishes it from the recorded run. Without a record (a deep ref fetched from another machine) the commit's own date counts. A record that exists and cannot be read is shown by `gate status` as the error `gate-deep-state-unreadable` where the state would be; landing gates do not read it, the next deep pass replaces it, and `git update-ref -d refs/fireforge/deep-state` removes it.

### Lanes in several workspaces

A source-mode project builds in a pool of workspaces. With `"laneWorkers"` above 1 under `gate`, the lanes, stress runs and native test entries of one gate run in up to that many built workspaces at once: the gate's own, and further ones it leases as any command leases a workspace, without waiting. A workspace an earlier waiter could use is not taken. A gate that finds no second built workspace free runs the entries in turn in its own, as it does with `laneWorkers` at 1 (the default) and in a patch-mode project, which has one engine.

```json
{ "gate": { "laneWorkers": 2 } }
```

A gate that runs its lanes, or its controls, in fewer workspaces than the configuration allows says so in one line before they start: in how many of how many, and which commands hold the workspaces it could not take, or that the pool holds no further built one. A workspace it left out is named in a line of its own with the reason.

`fireforge gate --wait-workers` waits in the line for further workspaces (bounded by `--wait-lock`). When no further spare is immediately free, the entries start right away in the gate's own workspace and any spares already ready instead of blocking on busy spares. As additional spares come free and pass preparation, they join the active lane queue or steal unstarted control groups; when the phase finishes first, any remaining spare wait ends cleanly and leaves the queue. A workspace that is not built or that the gate left out stays free for commands behind it in the line. It does not wait where the pool holds no further built workspace.

**What a further workspace must be.** A gate ends verified only where a gate that runs every entry in turn in one workspace would, so a further workspace takes an entry only after it is prepared from the gate's commit, exactly as the further workspace of the controls is ([Controls in several workspaces](#controls-in-several-workspaces)): the checkout is checked to be on the commit right before the workspace is brought to it and again once it is, in source mode what the preparation wrote into the engine is compared with the files of the commit, and a workspace whose build is behind the tree gets the build that catches up first when that build compiles nothing. The gate's own workspace is the reference: its engine tree, captured after its build, is the tree a further workspace must hold once it is prepared and built, so an upstream file edited by hand in a further workspace, or component output written there for another commit, keeps it out, since a lane could pass there where it fails in the gate's own. A workspace whose build would compile sources, whose volume is short of space, whose build did not succeed, whose engine tree differs, for which a check fails or that cannot be checked at all runs nothing of the gate, which says so in one line; that is never a red. An entry that ran in a further workspace counts only when the engine tree its run recorded is the reference tree; otherwise the entry is `blocked` (`inconclusive`) with the reason, never a pass, and the next gate runs it again. Where `gate.build` is `full`, the gate's own workspace gets a full build that a further one is not given, so the entries run in turn in the gate's own.

**Order.** The build of the gate's own workspace comes first, then the further workspaces are leased and made ready, before any entry runs. When the queue holds both `quiet` and non-quiet entries, it runs in two waves: non-quiet entries first (overlapping immediately with `check`), and `quiet` entries in a second wave once every non-quiet entry has ended (with a brief wave barrier while the last non-quiet entry finishes), so a quiet entry's exclusive `browserSlots` hold never contends with non-quiet lanes. Within each wave, the entries stand in one queue, and each workspace takes the entry at the head when it is free: nothing is dealt in advance, so a slow lane holds back no other. In one workspace each wave is in the order declared. In several, the entries that took longest when they last ran come first, so the longest does not start last and run alone at the end: the time is that of the newest gate result this checkout keeps in which the entry ran to a judgement, and an entry with no such time keeps its declared place after the timed ones. A red entry does not stop the others. The controls of the gate start only after every lane, stress run and native test entry has ended in every workspace, since they compile and a quiet lane must have no compile beside it; the smoke starts follow the controls. The leases of the further workspaces end with the last of the entries, and the controls lease theirs anew.

**Locks.** A `headed` entry holds the display, so headed entries follow each other whichever workspace runs them. Browser entries that need the harness's server ports as they are (`test.mochitestPorts: "fixed"`, [testing.md](testing.md#ports)) follow each other inside the gate, before the host's port locks are asked for, so a gate with `--wait-lock 0` runs them one after the other as a gate in turn would, and is not blocked by its own second entry. The validators of the lanes run one at a time ([`lanes`](#lanes)). The `quiet` entries of one gate share the quiet lock ([Quiet lanes](#quiet-lanes)): two of them run at once, and a compile waits for both. A native test entry compiles its gtest variant under a build slot and the quiet lock like any compile, so it waits while a quiet lane of the same gate runs.

**Records.** Each entry is recorded when it ends, as in a run in turn, and `gate status` names every entry at work with the workspace it runs in ([A gate that outlives its session](#a-gate-that-outlives-its-session)). `--resume` and a continued run take the passes of the earlier run whichever workspace made them. A lane's `green.json` names the engine it ran in, and a control takes that lane's result as its baseline only when it runs in the same workspace ([The baseline of a control](#the-baseline-of-a-control)). A lane with `scenes` compares and stores its scenes the same wherever it ran. The host is watched and the host load noted for each entry by itself: what the host did while two entries ran is in the record of both, and each of them that was red then runs once more.

**Output.** While more than one workspace runs entries, the gate says in one line which entry starts in which workspace, holds the output of each entry back and prints it whole when the entry ends, so the entries appear in the order they ended; the summary lists them in the order declared. What the harness and a build print is held only up to about half a megabyte for one entry: an entry that prints more shows the lines the gate itself wrote and one line that names `<entry>.printed.log` beside the entry's output directory (`lane-sidebar.printed.log` for `lane:sidebar`), which holds everything the entry printed since it began, both runs of an entry that ran twice included, and what its build and the set-up of the test backend printed before the harness log opens.

An interrupt stops every workspace: no workspace takes another entry once the interrupt has arrived, even while an entry that ended is still being recorded, the entries at work end as interrupted, and each workspace is left as an interrupted gate leaves its one. The record of the run names each entry at work until its own end, and the first interrupt's note.

A gate records its result only with a result for every entry it owed; a missing one is an error, never a pass.

### Several browsers in a workspace

A built workspace can run more than one headless browser at a time: each harness gets its own Marionette port, temporary folder, test list and upload directory ([testing.md](testing.md#several-browsers-at-once)). `"browsers"` under `gate` says how many one workspace of the gate may have at work at once. It does two things, in the gate's own workspace and in every further one of `laneWorkers`:

```json
{ "gate": { "browsers": 4, "lanes": [{ "id": "tiles", "files": ["..."], "browsers": 2 }] } }
```

**A lane is spread over browsers.** The files of a lane or stress run are cut into chunks, as `fireforge test --browsers` cuts them (between files under `shards` and `standalone`, between directories under `one-browser`), and the chunks run side by side. A lane without an explicit `"browsers"` takes up to `gate.browsers`; `"browsers": 1` keeps it in one browser. When multiple workspaces participate in the wave (`laneWorkers` above 1), a lane that sets `"browsers"` above `gate.browsers` spreads up to `min(lane.browsers, gate.browsers * workspaces)` chunks (also capped at `host.browserSlots` when set) across its owner workspace and any idle helper workspaces in the same wave. Three kinds of lane are not spread unless they say otherwise:

- A `headed` lane never is: a window holds the display, and `browsers` above 1 on a `headed` lane is refused when the configuration is read.
- A headless `quiet` lane runs one browser at a time by default, and may explicitly set `browsers` above 1 to split across chunks while still holding the exclusive `quiet` lock against compiles and other processes (with its own concurrent browsers bounded by `host.browserSlots`).
- A lane with `validate` or `scenes` is spread only when it sets `browsers` itself, because what reads its output must be declared for chunks (below). Without the key it runs in one browser and takes one of the workspace's.

**Entries run beside each other.** A workspace takes the first entry of the queue that fits the browsers it has free: a lane takes as many as the chunks it is cut into (capped per workspace at `gate.browsers`), so a lane of one file takes one. A headed entry, a default quiet entry (without explicit `browsers` above 1), and a native test entry take the whole workspace and run alone in it. Once a workspace has no queued entry left to start in the wave, it helps drain any waiting chunks of active multi-browser lanes. A workspace that passes over a whole-workspace entry because it is not idle starts nothing further until its entries at work have ended, and then runs it, unless another workspace was idle first. With entries beside each other the queue is ordered longest first, and the output of each entry is printed whole when it ends, as with several workspaces.

**What a chunk writes.** Each chunk of a spread lane has an output directory of its own, `chunk-<k>` under the lane's:

| In a spread lane       | names                                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------------------------ |
| `{artifacts}` in `env` | the chunk's directory, so a file each harness writes (a guard, a report) is written once per chunk     |
| `uploadDir`            | `chunk-<k>/upload`: each harness rewrites files of the same names there                                |
| `{lane}` in `env`      | the lane's directory, the same for every chunk: for files with names of their own, such as screenshots |
| `validate.command`     | with `{artifacts}` in it, it runs once per chunk on that chunk's directory; without, once for the lane |
| `scenes.dir`           | must start with `{lane}`: the scenes of a lane are compared once                                       |

In a lane that is not spread, and in a control that takes a lane's way of running, `{lane}` and `{artifacts}` name the same directory, so a declaration written for chunks reads the same when the lane runs in one browser. The lane's directory keeps `output.log` (every line with `[chunk <k>]` before it) and each chunk's own `chunk-<k>/output.log`.

**Verdicts.** A spread lane is one entry with one verdict: a red in one chunk is the lane's red, and its line names the chunk and that chunk's log (`2 test file(s) in 2 browsers, reason=test-failures, red in chunk 2 (<path>/chunk-2/output.log)`). `results.json` lists the chunks with each one's verdict and validator exit. A red the host disturbed is run again as a whole lane, with the first run's directory set aside, as for any entry. A lane's green stands as the baseline of a control whatever the cut: the control runs its one test file in one browser.

**Controls.** A negative control changes the engine it runs in, so nothing runs beside it in its workspace: controls stay one at a time per workspace of `controlWorkers`, whatever `gate.browsers` says. With [`gate.controlOverlay`](#controls-over-a-clone-of-the-application) set to `on`, the controls whose mutation travels over a clone of the application change no engine, and up to `gate.controlBrowsers` (defaulting to `gate.browsers`) of them run at once in a workspace ([Controls over a clone of the application](#controls-over-a-clone-of-the-application)).

**What chunks share.** The object directory and the engine. A test that writes a file of a fixed name into either can meet another chunk's, and a lane with such tests sets `"browsers": 1`. The same holds for lanes whose tests reach outside the browser (a control socket of a fixed name or port).

### A gate that outlives its session

A full gate takes as long as the build and every declared entry take. A session whose client has a time limit, or that ends the commands it started when it ends, starts the gate detached:

```sh
npx fireforge gate --detach
```

`--detach`, with whatever other gate options are given, starts the same gate as a process of its own: the leader of a new session, with nothing to read on stdin and with its stdout and stderr written to `.fireforge/gate/detached.log` (when no detached gate is already running or starting in this checkout, an older `detached.log` is rotated to `.fireforge/gate/detached.prev.log`). The starting command prints the gate's PID and that file and ends with exit 0, without a verdict line, as soon as the gate holds its run slot or has ended already: a few seconds, and fifteen at most, so a `gate status --wait` right after it finds the gate. A gate that waits longer before it starts, as a `--lane` run does for a landing gate, is named by `gate status` as one that has yet to start (`starting` in `--json`, with its `pid` and the `output` file that says what it waits for). The gate then has no parent and is no descendant of the shell that started it, so it runs on when that shell, its terminal or the session above it ends. It holds the host awake by itself, and its own verdict line ends what it writes to the file. `--detach` cannot be combined with `--json` (`invalid-argument`, exit 8).

Any session in the checkout then reads whether it is still running, without taking or disturbing a lock:

```sh
npx fireforge gate status --json
```

`running` lists each gate in the checkout with the `checkout` it runs from, its `pid`, the time it `since` asked for its run slot, `commit`, whether that is HEAD (`onHead`), the `entry` it is on (`id`, `position` of `total`, and when it started) and, as `entries`, every entry at work with the `workspace` it runs in: a gate whose lanes or controls run in several workspaces is on several entries at once, and `entry` is the one that started first. `reds` lists the entries that have ended red so far, as they are in a result: a gate that has one does not verify its commit, whatever the rest of the run says, and goes on only to name further reds. A gate writes that progress to `progress.json` in its commit's directory; the file is advisory, and a gate whose progress could not be written still runs and judges. A `--lane` feedback run is listed the same way, with every entry at work and its workspace: its `progress.json` is in its feedback directory and stays there when the run ends, as how that run ended ([Status](#status)); it is the record of no commit, and no gate reads it. A gate that `running` does not list has ended, and its result is the recorded one: `result` in `gate status`, or the document and the `result=` key of the verdict line the gate wrote ([machine-output.md](machine-output.md#gate)). Exit 0 alone does not mean verified: a `pending` gate and a `feedback` run exit 0 too, and only `result=verified` says the ref is at the commit.

A gate whose process is gone without a result is named too: when the record of the run of HEAD names a process that no longer exists and no result was written, `gate status` says which PID ended without a verdict, at which entries it was, and how many entries had ended. In `--json` that is `died`, `{ pid, startedAt, entries, ended, total }`, and `null` otherwise. `--wait` does not wait for such a run: it reports it.

To wait for a running gate and read what it recorded, without starting anything:

```sh
npx fireforge gate status --wait --json
```

`--wait` waits while a gate of the checked-out commit, or a `--lane` feedback run, runs in this checkout, while the last gate started with `--detach` in this checkout has yet to start, and while a gate waits in line for the run slot of that commit, which then runs or reports what the gate before it recorded (`--wait-lock <seconds>` bounds the wait; one that expires exits 15), then prints the status. The wait ends as soon as the gate of the checked-out commit has a red entry: the status then lists that gate as running, with the entry under `reds`, so a fix can start while the other lanes finish. `fireforge gate stop` ends the rest of the run, and a later `gate status` shows the reds found since. The line of a slot does not say which commit each gate in it is for, so a gate of another commit whose hash shares the first two characters is waited for too. It takes no lock a gate needs and never starts a gate, so it cannot repeat a run that ended red. The recorded result is `result` in the output, and how a feedback run ended is `feedback`.

A gate that was started again on the commit also waits for the running one and then reports its recorded result, red included, instead of running; no waiter that greps text is needed, and none can start a duplicate. A gate that was killed is continued by the next `fireforge gate` on the commit when nothing in it was red ([Resuming](#resuming)).

### Gates in several worktrees

`refs/fireforge/verified` and `refs/fireforge/deep` are shared by every worktree of the repository. Each has a turn of its own: a lock in the git directory the worktrees share, `.git/fireforge/gate-turn` for the verified ref and `.git/fireforge/gate-turn-deep` for the deep ref, granted in arrival order. Once a gate holds the run slot of its commit in its checkout, it takes the turn of each ref it can move and keeps it until it ends; a gate waits only for gates that can move a ref it would move or that its verdict depends on:

| Gate                                                                                   | Can move         | Takes the turn of               |
| -------------------------------------------------------------------------------------- | ---------------- | ------------------------------- |
| A landing gate, a documents-only or a controls-only one                                | the verified ref | the verified ref                |
| A deep run (`--deep`) of a commit the verified ref is not at                           | both             | the verified ref, then the deep |
| A deep run of the commit the verified ref is at                                        | the deep ref     | the deep ref                    |
| A gate of the commit the verified ref is at, without `--deep`; a `--lane` feedback run | nothing          | none                            |

So a deep run of the verified commit, which can hold its turn for hours, keeps no landing gate waiting, and a landing gate keeps no such deep run waiting; a deep run that can also move the verified ref stays exclusive with every landing gate. A gate that takes both turns takes the verified one first, so two gates never each hold one and wait for the other. While a deep run of the verified commit runs, a landing gate may advance `refs/fireforge/verified` past that commit: the deep run goes on, since its commit stays verified, and at its end moves `refs/fireforge/deep` alone. Should the verified ref leave its commit out of its history (moved by `--allow-rewrite`), it starts no further entry and ends `gate-ref-moved`, as below.

A gate that finds the turn held says so in one line on stderr, naming the gate that holds it: the checkout it runs from, its commit, its PID, since when, and the entries it is on.

```
A gate that can move refs/fireforge/verified is running from /Users/me/mybrowser-landing: commit 8b21e06f4c9a, PID 41822, since 2026-05-02T14:31:07.120Z, on lane:sidebar (entry 3 of 9, since 2026-05-02T14:52:40.002Z). This gate waits for it to end, then judges again whether its commit descends from refs/fireforge/verified; --allow-concurrent goes ahead at once.
```

The line names the ref of the turn it waits for (`refs/fireforge/deep` for the deep turn). It then waits, behind any other waiting gate, with the progress lines of any lock wait; `--wait-lock <seconds>` bounds the wait, and one that expires exits 15 (`lock-timeout`) having run nothing. Once it has the turn it reads the refs: a commit that no longer descends from the verified commit is refused at once (`gate-not-fast-forward`, exit 4), before any work, and otherwise the gate goes on as [What a gate run does](#what-a-gate-run-does) says, a documents-only commit included.

The turns order the gates of one repository. A landing gate that has its turn is also marked on the host, under `~/.fireforge/locks/`, so the runs that give way to one (`yieldToGate`, [configuration.md](configuration.md#host-configuration)) see it from another clone or project too. Such a run names the gate it waits for in the same way, and again every minute.

`--allow-concurrent` is for a caller who knows the two gates do not conflict: the gate takes the turn when it is free, and otherwise goes ahead at once, saying so after the line that names the holder. The default is to wait.

A running gate watches the refs it may move: `refs/fireforge/verified`, and `refs/fireforge/deep` when it runs the deep entries; a deep run of the verified commit watches the verified ref only for whether the commit stays in its history. It reads them at each entry boundary, before an entry starts and when one ends.

- A ref that advanced to an ancestor of the gated commit is no conflict: the gate goes on, says nothing, and its compare-and-swap at the end expects that value.
- A ref that moved anywhere else, or was deleted, leaves the commit behind. The gate says so at once in one line that names the commit the ref holds now, starts no further entry (each is recorded `skipped` with `not started:` and the reason), lets the entries at work end, and records the result of the commit with every entry that ended. When an entry that ended was red, the gate is `failed` with that red (exit 5, or 1 for the check alone), and a line after the summary names the move (`refMoved` in `--json`, `ref-moved=` on the verdict line); otherwise it ends `gate-ref-moved` (exit 4). The passes stay in that record for a later run of the commit ([Resuming](#resuming)).
- A ref that cannot be read at a boundary stops nothing; the compare-and-swap at the end decides.

When a gate moves the verified ref while gates of other worktrees are running or waiting for the turn, its closing lines, after `Gate passed`, name each: the checkout it runs from, its commit, its PID, since when, the entries it is on, and whether its commit still descends from the new verified commit. A waiting gate whose commit does not will be refused when its turn comes, and a running one ends `gate-ref-moved` at its next entry boundary. A deep run of a commit the ref moved past, holding the deep turn alone, is not reached and is not named. In `--json` they are `runningElsewhere` ([machine-output.md](machine-output.md#gate)).

`gate status`, in any worktree, lists the gates running from the other worktrees beside those of its own checkout, each with the checkout it runs from; a gate waiting for the turn is among them, with no entry yet ([Status](#status)). `fireforge worktree list` shows the same per worktree ([workspaces.md](workspaces.md#seeing-every-worktree)).

A gate of an earlier FireForge takes no turn, so a gate of this version does not wait for it; the gate of this version still finds out at its next entry boundary when the earlier one moved a ref, and the earlier one at its end.

### A host that sleeps or loses its network

A host that sleeps freezes the browser under test and drops the network, and a display that sleeps stalls painting, also for a headless lane. Each makes tests red for reasons the commit did not cause.

**The host is held awake.** While a gate works (a full run, a `--lane` run, or the check of a documents-only commit), from its start, through every wait (for another gate of the commit, for a workspace, for a host lock), the display, the system and the disk do not sleep, and a display that was asleep is woken at the start. `fireforge test` holds the host the same way. The hold ends with the command, also when the command is killed. It is held on macOS, through `caffeinate`; on other systems the host's own power settings decide. `"keepAwake": false` in `~/.fireforge/host.json` turns it off ([configuration.md](configuration.md#host-configuration)). A closed lid, a display put to sleep by hand and a battery that runs out still get past the hold, which is what the watch is for.

**Each entry is watched.** While `check`, the build or a declared entry runs, the gate notes three things, and for an entry with a window a fourth:

- **Suspension**: the clock moved on by more than half a minute between two of the watch's two-second ticks. That is a host that slept or a process that was stopped; a clock that was set forward by that much reads the same, and disturbs tests that time themselves by it.
- **Network**: the host lost its network. No interface other than loopback or a tunnel had an address beyond link-local, after one had.
- **Display**: no display was awake, after one was. On macOS the gate reads every ten seconds, and once more when an entry ends red, whether graphics are on, whether the lid is closed, and which online displays sleep; a closed lid takes out only the built-in panel, so a docked laptop keeps its external display. On other systems, and on a host whose displays cannot be read, the display is unknown and never counts.

- **Input** (an entry that runs with a window: a `headed` lane, stress run or control, a control whose lane is headed, and a `runs` entry that is not `headless`): a key press or the pointer reached the host while it ran, which can take the focus from a window under test or press a key into it. On macOS the gate reads `HIDIdleTime` of `IOHIDSystem`, the time since the host last had input, every five seconds and once more when the entry ends; input fell inside the entry when the last input came after the watch began. The watch notes the first such input and, as `seconds`, how long input went on arriving. A host that does not report it (every platform but macOS, and a macOS host whose `ioreg` does not print the key) is never held to this: nothing is read, nothing changes, and a headed red reads as before. An entry without a window never reads input.

A run that started without a network, or with every display asleep, is not excused by it, and input that came before the run began is not input during it.

**A red on a disturbed host runs once more.** When an entry ends red and the watch saw any of them (input included, for an entry with a window), the red says nothing about the commit yet. The gate wakes a display that is asleep (when it holds the host awake), waits up to ten minutes for the network and a display to be back, then runs the entry again in the same invocation, and that second run decides:

| First run               | Second run              | The entry is                                                                           |
| ----------------------- | ----------------------- | -------------------------------------------------------------------------------------- |
| pass                    | not run                 | `pass`, whatever the host did                                                          |
| red on a quiet host     | not run                 | `fail`: a red is never excused without something seen on the host                      |
| red on a disturbed host | pass                    | `pass`, marked as run twice                                                            |
| red on a disturbed host | red on a quiet host     | `fail`: the commit is red                                                              |
| red on a disturbed host | red on a disturbed host | `blocked` (`host`): no judgement, and no third run                                     |
| red on a disturbed host | not run                 | `blocked` (`host`), when the network or a display did not come back within ten minutes |

A second run cannot tell a red the host caused from a test that fails only sometimes: either passes the second time. That is why an entry runs again only when the watch saw something, only once, and stays marked.

**A red the host cannot have caused stands.** A lane, a stress run and a control know from the harness's log when each test file ended. When every test file that failed had ended before the first thing the watch saw began (less the ten seconds between two readings of the display), the host was disturbed only after, and the entry counts as red on a quiet host: it is `fail`, it is not run again, and its line names the first failing file, when the last one ended and what the host did (`notExcused` in the JSON). A failing file that was running when the host was disturbed, or that began at any time after, runs again as the table says: what a sleep or a lost network leaves behind can reach a later file. The same holds for the second run, which is `blocked` only when the host can have caused its red. A red that gives no time for all that failed is judged by the table alone: a file that never ended, a crashed or cut-off harness, a validator's red, a native test entry, a smoke start, the build and `check`.

**The least idle time of a headed red.** A red entry with a window also carries, in its host note beside the load, the least time in seconds between any reading and the host's last input while it ran (`least time since the host's last input while it ran: 480 s`; `load.idle` in the JSON). A small number says someone was at the host, and a large one that nobody was, so a red whose input fell outside the run does not send the search to a person at the keyboard. The note changes no verdict, and a red nobody disturbed is not run again.

An entry that ran twice says so in its line, in `rerun` in the JSON and in `rerun=<ids>` on the verdict line, with the first run's detail, when its failing test files ended where the run says, and what the host did. The first run's logs and outputs are kept in `disturbed/<entry>/` beside the entry's own directory, so a person can read what that red was. An entry that was blocked by a lock or by a changed engine is not run again. `check` is watched the same way, also when it is all a documents-only commit needs; the report of its first run is printed before the second starts. A gate that a signal ends while an entry runs records that entry as interrupted, not as red, and runs nothing again.

### Resuming

```sh
npx fireforge gate --resume
```

A clean committed tree cannot change without a new commit, so a second gate on the same commit is a retry of entries that were red, blocked, or never reached. `--resume` takes the passes of the last full run of this commit instead of running those entries again, when this checkout holds that run for the same commit, tree and FireForge build, made under the same `gate` declaration (compared by a hash of the section and of the control diffs and console allow files it names). The run may have ended red or been killed: a gate records each entry's result in `progress.json` as the entry ends, and writes `result.json` at the end.

A run that judged nothing red is continued the same way without `--resume`: one that was killed (a closed session, a signal, a power cut) before any entry was red, or one that ended with every failed entry `blocked`. A plain `fireforge gate` then says which run it continues and runs only what did not pass. A run in which an entry was red is not continued unasked, since a second gate on such a commit asks whether the red repeats: without `--resume` it runs every entry. A gate that was started while that run was still going is different: it waited for the run, so it reports the run's result and runs nothing. `--fresh` continues no earlier run, so a full run runs every entry; it does not undo a recorded pass, an already verified commit, or the shorter run a documents-only or controls-only commit needs.

- `check` and the build always run again.
- Every entry that was red, blocked, skipped or never reached runs; so does an entry whose output directory is gone, and one the earlier run left out that this gate owes.
- Every entry that passed is not run again, unless it only stood on an earlier pass ([Earlier passes](#earlier-passes)): whether that pass stands is asked again. It is marked `reused` in the report, on the verdict line (`reused=<ids>`) and in the JSON, with `ranAt`, when it originally ran. A reused entry may have been built in another pool workspace than the one the rest of this run uses; the tree was the same. Its logs and outputs stay under `.fireforge/gate/<commit>/`, which a resumed run does not clear.
- The result recorded at the end is an ordinary full result, so acceptances, `gate accept` evidence, the recorded pass and the move of the verified ref work as for any run; the reused entries keep their `reused` mark and `ranAt`.
- When anything does not match (no recorded run, another tree, another FireForge build, a changed declaration), the gate says why on stderr and in `resume.why`, and runs everything.

Neither `--resume` nor a continued run has an effect on a commit that needs only part of the gate (documents or controls only). `--resume` and `--fresh` exclude each other, and neither can be combined with `--lane`.

### Host load

An entry that ends red, blocked or interrupted carries a note on what the host was doing: the load average against the CPU count when the entry started and when it ended, the mid-entry peak load (`peak` and `peakAt`, seconds from entry start, sampled every 15 seconds across the entry including retries whenever a spike exceeded both start and end), and, when start, peak or end was above the CPU count, the busiest process outside the gate's own process tree sampled at entry end (name, PID and CPU use as `ps` reports it). Whatever the load, the note also lists the other FireForge commands that held a pool workspace, the display or a build slot when the entry ended: the command, the checkout it was started from and its workspace, read from the locks without taking one. A red that came while another session's gate or build ran reads as one. The note is in the entry's line and in its `load` key (`load.others` for the other commands). The load is sampled with one bounded `ps` call; without a load average (Windows, or a failed sampling) the note holds the other commands and the speed reading and no load, and is absent when it has none of them. It never changes a verdict or an exit code. A gate interrupted mid-entry prints the same note, and `progress.json` keeps it. The note also carries how long a git call took when the entry ended, as `load.callMs`, and the line says `host slow` when that is above the limit ([A slow host](#a-slow-host)).

### Quiet lanes

A lane or stress run whose tests time themselves (frame pacing, animation waits) goes red when another session compiles Firefox beside it. `"quiet": true` keeps the two apart:

```json
{
  "id": "tiles",
  "files": ["browser/base/content/test/tiles/browser.toml"],
  "dispatch": "one-browser",
  "quiet": true
}
```

Every compile on the host (`fireforge build`, the build a `test` or a gate starts, a control's mutation build, the gtest variant, the build of `package --release`) holds the host's quiet lock while `mach build` runs, and compiles share it with each other. A UI build (`mach build faster`) is no compile: it takes neither the quiet lock nor a build slot, so it can run beside a quiet entry, using one core for seconds ([workspaces.md](workspaces.md#host-locks)). A quiet entry takes the lock against every compile for its run: it waits for the compiles under way, naming who holds the lock, and a compile that starts meanwhile waits until the entry ends. In a gate it first waits for the gate's own check to end ([The check beside the build and the lanes](#the-check-beside-the-build-and-the-lanes)). The quiet entries of one gate share that hold, so two of them run at once in two workspaces ([Lanes in several workspaces](#lanes-in-several-workspaces)), the lock names the one that took it, and a compile waits until the last of them has ended; a compile of the same gate that is no part of a quiet entry, such as the gtest variant of a native test entry, waits like any other. A quiet entry of another gate waits as a compile does. Compiles that keep arriving cannot starve a quiet entry: once it waits, no new compile starts before it. Tests of other sessions are not held back, only compiles, unless the host counts browsers (below). With `yieldToGate` in `~/.fireforge/host.json`, `fireforge check` and `fireforge typecheck` also wait while a landing gate runs its quiet entries, for as long as `--wait-lock` allows, and hold no workspace meanwhile; beside the rest of that gate they run at once. `fireforge watch` rebuilds whenever a file changes and for as long as it runs, so it is outside this lock: stop a `watch` before a gate with quiet lanes.

On a host whose `host.json` sets `browserSlots` ([workspaces.md](workspaces.md#host-locks)) a quiet entry also takes every browser slot on the host, after the quiet lock: it waits for other commands' test browsers at work on the host, and no browser of another command starts until the quiet wave has ended. Within the gate's shared quiet hold, the quiet entries' own browsers are paced by an in-process pool bounded by `browserSlots` so opt-in multi-browser quiet lanes never oversubscribe the machine. So on such a host the quiet wave has the host to itself, and non-quiet lanes run in an earlier wave: `quiet` is for the lanes that measure time, and a lane that only needs the host not to be overloaded is better left to the slots.

The wait is bounded by `--wait-lock`. A quiet entry whose wait expires is `blocked` (`lock-timeout`), not red. `fireforge workspace list --json` shows who holds the locks.

The time of an entry is the time it ran. What it waited for a lock that was not free when it asked (the quiet lock, the display, a build slot, a browser slot, a turn at the harness start, a port lock) is recorded beside it as `waitedMs` and named on the entry's line when it is more than five seconds: `pass 1m 8s (waited 16m 0s)`. The order of the lanes in several workspaces and the longest entries of the budget note go by the time run; the time of the gate itself is the time by the clock, waits included. The wait for a port another program holds, for a turn behind an entry of the same gate, and the waits of `check` stay in the entry's time. Of a lane spread over browsers, the time waited is the time none of its browsers was at work because each still to run stood in line for a browser slot of the host; what one of its browsers waited while another worked stays in the lane's time.

### Disk space

A volume that fills up while a negative control is applied cannot put the engine back. So the gate reads the free space of the volume the workspace is on and of the volume the checkout is on, before it starts work and again before each entry (`check`, the build, every declared entry). Below `minFreeGb` gigabytes (`~/.fireforge/host.json`, default 10; [configuration.md](configuration.md#host-configuration)):

- Before any work, the gate stops with `disk-low` (exit 14) and nothing ran.
- Inside a run, the entry is not started: no test runs and no control is applied. It is `blocked` (`disk`), and so is every entry after it while the volume stays that full. A gate with nothing else red exits 14 with `disk-low`.

Free space and run `fireforge gate` again: nothing was red, so the run is continued and what passed is not run again ([Resuming](#resuming)). A volume whose free space cannot be read is not held against the run.

### A slow host

A host can become slow in a way the load average does not show: every short process and file operation takes 60 to 310 ms where 9 ms is usual, tests then hit their timeouts, and a long gate ends red for a reason that has nothing to do with the commit. The gate measures that before it starts work. In a fresh temporary directory on the volume of the workspace pool (the system temporary directory before the pool exists) it runs `git init` and then nine `git status --porcelain` calls one after another, under the same isolation as every git call of FireForge (the caller's `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and git configuration play no part); the reading is the median wall time of one call in milliseconds on a monotonic clock, usually about 10. The whole measurement is bounded to about ten seconds, and a git that ignores SIGTERM is killed after a short grace: one that runs into the bound reads the time per call that finished, or the bound when none did. The directory is removed afterwards; one that cannot be removed is named under `--verbose`. When git cannot be started or the directory cannot be made there is no reading, and no reading is never held against a run.

- Before any work (a full run, a feedback run, the check of a documents-only commit), a reading above `slowCallMs` makes the gate wait three seconds and read once more. When the second reading is above the limit too, the gate stops with `host-slow` (exit 14, the code `disk-low` uses) and nothing ran. The message gives both readings, the limit and the usual value; restart the host or close what loads it, and run the gate again. A gate that only reports (a commit that is already verified, `gate status`) takes no reading.
- Inside a run nothing is blocked. An entry that ends red, blocked or interrupted carries a reading taken when it ended in its [host load](#host-load) note (`load.callMs`, with the limit as `load.limitMs`), and its line says `host slow: a git call takes 180 ms (limit 75)` when the reading is above the limit. No reading is taken for an entry that passed, and the note never changes a verdict or an exit code.

`slowCallMs` of `~/.fireforge/host.json` (default 75, milliseconds; [configuration.md](configuration.md#host-configuration)) is the limit; `0` turns the check off, and no reading is taken. `fireforge doctor` shows the reading against the limit as a warning when it is above.

### Feedback runs

```sh
npx fireforge gate --lane sidebar --lane run:startup
```

`--lane <id>` (an ID, or `kind:id`; repeat for several) is feedback only: it runs those entries, plus the build, on the working tree as it is, committed or not. It runs no `check`, records no gate result, and never moves `refs/fireforge/verified`; its entries write their output under `.fireforge/gate/`, and the controls it runs write the control record (below). The result is `feedback`. Several lanes, stress runs and native test entries named together share the workspaces as those of a full gate do ([Lanes in several workspaces](#lanes-in-several-workspaces)).

A feedback run replaces only the output directories of the entries it runs, so `gate --lane tiles` leaves the scenes page of a preceding `gate --lane captures` in place. Every other entry's directory is what the last run of that entry wrote, on the working tree as it was then; the run's own output names the entries it ran.

A value with `*` or `?` is a glob over the declared entries, each named `kind:id`: `'control:sidebar-*'` selects every control whose ID starts with `sidebar-`, and `kind:*` every declared entry of a kind (`lane:*`, `stress:*`, `gtest:*`, `control:*`, `run:*`). Use `control:owed` to run only the owed controls a landing gate would run, and `control:owed` with `--deep` for every owed one ([Controls a landing gate leaves to the deep run](#controls-a-landing-gate-leaves-to-the-deep-run)); it exits cleanly without starting a workspace when none are owed. A pattern that matches no declared entry is refused as an unknown ID is (`invalid-argument`, exit 8).

Feedback `--lane` runs yield spare workspaces while a full gate holds a gate turn (using one workspace only) and take at most one spare workspace otherwise unless `--wait-workers` is passed; full landing and deep gates also queue ahead of feedback runs on host locks.

```sh
npx fireforge gate --lane 'control:*'
```

runs every declared control, whether or not a proof of it stands and whether or not it is a deep entry, in as many workspaces as [`controlWorkers`](#controls-in-several-workspaces) allows and are free, and reports a verdict per control (`caught`, `missed`, `wrong-red`, `baseline-red`, `inconclusive`) whether or not an earlier one was red. A control it catches on a clean committed tree, in a workspace prepared from that commit, gets its proof.

A feedback run runs what it names: the `paths` of a lane and the `deep` mark of an entry decide nothing in it, and no control takes its baseline from a lane.

## Scenes

A **scene** is one PNG file a lane writes for a named state of the interface: `sidebar-open.png` is the scene `sidebar-open`. A lane that declares `scenes` has its scenes compared with those of the verified commit each time it passes, so a person who is asked to accept the visual result looks at the scenes that changed and not at all of them, and is not asked at all when none did.

```json
{
  "id": "captures",
  "files": ["browser/base/content/test/captures/**/browser_*.js"],
  "headed": true,
  "env": { "CAPTURE_DIR": "{artifacts}/captures" },
  "scenes": {
    "dir": "{artifacts}/captures",
    "tolerance": { "channel": 24, "ratio": 0.0005 },
    "masks": [{ "scene": "about-*", "rect": [40, 120, 300, 24] }],
    "volatile": ["memory-*"],
    "variants": ["dark", "forced"],
    "renames": { "settings-shortcuts-light": "settings-shortcuts" },
    "acceptance": "visual"
  }
}
```

| Key          | Meaning                                                                                                                                                                                                                                                                                      |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dir`        | Where the lane writes its scenes: `{artifacts}` or a path under it; `{lane}` in a lane spread over browsers ([Several browsers in a workspace](#several-browsers-in-a-workspace)). Only the `.png` files directly in it are scenes; other files and subdirectories are left alone            |
| `tolerance`  | `channel` (0 to 255, default 24): a pixel differs when its red, green, blue or alpha differs by more than this. `ratio` (0 to 1, default 0.0005): a scene has changed when more than this share of its pixels differ                                                                         |
| `masks`      | `{ "scene": <glob over scene names>, "rect": [x, y, width, height] }`: the pixels inside the rectangle never count in the scenes the glob matches. For a region that varies from run to run, such as a date                                                                                  |
| `volatile`   | Globs over scene names. A scene they match varies from run to run as a whole: it is compared and listed apart, and never counts                                                                                                                                                              |
| `variants`   | Name suffixes of the looks of a scene. On the page, a scene named `<scene>-<variant>` shares the row of `<scene>`, in this order ([The comparison](#the-comparison))                                                                                                                         |
| `renames`    | `{ "<name before>": "<name now>" }`: scenes that took another name. A renamed scene is compared with its picture under the old name, so one that also changed is one changed row with its picture before and after instead of a removed and an added one ([Renamed scenes](#renamed-scenes)) |
| `acceptance` | The ID of a `gate.acceptance` entry this comparison decides                                                                                                                                                                                                                                  |

### The comparison

After the lane passes, in a full gate and in a `--lane` feedback run, every scene is put in one class:

| Class      | Meaning                                                                                                                                                                          |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `same`     | The files are the same bytes, hold the same image data, or differ in no pixel past the channel tolerance                                                                         |
| `changed`  | More than the tolerated share of pixels differ, or the differing pixels are dense in one region. Listed with that share, the number of pixels and the rectangle holding them all |
| `small`    | Some pixels differ, but too few or too scattered to be `changed`. Listed with the same figures, and never among the scenes that differ                                           |
| `resized`  | The width or the height differs, whatever the pixels hold                                                                                                                        |
| `added`    | The lane wrote it and the baseline does not have it                                                                                                                              |
| `removed`  | The baseline has it and the lane did not write it                                                                                                                                |
| `renamed`  | A removed and an added scene whose files are the same bytes, or a scene a declared rename took to another name with no differing pixel: one scene under two names                |
| `volatile` | It matches `volatile` and is not the same; listed with what happened to it                                                                                                       |

Changed, resized, added and removed scenes together are the scenes that **differ**. Volatile, renamed and small scenes never are among them.

A reworded label is a small block of pixels in a large picture, where the antialiasing noise a tolerance is there for is spread thin over it, so the share of all pixels cannot tell them apart. A scene is therefore `changed` when more than the tolerated `ratio` of its pixels differ, **or** when the differing pixels are dense in one region: at least 64 of them, and at least 5 percent of the rectangle that holds them all (`box`) differ. A scene with any differing pixel that is neither is `small`: the page lists it under "Small differences" with the region outlined, so that a look can rule it in or out, and the gate counts it in `scenes-small=<n>` beside `scenes-changed`. It owes no acceptance by itself and counts toward no `differing` figure. A volatile scene with a small difference is the same as far as the comparison goes. The two numbers are fixed; a region that varies from run to run is what `masks` and `volatile` are for.

A scene the baseline has and the lane did not write, and one the lane wrote and the baseline does not have, are one `renamed` scene when their files are the same bytes: the picture stands under another name, which changes nothing the product shows. Only the bytes are compared, so a picture that changed by a pixel under its other name is one removed and one added scene. A removed scene pairs with one added scene at most: of several with its bytes, the one whose name shares the most characters with it at the start or at the end, then the first by name. A volatile scene pairs with none. A renamed scene is counted apart, an acceptance the comparison decides is not owed for it, and the set stored when the commit is verified holds it under the name the lane wrote.

#### Renamed scenes

A scene is matched by its name, so a scene renamed and changed in one commit is a removed and an added scene, with nothing to say that they are one. `renames` says it: `"renames": { "menu-open-old": "menu-open" }` compares the picture the baseline holds under `menu-open-old` with the one the lane wrote as `menu-open`. The scene is then one scene under its new name: the same picture is `renamed` (as when the bytes match), and a picture that differs is `changed`, `small` or `resized` like any other, listed with `from` in `scenes.json` and as "renamed from `menu-open-old`" on the page, which shows the old picture before and the new one after. A scene named by a rename is neither added nor removed.

An entry that does not apply is a finding: one line of the gate's output, `findings` in `scenes.json` and a line on the page, and nothing is renamed by it, so the two scenes are an added and a removed one as before. It does not apply when the old name still exists in the set that was written, when the baseline has no scene of the old name (the rename has landed: remove the entry), when no scene of the new name was written, or when the baseline already has a scene of the new name. Two entries cannot name the same new scene, an entry cannot rename a scene to itself, and an old name cannot also be a new one (`fireforge.json` is refused). A finding never makes a lane red.

The comparison reads PNG files with samples of up to 8 bits that are not interlaced, which is what a browser writes for a screenshot. A file it cannot decode (16-bit samples, an interlaced or damaged file) is compared byte for byte, and is `changed` with a note when the bytes differ. Scenes are read a few at a time, so a set of any size takes the memory of a few pictures.

The lane's output directory gets:

- `scenes.json`: the baseline commit, the counts, every scene that differs with its figures, and every renamed scene with both names ([machine-output.md](machine-output.md#scenes));
- `scenes.html`: one page showing the changed, resized, added and removed scenes with the picture before and after side by side, changed scenes first and the largest change first, then the renamed scenes, each one row with both names and its one picture, and the scenes with small differences after them, and the volatile ones folded away at the end. It loads nothing but the pictures, which it names where they are, so it opens from the disk as it is.

With `variants` the page has one row per scene and its looks: `notice-ask`, `notice-ask-dark` and `notice-ask-forced` are one row under `"variants": ["dark", "forced"]`. A row shows the scenes of it that differ side by side, the plain one first and the others in the declared order, each with its figures and its picture before and after, and names the ones that are the same. One trailing `-<variant>` is taken off a name, the longest that fits, and never a second one: `panel-dark-forced` is a look of `panel-dark`, and a name that carries a variant in its middle is a scene of its own. The rows that differ are one list, whatever happened to their scenes, and the page states their number beside the counts. Every count, in `scenes.json`, in the gate's line and in `scenes-changed`, is of PNG files with or without `variants`, and so is what an acceptance records.

The gate prints one line and adds the count to the lane's entry (`scenes-changed=<n>`, the scenes that differ, followed by `scenes-renamed=<n>` when scenes were renamed and `scenes-small=<n>` when some differ by too little to count):

```
scenes: 716 compared with 7750c016a7f8: 12 changed, 0 resized, 4 added, 0 removed, 0 renamed, 0 small, 24 volatile; page <path>/lane-captures/scenes.html
```

A comparison never makes a lane red. One that cannot be made (a stored picture that cannot be read, say) is one line, and `scenes.json` then says why under `error`.

A lane that is red (its tests, or the validator that judges what they wrote) is compared too when it wrote scenes, since the page is what one reads to judge the red. That comparison is a feedback run's: `commit` and `tree` are `null`, so nothing that judges a commit reads it, the lane's entry says nothing of scenes, and it never becomes a baseline. A lane that wrote no scene leaves its output directory as it is.

### The baseline

When a gate ends `verified`, the scenes of each lane that passed in it are copied to the host, under `~/.fireforge/scenes/<repository>/<commit>/<lane>/` ([workspaces.md](workspaces.md#host-state)). `<repository>` stands for the git directory the repository's worktrees share, so every worktree compares with the same sets. The copy is a copy-on-write clone where the file system makes them. The sets of the three commits verified last are kept for each lane; storing a fourth removes the oldest. A set that cannot be stored is one warning and changes nothing about the verdict. The scenes of a deep lane are stored with the deep pass, so those of a deep run that did not pass, or that nobody accepted, never become a baseline.

A lane's scenes are compared with the set of the commit `refs/fireforge/verified` points at. When there is none for it (a documents-only commit is verified without a lane), the set of the nearest ancestor of HEAD that has one is taken. When there is none at all, the gate says so, nothing is compared, and this run's set becomes the baseline once its commit is verified.

### What a changed scene costs

By itself, nothing: the comparison informs. With `"acceptance": "<id>"` it decides that acceptance for the commit:

- A scene differs: the acceptance is owed, and the gate ends `pending` until a person has recorded it. `gate status` shows beside it how many scenes differ and where the page is.
- No scene differs, renamed ones or none: the acceptance is not owed, whatever paths the commit changed, and the ref moves.
- There was no baseline, or the lane wrote no scene in this run and the baseline has none: the acceptance is owed as it would be without `scenes`, by its `paths` or by every commit. A lane that wrote no PNG file into `dir` gets a warning that names the directory.
- The comparison failed (`error` in `scenes.json`): the acceptance is owed whatever its `paths` say, and `gate accept` refuses it (`gate-scenes-failed`, exit 1) until a comparison has been made. A gate that reads a failed comparison of a recorded or resumed lane makes it again from the lane's kept captures.

A comparison a lane made names the baseline that applied when it was made. Before a gate uses the comparison of a recorded result, of a resumed run or of a lane that ran while another commit was verified, it resolves the baseline that applies now; when that is another commit, the lane's kept captures are compared with it, and `scenes.json` and `scenes.html` are replaced. A person therefore never accepts on a comparison with a baseline that has been superseded. The comparison made again is judged as it is, not read back from the file. When a comparison cannot be saved, after the lane passed or when it is made again (the lane's output directory cannot be written), the gate says so, removes the document it replaces where it can, and the acceptance the lane names stays owed with that reason, whatever its `paths` say, so the gate does not end `verified`.

`gate accept <id>` records, with the decision, what was looked at: the baseline, the names of the scenes that differed, and a digest of each capture file of a changed, resized or added scene ([Accepting](#accepting)). The acceptance stands only for that. When the comparison in force names another baseline, other scenes or other capture files (the lane ran again on the tree and wrote other screenshots), the acceptance is owed again, and the gate says which scenes differ.

### Comparing two directories

```sh
npx fireforge scenes diff ../main/.fireforge/gate/feedback/lane-captures/captures .fireforge/gate/feedback/lane-captures/captures --out /tmp/scenes.html
```

`fireforge scenes diff <before-dir> <after-dir>` makes the same comparison between any two directories of PNG files, for looking at a branch before its gate. Inside a project it applies the tolerance, the masks, the volatile scenes and the variants of the first lane that declares `scenes`; elsewhere the default tolerance. `--out <page.html>` writes the page, with the rows of `--variant <suffix>` (repeat it for several) in place of the lane's variants when it is given, `--json` prints the document. It exits 0 whether or not scenes differ.

## Accepting

```sh
npx fireforge gate accept visual --note "Compared captures at 2x with the design, all match"
```

`gate accept <id>` records who decided, when, and the note, against the tree of the checked-out commit. The working tree must be clean, the ID must be declared, and every entry named in its `evidence` must have run and passed in a gate run on this commit in this checkout (or stood there on an earlier pass whose output the gate brought into its run directory, [Earlier passes](#earlier-passes)), made under the `gate` declaration as it is now with the files it names as they are (`gate-evidence-missing`, exit 1): run the gate, look at what it produced under `.fireforge/gate/<commit>/`, then accept. `--by <name>` names who decides; the default is `user.name` as git resolves it for the checkout (the repository's configuration, else the user's own), else the login name.

For an acceptance that a lane names in `scenes.acceptance`, the gate must also have compared that lane's scenes for this commit in this checkout (`gate-scenes-missing`, exit 1): look at `scenes.html` in the lane's output directory, then accept. The comparison must also have been made: one that failed (`error` in `scenes.json`) is refused (`gate-scenes-failed`, exit 1). The record then carries `scenes`: per lane, the baseline commit, the names of the changed, resized, added and removed scenes, and `digests`, the SHA-256 of each changed, resized and added scene's capture file by name, which is what was accepted. When nothing was compared (no baseline), the lists and `digests` are empty and the baseline is `null`. The decision stands for that baseline, those scenes and those capture files only ([What a changed scene costs](#what-a-changed-scene-costs)).

Acceptances are stored as git refs, `refs/fireforge/accepted/<tree>`, shared by every worktree of the repository and bound to the tree, so a commit with the same tree keeps them. After the last acceptance, run `fireforge gate` again to move the ref. An acceptance makes no red entry good: when the run recorded for the commit is red, `gate accept` still records the decision, but names the red entries (`failed` in `--json`), and `--verify` then starts no gate and exits as that run did. An acceptance the change does not owe (see [`acceptance`](#acceptance)) can be recorded all the same.

## Status

```sh
npx fireforge gate status
```

Shows where `refs/fireforge/verified` is and how HEAD relates to it (`verified`, `ahead` by some commits, `diverged`, or `unverified`), whether the tree is clean, which gates are running in this checkout (PID, since when, and the entries each is on; [A gate that outlives its session](#a-gate-that-outlives-its-session)) and which from the other worktrees of the repository, each with the checkout it runs from ([Gates in several worktrees](#gates-in-several-worktrees)), what the gate recorded for HEAD in this checkout, which acceptances are recorded, which are pending, which are not owed by the change since the verified commit, and which declared controls are owed a run. Beside a pending acceptance that a scene comparison decides it says how many scenes differ and where the page showing them is. A recorded acceptance that the gate owes again (the scenes or the baseline differ from what was accepted) is listed as `owed again` with why; in `--json` it is under `reopened` ([machine-output.md](machine-output.md)).

It also says what a gate of HEAD would do:

- **Lanes.** How many of the declared lanes and stress runs a gate of HEAD runs, which owed ones stand on an earlier pass (`stood`, with the commit of the pass and why, [Earlier passes](#earlier-passes)), and for each one it leaves out whether it is `not-owed` or `deep`, with the reason ([Lanes owed](#lanes-owed)). A commit that needs only part of the gate (documents or controls only) runs no lane. `lanes` in `--json` lists every lane with `state` and `why`.
- **The deep run.** The commit of the last deep pass, how many commits HEAD is ahead of it, its age, and whether a deep run is owed and why ([The deep run](#the-deep-run)). `deep` in `--json` carries the same as `commit`, `ahead`, `ageDays`, `owed` and `reasons`, so a scheduled job can decide; `error` is `null`, or why the state could not be read, in which case the other fields are unknown:

```sh
npx fireforge gate status --json | jq -e '.deep.owed' > /dev/null && npx fireforge gate --deep
```

The status only reads.

On a tree with uncommitted changes no proof is judged against the tree, since a proof stands for a committed one: `controls` in `--json` then lists every other declared control as well, with the reason `not-judged`.

The last `--lane` feedback run of the checkout is shown with how it ended, from the record it left in its feedback directory: when it ended, whether every entry passed, how many entries ended and which did not pass; one whose process is gone without having ended is shown as ended without a verdict. In `--json` that is `feedback` ([machine-output.md](machine-output.md#gate)). It says nothing about a commit: a feedback run runs on the working tree as it was, and what it printed, its verdict line last, is in `.fireforge/gate/detached.log` when it was started with `--detach`.

`gate status --wait` first waits while a gate of the checked-out commit, or a feedback run, runs in this checkout, a detached gate has yet to start there, or a gate waits in line for that commit, or until that gate has a red entry, then shows the same. It is the way to wait for a gate: it never starts one. A run of HEAD whose process ended without a result is not waited for and is reported ([A gate that outlives its session](#a-gate-that-outlives-its-session)). It does not wait for the gates of other worktrees: it lists them as they are when it reports. To wait for one, run `gate status --wait` in its checkout.

`fireforge gate stop` cleanly stops running or starting gate processes belonging strictly to this checkout by exact process identity (`SIGTERM`, escalating to `SIGKILL` after 15 seconds) so workspace leases and control journals unwind safely. Pass `--feedback` to stop only feedback (`--lane`) runs, or `--pid <n>` to target one specific running gate PID of this checkout (an unknown PID or one belonging to another checkout is refused with `gate-not-running`).

## Controls owed

A control that was caught proves that its test goes red at its labels when its mutation is applied. That stays true while the control's own inputs are what they were, so the proof made on one tree stands for a later one, and only the controls without a standing proof are owed a run.

**The inputs of a control** are:

- its diff file and its declaration (the test, the assertions, the allowed labels, whether the test runs with a window, and the dispatch, `env`, `machArgs` and `uploadDir` of the lane it names);
- every file its diff patches, as the checkout holds it under the source root;
- for a diff that patches one component, as its source or as a file it deploys into its engine directory: `furnace.json`, in what it can change for that component, and what that component reaches (below). Which component file lands where is decided by those together, so no single file stands for the patched one;
- for a diff that patches a shared fragment, a file under the Fluent directory, a `jar.mn` or `customElements.js`, or a path under `components/` that is no one component's: `furnace.json` and everything under `components/`, since which components such a file serves is not one directory. When `furnace.json` differs between the two trees, the diff is read under both, so a mutation that landed in a deployed file on the tree it was caught on counts as one;
- in a patch-mode project, which keeps its changes in the patch queue where no file maps to one engine file: any change under `patches/` or `components/`, and `furnace.json`;
- what its `test` selects, and what that can reach in and around its directory (below);
- the proof semantics version (`PROOF_SEMANTICS_VERSION`, qualified by dirty build identity for uncommitted local FireForge builds) and the pinned Firefox. Routine CLI patch releases keep proofs standing unless proof semantics themselves change.

**What the `test` selects** is read the way `fireforge test` reads a path: backslashes are slashes, and a leading `engine/`, `.` segments and a trailing slash are dropped, so `browser/./tests/browser_a.js` and `engine/browser/tests/browser_a.js` are one path. A `test` outside the engine leaves the control with unknown inputs, so it is owed.

- A **regular test file** is a path without a wildcard whose name is a test's (`browser_*` or `test_*` with a `.js`, `.mjs`, `.html` or `.xhtml` extension). The file itself is an input, and so is what it can reach (below).
- Anything else selects tests from a directory: a **glob** from the directory before its first wildcard, a **directory** from itself, a **manifest** (`browser.toml`, `xpcshell.ini`, a `.list`) and any other file name from its directory. **Everything below that directory is an input**, other tests included, since the control may run any of them.

**What a component reaches** is its own directory, every shared fragment its stylesheets include (and the fragments those include), and every other component whose directory name appears literally in one of its files (a tag it renders, a module it imports), followed on from that component in turn, on either of the two trees. Another component that none of these names, and a fragment none of them includes, is not an input. When git cannot read a tree, every component counts.

**A `furnace.json` change** counts for a control on one component unless every key that differs is one no deployment reads (`componentPrefix`, `minComponents`, `optInChecks`, `platformPrefixes`, `runtimeVariables`, `tokenAllowlist`, `tokenFile`, `tokenHostDocuments`, `tokenPrefix`, `typecheckJsconfig`, `typecheckTagMap`, `validationExceptions`), or an entry under `custom` or `overrides` of a component the patched one does not reach, whose `targetPath` or `basePath`, before and after, is neither the engine directory a reached component deploys to nor one above or below it. Any other key, an entry of a reached component, and a version that does not read as a JSON object count; for a control that counts every component (above), `furnace.json` counts whole.

**What a regular test file reaches** is read from the two trees, statically, and only what the test takes counts:

- **The manifests of its directory**, in the part that applies to it: the keys before the first table, the `[DEFAULT]` table, every `include:` table and the test's own table (a table whose name, resolved against the manifest's directory, is the test). Blank and comment lines do not count. A manifest whose part differs between the two trees is a changed input; a test added to it, another test's table edited, or a comment reworded is not. A manifest that neither lists the test nor includes another has no part for it. The `moz.build` of the directory counts as the `moz.build` files above do (below).
- **What those parts install**: the paths under `support-files`, `head` and `tail` in those tables, resolved as below, with everything beneath a directory or the fixed part of a glob. A path another test's table installs is not an input.
- **The scripts it loads**: the test itself, `head.js` of its directory (the browser harness loads it for every test there), the `head` entries of those parts, and every script one of these loads with `loadSubScript` or `loadSubScriptWithOptions`, followed in turn. A load is placed by what its first argument writes out: a `chrome://mochitests/content/<suite>/<engine path>` address by its engine path; a name, or the end of one after a part computed at run time (`getRootDirectory(gTestPath) + "head_tiles.js"`, `` `${dir}head_tiles.js` ``), by the files of the directory it ends in, and, for a bare file name, by the support files a manifest of the directory installs beside its tests from outside it (the build installs such a file into the tests' directory under its own name, so `getRootDirectory(gTestPath) + "head_input.js"` in a head shared by several directories reaches the `../shared/head_input.js` the running test's manifest installs). Every file a load can be placed at counts. A name in the address that a top-level `const` binds to a string, in the script or in a script read before it in the same chain (`const HARNESS = "chrome://mochitests/content/browser/browser/x/"; loadSubScript(HARNESS + "head_x.js", this)`), is read as that string when the script binds the name nowhere else and every script read binds it to the same string. Inside a function a spawn runs (`SpecialPowers.spawn(browser, [FACTS], async (url) => loadSubScript(url, scope))`), a parameter is read as the element of the spawn's array literal in its place, when that element is such a string and the script binds the parameter's name nowhere else and never assigns it. An address of the built application in another scheme (`resource://`, `chrome://browser/`) is product code and is not followed.
- **The files it names**: every file of the directory whose name appears literally in the test or in one of the scripts it loads, on either tree (a data file it opens, another test it names), and every file a `chrome://mochitests/content/` address in that text names.

Every other file of the directory is not an input: a head no script of the test loads, a helper only another test loads, a fixture only another test reads, a test added beside it.

**When what the test reaches cannot be bounded**, the whole directory counts instead, as it did before: every file in it and below it but the other tests, a test the control's test or a manifest of the directory names, and what every manifest of the directory installs from outside it, on either tree. That is the case when the test cannot be read as text on either tree (a binary file, a test Firefox holds, a name that is a directory); a manifest of the directory is no text or does not read whole (a line that is neither a table, a key, a comment nor part of a value, or a list that never closes); a `support-files`, `head` or `tail` value of the test's part could not be read, or an installed path leaves the engine; a `head` entry is a glob; a script it loads is no text or does not parse as JavaScript; a load's name is computed whole at run time (`loadSubScript(name)`, `` `${dir}${name}` ``) or ends in no file of the directory and names none installed beside its tests; or no manifest of the directory lists the test.

**Above and outside the directory**, for every form of `test`:

- Every test manifest in a directory above, up to the source root (a component's directory for a component), known by its name (`browser.toml`, `xpcshell.toml`, `mochitest.toml`, `chrome.toml`, `a11y.toml`, such a name with a suffix, and the `.ini` forms), counts whole: it can list the test as `sub/browser_a.js`, or include the manifest of the directory and supply settings. So do the `moz.build` files of those directories, which register manifests, in what they can change for the control: a `moz.build` of the test's directory or above counts unless the two versions differ only in entries of the lists of test manifests and script modules (`*_MANIFESTS`, `EXTRA_JS_MODULES` and its namespaces, `MOZ_SRC_FILES`, `TESTING_JS_MODULES`, each entry a `.js`, `.mjs`, `.jsm`, `.toml` or `.ini`), no changed manifest entry lies in the test's directory or one above it, and no changed module entry is a file the control's diff patches. Any other statement changed (`DIRS`, a condition, a compiled source), a list moved into, out of or between blocks, an element that is not a plain string, an entry that is a pattern, is rooted or leaves the directory, and a `moz.build` that one tree does not hold or holds as no text: it counts. A module added to the list beside the one under test leaves the proof standing.
- For a `test` that selects from a directory, and for a regular test whose reach cannot be bounded, every file a manifest below the directory installs from outside it counts: a path under `support-files`, `head` or `tail`, in any table, resolved against the manifest's directory (from the engine's top when it starts with `/` or `!/`), on either tree. A glob counts everything below the directory before its first wildcard, and a path with a substitution (`@AB_CD@`) everything below the directory before it. A path that leaves the engine, and a value of one of these keys that cannot be read (a list that never closes), cannot be placed: everything under the source root counts. For a regular test whose reach is bounded, only the paths of its own part count, read the same way (above).
- When git cannot read the directory on one of the two trees, everything under the source root counts.

What this does not see, and keeps a proof standing over:

- A helper the test reaches by a way other than a static `loadSubScript` or a literal name: a module it imports by a `resource://` address (`ChromeUtils.importESModule`), a script a page it opens includes, a file it reads through a name built from parts none of which is written out. When such a helper lies in the test's directory, the rule before this one counted it with every file there; this one does not.
- Product code the test runs through, wherever it lies (shared code a merge changed): as before.
- When the reach of a test cannot be bounded, a script outside its directory that it loads by a computed name: the directory-wide reach does not count it.
- A component the patched one uses without its name appearing in its files, and a component that uses the patched one: neither is an input.
- The files a manifest above the directory installs.
- A component the patched one does not reach, added to, removed from or changed in `furnace.json`: the test may use the element it registers, but that is product code.
- A script module added to or removed from a `moz.build` list when the diff does not patch it: the test may import it, but a module is product code, which no proof follows.

A control whose test does so keeps its proof until one of the inputs above changes. `fireforge gate --all-controls` runs every control whatever proof it has (below); a deep run alone carries a standing proof like a landing gate does, so `fireforge gate --deep --all-controls` is the run that rules all of this out.

**A proof stands for a commit** when its diff (by the bytes the run applied), declaration, proof semantics version, and pinned Firefox are those of the gated commit, and either it was made on the commit's own tree, or it was made on a commit that exists, has the tree the proof names and is an ancestor of the gated commit, and no input path differs between that tree and the commit's tree. A proof from a branch that is not part of the gated commit's history, or one that names a tree its commit does not have, does not stand.

**What this does not see.** A change elsewhere can keep a mutation from reaching its test: the mutated line is never reached, or the test does not look at what it changes. Such a control keeps its proof until one of its inputs changes. `fireforge gate --all-controls` runs every control in the gate's scope whatever proof it has (the landing controls; every declared control together with `--deep`), and is the way to rule that out, for example before a release. A deep run without `--all-controls` carries the controls whose proofs stand.

**Where proofs come from.** Every way a control runs (the full gate, a feedback run, and `fireforge test --control`) is written to `.fireforge/gate/controls.json` in the checkout. A run is recorded with the diff's path and content hash, the declared ID when it ran as one, the tests and expected labels, what it ran against (the commit and tree when the working tree was clean, and the engine state the test runner judges by), the FireForge build and the pinned Firefox, the outcome, where the green of its unmutated tests came from (`baseline`), and what went red, including unexpected reds. The file keeps the newest runs of each control and is bounded. A file that cannot be read reads as empty.

A run is recorded against a commit only when the working tree equalled that commit before the run and after it, and the workspace was prepared from it. A run counts for a declared control when it ran as that control, or when it is an ad hoc `fireforge test --control` of exactly the declared diff, test (or `--gtest` filter), assertions (or `--expect-crash`) and allowed labels under the plan the gate makes of the control: for a test-file control, the test alone, with the declared window, once, in the default dispatch (or `one-browser` when the run selects a single file), with no `--env`, `--mach-arg`, `--repeat`, `--shuffle`, `--coverage`, `--throttle` or `--profile-file`; for a `gtest` control, once (`repeat: 1`), at the default timeout, with no `--env`. A run under anything else says nothing about the declared control, caught or not. When a clean `test --control` credits one or more declared controls, it prints their IDs; when a matching run ran on a dirty working tree, it notes that no proof was recorded.

A run that caught a declared control on a clean committed tree is also shared with every worktree of the repository, by a full gate only once it has checked that its checkout did not move while it ran: the git ref `refs/fireforge/controls` points at one blob holding the newest proofs of each control ID. A fresh worktree therefore starts with the proofs the other worktrees made. The ref moves by compare-and-swap, and a writer that lost the race adds its proofs to the winner's. A newer run in this checkout that was not caught, of the control as declared, outweighs every older proof.

`gate status` and the summary of every gate run list the declared controls with no standing proof, each with why:

| Reason         | Meaning                                                                                                                                                                                                                          |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `never-run`    | No run is recorded for it in this checkout, and no worktree shared a proof of it                                                                                                                                                 |
| `changed`      | Its diff, its declaration, FireForge or the pinned Firefox changed since it was last caught                                                                                                                                      |
| `tree-changed` | An input changed since it was last seen caught (the detail names the inputs); or it was caught on a tree that was not committed or is not in the repository; or its diff or its `test` cannot be read, so its inputs are unknown |
| `missed`       | Its last run stayed green with the mutation applied                                                                                                                                                                              |
| `wrong-red`    | Its last run was red, but an expected label stayed green, or the run crashed or hung before it could be judged                                                                                                                   |
| `not-caught`   | Its last run ended `baseline-red` or `inconclusive`                                                                                                                                                                              |

A `tree-changed` detail names the first three inputs that changed and counts the rest. An input is named by its path. In JSON the same is `inputs` ([machine-output.md](machine-output.md#gate)).

The list informs: it never changes an exit code or keeps the ref from moving. `fireforge gate --lane control:owed` runs the owed controls a landing gate would run as feedback (sharing passing proofs on a clean committed tree), and with `--deep` every owed control.

### Controls a landing gate leaves to the deep run

Many controls share what they stand on: a head script, a support file, a manifest, a component others include. A change there owes all of them a run, though it rarely changes what any of them proves. A landing gate therefore runs an owed control only when the change affects it directly:

- it was never caught, or nothing says what changed since it was (a proof from another history, a diff or test that cannot be read);
- its diff or its declaration changed, or FireForge or the pinned Firefox did;
- its test file changed (for a `test` that is a directory, a manifest or a glob, anything in that directory);
- a file its diff patches changed, the source of a component included. In a patch-mode project a change anywhere in the patch queue counts, since no file there is one engine file.

This is asked of the changes since the control was last caught, whatever its later runs came to. So a control a deep run found `missed` stays owed, and a landing whose change does not affect it directly still leaves it to the deep run. The gate and `gate status` name each deferred control whose last run failed.

Every other owed control is `deferred`: the gate leaves it out (`notRun` in the JSON with the state `deferred`), counts it in the summary and as `controls-deferred=<n>` on the verdict line, and it stays owed. A control an acceptance names as `evidence` is never deferred, `--all-controls` runs every one, and a deep control stays with the deep run either way.

`fireforge gate --deep` runs them with the deep entries, and shares the proof of each one it catches, so the next gate carries them ([The deep run](#the-deep-run)). `fireforge gate --lane control:owed --deep` runs only the controls, for feedback.

A deferred control does not hold a landing, but nothing has shown that its test still catches its mutation.

## Where results live

- `.fireforge/gate/<commit>/` in the checkout: `result.json`, `progress.json` while a run is working or after one was killed, and one directory per entry: `lane-<id>/output.log`, `lane-<id>/results.json`, `lane-<id>/upload/`, `lane-<id>/green.json` (what the lane passed, for the baselines of the controls), `lane-<id>/scenes.json` and `lane-<id>/scenes.html` for a lane that declares scenes (`recheck-first/`, or sibling `<dir>-recheck-first` when `scenes.dir` is `{artifacts}`, holds the first capture set when `scenes.recheckChanged` reran the lane), `gtest-<id>/results.json`, `run-<id>/console.txt`. An entry that was left out has no directory. `disturbed/<entry>/` holds the first run of an entry that ran twice, and `<entry>.printed.log` what an entry printed past the limit while entries ran side by side ([Lanes in several workspaces](#lanes-in-several-workspaces)). A carried control has no directory. Every run of the last 24 hours is kept, and beyond that the newest five: a run's directory is removed only when it is both older than `keepRunsHours` and not among the newest `keepGateRuns` (`~/.fireforge/host.json`, [configuration.md](configuration.md#host-configuration)), so the captures a look compared are still there when the follow-up look comes within the day. A run another gate is still writing is never removed. The cost is the directories of every run of a day: a lane that declares scenes leaves its captures there, so measure `du -sh .fireforge/gate/*` before raising `keepRunsHours`; `0` keeps by count alone. A feedback run writes `.fireforge/gate/feedback/`, or `feedback-1/` to `feedback-3/` while another feedback run holds it: a directory per entry, each from the last run of that entry, and the `progress.json` of the last run.
- `.fireforge/gate/detached.log` (and `.fireforge/gate/detached.prev.log`): what the latest gate started with `--detach` printed, rotated when a new detached gate starts while no other detached gate is active in this checkout ([A gate that outlives its session](#a-gate-that-outlives-its-session)).
- `.fireforge/gate/controls.json`: the control record ([Controls owed](#controls-owed)).
- `refs/fireforge/verified`: the last commit that passed.
- `refs/fireforge/accepted/<tree>`: the recorded acceptances.
- `refs/fireforge/controls`: the shared proofs of the declared controls ([Controls owed](#controls-owed)).
- `refs/fireforge/passes`: the passes of the lanes and stress runs, for the gates of later commits ([Earlier passes](#earlier-passes)).
- `refs/fireforge/deep`: the last commit that passed with the deep entries, and `refs/fireforge/deep-state`: when that was ([The deep run](#the-deep-run)).
- `~/.fireforge/scenes/`: the scenes of the commits verified last, on this host only ([Scenes](#the-baseline)).

Push the refs if other machines should see them:

```sh
git push origin refs/fireforge/verified refs/fireforge/controls refs/fireforge/passes refs/fireforge/deep refs/fireforge/deep-state 'refs/fireforge/accepted/*:refs/fireforge/accepted/*'
```

A pass from `refs/fireforge/passes` stands only on a host of the operating system and architecture it was made on ([Earlier passes](#earlier-passes)); one pushed from another kind of host is kept beside the passes of this one and spares nothing here.

A proof names the tree it was made on, so on another machine it stands only where that tree's commit was pushed as well. A pass that names an output directory stands on another machine only for an entry whose output nobody looks at, since that directory is not there.

## A pre-push hook

This hook refuses to push a branch whose tree is not the verified tree. Save it as `.git/hooks/pre-push` (or `.husky/pre-push`) and make it executable.

```sh
#!/bin/sh
# Refuse a push whose tree FireForge has not verified.
verified=$(git rev-parse -q --verify 'refs/fireforge/verified^{tree}') || {
  echo "pre-push: nothing is verified yet; run: npx fireforge gate" >&2
  exit 1
}
while read -r local_ref local_sha remote_ref remote_sha; do
  case "$local_sha" in *[!0]*) ;; *) continue ;; esac # a deletion pushes nothing
  case "$remote_ref" in refs/heads/*) ;; *) continue ;; esac
  if [ "$(git rev-parse "$local_sha^{tree}")" != "$verified" ]; then
    echo "pre-push: $local_ref is not the verified tree; run: npx fireforge gate" >&2
    exit 1
  fi
done
exit 0
```

It compares trees, not commits, so rewording the verified commit's message does not invalidate it.
