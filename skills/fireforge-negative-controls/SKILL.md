---
name: fireforge-negative-controls
description: Write the mutation diff of a FireForge negative control, prove with fireforge test --control that a test fails when the behaviour it guards is broken, and decide whether to keep the control.
---

# Negative controls

A negative control breaks the behaviour a test guards and requires the test to fail at a named assertion. It shows that the test can fail for the right reason.

**Run a new control once.** When it ends with `control=caught`, name the mutation and the label in the commit message. Then you are done. Keep a control only in the cases of section 3.

## 1. Write the diff

Change a copy, not the working tree. Use a directory with a name of its own, because other work on the host may use `/tmp` too:

```bash
mkdir /tmp/<name>
cp src/<path> /tmp/<name>/mutated.js
$EDITOR /tmp/<name>/mutated.js         # the smallest change that breaks the behaviour
git diff --no-index --no-ext-diff -- src/<path> /tmp/<name>/mutated.js > /tmp/<name>/control.diff
```

- `git diff --no-index` exits 1 when the files differ. That is expected.
- The first path names the file. It may be a file under `src/`, an engine path such as `browser/base/content/browser.js`, or a file under `components/`.
- For a Furnace component, change the source under `components/`. A shared fragment (`components/shared/*.css`) changes every stylesheet that includes it. One diff may change several fragments.
- JavaScript must still parse, or the control is refused.

## 2. Run it

Check the diff first. This needs no workspace:

```bash
npx fireforge test --control /tmp/<name>/control.diff --check-only
```

Then run the test with it:

```bash
npx fireforge test <test-path> --control /tmp/<name>/control.diff --expect "<label>"
```

The label must match exactly. It is one of:

- the name of the test function given to `add_task`. It covers every assertion in that function.
- the message of the assertion. Leave out the ` - <details>` that the harness appends, and any lines after the first. For an uncaught exception use its message, with the leading `Error: ` of a thrown `new Error("...")`.

| Result         | What to do                                                                                                                                                   |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `caught`       | Done.                                                                                                                                                        |
| `missed`       | The test stayed green. Strengthen the test, or make the mutation break what it guards.                                                                       |
| `wrong-red`    | An expected label stayed green, or a file crashed or hung (a native test that dies counts as red when `--expect` names it). The message lists what went red. |
| `baseline-red` | The test fails without the mutation. Fix that first.                                                                                                         |
| `inconclusive` | Nothing was judged. Run it again.                                                                                                                            |

- Other reds do not fail a control. `--allow "<label>"` marks one as known. It may end in `*` to match a beginning.
- A file that the mutation leaves hanging makes the control `wrong-red`, unless its label is allowed: `--allow "Test timed out"`.
- The run of one browser test file ends as soon as every expected label is red, so later reds are not listed.
- An xpcshell file ends at its first failing assertion. Expect only that one.

## 3. Keep a control

Declare a control only when its guard protects one of these, and say which:

- a security or privacy boundary
- people's data against loss or corruption
- a regression that came back or reached people

If you are unsure, do not declare it. The project's own instructions come first.

1. Put the diff into the project, such as `controls/feature-guard-broken.diff`. In it, replace the temporary path by the path of the file.
2. Declare it. If `fireforge.json` sets `gate.controlsDir`, write `<id>.json` into that directory. Otherwise add the entry to `gate.controls`.

   ```json
   {
     "id": "feature-guard-broken",
     "diff": "controls/feature-guard-broken.diff",
     "test": "browser/base/content/test/feature/browser_feature.js",
     "assertions": ["the panel stays closed"]
   }
   ```

3. Check it, commit, and run it once on the clean commit. That run is its proof, so no gate has to repeat it. Give it the declared diff, test and labels, and no other options.

   ```bash
   npx fireforge check --only controls
   npx fireforge test <test-path> --control controls/feature-guard-broken.diff --expect "the panel stays closed"
   ```

## 4. When a kept control runs again

- `fireforge gate` runs no controls, except those an acceptance names as evidence. It refuses a commit on which the diff of a declared control does not apply. Then write the diff again.
- `fireforge gate --deep` runs every control that is owed: one without a proof, or one whose diff, declaration, test or code changed after it.
- `fireforge gate --lane control:owed` runs the owed ones as feedback.
