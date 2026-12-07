<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Quality: lint, policy, typecheck and check

Every quality rule is defined over the **owned changes**: the paths the project adds, modifies or deletes relative to the pinned Firefox. Patch mode and source mode produce the same owned changes from different storage, so the rules mean the same in both. The owned changes come in **groups**: in patch mode a group is a patch; in source mode a group is a component of upstream changes, a group of created files, or the files one Furnace component deploys. Each has an ID, which `fireforge status --groups` lists ([source-workflow.md](source-workflow.md#groups)).

## `lint`

```sh
npx fireforge lint
npx fireforge lint browser/base/content/mybrowser
npx fireforge lint --max-warnings 0
npx fireforge lint --per-patch
```

`lint` runs every rule over the owned changes, applies the waivers, and prints one report. Findings have a severity: `error` fails the run, `warning` fails it only past `--max-warnings`, `notice` never fails it.

- Paths limit which files' findings are reported. The rules and the waivers still judge the whole change set, so a ceiling outside the paths is judged as it is without them; only `checkjs-type-error` checks the selected files alone. Findings about a whole group (size, policy) are always reported.
- `--per-patch` (patch mode) judges the stored queue patch by patch instead of what `engine/` holds. CI should use it: it sees exactly what is committed. A file outside the queue that a rule reads beside a patch (a `jar.mn` a registration names, say) is still read from `engine/`.
- `lint` takes no workspace. In source mode it reads `src/` and the pristine repository.
- `lint` runs FireForge's own rules, the same set as the `lint` step of `check` and so of the gate. It does not run ESLint or Firefox's `mach lint`: neither FireForge nor `check` runs them unless the project declares them as `check.extraSteps` ([below](#extra-steps)), and a step declared there runs under `check` and the gate only. A clean `lint` therefore predicts the `lint` step, and none of the extra ones; `npx fireforge check --only <step>` runs one of them alone.

### Rules

`patchLint.rules` sets the severity of any rule (`off`, `notice`, `warning`, `error`), replacing its default. A rule whose default is `off` runs only when given a severity there.

```json
{ "patchLint": { "rules": { "jsdoc-class-method": "warning", "observer-topic-naming": "off" } } }
```

| Rule                           | Default | Meaning                                                                                                                                                                                                                     |
| ------------------------------ | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `missing-license-header`       | error   | JavaScript, CSS and Fluent files the project creates start with the project license header; under `browser/branding/`, in an MPL-2.0 project, or as the verbatim upstream MPL block of a copied file, any recognised header |
| `modified-file-missing-header` | warning | Upstream JavaScript, CSS and Fluent files the project modifies still start with a recognised license header, or mention a license                                                                                           |
| `relative-import`              | error   | Owned JavaScript imports through `resource://` or `chrome://` URLs, not relative paths; files a Furnace component deploys are judged by `furnace validate` instead                                                          |
| `missing-modification-comment` | warning | An edit to upstream JavaScript carries the `// MARKER:` comment (`markerComment`, default the binary name in capitals) among its added lines; an edit that only deletes needs none                                          |
| `jsdoc`                        | error   | Exported named functions and classes of created modules (`.sys.mjs`) carry JSDoc naming their parameters and return; a default export and an exported arrow or function expression are not checked                          |
| `jsdoc-class-method`           | off     | Methods of exported classes of created modules carry JSDoc                                                                                                                                                                  |
| `chrome-script-jsdoc`          | off     | Top-level functions and classes of every created `.js` file carry JSDoc                                                                                                                                                     |
| `test-needs-assertion`         | off     | Every owned or modified browser test makes at least one assertion                                                                                                                                                           |
| `observer-topic-naming`        | warning | An observer topic carrying the binary name starts with it and is `<name>-<noun>-<verb>` to its end, each part lowercase letters and digits, noun and verb joined by hyphens; Firefox's own topics are exempt                |
| `raw-color-value`              | error   | Owned stylesheet lines use custom properties instead of raw colours (`browser/branding/` and `rawColorAllowlist` are exempt; component files are judged by `furnace validate`)                                              |
| `token-prefix-violation`       | error   | With the Furnace token settings, custom properties an owned stylesheet references are design tokens (component files are judged by `furnace validate`)                                                                      |
| `token-scale`                  | error   | Properties a `tokenScales` entry governs, in created stylesheets, resolve to its scale tokens                                                                                                                               |
| `token-scale-vacuous`          | error   | A scale with `minFiles` governs at least that many created stylesheets                                                                                                                                                      |
| `stale-token-scale-exclude`    | warning | Every token-scale `exclude` names an owned path                                                                                                                                                                             |
| `file-too-large`               | by band | Created JavaScript files stay under the size bands of their class (`fileSizeThresholds`)                                                                                                                                    |
| `large-patch-lines`            | by band | A patch's or component's own lines stay under the size bands of its tier (`patchSizeThresholds`)                                                                                                                            |
| `large-patch-files`            | by band | A patch's or component's file count stays under the bands of its tier                                                                                                                                                       |
| `mozbuild-unsorted-list`       | error   | Strict-ordered `moz.build` lists in owned files are sorted, as configure requires                                                                                                                                           |
| `unregistered-system-module`   | error   | A created module that owned code imports by resource URL is installed by a `moz.build` list                                                                                                                                 |
| `dangling-registration`        | error   | Manifest entries the owned changes add name files that exist                                                                                                                                                                |
| `forward-import`               | error   | Patch mode: no import names a module only a later patch creates                                                                                                                                                             |
| `forward-registration`         | error   | Patch mode: no manifest entry names a file only a later patch creates                                                                                                                                                       |
| `staged-dependency-unused`     | warning | Every declared staged dependency matches a forward reference                                                                                                                                                                |
| `checkjs-type-error`           | error   | With `checkJs`, created modules (and with `checkJsTestFiles`, created test scripts) type-check                                                                                                                              |
| `upstream-allowlist`           | error   | Upstream files change only where `patchPolicy` allows it                                                                                                                                                                    |
| `add-only`                     | error   | Add-only upstream files only gain lines carrying the marker                                                                                                                                                                 |
| `scope`                        | error   | Groups a scope rule selects touch only the files it names                                                                                                                                                                   |
| `policy-document-missing`      | error   | With `verifyDocumentPaths`, the decision records and documents of reviewed exceptions exist                                                                                                                                 |
| `lint-ignore-removable`        | notice  | A ceiling the rule no longer reaches on its group, or a waiver whose `files` match no file of the group                                                                                                                     |

The size rules report the band a measurement falls in: notice, warning or error. A severity in `patchLint.rules` replaces the band. The default bands:

| Rule                | Class or tier | Notice | Warning | Error |
| ------------------- | ------------- | -----: | ------: | ----: |
| `file-too-large`    | general       |    500 |     750 |   900 |
| `file-too-large`    | test          |   1200 |    1400 |  1600 |
| `large-patch-lines` | general       |    800 |    1500 |  3000 |
| `large-patch-lines` | test          |   1500 |    3000 |  6000 |
| `large-patch-lines` | branding      |   8000 |   18000 | 30000 |
| `large-patch-files` | general, test |        |       5 |       |
| `large-patch-files` | branding      |        |      60 |       |

The two patch-size rules judge patches in patch mode and components (upstream changes) in source mode. A source-mode group of created files, and the files of a Furnace component, are not sized as a group: each file answers to `file-too-large`.

`fileSizeMetric` (`raw` or `code`) and `patchSizeMetric` (`diff` or `addedCode`) choose what is counted, and `patchSizeRegistrationFiles` lists registration files neither patch-size rule counts. A group is in the `test` tier when it changes only tests, and in `branding` when its `tier` says so or every file it changes lies under `browser/branding/` (or is `browser/moz.configure` or `browser/confvars.sh`); a group of tests stays `test` whatever its `tier` says. Under `addedCode`, a group that changes tests and other files is measured by share (`product`, `test`), each against its own bands.

The `policy` rules take `error` from `patchPolicy`, or `warning` under `patchPolicy.mutationMode: "warn"`. [configuration.md](configuration.md) lists every `patchLint` key.

### Waivers

A waiver suppresses one rule's findings on one group. It can be narrowed in two ways, which combine:

- A bare rule ID waives the rule on the whole group at any size.
- A ceiling `{ "rule", "max", "reason", "share"? }` waives a measured finding only while the measurement stays at or below `max`, so growth past the reviewed size surfaces again. A finding without a measurement is not waived. `share` (`product` or `test`) bounds that share of a `large-patch-lines` count. When a ceiling suppresses nothing at warning or error, `lint-ignore-removable` says so.
- `files` limits a waiver to the findings in some of the group's files: `{ "rule", "reason", "files" }` at any size, or with `max` under that ceiling. The globs match engine paths, and a glob without a slash matches a file name at any depth, so `"vendor-*.mjs"` names those files wherever the group holds them. A finding that names no file (a count over the whole group) is not covered, which is why `files` and `share` exclude each other. When a waiver for the file and a ceiling for the whole group both reach a finding, the one naming the file decides. A waiver whose `files` match no file of its group is reported by `lint-ignore-removable`.

A component that vendors a bundle beside its own code waives the rules for the bundle alone, and its own files stay judged:

```json
{
  "patchLint": {
    "waivers": [
      {
        "group": "moz-acme-terminal",
        "rule": "missing-license-header",
        "reason": "Vendored xterm.js, kept byte-identical",
        "files": ["moz-acme-terminal-xterm*"]
      }
    ]
  }
}
```

Where they live:

- **Patch mode**: in the patch's `lintIgnore` in `patches/patches.json`, edited with `patch set`:

  ```sh
  npx fireforge patch set ui-sidebar --lint-ignore file-too-large --reason "Generated table"
  npx fireforge patch set ui-sidebar --lint-ignore large-patch-lines --max 1800 --reason "Reviewed: one feature"
  npx fireforge patch set ui-sidebar --remove-lint-ignore file-too-large
  ```

  `patch set` writes bare rules and ceilings. An entry with `files` has the same keys in the manifest and is written there by hand, or kept in `patchLint.waivers`.

- **Either mode**: in `patchLint.waivers` in `fireforge.json`:

  ```json
  {
    "patchLint": {
      "waivers": [
        {
          "group": "ui-sidebar",
          "rule": "large-patch-lines",
          "max": 1800,
          "reason": "Reviewed: one feature"
        }
      ]
    }
  }
  ```

  `group` names the group. In patch mode that is the patch's name (`ui-sidebar`) or its file name (`012-ui-sidebar.patch`). In source mode it is the group's ID exactly as `fireforge status --groups` lists it: the component, the `exportQueue` group, `created-<directory>`, or the Furnace component. In source mode this is the only place for waivers; `migrate --to-source` moves each patch's `lintIgnore` here, and `export` writes them into the generated manifest.

A finding is judged against the group it is attributed to and every group that changes its path.

## Policy

`patchPolicy` says which upstream files owned changes may touch and how. The `lint` rules `upstream-allowlist`, `add-only`, `scope` and `policy-document-missing` enforce it in both modes. The ordering half (`ranges`, `filenamePattern`, `requireDescription`, `allowGaps`) governs the patch queue and is described in [patch-workflow.md](patch-workflow.md#queue-operations-patch).

```json
{
  "patchPolicy": {
    "ranges": [
      { "from": 1, "to": 99, "category": "branding" },
      { "from": 100, "to": 499, "category": "ui" }
    ],
    "upstreamAllowlist": [
      "browser/base/content/browser.js",
      { "path": "browser/base/jar.mn", "addOnly": true },
      "browser/themes/shared/**"
    ],
    "addOnlyMarker": "MYBROWSER",
    "scopeRules": [{ "group": "-branding-", "files": ["browser/branding/**"] }]
  }
}
```

- A path is upstream when its first owned change is not a creation. Without `upstreamAllowlist` any upstream file may change; with it, even empty, a group may change an upstream file only when a glob of it matches.
- Under an `addOnly` entry a group may only add lines, each carrying the marker (`marker`, or `addOnlyMarker`), and remove lines that name one of the entry's `retiredPaths`; blank lines need no marker.
- A group named by a `reservedRanges[].allowed` entry is an exception: it may change the upstream files the entry's `files` lists (any, when it lists none) outside the allowlist, and its list must not name a file it does not change. With `verifyDocumentPaths`, its `adr` and `documentation` paths must exist.
- `scopeRules[].group` is a regular expression over group IDs. Every file a selected group touches must match one of `files`. Patch-mode group IDs are patch file names (`012-ui-sidebar.patch`); source-mode group IDs are the names `fireforge status --groups` lists, used as they are (`ui-sidebar` for component `ui-sidebar`). A `reservedRanges[].allowed[].filename` names a group by the same ID.

## `typecheck`

```sh
npx fireforge typecheck
npx fireforge typecheck --project engine/browser/components/mybrowser/jsconfig.json
npx fireforge typecheck --explain browser/base/content/mybrowser/panel.mjs
```

`typecheck` runs two passes as one result, green only when both are:

1. Each `typecheck.projects` file (a `jsconfig.json` or `tsconfig.json`, project-relative) is checked whole, on every run, with its own compiler options (its `composite` and `incremental` settings included; `references` are not followed) plus the Firefox-globals shim: Firefox's privileged globals and Lit. A path under `engine/` names the file in the workspace's engine, so one configuration serves patch mode and source mode. `extraShim` adds a `.d.ts` to every project's shim, and `projectOverrides` gives one project another `.d.ts` in place of `extraShim`, or `null` for none. A missing shim fails its project, and the next project is still checked.
2. The owned files get lint's `checkJs` pass (when `patchLint.checkJs` is on), strict with `patchLint.checkJsStrict`; created test scripts get the test harness in their shim. A test script is a program of itself and the created helpers it loads: the `head*.js` files of its directory, the heads a test manifest of its directory installs from elsewhere (`support-files` or `head`, by a relative path or an `!/` address), and the files any of them names in an `/* import-globals-from <path> */` comment. Here a missing shim, configured `.d.ts` or file one names with `/// <reference path>` stops the run (`typescript-shim-missing`), naming the file and the chain of shims that referenced it.

A project whose effective `checkJs` is `false`, set in its own options or inherited through `extends`, is skipped with a warning and counts no files checked.

When the compiler itself fails on a program (a stack overflow on a type that is built from itself, say), the run reports one error on the file it was checking, naming the program, checks nothing more of that program and goes on with the others.

Both passes drop the diagnostics that only the missing Firefox build causes: unresolved imports of URLs with a scheme other than `node:` (`resource:`, `chrome:`, `moz-src:` and the like), a missing member or non-module status of a module that did not resolve, `require`/`process` names the shim does not declare (TS2580), and missing declaration files (TS7016). A module specifier that resolves to no file is judged by what it names:

| Specifier                   | Project pass                                                                                     | Owned pass                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| URL (`resource:` and so on) | not reported                                                                                     | not reported; types as `any` unless a created module or a `paths` mapping resolves it                |
| relative or absolute path   | error, with a hint to correct the path or create the file                                        | not reported: the pass holds owned files only, and the `relative-import` rule flags relative imports |
| package name                | warning, with a hint to install it, map it in `compilerOptions.paths`, or declare it in the shim | not reported: the pass sees neither `node_modules` nor the rest of the engine                        |

A `paths` mapping of `patchLint.checkJsCompilerOptions` resolves a specifier before a created module with the same file name is considered.

A call is not an import: `ChromeUtils.importESModule("resource:///modules/x/X.sys.mjs")` types as `any` in every program of the owned pass, so under `checkJsStrict` each callback parameter downstream reads as an implicit `any`. A cast gives it the module's type, and its specifier resolves as an import's does: `/** @type {typeof import("resource:///modules/x/X.sys.mjs")} */ (ChromeUtils.importESModule("resource:///modules/x/X.sys.mjs"))`.

`--project <path>` checks other projects instead of `typecheck.projects`; repeat it for several. `--explain <file>` checks nothing and prints how both passes see the file: which programs include it, with which options and shim, and for a test the helpers its program loads.

The typing files Furnace generates must be current; `typecheck` refuses until `fireforge furnace types` has written them. The owned pass caches its results by the digest of every file a program read, so an unchanged program is not checked again. The cache is disposable: one that cannot be read, written or pruned is a miss, with one warning, and the check goes on.

## `check`

```sh
npx fireforge check
npx fireforge check --only lint --only typecheck
npx fireforge check --skip furnace-validate
```

`check` runs the static checks as one judgement and ends with one verdict line ([machine-output.md](machine-output.md#check)):

| Step               | Runs                                                                              | Skipped when                            |
| ------------------ | --------------------------------------------------------------------------------- | --------------------------------------- |
| `status`           | `fireforge status`                                                                |                                         |
| `verify`           | `fireforge verify`                                                                |                                         |
| `lint`             | `fireforge lint`; in patch mode `lint --per-patch`, with `check.maxWarnings.lint` |                                         |
| `typecheck`        | `fireforge typecheck`, after `lint` (they share the owned pass's cache)           | `fireforge.json` has no `typecheck`     |
| `furnace-validate` | `fireforge furnace validate`                                                      | the project has no `furnace.json`       |
| `token-coverage`   | `fireforge token coverage`                                                        | the project has no token file           |
| `token-lint`       | `fireforge token lint`                                                            | the project has no token file           |
| `controls`         | the preflight of every declared negative control, without a workspace (below)     | `fireforge.json` has no `gate.controls` |

The `controls` step judges each `gate.controls` entry as the gate and `fireforge test --control` judge it before they wait for a workspace, so a control that cannot run is found by the commit that breaks it, not by the next gate: the diff reads; each path it patches names an engine file of the project (a file the source root holds, or one the pinned Firefox holds); its hunks fit that file as the checkout builds it and leave a JavaScript file parseable; its test exists; no label lists several functions of the test. It also refuses an `assertions` label that names nothing the test can report: neither a function the test file declares nor a message the test, `head.js` of its directory or a script they load with `loadSubScript` by a name written out can write as a string, a template literal or a `+` chain (a computed part matches anything), whole or up to the ` - <details>` a harness adds. What it cannot judge: a file a component deployment writes into the engine (only a workspace holds it as deployed), a label of a test that is a glob, a directory or a manifest, a label of a test that declares no function or whose loads cannot all be read or placed, a message only a module the test imports or the harness itself writes (such a label is reported; declare it under `allowed` or name the test function instead), and whether the mutation is caught, which only a run shows. On a host that cannot read the engine the checkout builds (no pristine source), it judges the diff's reading and paths only and says so in its detail.

A step's row (and, for a red one, its output) is written to stdout when the step ends, whether stdout is a terminal or a file, so the rows come in the order the steps finish and the closing summary line comes last; the `--json` document is written once, at the end. Steps run side by side unless one is ordered after another. The steps that need an engine (typecheck, component validation, extra steps declaring `engine`) share one workspace, leased when the first of them starts. A step with nothing to run is reported as skipped; `check.failOnSkipped` makes that a failure.

A failed or inconclusive step's whole output is written to `<step>.log` in a directory of the run, `check/runs/<id>/` in the project's state directory (`.fireforge/` in patch mode), the first time a step needs it, so a passing check leaves nothing. The row of the step ends with `whole output: <path>`, and the verdict line names the log of the first red step as `log=` (`logs=` names the directory when several have one). This matters for an extra step, whose report keeps its last 30 lines. A check keeps the runs of the last `keepRunsHours` hours and, beyond that, its newest `keepTestRuns`, the settings that keep test runs ([configuration.md](configuration.md#host-configuration)), counted over the runs of one project; a log that cannot be written is reported once and the step keeps its result.

`--only <step>` runs only the named steps and `--skip <step>` leaves steps out; both repeat. `check.skip` leaves built-in steps out for good.

Per-step policy lives in the `check` section:

- `status.failOn`: the status codes that fail the status step (every code when unset); `status.allow`: codes it accepts.
- `maxWarnings.lint` and `maxWarnings.furnace`: the warning ceilings of those steps.
- `minTokenCoverage`: the percentage below which `token-coverage` fails.
- `lintReport`: a project-relative path the lint step writes its JSON report to.

### Extra steps

`check.extraSteps` adds your own commands:

```json
{
  "check": {
    "extraSteps": [
      { "name": "eslint", "command": ["npx", "eslint", "src/"], "timeout": 300 },
      {
        "name": "policy-audit",
        "command": ["node", "scripts/policy-audit.mjs"],
        "after": ["lint"],
        "engine": true
      }
    ]
  }
}
```

- `command` is an argument vector, run from the project root without a shell. The step passes on exit 0.
- `timeout` (seconds, default 600) kills and fails a step that runs longer. A step that ends on its timeout while the host was overloaded (a load average above the CPU count, or a git call slower than `slowCallMs` of `host.json`) is `inconclusive` instead of failed, and its line says what the host was doing.
- `after` names steps that must finish first, whatever their outcome.
- `engine: true` runs the step holding the check's workspace.

An extra step's environment carries `FIREFORGE_PROJECT_ROOT`, `FIREFORGE_OWNED_PATHS` (a file listing the owned engine paths, one per line), `FIREFORGE_CHECK_LINT_REPORT` when `check.lintReport` is set (order the step `after: ["lint"]` to read it), and `FIREFORGE_ENGINE`, the engine directory, for a step with `engine: true`.

`check` exits 0 when every step that ran passed, 1 when a step failed, 14 when no step failed and one was inconclusive (`check-inconclusive`, with a hint naming `fireforge check --only <step>` for each), 14 as well when the workspace a step needs holds what a killed command left and the lease could not put it back (the refusal names the repair), 8 for an unknown step name, and 15 when the workspace did not come free ([exit-codes.md](exit-codes.md#check)).
