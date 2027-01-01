<!-- SPDX-License-Identifier: EUPL-1.2 -->

# The gate

`fireforge gate` judges a commit before you push it. On a clean committed tree it runs `check`, a build, and the tests `fireforge.json` declares. When everything passes and every decision asked of a person is recorded, the git ref `refs/fireforge/verified` moves to the commit.

```sh
git commit -am "Sidebar: keyboard navigation"
npx fireforge gate
```

Four words recur on this page:

- An **entry** is one thing a gate runs. Its ID is `check`, `build`, or `kind:id` for a declared one, such as `lane:sidebar`.
- A **landing gate** is `fireforge gate` without `--deep`. It decides whether a commit is verified.
- A **deep run** is `fireforge gate --deep`. It also runs the entries declared `deep` and the [negative controls](#controls).
- A **feedback run** is `fireforge gate --lane <id>`. It runs single entries on the working tree and verifies nothing.

## What a gate says and what to do next

The last line of stdout is the verdict:

```
FIREFORGE-VERDICT: PASS result=verified commit=<sha>
FIREFORGE-VERDICT: FAIL result=failed reason=gate-failed failed=lane:sidebar commit=<sha>
```

Read `result=`, not only the exit code. A gate that exits 0 with `result=pending` has not moved the ref.

| `result` or `reason`         | Exit | What it means                                    | What to do next                              |
| ---------------------------- | ---: | ------------------------------------------------ | -------------------------------------------- |
| `verified`                   |    0 | The ref is at the commit                         | Push                                         |
| `pending`                    |    0 | All passed; a person has to decide               | [Accept](#accepting) each ID in `accept=`    |
| `feedback`                   |    0 | The named entries passed                         | Commit, then run `fireforge gate`            |
| `gate-failed`                |    5 | Something is red                                 | [A red gate](#a-red-gate)                    |
| `gate-check-failed`          |    1 | Only `check` is red                              | [A red gate](#a-red-gate)                    |
| `gate-dirty-tree`            |    1 | Files differ from HEAD; nothing ran              | Commit, stash or ignore them                 |
| `gate-version`               |    1 | The checkout installs another FireForge version  | Run `npm ci`                                 |
| `negative-control`           |    1 | A declared control cannot run; nothing ran       | [Fix its diff or its declaration](#controls) |
| `test-path-missing`          |    1 | The test of a control does not exist             | Fix the control's `test`                     |
| `gate-no-commit`             |    4 | The repository has no commit                     | Commit                                       |
| `gate-not-fast-forward`      |    4 | The verified commit is not an ancestor of HEAD   | [Merge it](#a-commit-the-ref-left-behind)    |
| `gate-ref-moved`             |    4 | The ref moved to another line of commits         | [Merge it](#a-commit-the-ref-left-behind)    |
| `gate-deep-not-fast-forward` |    4 | The last deep pass is not an ancestor of HEAD    | [Merge it](#a-commit-the-ref-left-behind)    |
| `gate-tree-moved`            |   14 | The checkout was edited while the gate ran       | Leave the checkout alone and run it again    |
| `gate-inconclusive`          |   14 | An entry could not judge, often a changed engine | [A blocked gate](#a-blocked-gate)            |
| `gate-host-disturbed`        |   14 | The host slept or lost its network twice         | Run it again on a host that stays awake      |
| `host-slow`                  |   14 | The host is too slow to judge tests; nothing ran | [A slow host](#a-slow-host)                  |
| `disk-low`                   |   14 | Too little free disk space                       | [Free space](#disk-space) and run it again   |
| `lock-timeout`               |   15 | A lock, a workspace or a turn did not come free  | Run it again, or with a longer `--wait-lock` |
| `killed`                     |  130 | Ctrl+C; 143 after `gate stop` or SIGTERM         | Run it again ([Resuming](#resuming))         |

Any other `reason` is the code of an error that stopped the gate. Its message on stderr says what to do.

With `--json` there is no verdict line: read `outcome` in the document. Its fields and the other keys of the line are in [machine-output.md](machine-output.md#gate), and every exit code is in [exit-codes.md](exit-codes.md#gate).

### A red gate

`failed=` names every red entry. Only a red build stops the lanes, so one gate names every red lane of the commit.

1. Read the line of the entry above the verdict. Its whole output is in `.fireforge/gate/<commit>/<kind>-<id>/output.log`. For a crash or a browser that hung, see [testing.md](testing.md#the-verdict).
2. Fix it, and try the fix on the working tree: `npx fireforge gate --lane sidebar`.
3. Commit, and run `npx fireforge gate`. A lane that passed in the red gate is not run again when it declares `paths` and the fix touches nothing it depends on.

When you are sure the red does not come from the commit, `npx fireforge gate --resume` runs again only what did not pass. Without `--resume`, a second gate of a red commit takes nothing from the red run.

A lane that was red has to pass, whatever `paths` it declares ([Earlier passes](#earlier-passes)).

### A blocked gate

An entry is **blocked** when it could not judge the commit: a lock did not come free, the host slept, there was too little disk space, or the engine changed under it. A blocked entry is in `failed=` and in `blocked=`. When every failed entry is blocked, the gate ends with the reason of the first one. One red entry beside them makes the gate red.

Remove the cause and run `npx fireforge gate` again. What passed is not run again ([Resuming](#resuming)). The line of the entry and its hint name the cause:

- **A changed engine or unknown files in it.** [The engine a gate judges](#the-engine-a-gate-judges) says what to do.
- **A lock.** `npx fireforge workspace list --json` shows who holds the display, the compiles, the browsers and the workspaces.
- **Too little disk space.** [Disk space](#disk-space) says how to free some.
- **A check step that could not judge.** Its log is named in the check's lines ([quality.md](quality.md#check)).

### A commit the ref left behind

`refs/fireforge/verified` moves forward only. When another worktree lands first, your commit no longer descends from it. Merge the verified commit into your branch and run the gate on the result:

```sh
git merge refs/fireforge/verified
npx fireforge gate
```

A rebase works too, but it gives your commits new names. The passes and proofs recorded for the old ones then count only where the trees are equal. For `gate-deep-not-fast-forward`, merge `refs/fireforge/deep`. `--allow-rewrite` moves a ref to a commit that does not descend from it.

### Before a release

`verified` does not say that the deep entries and the controls passed. A release asks for both. On a clean checkout of the commit, this command exits 0 only when nothing is owed:

```sh
npx fireforge gate status --json | jq -e '.clean and .relation == "verified" and all(.lanes[]; .state != "owed") and .deep.owed == false and .controls == []'
```

`npx fireforge gate --deep` settles what is missing. A deep pass counts for the commits after it until one of the limits in `gate.deep` is met. Add `and .deep.ahead == 0` when the release needs a deep pass of exactly this commit.

Without `gate.deep` in `fireforge.json` no deep run is ever owed, so declare it ([The deep run](#the-deep-run)).

## Declaring what runs

Everything but `check` is declared under `gate` in `fireforge.json`:

```json
{
  "gate": {
    "documents": ["docs/**", "*.md"],
    "lanes": [
      {
        "id": "sidebar",
        "files": ["browser/base/content/test/sidebar/browser.toml"],
        "paths": ["src/browser/base/content/sidebar/**"]
      },
      {
        "id": "captures",
        "files": ["browser/base/content/test/captures/browser_*.js"],
        "headed": true,
        "env": { "CAPTURE_DIR": "{artifacts}/captures" },
        "validate": { "command": ["node", "scripts/check-captures.mjs", "{artifacts}/captures"] },
        "scenes": { "dir": "{artifacts}/captures", "acceptance": "visual" }
      }
    ],
    "stress": [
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
        "evidence": ["lane:captures"]
      }
    ],
    "laneWorkers": 2,
    "deep": { "paths": ["src/browser/base/content/sidebar/**"], "commits": 30, "days": 7 }
  }
}
```

Every key, its type and its default is in [configuration.md](configuration.md#gate). This page says what the entries do.

`gate.documents` names the paths that change nothing the gate tests. A pattern without a slash matches a file name at any depth, here and in every `paths` of the gate. When only such paths changed since the verified commit, `check` alone decides ([What runs and what stands](#what-runs-and-what-stands)).

### Lanes

A **lane** is a group of tests run the way it declares. `files` selects them, and `dispatch` says how many share a browser ([testing.md](testing.md#how-tests-are-dispatched)). The line of the lane counts the files that were skipped and names the first three ([testing.md](testing.md#skipped-files)). A lane whose files were all skipped ran no test and is red (`reason=no-tests`).

A **stress run** is a lane with `repeat`: it runs that many times and every repetition must pass.

A **native test entry** (`gtest`) runs googletest cases of the engine, as `fireforge test --gtest` does ([testing.md](testing.md#native-tests)). The test variant of the engine library is compiled with the build, before any lane starts. When it does not compile, the native test entries are red and the lanes run.

**Environment.** `env` sets variables for the harness. Names that FireForge, the build or the toolchain owns are refused, such as `PATH`, `HOME` or anything that starts with `MOZ_`. A value is one line, and a path in it stays inside the project or starts with a placeholder. `{artifacts}` stands for the output directory of the entry.

**Preferences.** `machArgs` takes `--setpref=<name>=<value>` and nothing else. A preference that the manifest of a test pins to another value never reaches that test: the lane says so with `pref-pinned=<name>` and runs.

**Validators.** `validate.command` judges what the lane wrote. It is `node <script>` or a committed script, run from the project directory, and a nonzero exit is red.

- It runs after a green harness, and also after tests that ran to their end red, so one run shows both reds. It does not run after a crash.
- The lines of a rejecting validator that begin with `red`, `fail`, `error` or `not ok` are shown below the lane's line. Without such a line, its last lines are.
- Its environment holds `FIREFORGE_PROJECT_ROOT` and `FIREFORGE_ENGINE`, the engine the lane ran in.
- A command without `{artifacts}` and `{lane}` keeps its lane in the workspace, because it may judge the engine or the build. So does a script that mentions `FIREFORGE_ENGINE`. Other lanes can run [from a copy](#lanes-from-a-copy), and `FIREFORGE_ENGINE` is not set for their validators. FireForge reads the script itself, not the files it imports: a script that finds the engine through one of these has to fail without the variable, not pass.
- With `uploadDir`, what the harness uploaded is in `{artifacts}/upload`.
- It also judges each run of a [red file that runs again](#red-files-that-run-again). `{artifacts}` and `{lane}` then both name the output directory of that run, and `FIREFORGE_RERUN` holds the path of the file in the engine. A validator that asks for something only the whole lane writes must do without it when this variable is set, or it rejects every such run.
- The validators of a gate run one at a time.

#### Quiet lanes

A lane that measures time, such as frame pacing, goes red when somebody compiles Firefox beside it. `"quiet": true` keeps the two apart:

- The lane waits for the compiles at work on the host, and a compile that starts later waits for the lane. The quiet entries of one gate share that hold.
- On a host with `browserSlots`, it also waits for the test browsers of other commands, and they wait for it ([workspaces.md](workspaces.md#host-locks)).
- It starts after the other lanes of its gate, and after the gate's own check has ended.
- With `yieldToGate` on the host, `fireforge check` and `fireforge typecheck` wait while a landing gate runs its quiet lanes.

A UI build is no compile and can run beside it. A quiet lane whose wait expires is blocked, not red.

#### Several browsers in a workspace

`gate.browsers` is the most browsers one workspace of the gate has at work at once. It lets short lanes run beside each other, and it lets one lane spread its files over several browsers.

```json
{ "gate": { "browsers": 4, "lanes": [{ "id": "tiles", "files": ["..."], "browsers": 2 }] } }
```

A lane takes up to `gate.browsers` unless its own `browsers` says otherwise. It never takes more than the `browserSlots` of the host. These lanes differ:

| Lane                        | Browsers                                                      |
| --------------------------- | ------------------------------------------------------------- |
| `headed`                    | One, alone in its workspace; more is refused                  |
| `quiet`                     | One, alone in its workspace, unless it sets `browsers` itself |
| with `validate` or `scenes` | One, unless it sets `browsers` itself                         |
| `browsers` above the gate's | Up to `gate.browsers` in each of the `laneWorkers` workspaces |

A native test entry has its workspace to itself as well. Quiet lanes with `"browsers": 1` run beside each other in one workspace, up to `gate.browsers` of them.

A lane spread over browsers is cut into **chunks**, the smallest parts that keep what shares a browser: a directory with `"dispatch": "one-browser"`, else a file. All xpcshell files are one chunk.

The chunks of all lanes wait in one line, which the quiet lanes form after the others have ended. A browser that is free takes the chunk that took longest lately, of any lane that has fewer browsers at work than it may. A lane gives its browser back when a chunk ends, so its validator and the comparison of its scenes hold none. With `gate.browsers` at 1 and one workspace, each lane ends with all of that before the next begins.

Each chunk writes into a directory of its own:

| Name               | In a lane spread over browsers                                        |
| ------------------ | --------------------------------------------------------------------- |
| `{artifacts}`      | `chunk-<k>` in the lane's directory: a report each harness writes     |
| `{lane}`           | The lane's directory, the same for all: files with names of their own |
| `uploadDir`        | `chunk-<k>/upload`                                                    |
| `validate.command` | With `{artifacts}` in it once per chunk, else once for the lane       |
| `scenes.dir`       | Has to start with `{lane}`                                            |

The validator of a lane that names `{artifacts}` judges each directory, or each file, by itself. So with `one-browser` every directory must hold what the validator asks for, such as the report of a memory guard. It does not judge a chunk whose files were all skipped.

In a lane that is not spread, both placeholders name the same directory. A red in one chunk is the lane's red, and its line names the chunk and its log.

Chunks share the engine and the object directory. Set `"browsers": 1` for tests that write a file of a fixed name there, or that use a fixed port.

### Runs

A `runs` entry is a smoke start: it starts the built browser, watches its console for `smokeExit` seconds and ends it. Without `headless` it holds the display.

- A console error that no line of `consoleAllowFile` accepts is red (`smoke-console-errors`).
- A browser that prints nothing of its own, or ends early with an error, is red (`smoke-launch-failed`).
- `validate` judges what the start wrote, such as `{artifacts}/console.txt`.

The allow file holds one regular expression per line. Blank lines and `#` comments are skipped. `# max-hits: 3` caps the expression on the next line: more than three matching lines are red.

### Acceptance

An acceptance is a decision only a person can make, such as a look at screenshots. `reason` says what is decided, and `evidence` names the entries whose output the person looks at. [Accepting](#accepting) says how it is recorded.

It is owed:

- by every commit that takes a full run, when it declares no `paths`;
- when a path that changed since the verified commit matches one of its `paths`, when nothing is verified yet, or when the verified commit is not an ancestor;
- when a scene differs, for one that a lane names in `scenes.acceptance` ([What a changed scene costs](#what-a-changed-scene-costs)).

One that stands on a deep entry is owed only by a deep run, and its `paths` are held against what changed since the last deep pass.

### budgetMinutes

A gate that takes longer than `gate.budgetMinutes` says so in one line with its three longest entries. The verdict does not change.

### Controls

A **negative control** proves that a test catches what it claims to. It applies a mutation, `diff`, and requires the test to go red at every label in `assertions`. [testing.md](testing.md#negative-controls) explains the mutation, the labels and the outcomes, and [which controls are worth keeping](testing.md#once-or-kept).

A control judges a test, not the commit. So a landing gate runs no control, except one that an acceptance names as `evidence`. A deep run runs every control without a standing proof.

`lane` gives the control the environment, preferences, dispatch, upload directory and window of a declared lane, for a test that runs only there.

Every full run looks at all declared controls before it waits for a workspace. A diff that does not fit the engine, or a test that does not exist, stops it with one refusal that names every such control. `check` looks at them too. So the landing that moves the lines of a control's diff is the one that is refused. A feedback run looks only when it names a control.

A deep run starts no control while its check or a lane, stress run or native test is red. Their line then says which one, and the verdict counts `controls-skipped=`. A blocked entry does not hold them back, and a red control does not stop the next.

#### Controls owed

A control that was caught has a **proof**. The proof stands for later commits while nothing it rests on changed. A control without a standing proof is **owed** a run.

`gate status --json` lists the owed ones under `controls`, each with a `reason`:

| Reason         | Meaning                                                             |
| -------------- | ------------------------------------------------------------------- |
| `never-run`    | No run of it is recorded here, and no worktree shared a proof       |
| `changed`      | Its diff, its declaration, FireForge or the pinned Firefox changed  |
| `tree-changed` | A file it rests on changed; `inputs` names the files                |
| `missed`       | Its last run stayed green with the mutation                         |
| `wrong-red`    | Its last run was red, but not at every label, or it crashed or hung |
| `not-caught`   | Its last run was red without the mutation, or could not judge       |
| `not-judged`   | The working tree has uncommitted changes                            |

A `tree-changed` control without `inputs` was caught on a commit that is not in the history of this one, for example before a rebase. The last run of a `missed`, `wrong-red` or `not-caught` control shows a defect to look at, not only a run to catch up on. Being owed changes no verdict of a landing gate.

A proof rests on these files:

- the diff, and the files it patches;
- the test, and the scripts and files the test loads or names;
- the part of the test manifests that applies to the test, with what it installs, also of a manifest above the test's directory that lists it;
- the manifests and `moz.build` files above the test's directory;
- for a mutated component: its directory, `furnace.json`, the shared fragments it includes and the components it names. `gate.controlComponentReach` narrows this ([configuration.md](configuration.md#gate)).

FireForge reads these from the text of the files. When it cannot, for example because a script name is computed while the test runs, every file beside the test counts, but for other tests it does not name. A `test` that is a directory, a manifest or a glob counts everything below its directory. A control on a native test (`gtest`) rests on its diff, the files it patches and every native test file. In patch mode any change under `patches/` or `components/` counts.

A proof does not see product code. When a change elsewhere keeps the mutation from reaching the test, the proof still stands. It also does not see a helper module outside the test's directory that the test imports by a `resource://` address. `npx fireforge gate --deep --all-controls` runs every control and rules both out.

Three commands make proofs: a deep run, `npx fireforge gate --lane control:owed`, and a run of `npx fireforge test --control` that repeats the declared control exactly ([testing.md](testing.md#once-or-kept)). They count only on a clean committed tree. Every worktree of the repository shares them. A later run in this checkout that did not catch the mutation outweighs an older proof. For a deep run, so does a later deep run that was red on the control in any worktree.

#### The baseline of a control

A control means something only when its test is green without the mutation. That green run is its **baseline**. A control of a gate takes it from a lane or a stress run when it can, and otherwise runs the test itself. The lane can be one of the same gate. In a deep run or a feedback run of a clean commit it can also be one of the commit's last full gate in this checkout, unless it was red since or `--fresh` is given. The control's line says which: `baseline=lane:<id>`, `baseline=stress:<id>`, `baseline=run`, or `baseline=recorded` for a green run the workspace had on record. `--fresh` takes none of those either.

A lane gives a baseline when all of this holds:

- It passed as a whole, and it ran the control's test in an invocation of its own, once per repetition, with nothing skipped. For browser tests that is the `shards` dispatch.
- It had a window exactly when the control has one.
- It set no `machArgs`, `shuffle`, `env` or `uploadDir`, but for what it declares `neutral`. The control takes none of these from its own `lane` either.
- It tested the same engine tree. A lane of this gate counts in every workspace. A lane of an earlier run, also one that this gate [reused](#resuming), counts only in the workspace it ran in, while that still holds the same build.
- A lane of an earlier run ran in the same kind of login session. On macOS a lane that passed on the desktop gives no baseline over SSH, where the login keychain is out of reach.

`neutral` names variables that do not change what a test does, such as the path of a report:

```json
{
  "id": "tiles",
  "files": ["browser/base/content/test/tiles/browser_*.js"],
  "env": { "MEMORY_GUARD_JSON": "{artifacts}/memory.json" },
  "neutral": { "env": ["MEMORY_GUARD_JSON"] }
}
```

`gate.controlBaseline` changes the first rule. `file` also takes a test that passed among others in one browser. That is weaker: a test that needs the files before it is green in the lane and red alone. `run` takes no lane and no recorded green run, so every control runs its test unmutated. Controls on the same test share that run.

`fireforge test --control` takes no lane. A control on a native test always runs its test without the mutation first, and its line names no baseline.

#### Controls over a clone of the application

A control normally changes the engine, builds, runs its test and puts the engine back. With `"controlOverlay": "on"` it leaves the engine alone where it can. A development build installs most front-end files as links into the source. FireForge clones the built application, replaces the links of the mutated files with mutated copies, and starts the test on the clone. Nothing is built, and up to `gate.controlBrowsers` such controls run at once in a workspace.

The control still runs in the engine when:

- the build copies, preprocesses or compiles a mutated file, or it is a file of the tests;
- the mutation adds or removes a file;
- the test is neither a mochitest nor an xpcshell test;
- the host is not macOS, or its file system makes no copy-on-write clones.

Only `caught` is taken from a clone. Any other outcome is run again in the engine, and that run is the one judged. The control's line ends with `via=overlay` or `via=engine`.

The setting gives up two things. A red that the clone causes, not the mutation, can match a label that is only the name of a test function. A label that is the message of an assertion does not have this weakness. And a control over a clone does not prove that the mutated engine builds. Before you turn it on, compare both ways on one commit with `fireforge test <test> --control <diff> --expect <label>` and `--overlay on` or `--overlay off`.

## What runs and what stands

A gate runs `check`, the build and every declared entry, except where a row of this table applies. An entry that **stands** is a pass of the gate although it did not run.

| In the report   | Entries              | It does not run because                                   | It runs anyway with        |
| --------------- | -------------------- | --------------------------------------------------------- | -------------------------- |
| `not-owed`      | lanes, stress runs   | No path that changed matches its [`paths`](#lanes-owed)   | `--all-lanes`              |
| `stood`         | lanes, stress runs   | An [earlier pass](#earlier-passes) still holds            | `--fresh`, `--all-lanes`   |
| `reused`        | every declared entry | It passed in an [earlier run of this commit](#resuming)   | `--fresh`                  |
| `deep`          | with `"deep": true`  | A landing gate leaves it to the [deep run](#the-deep-run) | `--deep`                   |
| `controls-owed` | controls             | A landing gate leaves them to the deep run                | `--deep`, `--all-controls` |
| `carried`       | controls             | Its [proof](#controls-owed) stands                        | `--all-controls`           |

A control that an acceptance names as `evidence` is never left out or carried.

Three gates run no lane at all. The JSON document says which under `basis`:

| `basis`            | When                                                             | It takes a full run with                  |
| ------------------ | ---------------------------------------------------------------- | ----------------------------------------- |
| `already-verified` | The verified ref is at the commit                                | `--all-lanes`, `--all-controls`           |
| `recorded`         | The last gate of this commit in this checkout passed             | `--all-lanes`, `--all-controls`           |
| `documents`        | Only `gate.documents`, control diffs and `gate.controls` changed | `--all-lanes`, `--all-controls`, `--deep` |

- `documents` runs `check` alone. When only documents changed, check leaves out the steps that read code.
- A recorded pass counts only for the same FireForge build and the same `gate` declaration. `--all-lanes` and `--all-controls` take a new run only when a lane or a control did not run in it.
- `--fresh` and `--resume` do not undo a recorded pass or a verified commit.
- The check of a gate leaves out an extra step [whose last green run stands](quality.md#paths). `--fresh` runs it.
- `--deep` takes a run in the first two rows while a deep entry or an owed control has not run, or when a deep run was red since.
- A lane that was red later takes a run in all three rows.

`npx fireforge gate status` shows, without running anything, which lanes a gate of HEAD would run and why.

### Lanes owed

A lane with `paths` is left out when no path that changed since the verified commit matches one. `paths` are globs of repository paths. A lane without `paths` is owed by every full run. A deep run holds a `deep` lane against the last deep pass instead of the verified commit.

The lane is owed whatever its `paths` say when one of these holds:

- nothing is verified, or the verified commit is not an ancestor;
- `fireforge.json` changed outside `gate.controls`;
- the pinned Firefox or the FireForge the project uses changed;
- a file in the directory of its tests changed, or one that its `validate.command` or `env` names;
- something else its tests load changed, such as a `head` file of another directory, or what they load cannot be read, as for a test that is not in your repository;
- an acceptance the commit may owe stands on it;
- it was red and nothing answered the red.

When a broad pattern also matches a test file of another lane, that file does not count. What the tests load is read as for [a proof](#controls-owed), with the same limits, and of a folder or a glob only for the tests your repository holds. Nothing reads which product code a test needs, so name shared code in `paths` too. In patch mode name `patches/**`: the changes to Firefox are only there.

### Earlier passes

Every full gate shares the passes and the reds of its lanes and stress runs with all worktrees. So does a feedback run on a clean checkout that was not touched meanwhile. A later gate takes a pass instead of running the entry when:

- the pass was made on exactly the tree of the commit, or
- the entry declares `paths`, the commit descends from the verified commit and from that of the pass, and nothing changed in between that [owes the lane](#lanes-owed).

The pass also has to come from the same declaration of the entry, the same pinned Firefox, a FireForge with the same rules, and the same operating system and processor type. An entry whose output a person looks at stands only while that output is still there. It is copied into this gate's directory and its scenes are compared again. Deep entries never stand this way.

A **red** outweighs all of this. A lane that was red owes a run on its commit, on every commit that descends from it, and on every commit with the same tree. Two things answer it:

- a pass on the tree it was red on, when that pass was made later than the red. For a red on the gated tree nothing else does;
- for a red on another tree, a pass on the gated tree or on a commit between the two, whenever it was made. It judged newer code, so a test of an old commit does not make the next gate of everybody run the lane again.

A pass answers only for a FireForge with the same rules, on the same operating system and processor type. A red that was made the same way stays answered when the pass is no longer among the six kept for each entry. One that was made another way owes the lane a run again then.

When the recorded reds cannot be read, every lane runs, and a warning says how to go on.

### Resuming

`npx fireforge gate` goes on with the last run of the same commit in this checkout when that run judged nothing red: it was killed, or everything that failed in it was blocked. A deep run goes on in the same way with a landing gate that passed. What passed is `reused`; `check`, the build and the rest run. `--resume` asks for the same after a red run. `--fresh` starts over.

A run is only continued on the same tree, with the same FireForge build and the same `gate` declaration, and an entry only while its output is there. `--resume` that finds no such run says why and runs everything.

An entry that was red after it passed runs again. For a deep run this holds for everything a later deep run was red on, in any worktree. While the record of the red deep runs cannot be read, a deep run takes nothing from an earlier run.

### Red files that run again

Some browser tests go red once for a reason of their own timing. When a lane of a full gate is red in a few named files and in nothing else, each of these files runs three times by itself.

- When all three pass, the red is excused. The lane passes and the verdict names the files in `flaky=`.
- One more red, a run that the lane's [validator](#lanes) rejects, or one that skips the file, and the red stands.

At most 5 red files of a lane and 8 of a gate run again. When a lane has more, none of its files does and the red stands. A file excused three times in 14 days is not excused again: it needs work. A crash, a rejecting validator, a file that did not finish, stress runs and lanes with `scenes` are never excused. `git cat-file -p refs/fireforge/flakes` shows the record.

A test that judges what the files before it left behind passes alone whatever they leave. Put `tags = "judges-folder"` on it in its manifest, and it runs again with its whole folder.

## What a gate run does

1. It refuses a tree that differs from HEAD. Files that git does not ignore count, tracked or not.
2. It waits for its turn ([Gates in several worktrees](#gates-in-several-worktrees)) and holds the commit against the refs.
3. It decides what runs, and looks at the declared controls, the [disk space](#disk-space) and the [speed of the host](#a-slow-host). With `yieldToGate` in `~/.fireforge/host.json` it lets the `fireforge test` runs at work finish, for up to 15 minutes. Then it leases a workspace.
4. It runs `check` beside the build and the lanes. A red check stops no lane, but quiet entries and controls wait for its end.
5. It builds. `"build": "ui"` runs the smallest build that catches up, `"full"` always a full one. After a red build the rest is skipped.
6. It runs the lanes, stress runs and native tests, the quiet ones last. Then come the controls, then the smoke starts. On macOS many lanes run [from a copy](#lanes-from-a-copy) of the build, beside the rest.
7. It checks that the checkout and the refs are where they were, records the result and moves the ref. With `worktree.clear` set to `after-gate` it then removes worktrees whose work has landed ([workspaces.md](workspaces.md#clearing-landed-worktrees)).

After every entry the gate looks at the checkout. When HEAD moved or a file changed, nothing further starts, and the gate ends `gate-tree-moved`, even when everything is back in place by then. Work in another worktree while a gate runs.

### The engine a gate judges

A gate judges the files of the commit. An engine file that differs from the pinned Firefox, and that neither the checkout nor a component accounts for, blocks the build in source mode. So does a file of the checkout or a component that is missing there or holds something else, Firefox's own text included. The message names the files. Take what you want to keep into `src/`, then put the workspace right:

```sh
npx fireforge workspace repair w1
```

In source mode, a change of the engine while the gate builds blocks the build too, even one that takes a file back to Firefox's own text. No test runs then. A test that ran while the engine changed under it is blocked as well, also when it was green. Leave the workspace alone and run the gate again.

### Lanes from a copy

In source mode on macOS, a gate does not keep its workspace until its last lane has ended. After the build it makes one [test copy](testing.md#runs-from-a-copy) for all lanes and stress runs that can run from one. The rest stays in the workspace, which is given back as soon as nothing in it is needed any more:

```
Gate: from a copy of the build run lane:unit, lane:tiles.
Gate: lane:unit runs in workspace "w1 (copy)".
Gate: lane:helper runs in workspace "w1".
Gate: workspace "w1" is free again.
```

These entries stay in the workspace. `--verbose` says why a lane does:

- native tests and smoke starts;
- headed lanes, and lanes with files that run through `./mach test`;
- a lane whose [validator](#lanes) names neither `{artifacts}` nor `{lane}`, or reads `FIREFORGE_ENGINE`.

Both places work side by side, each with up to `gate.browsers` browsers. The lanes of the copy start once the first lane of the workspace has its browser, so that it does not wait behind them for a slot of the host (`browserSlots`). When a native test comes before that lane, they start with it. The quiet lanes of the workspace start when only quiet lanes are left in the copy. The smoke starts come after everything else in the workspace. Without a quiet lane there, they can run beside the lanes of the copy. The workspace is free once these and `check` have ended. The quiet lanes of the copy come last. A red file that [runs again](#red-files-that-run-again) does so from the same copy.

A lane from a copy counts like any other: it judges the engine the gate built, and when something is missing in the copy, or the harness ends there before any test has started, the lane is blocked, not red.

A gate makes no copy when it runs controls, when `gate.laneWorkers` is above 1, or when no lane can use one. A [feedback run](#feedback-runs) makes one when the lanes for it should take 45 seconds or more together. When a copy cannot be made, the gate says why and runs everything in its workspace. When the engine changes while it is copied, the gate ends without a verdict (`engine-moved`, exit 14).

### Lanes in several workspaces

`gate.laneWorkers` above 1 lets the lanes, stress runs and native tests run in further built workspaces of the pool. The gate starts in its own workspace at once, and the others join when they are ready. It takes only what is free. `--wait-workers` waits for them, for as long as `--wait-lock` allows.

A further workspace helps only when a UI build is enough to bring it up to date and its engine then equals that of the gate. One line says why another was left out. `fireforge workspace add <name> --build` makes one more. With `"build": "full"` the lanes run in one workspace.

An entry begins when a browser is free for its longest chunk, and an entry that runs alone when a workspace is idle. The output of each entry is printed whole when it ends; a very long one is in `<kind>-<id>.printed.log`.

### Controls in several workspaces

`gate.controlWorkers` (2 by default) does the same for the controls. Controls that share a test stay together in one workspace. With `"controlOverlay": "on"` the gate takes no more workspaces than it needs to fill the [browser slots of the host](workspaces.md#host-locks). Every workspace has its engine put back and built before the gate gives it back. When a gate is killed, the next command that takes the workspace undoes the mutation.

## The deep run

Some tests are too slow for every landing. Mark such a lane, stress run or native test `"deep": true`. A landing gate then leaves it out and says so, and only `fireforge gate --deep` runs it, with the controls that are owed.

A deep run that ends verified moves `refs/fireforge/deep` as well. One that starts at a commit that is not verified is also its landing gate. A deep run that is red moves no ref; a verified commit stays verified. A landing gate that takes the recorded pass of a deep run moves both refs as well, unless a deep run or something it ran was red since: then it moves `verified` alone.

`gate.deep` says when a deep run is owed. `gate status` shows whether it is and why:

| Reason      | A deep run is owed because                                           |
| ----------- | -------------------------------------------------------------------- |
| `paths`     | A path of `gate.deep.paths` changed since the last deep pass         |
| `entry`     | A path or a test of a deep lane or stress run changed                |
| `commits`   | HEAD is more than `gate.deep.commits` ahead of the last deep pass    |
| `days`      | The last deep pass is older than `gate.deep.days`, and HEAD is later |
| `pin`       | The pinned Firefox changed                                           |
| `fireforge` | The FireForge the project uses changed                               |
| `failed`    | A deep run, or a deep lane in another run, was red since             |
| `never-run` | No deep run has passed                                               |
| `diverged`  | The last deep pass is not an ancestor of HEAD                        |

Being owed starts nothing. A scheduled job can ask, and run it:

```sh
npx fireforge gate status --json | jq -e '.deep.owed' > /dev/null && npx fireforge gate --deep
```

### Beside the landings

A deep run of a commit that is already verified holds up no landing: it waits only for other deep runs, and a landing gate does not wait for it. When a landing moves the verified ref on, the deep run goes on.

With `yieldToGate` in `~/.fireforge/host.json`, such a run also gives way. While a landing gate is at work anywhere on the host, it starts no further entry and gives its workspace back. It goes on when that gate has ended. With `--fresh` or `--all-controls` it does not give way.

A landing gate goes first in the host's lines for compiles, the display and test browsers: it is served before `fireforge test`, feedback runs and deep runs of a verified commit. The line for a workspace is [first come, first served](workspaces.md#waiting).

## Running it

`--wait-lock <seconds>` limits every wait of a gate; the default is two hours. `--workspace <name>` picks the workspace. `npx fireforge gate --help` lists every option.

### Feedback runs

```sh
npx fireforge gate --lane sidebar --lane run:startup
npx fireforge gate --lane 'control:sidebar-*'
```

`--lane` runs the named entries and the build on the working tree as it is, committed or not. It runs no check, gives no verdict on a commit and moves no ref. Name an ID, a `kind:id`, a glob with `*` or `?`, or `control:owed`. `paths` and `deep` play no part.

- The output is in `.fireforge/gate/feedback/<kind>-<id>/`, or in `feedback-1` to `feedback-3` when several run at once. The output of an entry stays until that entry runs again.
- On a clean checkout that nobody touches meanwhile, its passes, its reds and its proofs count for later gates.
- It works in one further workspace at most, and in none while a landing gate works anywhere on the host, or a deep run in this repository. `--wait-workers` lifts the first limit.
- `--against <commit|directory>` compares the scenes of a lane with another baseline ([Scenes](#scenes)).

### A gate that outlives its session

`--detach` starts the gate as a process of its own, which the end of the shell does not end:

```sh
npx fireforge gate --detach
npx fireforge gate status --wait
```

The first command prints the PID and returns. The output goes to `.fireforge/gate/detached.log`; that of the gate before it is in `detached.prev.log`.

`gate status --wait` waits for the gate of HEAD and for feedback runs in this checkout, and then reports. It ends early at the first red entry. It never starts a gate, so it is the way to wait for one. With `--until-end` it waits for the end of a red gate, too. With `--wait-lock` it ends after that time with exit 15. When a gate died without a verdict, the status says so, and `npx fireforge gate --resume` runs what did not pass.

Some programs that run agents end every process a session has started once the session is idle, a detached gate included. In such a program keep the session at work until the gate has ended, for example with `gate status --until-end` in the background, or start the gate from a terminal.

```sh
npx fireforge gate stop
```

ends the gates of this checkout: it waits until each has put its engine back and given back its workspaces. After about five minutes it kills one that has not ended. A second `gate stop` ends the gate at once; the next command that takes the workspace then cleans up. `--feedback` stops only feedback runs, `--pid <n>` only one gate.

A second `fireforge gate` in the same checkout waits for the first. On the same commit it then reports what the first recorded.

### Gates in several worktrees

All worktrees of a repository share the refs, so their landing gates take turns, in the order they arrived. A waiting gate names the one it waits for. When its turn comes, it is held against where the ref is then, and refused before any work when it [was left behind](#a-commit-the-ref-left-behind).

`--allow-concurrent` starts at once. Both gates then work, and the second to finish moves the ref only when its commit descends from the first. A running gate looks at the ref after every entry. Once the ref is at a commit its own does not descend from, it starts nothing further. It ends `gate-ref-moved`, or `gate-failed` with `ref-moved=` when something was red.

A new worktree starts with what the others proved: it shares the refs, the passes and the proofs, and leases workspaces from the same [pool](workspaces.md#the-pool). Only the outputs under `.fireforge/gate/` are its own. [workspaces.md](workspaces.md#landing-parallel-work) shows how several sessions land their work together.

### Status

`npx fireforge gate status` reads and changes nothing. It shows where the verified ref is, the gates at work in every worktree, what was recorded for HEAD, the acceptances, the lanes a gate would run, the owed controls and the deep run. Its document is in [machine-output.md](machine-output.md#gate).

## The host

A red has to come from the commit, not from the machine. So a gate watches the machine.

### A host that sleeps or loses its network

On macOS a gate keeps the host awake while it works, the display included. `"keepAwake": false` in `~/.fireforge/host.json` turns that off. On other systems the power settings decide.

An entry that was red runs once more when, during its run, one of these happened:

- the host stood still for more than half a minute;
- the network went away;
- for an entry with a window: no display was awake, or somebody used the keyboard or the mouse.

The gate waits up to ten minutes for the network and the display, and the second run decides. The verdict names the entry in `rerun=`, and the first output is in `disturbed/<kind>-<id>/`. When the host was disturbed again, the entry is blocked. When every red test file had ended before the disturbance began, the red stands and the line says so.

### A slow host

A host can be slow in a way its load does not show, and tests then run into their time limits. Before any work the gate measures how long a `git status` takes in an empty repository, usually about 10 ms. When two readings are above `slowCallMs` (75 by default), it ends `host-slow` and nothing ran. Close what loads the host or restart it, and run the gate again. `fireforge doctor` shows the reading.

### Host load

The line of a red or blocked entry says what the host was doing: the load, the busiest other process, the other FireForge commands at work, and whether git was slow. It is a hint for you and never changes a verdict.

The time of an entry leaves out what it waited for a lock: `pass  1m 8s (waited 16m 0s)`.

### Disk space

Below `minFreeGb` (10 by default) of free space on the volume of the workspace or of the checkout, no gate starts, and a running one starts no further entry. `npx fireforge doctor` shows the free space, and [workspaces.md](workspaces.md#disk-use) says what to remove.

`minFreeGb`, `slowCallMs`, `maxLoadFactor` and the other limits of the host are in [configuration.md](configuration.md#host-configuration).

## Scenes

A lane that declares `scenes` has its screenshots compared with those of the verified commit. Every PNG file directly in `scenes.dir` is one **scene**, named after its file.

```json
{
  "id": "captures",
  "files": ["browser/base/content/test/captures/browser_*.js"],
  "headed": true,
  "env": { "CAPTURE_DIR": "{artifacts}/captures" },
  "scenes": {
    "dir": "{artifacts}/captures",
    "volatile": ["clock-*"],
    "masks": [{ "scene": "notice-*", "rect": [0, 0, 320, 40] }],
    "variants": ["dark", "forced"],
    "acceptance": "visual"
  }
}
```

The lane's output directory gets `scenes.html`, a page with every differing scene before and after, and `scenes.json` ([machine-output.md](machine-output.md#scenes)). With `variants`, the page shows `notice-dark` and `notice-forced` in the row of `notice`.

A comparison never makes a lane red. A red lane that wrote scenes is compared too, so the page helps you judge the red, but that comparison counts for nothing else.

### The comparison

| Class      | The scene                                             | Differs |
| ---------- | ----------------------------------------------------- | ------- |
| same       | shows the same picture, or differs only inside a mask | no      |
| `changed`  | differs in enough pixels                              | yes     |
| `small`    | differs in a few scattered pixels; the page lists it  | no      |
| `resized`  | has another size                                      | yes     |
| `added`    | is not in the baseline                                | yes     |
| `removed`  | is only in the baseline                               | yes     |
| `renamed`  | is the same picture under another name                | no      |
| `volatile` | differs, but matches a `volatile` glob                | no      |

A pixel differs when one of its channels is off by more than `tolerance.channel`. A scene is `changed` when more than `tolerance.ratio` of its pixels differ. It is also `changed` when at least 64 pixels differ and they fill at least 5 percent of the rectangle around them, as a reworded label does.

A file that cannot be decoded is compared byte for byte.

With `recheckChanged`, the test files that wrote the changed scenes run once more when a few scenes `changed` and nothing else differs ([configuration.md](configuration.md#gate)):

- They run by themselves and write into `recheck/`. The validator does not judge that run.
- A scene that now matches the baseline no longer counts as changed. The second picture takes its place, the first is kept in `recheck-first/`, and the line of the lane names the scene: `scenes-unsteady=1 (menu: ...)`.
- A scene that differs again stays changed, with its first picture.
- When the second run is red, so is the lane.

Which file wrote a scene follows from the time of the picture. When no file ran at that time, nothing runs again and the change stands.

#### Renamed scenes

A picture with the same bytes under another name is found without help. For a scene that was renamed and changed in one commit, say so:

```json
"renames": { "menu-open-old": "menu-open" }
```

The two pictures are then compared as one scene. An entry that does not apply is one line of output, for example when the baseline has no scene of the old name. Remove it then.

### The baseline

When a gate ends verified, it stores the scenes of each lane that passed under `~/.fireforge/scenes/`, on this host only. The sets of the last six verified commits are kept per lane.

A lane is compared with the set of the verified commit, or else with that of the nearest ancestor of HEAD that has one. Without any set nothing is compared, `scenes.html` shows the new pictures alone, and they become the baseline when the commit is verified.

### What a changed scene costs

By itself nothing. With `"acceptance": "<id>"` the comparison decides whether that acceptance is owed:

| The comparison             | The acceptance                                      |
| -------------------------- | --------------------------------------------------- |
| found a scene that differs | is owed: the gate ends `pending`                    |
| found none                 | is not owed, whatever paths changed                 |
| had no baseline            | is owed as its `paths` say, or always without them  |
| failed                     | is owed, and cannot be recorded: run the gate again |

### Comparing two directories

```sh
npx fireforge scenes diff ../main/captures .fireforge/gate/feedback/lane-captures/captures --out /tmp/scenes.html
npx fireforge scenes export verified --to /tmp/baseline
```

`scenes diff` compares any two directories of PNG files, with the settings of the first lane that declares `scenes`. It exits 0 whether or not scenes differ. `scenes export` copies stored scenes of a verified commit out of the host's store; add names to copy only those.

## Accepting

A `pending` gate prints the command for each open decision. Look at the evidence in `.fireforge/gate/<commit>/`, for scenes at `scenes.html`, and record what you decided:

```sh
npx fireforge gate accept visual --note "Compared captures at 2x with the design, all match"
npx fireforge gate
```

The second command moves the ref and runs nothing again. `--verify` on the last `gate accept` does both. `--by <name>` names who decided; the default is git's `user.name`, or else the login name.

After a deep run the second command is `npx fireforge gate --deep`, which also moves `refs/fireforge/deep`. `--verify` runs the right one.

The evidence must have passed in a gate of this commit in this checkout, with the `gate` declaration unchanged. Otherwise the command is refused (exit 1), and you run the gate first:

| Code                    | Meaning                                            |
| ----------------------- | -------------------------------------------------- |
| `gate-evidence-missing` | An entry of `evidence` has no pass for this commit |
| `gate-scenes-missing`   | The scenes were not compared for this commit       |
| `gate-scenes-failed`    | The comparison failed                              |

A decision belongs to the tree of the commit, and every worktree sees it. For scenes it also covers only the pictures and the baseline that were looked at. When the lane ran again and wrote other pictures, the decision is owed again, and `gate status` says why. A decision makes no red entry good: it can be recorded while something else is red, but `--verify` then starts no gate.

## Where results live

In the checkout, under `.fireforge/gate/`:

| Path                     | Holds                                                           |
| ------------------------ | --------------------------------------------------------------- |
| `<commit>/result.json`   | The recorded result of the last full run of that commit         |
| `<commit>/<kind>-<id>/`  | The output of an entry: `output.log`, `results.json`, `upload/` |
| `<commit>/disturbed/`    | The first output of an entry that ran twice                     |
| `feedback*/<kind>-<id>/` | The output of feedback runs                                     |
| `detached.log`           | The output of the last gate started with `--detach`             |
| `controls.json`          | The runs of the controls in this checkout                       |

A smoke start has `console.txt`, a lane with scenes also `scenes.html` and `scenes.json`, and the red files that ran again are in `reruns/`. How long each entry took is in `result.json`, as `durationMs`.

A new gate of the same commit replaces the commit's directory, unless it goes on with the earlier run. The runs of the last 24 hours are kept, and at least the newest five (`keepRunsHours` and `keepGateRuns` in [configuration.md](configuration.md#host-configuration)).

In git, shared by every worktree, under `refs/fireforge/`:

| Ref               | Holds                                              |
| ----------------- | -------------------------------------------------- |
| `verified`        | The last commit that passed                        |
| `deep`            | The last commit that passed a deep run             |
| `deep-state`      | When that was, and the red deep runs since         |
| `accepted/<tree>` | The decisions recorded for a tree                  |
| `passes`, `reds`  | The [earlier passes](#earlier-passes) and the reds |
| `controls`        | The proofs of the controls                         |
| `flakes`          | The [excused files](#red-files-that-run-again)     |

To take what stands to another machine, push the commits as usual and carry the rest in a file:

```sh
npx fireforge gate export-proofs /tmp/proofs.json
npx fireforge gate import-proofs /tmp/proofs.json --refs
```

The import leaves out passes and proofs whose commit is missing there, and passes whose output a person has to look at. It adds the red deep runs that no deep pass followed, so a deep run is owed there too. `--refs` also moves `verified` and `deep` forward, `deep` only to a commit that is verified there. You can push the refs to a git server instead; leave out one that does not exist:

```sh
git push origin refs/fireforge/verified refs/fireforge/deep refs/fireforge/deep-state refs/fireforge/passes refs/fireforge/reds refs/fireforge/controls 'refs/fireforge/accepted/*:refs/fireforge/accepted/*'
```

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

It compares trees, not commits, so a reworded message keeps the commit pushable.
