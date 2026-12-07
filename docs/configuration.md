<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Configuration

A project is configured by `fireforge.json` at its root, and its components by `furnace.json` beside it. Each is checked against a schema where a command reads it: `fireforge.json` by every command that loads the project (`config get` reads the document as written, `version` reads neither file), `furnace.json` by the commands that use the components. A wrong type or value names the key path, and an unknown key is refused with the nearest known key. Invalid configuration exits 2.

Read and change `fireforge.json` through the schema:

```sh
npx fireforge config get firefox.version
npx fireforge config get gate.lanes[0].files
npx fireforge config set build.jobs 12
npx fireforge config set patchLint.rules '{"jsdoc-class-method": "warning"}'
```

`config set` reads the value as JSON when the key accepts that (`4`, `true`, `["a"]`) and as text otherwise, validates the whole file with the change, and rewrites only the changed value, keeping the rest of the file's layout.

`config set` does not change `mode`, because the mode moves together with the `source` block and the files that hold the owned changes; it fails with the code `config-mode-switch` (exit 8) and names the route. `fireforge migrate --to-source` converts a patch-mode project to source mode; plain `fireforge migrate` upgrades the format ([migrating.md](migrating.md)). Going back is `fireforge export`, then a hand edit that sets `mode` to `patches` and removes `source` ([source-workflow.md](source-workflow.md#coming-from-patch-mode-going-back)).

Paths are project-relative unless the table says engine-relative (a path inside Firefox, such as `browser/base/content/browser.js`). Neither kind may be absolute or climb out with `..`. Globs use `*` within one path segment and `**` across segments.

## Identity and mode

| Key             | Type                                                    | Default                  | Meaning                                                                                         |
| --------------- | ------------------------------------------------------- | ------------------------ | ----------------------------------------------------------------------------------------------- |
| `name`          | string                                                  | required                 | Display name of the browser                                                                     |
| `vendor`        | string                                                  | required                 | Vendor or company name                                                                          |
| `appId`         | string                                                  | required                 | Application ID in reverse-domain form, such as `org.mybrowser.browser`                          |
| `binaryName`    | string                                                  | required                 | Executable name: a lowercase letter, then lowercase letters, digits and hyphens                 |
| `license`       | `EUPL-1.2` \| `MPL-2.0` \| `0BSD` \| `GPL-2.0-or-later` | `EUPL-1.2`               | SPDX identifier of the project license; the license header lint expects on created files        |
| `markerComment` | string                                                  | `binaryName` in capitals | Marker appended as a comment to lines FireForge writes into upstream files, such as `MYBROWSER` |
| `mode`          | `patches` \| `source`                                   | `patches`                | Where owned changes live: a patch queue, or tracked files under `source.root`                   |

The identity strings are substituted into the mozconfig templates (`${name}`, `${vendor}`, `${appId}`, `${binaryName}`), so they refuse control characters. `fireforge setup` proposes the same default license and writes `license` explicitly.

## `source`

Present exactly when `mode` is `source` ([source-workflow.md](source-workflow.md)).

| Key                     | Type   | Default  | Meaning                                                                |
| ----------------------- | ------ | -------- | ---------------------------------------------------------------------- |
| `source.root`           | string | required | Directory whose files supply the engine files of the same path (`src`) |
| `source.metadataRoot`   | string | required | Directory holding the override records (`.fireforge-sources`)          |
| `source.pristineCommit` | string | required | Commit the pinned Firefox archive imports as                           |

`root` and `metadataRoot` are canonical relative directories, neither inside the other, and outside `engine`, `.git`, `.fireforge`, `node_modules`, `patches`, `secrets`, `components` and `configs`.

## `firefox`

The pin: which Firefox release the project builds on.

| Key                               | Type                                                                 | Default  | Meaning                                                                                                                       |
| --------------------------------- | -------------------------------------------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `firefox.version`                 | string                                                               | required | Firefox release, such as `140.9.0esr` or `147.0b1`                                                                            |
| `firefox.product`                 | `firefox` \| `firefox-esr` \| `firefox-beta` \| `firefox-devedition` | required | Product the version belongs to; an `esr` version pairs with `firefox-esr`, a beta with `firefox-beta` or `firefox-devedition` |
| `firefox.sha256`                  | string                                                               |          | Pinned SHA-256 of the source archive; wins over the `SHA256SUMS` Mozilla publishes                                            |
| `firefox.allowUnverifiedDownload` | boolean                                                              | `false`  | Accept a download whose published digest cannot be fetched, trusting TLS alone; ignored with `sha256`                         |
| `firefox.candidate`               | string                                                               |          | Release-candidate build directory, such as `build2`, for pre-release verification                                             |

Change the pin with `fireforge rebase --to <version>`, which also moves the project's changes.

## `build`

| Key                              | Type        | Default  | Meaning                                                                                              |
| -------------------------------- | ----------- | -------- | ---------------------------------------------------------------------------------------------------- |
| `build.jobs`                     | integer ≥ 1 | mach's   | Parallel jobs for `mach build`; `build -j` overrides it                                              |
| `build.release.overlay`          | path        | required | Captured mozconfig fragment appended last for a release build                                        |
| `build.release.secrets`          | object      |          | Secret files the overlay reads; a release without the block reads none                               |
| `build.release.secrets.variable` | string      | required | Environment variable the release build receives the secrets directory in                             |
| `build.release.secrets.files`    | array       | required | File names that must be in that directory; a release missing one is refused                          |
| `build.release.outputs`          | array       |          | Paths in the release object directory to collect, such as `dist/*.dmg`; `*` only in the last segment |

`fireforge package --release` builds with `build.release` in an object directory of its own, emptied first, and leaves the development build alone. The secrets directory is set per host as `releaseSecrets` in `~/.fireforge/host.json`; the release build gets it in the environment variable `secrets.variable` names, and a release whose secrets are declared is refused while that directory is unset or lacks one of `secrets.files`.

A release collects `build.release.outputs` and a `release.json` (the pin including its candidate, the overlay's digest, the build date, the secret file names, the collected paths, the links that were replaced) into `.fireforge/release-output` or the directory `--out` names. Every declared output must exist before anything in that directory is touched, the outputs and `release.json` are put in place together (when that fails, the previous ones are put back, and when that fails too, a warning names the directory that holds them), and a directory that overlaps the release object directory is refused.

The collected outputs do not depend on the host they were built on. A symbolic link among them whose target is not collected with it (an absolute link, or one that leaves the collected paths, such as a library the build links from the toolchain directory under `~/.mozbuild`) is replaced by a copy of the file or directory it points at, with the modes kept. A relative link stays a link when it leads, from where it lies among the collected outputs, to the collected copy of what it pointed at, as inside an application bundle; inside a directory that replaced a link, a link that reaches the directory's own files by way of its original name is replaced by a copy as well. The command prints each replaced link, `--json` lists them as `materialized` (`{ path, target }`), and so does `release.json`. A link whose target does not exist fails the release with `release-output-dangling-link` before the output directory is touched.

## `buildAudit`

After a build, FireForge warns about front-end files that changed since the previous build and that nothing packages: such a file builds without complaint and is simply absent from the browser.

A file counts as packaged when an install manifest of the finished build installs it, or when a `jar.mn` or `moz.build` in its directory or above it names it. A `jar.mn` names a file by a path, by a glob, or through its locale tree: a source written with `%`, such as `browser (%browser/**/*.ftl)` under `[localization]`, names the en-US files beside the manifest (`browser/locales/en-US/browser/**/*.ftl` for `browser/locales/jar.mn`).

| Key                              | Type   | Default  | Meaning                                                        |
| -------------------------------- | ------ | -------- | -------------------------------------------------------------- |
| `buildAudit.unpackaged[].path`   | path   | required | Engine-relative path, exact or with `*` inside one segment     |
| `buildAudit.unpackaged[].reason` | string | required | Why the file is never packaged, for review; no report shows it |

## `test`

| Key                           | Type              | Default  | Meaning                                                                                                                                                                                                                                           |
| ----------------------------- | ----------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test.mochitestPorts`         | `fixed` \| `auto` | `auto`   | `auto` lets a run use other mochitest server ports while the usual ones are taken, where the harness can move; `fixed` keeps the usual ports, and such a run runs beside no other browser run on the host ([testing.md](testing.md#ports))        |
| `test.browsers`               | integer ≥ 1       | `1`      | How many headless browsers `fireforge test` spreads its files over at once in one workspace, each with a chunk of them; `--browsers` overrides it, and a headed or coverage run is always one ([testing.md](testing.md#several-browsers-at-once)) |
| `test.affected[].paths`       | array             | required | Globs of project paths (a pattern without a slash matches a file name at any depth): a change to one makes the tests of the entry affected                                                                                                        |
| `test.affected[].tests`       | array             | required | Engine-relative test files, directories, manifests or globs that `fireforge test --affected` runs when a path of the entry changed ([testing.md](testing.md#tests-a-change-affects)); for product code no declared control reaches                |
| `test.harnessFailurePatterns` | array             |          | Regular expressions of output lines meaning the browser failed before any test ran; such a run reads `crash`, not `no-tests`                                                                                                                      |

## `patchLint`

The quality rules over owned changes ([quality.md](quality.md)).

| Key                                    | Type                          | Default   | Meaning                                                                                    |
| -------------------------------------- | ----------------------------- | --------- | ------------------------------------------------------------------------------------------ |
| `patchLint.rules`                      | map of rule ID to severity    |           | `off`, `notice`, `warning` or `error` per rule, replacing its default                      |
| `patchLint.waivers`                    | array                         |           | Waivers per group of owned changes, beside those a patch manifest carries                  |
| `patchLint.waivers[].group`            | string                        | required  | The group: a patch or component name such as `ui-sidebar`, or the full group ID            |
| `patchLint.waivers[].rule`             | rule ID                       | required  | The rule waived                                                                            |
| `patchLint.waivers[].max`              | integer ≥ 0                   |           | Largest measurement still waived; without it the rule is waived at any size                |
| `patchLint.waivers[].reason`           | string                        | required  | Why the waiver exists; lint output shows it for a waiver with `max` or `files`             |
| `patchLint.waivers[].share`            | `product` \| `test`           |           | Share of the group a `large-patch-lines` ceiling bounds; needs `max`                       |
| `patchLint.waivers[].files`            | array                         |           | Globs of engine paths: the waiver covers only findings in matching files; not with `share` |
| `patchLint.checkJs`                    | boolean                       | `false`   | Type-check created modules (`checkjs-type-error`)                                          |
| `patchLint.checkJsStrict`              | boolean                       | `false`   | Run checkJs with `strict` and `noImplicitAny`; needs `checkJs`                             |
| `patchLint.checkJsCompilerOptions`     | object                        |           | Overrides after the strict preset; needs `checkJsStrict` (see below)                       |
| `patchLint.checkJsExtraShim`           | path                          |           | `.d.ts` added to the Firefox globals shim for checkJs                                      |
| `patchLint.checkJsTestFiles`           | boolean                       | `false`   | Also check created test scripts, each as its own program; needs `checkJs`                  |
| `patchLint.checkJsTestShim`            | path                          |           | `.d.ts` of typed harness declarations; needs `checkJsTestFiles`                            |
| `patchLint.litTypes`                   | boolean                       | `false`   | Type Lit in the checkJs shim with closed member lists; needs `checkJs`                     |
| `patchLint.undefinedIdentifiers`       | `off` \| `warning` \| `error` | `warning` | How checkJs reports undefined identifiers                                                  |
| `patchLint.rawColorAllowlist`          | array                         |           | Paths (exact or basename) exempt from `raw-color-value`                                    |
| `patchLint.fileSizeThresholds`         | object                        |           | `file-too-large` bands per file class (`general`, `test`), merged over the defaults        |
| `patchLint.fileSizeMetric`             | `raw` \| `code`               | `raw`     | What `file-too-large` counts: every line, or lines carrying code                           |
| `patchLint.patchSizeThresholds`        | object                        |           | Size bands per tier (`general`, `test`, `branding`), each with `lines` and `files`         |
| `patchLint.patchSizeMetric`            | `diff` \| `addedCode`         | `diff`    | What `large-patch-lines` counts: every diff line, or added lines carrying code             |
| `patchLint.patchSizeRegistrationFiles` | array                         |           | Globs of registration files neither patch-size rule counts                                 |
| `patchLint.tokenScales`                | array                         |           | CSS property families whose values in created stylesheets must be scale tokens (see below) |

**Size bands.** Each band object takes `notice`, `warning` and `error` (integers ≥ 1); what you leave out keeps the default, and the result must stay ordered `notice ≤ warning ≤ error`. The defaults are in [quality.md](quality.md#rules).

```json
{
  "patchLint": {
    "fileSizeThresholds": { "general": { "warning": 800, "error": 1000 } },
    "patchSizeThresholds": {
      "general": { "lines": { "warning": 2000 }, "files": { "warning": 8 } }
    }
  }
}
```

**`checkJsCompilerOptions`** takes the booleans `strictNullChecks`, `strictFunctionTypes`, `strictBindCallApply`, `noImplicitThis`, `useUnknownInCatchVariables`, `strictPropertyInitialization`, `noUnusedLocals`, `noUnusedParameters`, and `paths`, a module-resolution mapping with engine-relative targets (each pattern may hold one `*`).

**`tokenScales[]`** entries:

| Key             | Type                      | Meaning                                                                                                       |
| --------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `properties`    | array, required           | CSS properties governed: exact names or `*`-suffixed prefixes such as `padding*`                              |
| `prefix`        | string or array, required | Custom-property prefix of the scale tokens, such as `--mybrowser-space-`                                      |
| `allowLiterals` | array                     | Literal values accepted without a token; `*` is a wildcard                                                    |
| `allow`         | array                     | Further custom properties accepted: exact names or `*`-suffixed prefixes                                      |
| `allowInCalc`   | array                     | Literal values accepted only inside `calc()`, `min()`, `max()` or `clamp()`                                   |
| `offsetCap`     | number ≥ 0                | Largest total px a declaration may subtract from scale tokens in a math function                              |
| `exclude`       | array                     | Engine-relative globs of files the scale skips                                                                |
| `minFiles`      | integer ≥ 1               | Fewest created stylesheets that must declare a governed property                                              |
| `allowValues`   | array                     | Reviewed declarations accepted as written: `{ "property", "value", "reason" }`; the reason is for review only |

## `patchPolicy`

Which upstream files owned changes may touch, and how the patch queue is ordered ([quality.md](quality.md#policy), [patch-workflow.md](patch-workflow.md#queue-operations-patch)).

| Key                                                    | Type              | Default  | Meaning                                                                                                                                                                                                        |
| ------------------------------------------------------ | ----------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `patchPolicy.ranges`                                   | array             | required | Order bands owned by categories: `{ "from", "to", "category" }`, inclusive, not overlapping                                                                                                                    |
| `patchPolicy.reservedRanges`                           | array             |          | Order bands for listed exceptional patches: `{ "from", "to", "allowed" }`                                                                                                                                      |
| `patchPolicy.reservedRanges[].allowed[].filename`      | string            | required | Group ID of the exception: the patch file name allowed in the range, or in source mode the component                                                                                                           |
| `patchPolicy.reservedRanges[].allowed[].files`         | array             |          | Exact upstream files the exception may change outside the allowlist; any when absent                                                                                                                           |
| `patchPolicy.reservedRanges[].allowed[].adr`           | path              |          | Decision record documenting the exception                                                                                                                                                                      |
| `patchPolicy.reservedRanges[].allowed[].documentation` | path              |          | Documentation of the exception                                                                                                                                                                                 |
| `patchPolicy.filenamePattern`                          | string            |          | Regular expression with named captures `order`, `category` and `slug` every patch file name must match                                                                                                         |
| `patchPolicy.requireDescription`                       | boolean           | `false`  | An empty patch description is a violation                                                                                                                                                                      |
| `patchPolicy.allowGaps`                                | boolean           | `true`   | Allow unoccupied orders within a category range                                                                                                                                                                |
| `patchPolicy.mutationMode`                             | `error` \| `warn` | `error`  | How queue operations treat a policy problem they would add: `error` refuses it; `warn` reports it and lowers the policy lint rules to warnings                                                                 |
| `patchPolicy.upstreamAllowlist`                        | array             |          | Globs, or entries `{ "path", "addOnly", "marker", "retiredPaths" }`, naming the upstream files owned changes may modify; `addOnly` needs a marker (its own or `addOnlyMarker`), `retiredPaths` needs `addOnly` |
| `patchPolicy.addOnlyMarker`                            | string            |          | Marker for `addOnly` entries that set none                                                                                                                                                                     |
| `patchPolicy.scopeRules`                               | array             |          | `{ "group", "files" }`: groups whose ID matches the `group` regular expression touch only files matching `files`                                                                                               |
| `patchPolicy.verifyDocumentPaths`                      | boolean           | `false`  | Require the `adr` and `documentation` paths of reserved exceptions to exist                                                                                                                                    |

## `typecheck`

| Key                              | Type                          | Default   | Meaning                                                                                                     |
| -------------------------------- | ----------------------------- | --------- | ----------------------------------------------------------------------------------------------------------- |
| `typecheck.projects`             | array                         | required  | `jsconfig.json` or `tsconfig.json` files checked whole; a path under `engine/` names the workspace's engine |
| `typecheck.extraShim`            | path                          |           | `.d.ts` added to the Firefox globals shim of every project                                                  |
| `typecheck.projectOverrides`     | map                           |           | Per project (keyed as in `projects`): another `.d.ts` instead of `extraShim`, or `null` for none            |
| `typecheck.undefinedIdentifiers` | `off` \| `warning` \| `error` | `warning` | How undefined identifiers are reported                                                                      |
| `typecheck.litTypes`             | boolean                       | `false`   | Type Lit in the shim with closed member lists                                                               |

## `check`

The composed static check ([quality.md](quality.md#check)).

| Key                          | Type             | Default  | Meaning                                                                               |
| ---------------------------- | ---------------- | -------- | ------------------------------------------------------------------------------------- |
| `check.skip`                 | array            |          | Built-in steps this project never runs                                                |
| `check.status.failOn`        | array            | all      | Status codes that fail the status step                                                |
| `check.status.allow`         | array            |          | Status codes the status step accepts                                                  |
| `check.maxWarnings.lint`     | integer ≥ 0      |          | Warnings the lint step tolerates                                                      |
| `check.maxWarnings.furnace`  | integer ≥ 0      |          | Warnings the furnace-validate step tolerates                                          |
| `check.extraSteps[].name`    | string           | required | Step name: lowercase letters, digits and dashes, not a built-in step's name           |
| `check.extraSteps[].command` | array            | required | Argument vector run from the project root; the step passes on exit 0                  |
| `check.extraSteps[].timeout` | integer ≥ 1      | `600`    | Seconds before the step is killed and fails                                           |
| `check.extraSteps[].engine`  | boolean          | `false`  | The step reads the engine: it runs holding the workspace, with `FIREFORGE_ENGINE` set |
| `check.extraSteps[].after`   | array            |          | Steps that must finish first, whatever their outcome                                  |
| `check.minTokenCoverage`     | integer 0 to 100 |          | Percentage below which the token-coverage step fails                                  |
| `check.failOnSkipped`        | boolean          | `false`  | Fail when a built-in step is skipped for having nothing to run                        |
| `check.lintReport`           | path             |          | File the lint step writes its JSON report to (`FIREFORGE_CHECK_LINT_REPORT`)          |

## `gate`

What `fireforge gate` runs besides `check`. [gate.md](gate.md) explains each entry with an example.

| Key                                     | Type                                      | Default      | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------------- | ----------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `gate.build`                            | `ui` \| `full`                            | `ui`         | The build the gate runs; a workspace that needs a full build gets one either way                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `gate.documents`                        | array                                     |              | Globs of paths that change nothing the gate tests; a pattern without a slash matches a file name at any depth                                                                                                                                                                                                                                                                                                                                                                                    |
| `gate.lanes[].id`                       | string                                    | required     | Lane ID: lowercase letters, digits, `.`, `_`, `-`                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `gate.lanes[].files`                    | array                                     | required     | Engine-relative globs or literal paths of the tests                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `gate.lanes[].exclude`                  | array                                     |              | Tests left out of `files`                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `gate.lanes[].dispatch`                 | `shards` \| `one-browser` \| `standalone` | `shards`     | A browser per file, one browser for all, or a browser per file in the harness's standalone mode                                                                                                                                                                                                                                                                                                                                                                                                  |
| `gate.lanes[].headed`                   | boolean                                   | `false`      | Runs with a visible window, holding the display                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `gate.lanes[].quiet`                    | boolean                                   | `false`      | Runs while no compile runs on the host: it waits for compiles, and compiles wait for it                                                                                                                                                                                                                                                                                                                                                                                                          |
| `gate.lanes[].env`                      | map                                       |              | Harness environment; a value starting `{artifacts}` names a path in the lane's output directory, or in the chunk's when the lane is spread over browsers, and one starting `{lane}` a path in the lane's either way                                                                                                                                                                                                                                                                              |
| `gate.lanes[].uploadDir`                | boolean                                   | `false`      | Gives the harness a `MOZ_UPLOAD_DIR` in the lane's output directory                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `gate.lanes[].browsers`                 | integer ≥ 1                               |              | The most browsers the lane spreads its files over at once, up to `gate.browsers`; `1` keeps it in one. Default: `gate.browsers`, and `1` for a lane with `validate` or `scenes`. Refused above 1 on a `headed` or `quiet` lane ([gate.md](gate.md#several-browsers-in-a-workspace))                                                                                                                                                                                                              |
| `gate.lanes[].machArgs`                 | array                                     |              | `--setpref=<name>=<value>` arguments whose value names no path                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `gate.lanes[].neutral.env`              | array                                     |              | Names of the lane's `env` variables that do not change what a test does: they leave the lane a baseline of a control ([gate.md](gate.md#the-baseline-of-a-control)); each must be set in `env`                                                                                                                                                                                                                                                                                                   |
| `gate.lanes[].neutral.uploadDir`        | boolean                                   | `false`      | The lane's upload directory does not change what a test does, likewise; requires `uploadDir`                                                                                                                                                                                                                                                                                                                                                                                                     |
| `gate.lanes[].validate.command`         | array                                     | required     | Argument vector run after a clean harness exit, and after tests that ran to their end red: `node <script>` or a committed script; `{artifacts}` expands                                                                                                                                                                                                                                                                                                                                          |
| `gate.lanes[].scenes.dir`               | string                                    | required     | Where the lane writes its PNG scenes: `{artifacts}` or `{lane}`, or a path under one; `{lane}` for a lane that sets `browsers` above 1 ([gate.md](gate.md#scenes))                                                                                                                                                                                                                                                                                                                               |
| `gate.lanes[].scenes.tolerance.channel` | integer 0 to 255                          | `24`         | A pixel differs when its red, green, blue or alpha differs by more than this                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `gate.lanes[].scenes.tolerance.ratio`   | number 0 to 1                             | `0.0005`     | A scene has changed when more than this share of its pixels differ, or when its differing pixels are dense in one region ([gate.md](gate.md#the-comparison))                                                                                                                                                                                                                                                                                                                                     |
| `gate.lanes[].scenes.masks[].scene`     | string                                    | required     | Glob over scene names the mask applies to                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `gate.lanes[].scenes.masks[].rect`      | array                                     | required     | `[x, y, width, height]` in pixels: what lies inside never counts                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `gate.lanes[].scenes.volatile`          | array                                     |              | Globs of scenes that vary from run to run: compared and listed apart, never counted as changed                                                                                                                                                                                                                                                                                                                                                                                                   |
| `gate.lanes[].scenes.renames`           | object of strings                         |              | Scenes that took another name, old name to new: a renamed scene whose picture changed is one changed row, shown before and after ([gate.md](gate.md#renamed-scenes))                                                                                                                                                                                                                                                                                                                             |
| `gate.lanes[].scenes.variants`          | array                                     |              | Name suffixes of the looks of a scene: on the page, a scene named `<scene>-<variant>` shares the row of `<scene>`, in this order                                                                                                                                                                                                                                                                                                                                                                 |
| `gate.lanes[].scenes.acceptance`        | string                                    |              | The `gate.acceptance` entry the comparison decides: owed exactly when a scene differs; it must be declared                                                                                                                                                                                                                                                                                                                                                                                       |
| `gate.lanes[].paths`                    | array                                     |              | Globs of repository paths that can affect the lane: it runs only when a path changed since the verified commit matches one ([gate.md](gate.md#lanes-owed))                                                                                                                                                                                                                                                                                                                                       |
| `gate.lanes[].deep`                     | boolean                                   | `false`      | Left out of a landing gate: only a deep run runs it ([gate.md](gate.md#the-deep-run))                                                                                                                                                                                                                                                                                                                                                                                                            |
| `gate.stress[]`                         | lane keys but `scenes`, plus `repeat`     |              | A lane run `repeat` (integer ≥ 1, required) times; every repetition must pass                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `gate.gtest[].id`                       | string                                    | required     | Native test entry ID                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `gate.gtest[].filters`                  | array                                     | required     | googletest filters of the engine's native tests, joined into one run; a filter that excludes tests with `-` stands alone                                                                                                                                                                                                                                                                                                                                                                         |
| `gate.gtest[].repeat`                   | integer ≥ 1                               | `1`          | How many times the tests run; every repetition must pass                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `gate.gtest[].env`                      | map                                       |              | Environment of the test process, under the rules of a lane's `env`                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `gate.gtest[].deep`                     | boolean                                   | `false`      | Left out of a landing gate: only a deep run runs it                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `gate.controls[].id`                    | string                                    | required     | Control ID                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `gate.controls[].diff`                  | path                                      | required     | Committed diff holding the mutation                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `gate.controls[].test`                  | engine path                               | required     | Test that must catch it                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `gate.controls[].assertions`            | array                                     | required     | Labels of the reds it must produce, every one, and no other but those in `allowed`: assertion messages or test function names, one per entry                                                                                                                                                                                                                                                                                                                                                     |
| `gate.controls[].allowed`               | array                                     |              | Labels of reds it may also produce and need not: a red they name is not held against it                                                                                                                                                                                                                                                                                                                                                                                                          |
| `gate.controls[].headed`                | boolean                                   | `false`      | Runs its test with a visible window, holding the display                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `gate.controls[].lane`                  | string                                    |              | The ID of a declared lane whose way of running a test the control takes: its `dispatch`, `env` (`{artifacts}` is the control's output directory), `machArgs`, `uploadDir` and window                                                                                                                                                                                                                                                                                                             |
| `gate.controls[].deep`                  | boolean                                   | `false`      | Left out of a landing gate: only a deep run runs it                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `gate.runs[].id`                        | string                                    | required     | Run ID                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `gate.runs[].smokeExit`                 | integer ≥ 1                               | required     | Seconds the console is watched before the browser is ended                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `gate.runs[].headless`                  | boolean                                   | `false`      | Starts without a window                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `gate.runs[].args`                      | array                                     |              | Arguments for the browser                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `gate.runs[].consoleAllowFile`          | path                                      |              | Committed file of console line patterns the smoke start accepts                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `gate.runs[].validate.command`          | array                                     | required     | As on a lane                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `gate.acceptance[].id`                  | string                                    | required     | Acceptance ID                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `gate.acceptance[].reason`              | string                                    | required     | What the person decides                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `gate.acceptance[].evidence`            | array                                     |              | `lane:<id>`, `stress:<id>`, `gtest:<id>`, `control:<id>` or `run:<id>` entries whose outputs the person looks at; each must be declared                                                                                                                                                                                                                                                                                                                                                          |
| `gate.acceptance[].paths`               | array                                     |              | Globs of repository paths: the acceptance is owed only when a path changed since the verified commit matches one; a scene comparison that names the acceptance decides instead                                                                                                                                                                                                                                                                                                                   |
| `gate.controlBaseline`                  | `invocation` \| `file` \| `run`           | `invocation` | Which pass of a lane of the same gate stands as the unmutated run of a control: an invocation of exactly its test files, also its test files passed among others in one invocation (in lane order), or none ([gate.md](gate.md#the-baseline-of-a-control))                                                                                                                                                                                                                                       |
| `gate.controlOverlay`                   | `off` \| `on`                             | `off`        | How the mutation of a control reaches the browser: `off` applies it to the engine, builds and puts back; `on` lays it over a copy-on-write clone of the built application where everything the build installs of the mutated files is a link, takes `caught` from that run and runs everything else in the engine, with up to `gate.browsers` such controls at once in a workspace. Also the default of `fireforge test --control` ([gate.md](gate.md#controls-over-a-clone-of-the-application)) |
| `gate.controlWorkers`                   | integer ≥ 1                               | `2`          | The most workspaces the controls of one gate run in at once: its own, and built ones of the pool that are free ([gate.md](gate.md#controls-in-several-workspaces))                                                                                                                                                                                                                                                                                                                               |
| `gate.laneWorkers`                      | integer ≥ 1                               | `1`          | The most workspaces the lanes, stress runs and native test entries of one gate run in at once: its own, and built ones of the pool that are free; one in source mode with `gate.build` at `full` ([gate.md](gate.md#lanes-in-several-workspaces))                                                                                                                                                                                                                                                |
| `gate.browsers`                         | integer ≥ 1                               | `1`          | The most browsers one workspace of a gate has at work at once: lanes and stress runs are spread over that many and run beside each other up to it; a headed or quiet entry and a native test entry run alone in their workspace ([gate.md](gate.md#several-browsers-in-a-workspace))                                                                                                                                                                                                             |
| `gate.budgetMinutes`                    | number > 0                                |              | Minutes a full gate may take: one that takes longer says so in one line, with its three longest entries; the verdict is unchanged ([gate.md](gate.md#budgetminutes))                                                                                                                                                                                                                                                                                                                             |
| `gate.deep.paths`                       | array                                     |              | Globs of repository paths: a deep run is owed once one changed since the last deep pass, as it is once a path a deep lane or stress run is about changed ([gate.md](gate.md#the-deep-run))                                                                                                                                                                                                                                                                                                       |
| `gate.deep.commits`                     | integer ≥ 0                               |              | A deep run is owed once HEAD is more than this many commits ahead of the last deep pass                                                                                                                                                                                                                                                                                                                                                                                                          |
| `gate.deep.days`                        | number ≥ 0                                |              | A deep run is owed once the last deep pass is older than this many days                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `gate.deep.grace`                       | number ≥ 0                                |              | Days a deep run may stay owed: after them a landing gate runs the deep entries itself                                                                                                                                                                                                                                                                                                                                                                                                            |

IDs are unique within each list. Without `gate.deep` no deep run is ever owed, and a landing gate never runs a deep entry.

## `exportQueue`

How a source-mode `export` groups created files into patches ([source-workflow.md](source-workflow.md#writing-a-patch-queue-export)).

| Key                          | Type        | Default   | Meaning                                                                |
| ---------------------------- | ----------- | --------- | ---------------------------------------------------------------------- |
| `exportQueue.groups[].name`  | string      | required  | The group's ID and patch name: lowercase words joined by hyphens       |
| `exportQueue.groups[].paths` | array       | required  | Engine-relative globs; a created file joins the first group it matches |
| `exportQueue.groups[].tier`  | `branding`  |           | Size tier written into the generated queue for the group's patch       |
| `exportQueue.componentTiers` | map         |           | Size tier (`branding`) per component of upstream changes               |
| `exportQueue.maxGroupBytes`  | integer ≥ 1 | `1048576` | Byte budget of a directory group for created files no group matches    |

## `wire`

| Key                 | Type        | Default                              | Meaning                                                              |
| ------------------- | ----------- | ------------------------------------ | -------------------------------------------------------------------- |
| `wire.subscriptDir` | engine path | `browser/base/content`               | Directory of wired chrome subscripts                                 |
| `wire.domTarget`    | engine path | `browser/base/content/browser.xhtml` | Top-level chrome document that wired DOM fragments are included into |

## `workspace`

What a workspace's engine needs before a command works in it ([workspaces.md](workspaces.md#workspace-setup)), and who replaces the workspaces left on a Firefox the project no longer builds on ([workspaces.md](workspaces.md#renewing-after-a-firefox-move)).

| Key                         | Type               | Default  | Meaning                                                                                                                                                                                                    |
| --------------------------- | ------------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspace.setup[].name`    | string             | required | Step name: lowercase letters, digits and dashes; unique in the list                                                                                                                                        |
| `workspace.setup[].command` | array              | required | Argument vector run in the engine directory, once per workspace; the step is done on exit 0                                                                                                                |
| `workspace.setup[].inputs`  | array              |          | Engine-relative files, read as materialized; the step runs again when one's content changes                                                                                                                |
| `workspace.setup[].timeout` | integer ≥ 1        | `1800`   | Seconds before the step is killed and fails the command with `workspace-setup-failed`                                                                                                                      |
| `workspace.renew`           | `auto` \| `manual` | `auto`   | `auto`: a command that needs a build and finds no built workspace on the project's Firefox first removes the old workspaces no checkout builds on; `manual`: only `fireforge workspace renew` removes them |

## `worktree`

When the repository's landed worktrees and merged branches are removed ([workspaces.md](workspaces.md#clearing-landed-worktrees)).

| Key              | Type                     | Default  | Meaning                                                                                                                                                                     |
| ---------------- | ------------------------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `worktree.clear` | `manual` \| `after-gate` | `manual` | `manual`: only `fireforge worktree clear` removes them; `after-gate`: a full `fireforge gate` that ends verified also clears as its last step, without changing its verdict |

## `externalToolchains`

Tools the project needs beyond what Firefox's own build needs, in named groups. `fireforge doctor` looks for each tool and reports one row per tool, naming the toolchain and the tool.

| Key                                     | Type    | Default  | Meaning                                                                               |
| --------------------------------------- | ------- | -------- | ------------------------------------------------------------------------------------- |
| `externalToolchains[].name`             | string  | required | Toolchain name, such as `seasonal-branding`                                           |
| `externalToolchains[].tools`            | array   | required | The tools it needs, at least one                                                      |
| `externalToolchains[].tools[].name`     | string  | required | Tool name, and what is looked up when no `path` is set                                |
| `externalToolchains[].tools[].path`     | string  |          | Executable path, absolute or project-relative; the tool is found when the path exists |
| `externalToolchains[].tools[].xcrun`    | boolean |          | Find the tool with `xcrun -find <name>` instead of on `PATH`                          |
| `externalToolchains[].tools[].required` | boolean | `true`   | A missing tool fails `doctor`; with `false` it is a warning                           |

A tool is looked for in one place: at `path` when set, else through `xcrun` when `xcrun` is true, else on `PATH`.

```json
{
  "externalToolchains": [
    {
      "name": "seasonal-branding",
      "tools": [
        { "name": "actool", "xcrun": true },
        { "name": "pngquant", "required": false }
      ]
    }
  ]
}
```

## `furnace.json`

The component configuration ([furnace.md](furnace.md)). It is created with `version` and `componentPrefix` the first time a Furnace command writes it; edits rewrite only the changed values.

| Key                    | Type          | Default                                         | Meaning                                                                                                         |
| ---------------------- | ------------- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `version`              | `1`           | `1`                                             | Format version                                                                                                  |
| `componentPrefix`      | string        | required                                        | Prefix every custom component name starts with (`moz-` when Furnace creates the file)                           |
| `stock`                | array         | `[]`                                            | Stock components the project composes                                                                           |
| `overrides`            | map           | `{}`                                            | Overrides of stock components, by tag (see below)                                                               |
| `custom`               | map           | `{}`                                            | Custom components, by tag (see below)                                                                           |
| `ftlBasePath`          | path          | `toolkit/locales/en-US/toolkit/global`          | Engine directory localized components deploy their `.ftl` into                                                  |
| `typecheckJsconfig`    | path or array |                                                 | `jsconfig.json` files whose chrome-module `paths` Furnace maintains                                             |
| `typecheckTagMap`      | path          |                                                 | `.d.ts` file Furnace writes with the `HTMLElementTagNameMap` entries                                            |
| `validationExceptions` | array         |                                                 | Reviewed validation warnings: `{ "component", "check", "reason", "tag"?, "file"? }` (a tag or a file, not both) |
| `minComponents`        | integer ≥ 1   |                                                 | Fewest components a full validation judges                                                                      |
| `optInChecks`          | array         |                                                 | Checks that run only when listed: `icon-button-label`                                                           |
| `tokenFile`            | path          | `browser/themes/shared/<binaryName>-tokens.css` | Engine path of the design-token file                                                                            |
| `tokenPrefix`          | string        | `--<binaryName>-`                               | Custom-property prefix of the project tokens                                                                    |
| `tokenAllowlist`       | array         |                                                 | Custom properties from elsewhere that stylesheets may reference                                                 |
| `platformPrefixes`     | array         | `["--moz-"]`                                    | Prefixes of platform-owned custom properties                                                                    |
| `runtimeVariables`     | array         |                                                 | Runtime state channels set from script, accepted as references                                                  |
| `tokenHostDocuments`   | array         |                                                 | Accepted and has no effect                                                                                      |
| `tokenSiblingSheets`   | map           |                                                 | Sheet glob to the sheets that load beside it                                                                    |

A `custom.<tag>` entry:

| Key               | Type                   | Meaning                                                                                  |
| ----------------- | ---------------------- | ---------------------------------------------------------------------------------------- |
| `description`     | string, required       | What the component is                                                                    |
| `targetPath`      | path, required         | Engine directory the component deploys into                                              |
| `register`        | boolean, required      | List the element in `customElements.js`                                                  |
| `localized`       | boolean, required      | The component uses Fluent strings                                                        |
| `kind`            | `element` \| `library` | `library`: base classes and helpers with no element of its own (needs `register: false`) |
| `composes`        | array                  | Components it renders in its template; known names, without cycles                       |
| `keyboardCovered` | boolean                | Keyboard activation comes from a wrapped native element                                  |
| `sharedFtl`       | string                 | An existing feature Fluent file the component shares; needs `localized`                  |

An `overrides.<tag>` entry:

| Key           | Type                 | Meaning                                       |
| ------------- | -------------------- | --------------------------------------------- |
| `type`        | `css-only` \| `full` | `css-only` deploys only stylesheets           |
| `description` | string               | Why it is overridden                          |
| `basePath`    | path                 | Engine directory the stock component lives in |
| `baseVersion` | string               | Firefox version the override was taken from   |
| `baseCommit`  | string               | Commit it was taken from                      |

A name may appear once across `stock`, `overrides` and `custom`.

## Host configuration

`~/.fireforge/host.json` (under `$FIREFORGE_HOME` when set) configures the host, not a project ([workspaces.md](workspaces.md#host-locks)):

| Key                | Type        | Default | Meaning                                                                                                                                                                                                                           |
| ------------------ | ----------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `buildSlots`       | integer ≥ 1 | `1`     | How many compiles may run at once on this host                                                                                                                                                                                    |
| `browserSlots`     | integer ≥ 1 |         | How many test browsers may be at work at once on this host, over every project and checkout; a quiet gate lane takes them all. Without it nothing counts browsers ([workspaces.md](workspaces.md#host-locks))                     |
| `releaseSecrets`   | string      |         | Absolute directory holding the secret files release builds read                                                                                                                                                                   |
| `keepAwake`        | boolean     | `true`  | Whether `gate` and `test` hold the host awake while they work ([gate.md](gate.md#a-host-that-sleeps-or-loses-its-network))                                                                                                        |
| `staticWorkspaces` | integer ≥ 0 | `2`     | How many static workspaces FireForge makes per pin by itself, for the commands that only read the source; `0` makes none ([workspaces.md](workspaces.md#static-workspaces))                                                       |
| `maxWorkspaces`    | integer ≥ 1 |         | The most workspaces of one pin that can be built; `workspace add` refuses a further one. Static workspaces do not count ([workspaces.md](workspaces.md#limits))                                                                   |
| `minFreeGb`        | number ≥ 0  | `10`    | Gigabytes of free space a volume keeps: below it `workspace add --build` is refused, no static workspace is made, and the gate and a negative control start no work                                                               |
| `slowCallMs`       | integer ≥ 0 | `75`    | Milliseconds a `git status` in an empty repository may take: when two readings three seconds apart are both slower, the gate starts no work on the host (`host-slow`); `0` turns the check off ([gate.md](gate.md#a-slow-host))   |
| `keepRunsHours`    | integer ≥ 0 | `24`    | Hours a test run's log, a check run's logs and a gate run's directory are kept at least, beyond the two counts below; `0` keeps by count alone ([testing.md](testing.md#logs-and-results), [gate.md](gate.md#where-results-live)) |
| `keepTestRuns`     | integer ≥ 1 | `10`    | Test runs a workspace keeps whatever their age, and the check runs of a project (the logs of its failed steps, [quality.md](quality.md#check)); the run that is starting counts as one                                            |
| `keepGateRuns`     | integer ≥ 1 | `5`     | Gate runs a checkout keeps whatever their age; the run that is starting counts as one                                                                                                                                             |

Every checkout on the host reads this file with the FireForge it pins. A key the reading version does not know is ignored, with one warning that names it; a key it knows must hold a valid value (`host-config-invalid`, exit 2).

## Environment variables

| Variable              | Meaning                                                                                                   |
| --------------------- | --------------------------------------------------------------------------------------------------------- |
| `FIREFORGE_HOME`      | Where host state lives instead of `~/.fireforge`                                                          |
| `FIREFORGE_WAIT_LOCK` | Default for `--wait-lock <seconds>`: how long a command waits for a lock or workspace (default two hours) |

FireForge sets `FIREFORGE_PROJECT_ROOT`, `FIREFORGE_OWNED_PATHS`, `FIREFORGE_CHECK_LINT_REPORT` and `FIREFORGE_ENGINE` for `check.extraSteps` ([quality.md](quality.md#extra-steps)). Gate validators get `FIREFORGE_PROJECT_ROOT` and `FIREFORGE_ENGINE` ([gate.md](gate.md#lanes)). Other `FIREFORGE_*` names are reserved for its own processes.
