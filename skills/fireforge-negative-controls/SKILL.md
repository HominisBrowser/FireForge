---
name: fireforge-negative-controls
description: Author minimal unified mutation diffs for FireForge negative controls and prove them once with fireforge test --control. Covers when a control is worth declaring as a permanent one.
---

# Authoring Negative Controls in FireForge

A negative control is a minimal unified diff that breaks the exact behavior a test guards, proving the test fails for the right reason when the fix is removed. FireForge deterministically validates, applies, and executes controls (`fireforge test --control` and `fireforge gate`).

## Once by default, declared rarely

Run a new control **once** with `fireforge test --control`, see `control=caught`, and name the mutation and the label in the commit message. Then you are done: sections 1 and 2.

Declare it permanently (section 3) only if its guard protects one of these, and say which in your report:

- a security or privacy boundary;
- people's data against loss or corruption;
- a regression that already happened and came back or reached people.

A declared control costs every later landing that touches it and every Firefox upgrade. If you are unsure, do not declare it. If the project's own instructions ask for more declared controls, follow those.

## 1. Generate a clean unified diff without mutating the working tree

1. Identify the target file (either under `src/<engine-path>` or a Furnace component under `components/custom/...` / `components/overrides/...`) and compute the minimal mutation that disables the guarded behavior while keeping JavaScript/CSS syntactically valid.
2. Produce a standard unified diff with `a/<path>` and `b/<path>` headers matching the path format your project uses (engine-relative paths such as `a/browser/base/content/foo.js`, or component paths if your control targets `components/...`):
   ```bash
   tmp=$(mktemp)
   cp <target-file> "$tmp"
   # Apply the minimal mutation to "$tmp"
   git diff --no-index --no-ext-diff -- <target-file> "$tmp" \
     | sed "s|a/<target-file>|a/<normalized-path>|g; s|b/$tmp|b/<normalized-path>|g" \
     > <control-diff-path>
   rm -f "$tmp"
   ```
   Ensure the diff has 3 lines of context, clean hunks, and leaves the target file parseable (Acorn checks JS syntax during preflight).

## 2. Prove it

1. Static check, which needs no workspace:
   ```bash
   npx fireforge test --control <diff> --check-only
   ```
2. The run. It must end with `control=caught`:
   ```bash
   npx fireforge test <test-path> --control <diff> --expect "<label>"
   ```

Keep the diff of a one-time control outside the repository, for example in a temporary directory.

### Label matching & shared fragments

- **`--expect` / `assertions` are strictly exact** (either the `add_task` function name or the full assertion message up to ` - <details>` or up to its first line break). Include any dynamic loop prefix verbatim, and keep the `Error: ` prefix when a browser test throws `new Error("...")` (e.g. a timed-out `waitForCondition`). On `wrong-red`, `control-red-msg=` on the verdict line shows a compact preview (truncated at 160 chars); read the full refusal summary for the exact label.
- **`--allow` / `allowed` supports a trailing `*` prefix wildcard** (with a non-whitespace prefix, e.g. `"no unprefixed token:*"`) for known collateral reds; `--expect` never treats `*` as a wildcard. Extra reds never fail a control, so `allowed` is needed only to account for a file the mutation leaves to its timeout (`"Test timed out"`) or to keep known reds out of the unexpected ones.
- **The mutated run of one browser test file ends at the last expected red**: nothing after it is run, judged or listed. To see every red a mutation causes, run the test file itself with the mutation applied.
- **Shared CSS fragments (`components/shared/*.css`)**: a single control diff may mutate multiple shared fragments included by the same widget stylesheet and FireForge composes them into that deployed stylesheet once.

## 3. Declare a permanent control

Only for the three reasons above.

If the project configures `gate.controlsDir` (for example `"controlsDir": "controls"`), write one JSON file per control beside its diff (e.g. `controls/feature-guard-broken.json`) so parallel branches never conflict on `fireforge.json` (`id` defaults to the filename stem when omitted). Otherwise, add an entry to `gate.controls` in `fireforge.json`:

```json
{
  "id": "feature-guard-broken",
  "diff": "controls/feature-guard-broken.diff",
  "test": "browser/base/content/test/feature/browser_feature.js",
  "assertions": ["expected failure label or test task name"]
}
```

Use `"expectCrash": true` instead of `"assertions"` only for controls meant to trigger a process crash after a planned test starts.

Commit the diff and the declaration, then check them. On a clean committed tree, a caught run of the same diff, test and labels is recorded as the declared control's shared proof, so the gate need not repeat it:

```bash
npx fireforge check --only controls
npx fireforge test <test-path> --control <diff> --expect "<label>"
```

## 4. When a declared control runs again

- A landing gate runs a control that is new, or whose diff, declaration, test or patched file changed since it was last caught. Run the same set beforehand with `npx fireforge gate --lane control:owed`.
- A control owed only for something it shares with others (a head script, a support file, a manifest) is `deferred`: it does not hold the landing. The deep run, `npx fireforge gate --deep`, takes it.
- A gate that is red before its controls starts none of them. Fix the red first.
