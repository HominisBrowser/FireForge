---
name: fireforge-negative-controls
description: Author minimal unified mutation diffs for FireForge negative controls and verify them with fireforge test --control --check-only and fireforge check --only controls.
---

# Authoring Negative Controls in FireForge

A negative control is a minimal unified diff that breaks the exact behavior a test guards, proving the test fails for the right reason when the fix is removed. FireForge deterministically validates, applies, and executes controls (`fireforge test --control` and `fireforge gate`).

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

## 2. Declare the control in `fireforge.json` or `gate.controlsDir`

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

## 3. Deterministic verification

1. Fast static preflight (no workspace lease needed):
   ```bash
   npx fireforge test --control <diff> --check-only
   npx fireforge check --only controls
   ```
2. Live execution proof (on a clean committed tree, passing runs automatically record shared proofs for matching declared controls):
   ```bash
   npx fireforge test <test-path> --control <diff> --expect "<label>"
   ```
