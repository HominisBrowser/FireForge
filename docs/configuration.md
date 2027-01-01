<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Configuration

| File                                     | Configures                                              |
| ---------------------------------------- | ------------------------------------------------------- |
| `fireforge.json` at the project root     | The project: what it builds on, and how it is judged    |
| [`furnace.json`](#furnacejson) beside it | The project's UI components                             |
| [`host.json`](#host-configuration)       | This computer, for every project on it: `~/.fireforge/` |

A wrong value stops the command with exit code 2 and the path of the key. So does an unknown key in `fireforge.json` or `furnace.json`, with the nearest known key as a hint.

In the tables, **required** means: required when the section or the list entry around the key is there. Where the default is empty, the key is not set.

## Reading and changing a key

```sh
npx fireforge config get firefox.version
npx fireforge config get 'gate.lanes[0].files'
npx fireforge config set build.jobs 12
npx fireforge config set patchLint.rules '{"jsdoc-class-method": "warning"}'
```

`config get` prints what `fireforge.json` says, without the defaults. `config set` reads the value as JSON when the key accepts that (`4`, `true`, `["a"]`) and as text otherwise. It validates the whole file with the change and rewrites only the changed value.

`config set` refuses to change `mode` (`config-mode-switch`, exit 8), because the mode decides where the project's changes are stored. A source-mode project is published as a patch queue with `fireforge export` ([source-workflow.md](source-workflow.md#publishing-as-a-patch-queue)).

## Paths and globs

- A **project path** is relative to the directory of `fireforge.json`.
- An **engine path** is relative to the Firefox source, such as `browser/base/content/browser.js`.
- Neither may be absolute or contain `..`.
- In a **glob**, `*` stays within one path segment and `**` crosses segments.
- A glob marked **any depth** in the tables may leave out the slash. It then matches a file name in any directory: `*.md`.

## Identity and mode

| Key             | Type                                                    | Default                  | Meaning                                                                               |
| --------------- | ------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------- |
| `name`          | string                                                  | required                 | Display name of the browser                                                           |
| `vendor`        | string                                                  | required                 | Vendor or company name                                                                |
| `appId`         | string                                                  | required                 | Application ID in reverse-domain form, such as `org.mybrowser.browser`                |
| `binaryName`    | string                                                  | required                 | Executable name: a lowercase letter, then lowercase letters, digits and hyphens       |
| `license`       | `EUPL-1.2` \| `MPL-2.0` \| `0BSD` \| `GPL-2.0-or-later` | `EUPL-1.2`               | License of the project, and the header lint expects on created files                  |
| `markerComment` | string                                                  | `binaryName` in capitals | Marker of the project's lines in upstream files, such as `MYBROWSER`                  |
| `mode`          | `patches` \| `source`                                   | `patches`                | Where the project's changes live: a patch queue, or tracked files under `source.root` |

`fireforge setup` always writes `license`. It writes `"mode": "source"` too, unless it is given `--mode patches`.

The mozconfig templates in `configs/` can use `${name}`, `${vendor}`, `${appId}` and `${binaryName}`.

## `source`

Required in source mode, refused in patch mode ([source-workflow.md](source-workflow.md)).

| Key                     | Type   | Default  | Meaning                                                        |
| ----------------------- | ------ | -------- | -------------------------------------------------------------- |
| `source.root`           | string | required | Directory whose files supply the engine files of the same path |
| `source.metadataRoot`   | string | required | Directory of the override records                              |
| `source.pristineCommit` | string | required | Commit the pinned Firefox archive imports as                   |

`setup` uses `src` and `.fireforge-sources`. The two directories must lie apart, and outside `engine`, `.git`, `.fireforge`, `node_modules`, `patches`, `secrets`, `components` and `configs`.

## `firefox`

The pin: the Firefox release the project builds on. Change it with `fireforge rebase --to <version>`, which also moves the project's changes ([source-workflow.md](source-workflow.md#moving-to-another-firefox-version-rebase)).

| Key                               | Type                                                                 | Default  | Meaning                                                                     |
| --------------------------------- | -------------------------------------------------------------------- | -------- | --------------------------------------------------------------------------- |
| `firefox.version`                 | string                                                               | required | Release, such as `140.9.0esr` or `147.0b1`                                  |
| `firefox.product`                 | `firefox` \| `firefox-esr` \| `firefox-beta` \| `firefox-devedition` | required | Product of the version                                                      |
| `firefox.sha256`                  | string                                                               |          | SHA-256 of the source archive; wins over the `SHA256SUMS` Mozilla publishes |
| `firefox.allowUnverifiedDownload` | boolean                                                              | `false`  | Accept an archive whose published digest cannot be fetched                  |
| `firefox.candidate`               | string                                                               |          | Directory of a release candidate, such as `build2`                          |

An `esr` version belongs to `firefox-esr`, a beta to `firefox-beta` or `firefox-devedition`, any other version to `firefox`.

## `build`

| Key                              | Type         | Default  | Meaning                                                                |
| -------------------------------- | ------------ | -------- | ---------------------------------------------------------------------- |
| `build.jobs`                     | integer ≥ 1  | mach's   | Parallel jobs of `mach build`; `build -j` overrides it                 |
| `build.release.overlay`          | project path | required | Mozconfig fragment appended last for a release                         |
| `build.release.secrets.variable` | string       | required | Environment variable that names the secrets directory to the build     |
| `build.release.secrets.files`    | array        | required | File names that must be in that directory                              |
| `build.release.outputs`          | array        |          | Paths in the object directory to collect; `*` only in the last segment |

### Releases

`fireforge package --release` builds with `build.release`. It uses an object directory of its own, which it empties first, so the development build stays as it is.

```json
{
  "build": {
    "release": {
      "overlay": "configs/release.mozconfig",
      "secrets": { "variable": "MYBROWSER_SECRETS", "files": ["mozilla-api.key"] },
      "outputs": ["dist/*.dmg"]
    }
  }
}
```

- **Secrets.** Each host names its secrets directory as `releaseSecrets` in [`host.json`](#host-configuration). A release that declares `secrets` is refused while the directory is not named or lacks one of the files.
- **Outputs.** The declared outputs are copied to `.fireforge/release-output`, or to the directory `--out` names. Nothing there is touched until every declared output exists.
- **Record.** A `release.json` beside the outputs says what the release was made from: commit, FireForge version, pin, overlay, build date, and the names of the secret files.
- **Links.** The outputs do not depend on the host. A symbolic link to something that is not collected is replaced by a copy of its target. The command prints each one.

## `buildAudit`

After a build, FireForge warns about changed front-end files that nothing packages. Such a file builds without complaint and is missing from the browser. Declare the files that are left out on purpose:

| Key                              | Type        | Default  | Meaning                                      |
| -------------------------------- | ----------- | -------- | -------------------------------------------- |
| `buildAudit.unpackaged[].path`   | engine path | required | The file; `*` stands for part of one segment |
| `buildAudit.unpackaged[].reason` | string      | required | Why it is never packaged, for review         |

A file counts as packaged when the finished build installs it, or when a `jar.mn` or `moz.build` in its directory or above names it.

## `test`

How `fireforge test` runs ([testing.md](testing.md)).

| Key                           | Type              | Default  | Meaning                                                                                                |
| ----------------------------- | ----------------- | -------- | ------------------------------------------------------------------------------------------------------ |
| `test.browsers`               | integer ≥ 1       | `1`      | Headless browsers one run spreads its files over; `--browsers` overrides it                            |
| `test.runAlone`               | array             |          | Engine paths or globs of mochitests that always get a browser of their own                             |
| `test.affected[].paths`       | array             | required | Project globs (any depth): a change to one makes the entry's tests affected                            |
| `test.affected[].tests`       | array             | required | Test files, directories, manifests or globs `test --affected` then runs                                |
| `test.mochitestPorts`         | `fixed` \| `auto` | `auto`   | `auto`: a run may use other server ports while the usual ones are taken; `fixed`: such runs take turns |
| `test.directHarness`          | `auto` \| `off`   | `auto`   | `auto`: call the test harness without `mach` where that works; `off`: always through `mach`            |
| `test.harnessFailurePatterns` | array             |          | Regular expressions of output lines that mean the browser failed before any test ran                   |

## `patchLint`

The quality rules over the project's changes ([quality.md](quality.md)).

| Key                                    | Type                          | Default   | Meaning                                                                          |
| -------------------------------------- | ----------------------------- | --------- | -------------------------------------------------------------------------------- |
| `patchLint.rules`                      | map of rule ID to severity    |           | `off`, `notice`, `warning` or `error` per rule, instead of its default           |
| `patchLint.waivers[].group`            | string                        | required  | The group of changes the waiver is for ([Waivers](quality.md#waivers))           |
| `patchLint.waivers[].rule`             | rule ID                       | required  | The rule waived                                                                  |
| `patchLint.waivers[].reason`           | string                        | required  | Why the waiver exists                                                            |
| `patchLint.waivers[].max`              | integer ≥ 0                   |           | Largest measurement still waived; any size without it                            |
| `patchLint.waivers[].share`            | `product` \| `test`           |           | Share of the group a `large-patch-lines` ceiling bounds; needs `max`             |
| `patchLint.waivers[].files`            | array                         |           | Engine globs (any depth): waive only findings in these files; not with `share`   |
| `patchLint.checkJs`                    | boolean                       | `false`   | Type-check created `.sys.mjs` modules                                            |
| `patchLint.checkJsStrict`              | boolean                       | `false`   | Check them with `strict` and `noImplicitAny`; needs `checkJs`                    |
| `patchLint.checkJsCompilerOptions`     | object                        |           | Compiler options set after `checkJsStrict`, which it needs (below)               |
| `patchLint.checkJsExtraShim`           | project path                  |           | `.d.ts` added to the Firefox globals                                             |
| `patchLint.checkJsTestFiles`           | boolean                       | `false`   | Check created test scripts as well; needs `checkJs`                              |
| `patchLint.checkJsTestShim`            | project path                  |           | `.d.ts` that types the test harness; needs `checkJsTestFiles`                    |
| `patchLint.litTypes`                   | boolean                       | `false`   | Type Lit with closed member lists; needs `checkJs`                               |
| `patchLint.undefinedIdentifiers`       | `off` \| `warning` \| `error` | `warning` | How undefined identifiers are reported                                           |
| `patchLint.rawColorAllowlist`          | array                         |           | Engine paths or file names exempt from `raw-color-value`                         |
| `patchLint.fileSizeThresholds`         | object                        |           | Bands of `file-too-large` (below)                                                |
| `patchLint.fileSizeMetric`             | `raw` \| `code`               | `raw`     | What `file-too-large` counts: every line, or lines with code                     |
| `patchLint.patchSizeThresholds`        | object                        |           | Bands of the two patch-size rules (below)                                        |
| `patchLint.patchSizeMetric`            | `diff` \| `addedCode`         | `diff`    | What `large-patch-lines` counts: every diff line, or added lines with code       |
| `patchLint.patchSizeRegistrationFiles` | array                         |           | Engine globs (any depth) of registration files the patch-size rules do not count |

**`checkJsCompilerOptions`** takes the booleans `strictNullChecks`, `strictFunctionTypes`, `strictBindCallApply`, `noImplicitThis`, `useUnknownInCatchVariables`, `strictPropertyInitialization`, `noUnusedLocals` and `noUnusedParameters`, and `paths`. `paths` maps a module specifier to engine paths; a pattern may hold one `*`.

**Size bands** are `notice`, `warning` and `error`. A band you leave out keeps its default ([quality.md](quality.md#size-bands)), and the three must stay in ascending order. File sizes have the classes `general` and `test`. Patch sizes have the tiers `general`, `test` and `branding`, each with `lines` and `files`:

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

### Token scales

A token scale says that some CSS properties must take their values from scale tokens. It applies to created stylesheets (rule `token-scale`).

| Key                                     | Type            | Default  | Meaning                                                                     |
| --------------------------------------- | --------------- | -------- | --------------------------------------------------------------------------- |
| `patchLint.tokenScales[].properties`    | array           | required | CSS properties, exact or with a trailing `*` such as `padding*`             |
| `patchLint.tokenScales[].prefix`        | string or array | required | Prefix of the scale's tokens, such as `--mybrowser-space-`                  |
| `patchLint.tokenScales[].allowLiterals` | array           |          | Literal values accepted without a token; `*` is a wildcard                  |
| `patchLint.tokenScales[].allow`         | array           |          | Further custom properties accepted, exact or with a trailing `*`            |
| `patchLint.tokenScales[].allowInCalc`   | array           |          | Literal values accepted only inside `calc()`, `min()`, `max()` or `clamp()` |
| `patchLint.tokenScales[].offsetCap`     | number ≥ 0      |          | Most px a declaration may subtract from tokens in such a function           |
| `patchLint.tokenScales[].allowValues`   | array           |          | Reviewed declarations accepted as written: `property`, `value`, `reason`    |
| `patchLint.tokenScales[].exclude`       | array           |          | Engine globs of files the scale skips                                       |
| `patchLint.tokenScales[].minFiles`      | integer ≥ 1     |          | Fewest created stylesheets that must set one of the properties              |

## `patchPolicy`

Which upstream files the project may change, and how ([quality.md](quality.md#policy)).

| Key                                                    | Type              | Default  | Meaning                                                               |
| ------------------------------------------------------ | ----------------- | -------- | --------------------------------------------------------------------- |
| `patchPolicy.upstreamAllowlist`                        | array             |          | Globs, or entries `path`, `addOnly`, `marker`, `retiredPaths` (below) |
| `patchPolicy.addOnlyMarker`                            | string            |          | Marker of the `addOnly` entries that set none                         |
| `patchPolicy.scopeRules[].group`                       | string            | required | Regular expression over group IDs                                     |
| `patchPolicy.scopeRules[].files`                       | array             | required | Engine globs: the only files such a group may touch                   |
| `patchPolicy.reservedRanges[].allowed[].filename`      | string            | required | ID of a group that may change files outside the allowlist             |
| `patchPolicy.reservedRanges[].allowed[].files`         | array             |          | The exact files it may change; any without it                         |
| `patchPolicy.reservedRanges[].allowed[].adr`           | project path      |          | Decision record of the exception                                      |
| `patchPolicy.reservedRanges[].allowed[].documentation` | project path      |          | Document that describes the exception                                 |
| `patchPolicy.verifyDocumentPaths`                      | boolean           | `false`  | The `adr` and `documentation` files must exist                        |
| `patchPolicy.mutationMode`                             | `error` \| `warn` | `error`  | Whether the policy rules report errors or warnings                    |

In an allowlist entry, `path` is an engine glob. With `addOnly: true` the project may only add lines to the file, and each needs the marker: the entry's `marker`, else `addOnlyMarker`. `retiredPaths` names paths whose lines may be removed all the same.

## `typecheck`

The projects `fireforge typecheck` checks ([quality.md](quality.md#typecheck)).

| Key                              | Type                          | Default   | Meaning                                                                               |
| -------------------------------- | ----------------------------- | --------- | ------------------------------------------------------------------------------------- |
| `typecheck.projects`             | array                         | required  | `jsconfig.json` or `tsconfig.json` files; a path under `engine/` names an engine file |
| `typecheck.extraShim`            | project path                  |           | `.d.ts` added to the Firefox globals of every project                                 |
| `typecheck.projectOverrides`     | map                           |           | Per project: another `.d.ts` instead of `extraShim`, or `null` for none               |
| `typecheck.undefinedIdentifiers` | `off` \| `warning` \| `error` | `warning` | How undefined identifiers are reported                                                |
| `typecheck.litTypes`             | boolean                       | `false`   | Type Lit with closed member lists                                                     |

## `check`

The steps of `fireforge check` ([quality.md](quality.md#check)).

| Key                          | Type         | Default  | Meaning                                                       |
| ---------------------------- | ------------ | -------- | ------------------------------------------------------------- |
| `check.skip`                 | array        |          | Built-in steps the project never runs                         |
| `check.failOnSkipped`        | boolean      | `false`  | Fail when a built-in step has nothing to run                  |
| `check.status.failOn`        | array        | all      | Status codes that fail the `status` step                      |
| `check.status.allow`         | array        |          | Status codes it accepts                                       |
| `check.maxWarnings.lint`     | integer ≥ 0  |          | Most warnings the `lint` step accepts; any number without it  |
| `check.maxWarnings.furnace`  | integer ≥ 0  |          | The same for `furnace-validate`                               |
| `check.lintReport`           | project path |          | File the `lint` step writes its JSON report to                |
| `check.extraSteps[].name`    | string       | required | Name of the step: lowercase letters, digits and hyphens       |
| `check.extraSteps[].command` | array        | required | Program and arguments, run in the project root; exit 0 passes |
| `check.extraSteps[].timeout` | integer ≥ 1  | `600`    | Seconds until the step is killed                              |
| `check.extraSteps[].engine`  | boolean      | `false`  | The step reads the engine, so it gets a workspace             |
| `check.extraSteps[].after`   | array        |          | Steps that must have ended first, whatever their result       |
| `check.extraSteps[].paths`   | array        |          | Globs (any depth) of [all files it reads](quality.md#paths)   |

## `gate`

What `fireforge gate` runs besides `check`. [gate.md](gate.md) explains each entry and has an example. IDs are lowercase letters, digits, `.`, `_` and `-`, and unique within their list.

| Key                          | Type                            | Default         | Meaning                                                                  |
| ---------------------------- | ------------------------------- | --------------- | ------------------------------------------------------------------------ |
| `gate.build`                 | `ui` \| `full`                  | `ui`            | `ui`: the smallest build that catches up; `full`: always a full build    |
| `gate.documents`             | array                           |                 | Repository globs (any depth) of files that change nothing the gate tests |
| `gate.browsers`              | integer ≥ 1                     | `1`             | Most browsers at work at once in one workspace                           |
| `gate.laneWorkers`           | integer ≥ 1                     | `1`             | Most workspaces the lanes, stress runs and native tests use at once      |
| `gate.budgetMinutes`         | number > 0                      |                 | A full gate that takes longer says so; the verdict stays the same        |
| `gate.controlsDir`           | project path                    |                 | Directory with one JSON file per control, read beside `gate.controls`    |
| `gate.controlWorkers`        | integer ≥ 1                     | `2`             | Most workspaces the controls use at once                                 |
| `gate.controlOverlay`        | `off` \| `on`                   | `off`           | `on`: try a control's mutation on a clone of the built application first |
| `gate.controlBrowsers`       | integer ≥ 1                     | `gate.browsers` | Most such controls at once in one workspace                              |
| `gate.controlBaseline`       | `invocation` \| `file` \| `run` | `invocation`    | Which green lane run a control may take as its run without the mutation  |
| `gate.controlComponentReach` | `transitive` \| `direct`        | `transitive`    | Which components count as inputs of a control that patches one           |

`controlBaseline`: `invocation` takes a run of exactly the control's test files. `file` also takes a run that held them among others. `run` takes none, so the control runs its tests itself.

`controlComponentReach`: `transitive` follows the component names a component mentions. `direct` counts only the components the diff patches and the shared fragments they include. A control needs a new run when one of its inputs changed.

### Lanes

A lane is a group of tests the gate runs in one way. Keys under `gate.lanes[]`:

| Key                              | Type                                      | Default  | Meaning                                                                |
| -------------------------------- | ----------------------------------------- | -------- | ---------------------------------------------------------------------- |
| `gate.lanes[].id`                | string                                    | required | Name of the lane                                                       |
| `gate.lanes[].files`             | array                                     | required | Engine paths or globs of the tests                                     |
| `gate.lanes[].exclude`           | array                                     |          | Tests left out of `files`                                              |
| `gate.lanes[].paths`             | array                                     |          | Repository globs (any depth): a changed match owes the lane a run      |
| `gate.lanes[].dispatch`          | `shards` \| `one-browser` \| `standalone` | `shards` | A browser per file, one for all, or one per file in standalone mode    |
| `gate.lanes[].browsers`          | integer ≥ 1                               |          | Most browsers the lane is spread over (below)                          |
| `gate.lanes[].headed`            | boolean                                   | `false`  | Runs with a visible window                                             |
| `gate.lanes[].quiet`             | boolean                                   | `false`  | Runs while nothing compiles on the host                                |
| `gate.lanes[].shuffle`           | boolean                                   | `false`  | Runs the mochitests in a random order, and prints the seed             |
| `gate.lanes[].deep`              | boolean                                   | `false`  | Runs only in a deep run (`gate --deep`)                                |
| `gate.lanes[].env`               | map                                       |          | Environment of the harness                                             |
| `gate.lanes[].machArgs`          | array                                     |          | `--setpref=<name>=<value>` arguments; no `marionette.*` pref, no path  |
| `gate.lanes[].uploadDir`         | boolean                                   | `false`  | Sets `MOZ_UPLOAD_DIR` to a directory of the lane's output              |
| `gate.lanes[].validate.command`  | array                                     | required | Judges the output of the tests: `node <script>`, or a committed script |
| `gate.lanes[].neutral.env`       | array                                     |          | Names in `env` that do not change how a test runs                      |
| `gate.lanes[].neutral.uploadDir` | boolean                                   | `false`  | The upload directory does not change it either; needs `uploadDir`      |

- In `env`, `validate.command` and `scenes.dir`, `{artifacts}` stands for the output directory. A lane spread over several browsers has one directory per [chunk](gate.md#several-browsers-in-a-workspace); `{lane}` then stands for the lane's own.
- `laneWorkers` above 1 keeps every lane in a workspace: none runs [from a copy](gate.md#lanes-from-a-copy).
- Without `browsers`, a lane takes `gate.browsers`, or 1 when it is `quiet` or has `validate` or `scenes`. A `quiet` lane without `browsers` also has its workspace to itself. A `headed` lane may not set more than 1.
- `neutral` lets a green run of the lane stand as the run without the mutation of a control.

`gate.stress[]` takes the same keys but `scenes`, and requires `repeat`:

| Key                    | Type        | Default  | Meaning                                             |
| ---------------------- | ----------- | -------- | --------------------------------------------------- |
| `gate.stress[].repeat` | integer ≥ 1 | required | How often the tests run; every repetition must pass |

### Scenes

A scene is a screenshot a lane writes. The gate compares it with the one of the verified commit ([gate.md](gate.md#scenes)). Keys under `gate.lanes[].scenes`:

| Key                                     | Type             | Default  | Meaning                                                                    |
| --------------------------------------- | ---------------- | -------- | -------------------------------------------------------------------------- |
| `gate.lanes[].scenes.dir`               | string           | required | Directory of the PNG files, starting with `{artifacts}` or `{lane}`        |
| `gate.lanes[].scenes.acceptance`        | string           |          | The acceptance a changed scene asks for                                    |
| `gate.lanes[].scenes.tolerance.channel` | integer 0 to 255 | `24`     | A pixel differs when a colour channel differs by more                      |
| `gate.lanes[].scenes.tolerance.ratio`   | number 0 to 1    | `0.0005` | A scene changed when a larger share of its pixels differs                  |
| `gate.lanes[].scenes.masks[].scene`     | string           | required | Glob of scene names                                                        |
| `gate.lanes[].scenes.masks[].rect`      | array            | required | `[x, y, width, height]` in pixels: an area that never counts               |
| `gate.lanes[].scenes.volatile`          | array            |          | Globs of scenes that vary from run to run; they never count as changed     |
| `gate.lanes[].scenes.variants`          | array            |          | Name suffixes shown in one row: `<scene>-<variant>` beside `<scene>`       |
| `gate.lanes[].scenes.renames`           | map              |          | Old scene name to new one                                                  |
| `gate.lanes[].scenes.recheckChanged`    | boolean          | `false`  | Take changed scenes once more when only pixels differ, to rule out a flake |
| `gate.lanes[].scenes.recheckChangedMax` | integer ≥ 0      | `15`     | Most changed scenes it does so for; `0` is no limit                        |

A lane that sets `browsers` above 1 must start `dir` with `{lane}`.

### Native tests

| Key                    | Type        | Default  | Meaning                                                                |
| ---------------------- | ----------- | -------- | ---------------------------------------------------------------------- |
| `gate.gtest[].id`      | string      | required | Name of the entry                                                      |
| `gate.gtest[].filters` | array       | required | googletest filters, joined into one run; one with `-` must stand alone |
| `gate.gtest[].repeat`  | integer ≥ 1 | `1`      | How often the tests run; every repetition must pass                    |
| `gate.gtest[].env`     | map         |          | Environment of the tests                                               |
| `gate.gtest[].deep`    | boolean     | `false`  | Runs only in a deep run                                                |

### Controls

A negative control proves that a test catches a mistake ([testing.md](testing.md#negative-controls)). Declared controls run in a deep run.

| Key                          | Type         | Default  | Meaning                                                                     |
| ---------------------------- | ------------ | -------- | --------------------------------------------------------------------------- |
| `gate.controls[].id`         | string       | required | Name of the control                                                         |
| `gate.controls[].diff`       | project path | required | Committed diff that holds the mutation                                      |
| `gate.controls[].test`       | engine path  |          | The test that must catch it; either this or `gtest`                         |
| `gate.controls[].gtest`      | string       |          | googletest filter that must catch it; not with `headed` or `lane`           |
| `gate.controls[].assertions` | array        | required | Labels of the reds that must appear, every one; at least one                |
| `gate.controls[].allowed`    | array        |          | Labels of further reds that are known; none may stand in `assertions`       |
| `gate.controls[].headed`     | boolean      | `false`  | Runs with a visible window                                                  |
| `gate.controls[].lane`       | string       |          | A lane whose `dispatch`, `env`, `machArgs`, `uploadDir` and window it takes |

A file in `gate.controlsDir` holds the same keys. Without an `id` it takes the file's name.

### Smoke starts

| Key                            | Type         | Default  | Meaning                                                    |
| ------------------------------ | ------------ | -------- | ---------------------------------------------------------- |
| `gate.runs[].id`               | string       | required | Name of the run                                            |
| `gate.runs[].smokeExit`        | integer ≥ 1  | required | Seconds the console is watched before the browser is ended |
| `gate.runs[].headless`         | boolean      | `false`  | Starts without a window                                    |
| `gate.runs[].args`             | array        |          | Arguments for the browser                                  |
| `gate.runs[].consoleAllowFile` | project path |          | File of console line patterns that are accepted            |
| `gate.runs[].validate.command` | array        | required | As on a lane                                               |

### Acceptances

A decision only a person can make, recorded with `fireforge gate accept` ([gate.md](gate.md#accepting)).

| Key                          | Type   | Default  | Meaning                                                                    |
| ---------------------------- | ------ | -------- | -------------------------------------------------------------------------- |
| `gate.acceptance[].id`       | string | required | Name of the decision                                                       |
| `gate.acceptance[].reason`   | string | required | What the person decides                                                    |
| `gate.acceptance[].evidence` | array  |          | Declared entries whose output the person looks at, such as `lane:captures` |
| `gate.acceptance[].paths`    | array  |          | Repository globs (any depth): owed only when a match changed               |

The kinds in `evidence` are `lane:`, `stress:`, `gtest:`, `control:` and `run:`. A scene comparison that names the acceptance decides instead of `paths`.

### Deep runs

`gate.deep` says when a deep run is owed ([gate.md](gate.md#the-deep-run)). Without it none ever is.

| Key                 | Type        | Default | Meaning                                                            |
| ------------------- | ----------- | ------- | ------------------------------------------------------------------ |
| `gate.deep.paths`   | array       |         | Repository globs (any depth): owed once a match changed            |
| `gate.deep.commits` | integer ≥ 0 |         | Owed once more commits than this lie after the last deep pass      |
| `gate.deep.days`    | number ≥ 0  |         | Owed for a later commit once the last deep pass is older than this |

## `exportQueue`

How `fireforge export` groups created files into patches ([source-workflow.md](source-workflow.md#writing-a-patch-queue-export)).

| Key                          | Type        | Default   | Meaning                                                                  |
| ---------------------------- | ----------- | --------- | ------------------------------------------------------------------------ |
| `exportQueue.groups[].name`  | string      | required  | ID of the group and name of its patch: lowercase words joined by hyphens |
| `exportQueue.groups[].paths` | array       | required  | Engine globs; a created file joins the first group that matches          |
| `exportQueue.groups[].tier`  | `branding`  |           | Judge the group by the larger branding size bands                        |
| `exportQueue.componentTiers` | map         |           | The same tier per component of upstream changes                          |
| `exportQueue.maxGroupBytes`  | integer ≥ 1 | `1048576` | Byte budget of a patch of created files that no group matches            |

## `workspace`

| Key                         | Type               | Default  | Meaning                                                                   |
| --------------------------- | ------------------ | -------- | ------------------------------------------------------------------------- |
| `workspace.setup[].name`    | string             | required | Name of a setup step: lowercase letters, digits and hyphens               |
| `workspace.setup[].command` | array              | required | Program and arguments, run once in the engine directory of each workspace |
| `workspace.setup[].inputs`  | array              |          | Engine files; the step runs again when one changed                        |
| `workspace.setup[].timeout` | integer ≥ 1        | `1800`   | Seconds until the step is killed                                          |
| `workspace.renew`           | `auto` \| `manual` | `auto`   | Who removes the workspaces of a Firefox no checkout builds on             |

A setup step prepares a workspace before a command works in it ([workspaces.md](workspaces.md#workspace-setup)). With `renew` at `auto`, a command that needs a build and finds no workspace on the project's Firefox removes the old ones first. With `manual`, only `fireforge workspace renew` does ([workspaces.md](workspaces.md#renewing-after-a-firefox-move)).

## `worktree`

| Key              | Type                     | Default  | Meaning                                                                    |
| ---------------- | ------------------------ | -------- | -------------------------------------------------------------------------- |
| `worktree.clear` | `manual` \| `after-gate` | `manual` | `after-gate`: a full gate that ends verified also removes landed worktrees |

With `manual`, only `fireforge worktree clear` removes them ([workspaces.md](workspaces.md#clearing-landed-worktrees)).

## `externalToolchains`

Tools the project needs beyond those of Firefox's own build. `fireforge doctor` looks for each one.

| Key                                     | Type    | Default  | Meaning                                                   |
| --------------------------------------- | ------- | -------- | --------------------------------------------------------- |
| `externalToolchains[].name`             | string  | required | Name of the group, such as `seasonal-branding`            |
| `externalToolchains[].tools[].name`     | string  | required | Name of the tool, looked up on `PATH`                     |
| `externalToolchains[].tools[].path`     | string  |          | Look here instead: an absolute or project-relative path   |
| `externalToolchains[].tools[].xcrun`    | boolean |          | Look with `xcrun -find` instead                           |
| `externalToolchains[].tools[].required` | boolean | `true`   | A missing tool fails `doctor`; with `false` it only warns |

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

The UI components ([furnace.md](furnace.md)). You write this file by hand. Every key at its top is optional, so `{ "version": 1 }` is a complete one.

| Key                    | Type          | Default                                         | Meaning                                                                  |
| ---------------------- | ------------- | ----------------------------------------------- | ------------------------------------------------------------------------ |
| `version`              | `1`           | `1`                                             | Format of the file                                                       |
| `custom`               | map           | `{}`                                            | Components the project adds, by tag (below)                              |
| `overrides`            | map           | `{}`                                            | Stock components it changes, by tag (below)                              |
| `stock`                | array         | `[]`                                            | Stock components a custom one may name in `composes`                     |
| `ftlBasePath`          | engine path   | `toolkit/locales/en-US/toolkit/global`          | Directory the components' `.ftl` files deploy into                       |
| `typecheckJsconfig`    | path or array |                                                 | `jsconfig.json` files whose component `paths` Furnace maintains          |
| `typecheckTagMap`      | path          |                                                 | `.d.ts` file Furnace writes with the type of each element                |
| `validationExceptions` | array         |                                                 | Reviewed warnings ([furnace.md](furnace.md#accepting-a-warning))         |
| `minComponents`        | integer ≥ 1   |                                                 | Fewest components a full validation must judge                           |
| `optInChecks`          | array         |                                                 | Checks that run only when listed: `icon-button-label`                    |
| `tokenFile`            | engine path   | `browser/themes/shared/<binaryName>-tokens.css` | The design-token file ([authoring.md](authoring.md#design-tokens-token)) |
| `tokenPrefix`          | string        | `--<binaryName>-`                               | Prefix of the project's tokens                                           |
| `tokenAllowlist`       | array         |                                                 | Custom properties from elsewhere that stylesheets may use                |
| `runtimeVariables`     | array         |                                                 | Custom properties that scripts set                                       |
| `platformPrefixes`     | array         | `["--moz-"]`                                    | Prefixes of the platform's custom properties                             |
| `tokenSiblingSheets`   | map           |                                                 | Glob of a stylesheet to the sheets that load beside it                   |

The lint rule and the component check `token-prefix-violation` run only when the file sets `tokenPrefix` itself.

An entry of `custom`:

| Key               | Type                   | Default  | Meaning                                                                  |
| ----------------- | ---------------------- | -------- | ------------------------------------------------------------------------ |
| `description`     | string                 | required | What the component is                                                    |
| `targetPath`      | engine path            | required | Directory it deploys into; no other custom component may have the same   |
| `register`        | boolean                | required | List the element in `customElements.js`                                  |
| `localized`       | boolean                | required | The component uses Fluent strings                                        |
| `kind`            | `element` \| `library` |          | `library`: helpers without an element; needs `register: false`           |
| `composes`        | array                  |          | Components it renders; each must be in this file, without cycles         |
| `keyboardCovered` | boolean                |          | A native element inside handles the keyboard                             |
| `sharedFtl`       | string                 |          | Existing Fluent file it uses instead of its own; needs `localized: true` |

An entry of `overrides`:

| Key           | Type                 | Default  | Meaning                                    |
| ------------- | -------------------- | -------- | ------------------------------------------ |
| `type`        | `css-only` \| `full` | required | `css-only` deploys only the stylesheets    |
| `description` | string               | required | Why the component is overridden            |
| `basePath`    | engine path          | required | Directory of the stock component           |
| `baseVersion` | string               | required | Firefox version the copied files came from |

A tag may appear once across `stock`, `overrides` and `custom`.

## Host configuration

`~/.fireforge/host.json` holds the settings of this computer. Every key is optional.

| Key                | Type         | Default | Meaning                                                                              |
| ------------------ | ------------ | ------- | ------------------------------------------------------------------------------------ |
| `buildSlots`       | integer ≥ 1  | `1`     | Compiles that may run at once                                                        |
| `browserSlots`     | integer ≥ 1  |         | Test browsers that may be at work at once; not counted without it                    |
| `maxWorkspaces`    | integer ≥ 1  |         | Most workspaces per Firefox that can be built; no limit without it                   |
| `staticWorkspaces` | integer ≥ 0  | `2`     | Workspaces per Firefox made for commands that only read the source                   |
| `minFreeGb`        | number ≥ 0   | `10`    | Gigabytes a disk must keep free; with less, no gate, control or new workspace starts |
| `keepAwake`        | boolean      | `true`  | `gate` and `test` keep the computer awake                                            |
| `yieldToGate`      | boolean      | `false` | Other work gives way to a landing gate (below)                                       |
| `maxLoadFactor`    | number ≥ 0.5 |         | Load per CPU above which `test` and `gate --lane` wait, 60 seconds at most (below)   |
| `slowCallMs`       | integer ≥ 0  | `75`    | A gate starts no work while a git call takes longer than this; `0` turns that off    |
| `keepTestRuns`     | integer ≥ 1  | `10`    | Test runs kept per workspace, and `check` runs per project                           |
| `keepGateRuns`     | integer ≥ 1  | `5`     | Gate runs kept per checkout                                                          |
| `keepRunsHours`    | integer ≥ 0  | `24`    | Hours every run is kept at least; `0` keeps by count alone                           |
| `releaseSecrets`   | string       |         | Absolute path of the directory with the [release](#releases) secrets                 |

[workspaces.md](workspaces.md#host-locks) explains the slots, [workspaces.md](workspaces.md#limits) the limits, and [gate.md](gate.md#a-slow-host) the slow host.

A **landing gate** is a full `fireforge gate`, the one that can mark a commit as verified. With `yieldToGate` at `true`, wherever on the computer that gate runs:

- `test` and `gate --lane` wait until it has ended, and so does a deep run of a commit that is already verified.
- `check` and `typecheck` wait while it runs its quiet lanes ([gate.md](gate.md#quiet-lanes)).
- In source mode, `lint` and `verify` run beside it at a lower priority.
- The gate itself waits up to 15 minutes for the `test` runs that were there first.

`maxLoadFactor` also holds up a deep run of a commit that is already verified.

Every checkout on the computer reads this file with the FireForge it has installed. A key that version does not know is ignored with a warning.

## Environment variables

| Variable              | Meaning                                                                                    |
| --------------------- | ------------------------------------------------------------------------------------------ |
| `FIREFORGE_HOME`      | Absolute path that takes the place of `~/.fireforge`, with `host.json` in it               |
| `FIREFORGE_WAIT_LOCK` | Default of `--wait-lock`: seconds a command waits for a lock or workspace (else two hours) |

FireForge sets variables for the commands you declare: for extra steps of `check` ([quality.md](quality.md#extra-steps)) and for the validators of a gate ([gate.md](gate.md#lanes)). Other `FIREFORGE_*` names are reserved.
