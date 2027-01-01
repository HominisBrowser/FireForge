<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Quality: lint, policy, typecheck and check

```sh
npx fireforge lint
npx fireforge typecheck
npx fireforge check
```

These commands judge the **owned changes**: the files the project adds, modifies or deletes relative to the pinned Firefox. `check` runs all of them, and more, as one judgement.

Owned changes come in **groups**. In patch mode a group is a patch. In source mode it is a component of upstream changes, a set of created files, or the files of one Furnace component. `fireforge status --groups` lists the groups with their IDs ([source-workflow.md](source-workflow.md#groups)).

## `lint`

```sh
npx fireforge lint
npx fireforge lint browser/base/content/mybrowser
npx fireforge lint --max-warnings 0
npx fireforge lint --per-patch
```

An `error` fails the run. A `warning` fails it only with `--max-warnings`, when there are more than that. A `notice` never does.

- **Paths** limit which findings are shown. Name engine paths (`browser/...`) or, in source mode, paths of the checkout (`src/browser/...`). A path without an owned change is refused. Findings about a whole group, such as its size, are always shown. Only `checkjs-type-error` can find more this way than in a whole run: a global name is unknown when the `/// <reference path>` that brings it in stands in a module that is neither under the paths nor imported by one that is.
- **`--per-patch`** (patch mode) judges the stored queue patch by patch, instead of what `engine/` holds. Use it in CI, where the committed queue is what counts.
- `lint` needs no workspace. In source mode it reads `src/` and the pristine source.
- With `checkJsTestFiles`, `lint` also asks the `typecheck.projects` about your test files, so it finds the type errors there that `typecheck` finds ([typecheck](#typecheck)). `--per-patch` does not: the projects read `engine/`.
- `lint` runs FireForge's own rules only. For ESLint or `mach lint`, declare an [extra step](#extra-steps) of `check`.

### Rules

`patchLint.rules` sets the severity of a rule, or turns it `off`. A rule that is `off` by default runs only when it gets a severity there.

```json
{ "patchLint": { "rules": { "jsdoc-class-method": "warning", "observer-topic-naming": "off" } } }
```

| Rule                           | Default | What it asks for                                                                                |
| ------------------------------ | ------- | ----------------------------------------------------------------------------------------------- |
| `missing-license-header`       | error   | Created JavaScript, CSS and Fluent files start with the project's license header (1)            |
| `modified-file-missing-header` | warning | Modified upstream files of these kinds still start with a license header                        |
| `missing-modification-comment` | warning | Lines added to upstream JavaScript carry `// MARKER:` at least once per file (2)                |
| `relative-import`              | error   | JavaScript imports through `resource://` or `chrome://` URLs                                    |
| `jsdoc`                        | error   | Exports of created `.sys.mjs` modules carry JSDoc                                               |
| `jsdoc-class-method`           | off     | So do the methods of their exported classes                                                     |
| `chrome-script-jsdoc`          | off     | So do top-level functions and classes of created `.js` files                                    |
| `test-needs-assertion`         | off     | Every browser test makes an assertion                                                           |
| `observer-topic-naming`        | warning | Observer topics that hold the binary name read `<binaryName>-<noun>-<verb>`                     |
| `raw-color-value`              | error   | Stylesheets use custom properties instead of [raw colours](#raw-colours)                        |
| `token-prefix-violation`       | error   | Custom properties in stylesheets are design tokens; runs when `furnace.json` sets `tokenPrefix` |
| `token-scale`                  | error   | Properties of a [token scale](configuration.md#token-scales) take their values from it          |
| `token-scale-vacuous`          | error   | A scale with `minFiles` finds at least that many stylesheets                                    |
| `stale-token-scale-exclude`    | warning | Every `exclude` of a scale matches an owned file                                                |
| `file-too-large`               | by band | Created JavaScript files stay under their [size bands](#size-bands)                             |
| `large-patch-lines`            | by band | So does the number of lines of a patch or component                                             |
| `large-patch-files`            | by band | So does its number of files                                                                     |
| `mozbuild-unsorted-list`       | error   | Lists in owned `moz.build` files are sorted, as the build demands                               |
| `unregistered-system-module`   | error   | An owned `moz.build` installs a created module where a resource URL imports it from             |
| `dangling-registration`        | error   | Added manifest entries name files that exist                                                    |
| `forward-import`               | error   | Patch mode: no import names a module that only a later patch creates                            |
| `forward-registration`         | error   | Patch mode: the same for manifest entries                                                       |
| `staged-dependency-unused`     | warning | Patch mode: every declared staged dependency is one                                             |
| `checkjs-type-error`           | error   | With `checkJs`, created modules and test files type-check ([typecheck](#typecheck))             |
| `upstream-allowlist`           | error   | Upstream files change only where the [policy](#policy) allows it                                |
| `add-only`                     | error   | Add-only upstream files only gain marked lines                                                  |
| `scope`                        | error   | Groups touch only the files their scope names                                                   |
| `policy-document-missing`      | error   | The documents of reviewed exceptions exist; runs with `verifyDocumentPaths`                     |
| `lint-ignore-removable`        | notice  | Every [waiver](#waivers) with a ceiling or with `files` is still needed                         |

1. Under `browser/branding/` and in an MPL-2.0 project any known header will do. So does the original MPL block of a JavaScript or CSS file copied from Firefox.
2. `MARKER` is `markerComment`, or the binary name in capitals.

`furnace validate` judges the module and stylesheet of a Furnace component for relative imports, raw colours and token prefixes, so these three rules leave them out ([furnace.md](furnace.md#validating)).

### Size bands

The size rules report `notice`, `warning` or `error` by how much they measure. The defaults:

| Rule                | Class or tier | Notice | Warning | Error |
| ------------------- | ------------- | -----: | ------: | ----: |
| `file-too-large`    | general       |    500 |     750 |   900 |
| `file-too-large`    | test          |   1200 |    1400 |  1600 |
| `large-patch-lines` | general       |    800 |    1500 |  3000 |
| `large-patch-lines` | test          |   1500 |    3000 |  6000 |
| `large-patch-lines` | branding      |   8000 |   18000 | 30000 |
| `large-patch-files` | general, test |        |       5 |       |
| `large-patch-files` | branding      |        |      60 |       |

- A file is a test when it lies under `test/` or `tests/`, or is a `.js` file whose name starts with `browser_`, `test_` or `xpcshell_`.
- A group is in the `test` tier when it changes only tests. It is in the `branding` tier when its `tier` says so, or when it changes only `browser/branding/` and the two files that register a brand, `browser/moz.configure` and `browser/confvars.sh`.
- The two patch rules judge patches and components of upstream changes. In source mode, created files and Furnace components are judged file by file only.
- With `patchSizeMetric: "addedCode"`, a group with tests and other files is measured in two shares, `test` and `product`, each against its own bands.

The keys that change the bands and what is counted are in [configuration.md](configuration.md#patchlint).

### Raw colours

A raw colour is a hex colour or a call such as `rgb()`, `hsl()`, `oklch()` or `color()`. `browser/branding/` and the files of `patchLint.rawColorAllowlist` may hold them. The value of a custom property counts too, so list your token file there. A call that takes its whole colour from custom properties is none, whatever its opacity:

```css
color: rgb(from var(--acme-accent) r g b / 50%);
color: oklch(var(--acme-l) var(--acme-c) var(--acme-h) / 50%);
```

`rgb(from var(--acme-accent) 255 0 0)` takes nothing from the property: numbers alone are a raw colour.

### Waivers

A waiver accepts what one rule finds in one group. It lives in `patchLint.waivers`, and `group` is an ID from `fireforge status --groups`:

```json
{
  "patchLint": {
    "waivers": [
      {
        "group": "ui-sidebar",
        "rule": "large-patch-lines",
        "max": 1800,
        "reason": "Reviewed: one feature"
      },
      {
        "group": "moz-acme-terminal",
        "rule": "missing-license-header",
        "files": ["moz-acme-terminal-xterm*"],
        "reason": "Vendored xterm.js, kept byte-identical"
      }
    ]
  }
}
```

- Without `max` and `files` the rule is waived for the whole group.
- `max` is a ceiling: a larger measurement is reported again. With `share` it bounds only the `product` or `test` lines of `large-patch-lines`.
- `files` limits the waiver to findings in these files. A glob without a slash matches a file name in any directory. Where one waiver names the file and another does not, the one that names it decides.

`fireforge export` writes the waivers into the queue it generates, as `lintIgnore` of the patch. In patch mode `group` may also be the patch's name without its number, such as `ui-sidebar` for `012-ui-sidebar.patch`.

## Policy

`patchPolicy` says which upstream files may change, and how:

```json
{
  "patchPolicy": {
    "upstreamAllowlist": [
      "browser/base/content/browser.js",
      "browser/themes/shared/**",
      { "path": "browser/base/jar.mn", "addOnly": true }
    ],
    "addOnlyMarker": "MYBROWSER",
    "scopeRules": [{ "group": "^branding", "files": ["browser/branding/**"] }],
    "reservedRanges": [
      { "allowed": [{ "filename": "gfx-diagnostics", "adr": "docs/adr/0051.md" }] }
    ]
  }
}
```

- **`upstreamAllowlist`**: an upstream file may change only when an entry matches it. Without the key, every upstream file may change.
- **`addOnly`**: the file may only gain lines, and each added line carries the marker, in any case. Blank lines need none. Lines that name one of the entry's `retiredPaths` may be removed.
- **`scopeRules`**: a group whose ID matches the regular expression `group` may touch only `files`. In patch mode the ID is the file name, such as `001-branding-assets.patch`, so `^branding` matches nothing there.
- **`reservedRanges`**: reviewed exceptions, each named by its group ID. Such a group may change upstream files outside the allowlist: the ones in its `files`, or any when it lists none. A file in the list that the group does not change is reported.

## `typecheck`

```sh
npx fireforge typecheck
npx fireforge typecheck --project engine/browser/components/mybrowser/jsconfig.json
```

`typecheck` makes two passes and is green when both are:

1. **Projects.** Each `jsconfig.json` or `tsconfig.json` of `typecheck.projects` is checked whole, with its own compiler options. A project whose `checkJs` is `false` is skipped with a warning.
2. **Owned files.** Created `.sys.mjs` modules are checked when `patchLint.checkJs` is on, and created test scripts with `checkJsTestFiles`. This is the pass behind the lint rule `checkjs-type-error`.

Neither pass finds everything the other does. A project sees Firefox's own declarations and the real scripts of the page, where `window.getComputedStyle()` may be `null`. The pass over the owned files sees each test with only its heads. `lint` therefore also reports, under `checkjs-type-error`, the errors the projects have in the owned test files they hold, by their own list or through a reference, and a project that cannot be judged. It reports no warnings of theirs, and needs the typing files Furnace generates to be current. In a `check` that runs both steps, the projects are left to `typecheck`.

Both use the TypeScript compiler that is installed with FireForge, never the project's own `typescript` package. It is a program for each platform, which npm installs as an optional dependency. Without it `typecheck` and a `lint` with `checkJs` end with `typescript-missing` (exit 7); install again without `--omit=optional`.

The result of the owned files is kept in `.fireforge/` and answers until one of them, a declaration file or a setting changes. Projects are checked every time. A compiler that fails on a file is an error on that file.

Both know Firefox's privileged globals and Lit. Add declarations of your own in a `.d.ts` file: `typecheck.extraShim` for the first pass, `patchLint.checkJsExtraShim` and `checkJsTestShim` for the second.

The typing files Furnace generates must be current. `typecheck` refuses until `fireforge furnace types` has written them.

An import that leads to no file is judged by what it names:

| Import                       | Projects | Owned files                             |
| ---------------------------- | -------- | --------------------------------------- |
| URL (`resource:`, `chrome:`) | ignored  | ignored                                 |
| relative or absolute path    | error    | ignored; see the rule `relative-import` |
| package name                 | warning  | ignored                                 |

In the owned pass, an imported URL gets the types of the file a `paths` entry of `checkJsCompilerOptions` maps it to, else of the one created module with that file name, else `any`. `ChromeUtils.importESModule()` always gives `any`. A cast gives the result its type:

```js
const { Panel } = /** @type {typeof import("resource:///modules/mybrowser/Panel.sys.mjs")} */ (
  ChromeUtils.importESModule('resource:///modules/mybrowser/Panel.sys.mjs')
);
```

A test script is checked together with the created `head*.js` files of its directory, the ones its test manifest installs, and the created files these name in an `import-globals-from` comment or a `/// <reference path="...">` directive.

## `check`

```sh
npx fireforge check
npx fireforge check --only lint --only typecheck
npx fireforge check --skip furnace-validate
```

`check` runs these steps and ends with one verdict line ([machine-output.md](machine-output.md#check)):

| Step               | Runs                                                             | Skipped without                 |
| ------------------ | ---------------------------------------------------------------- | ------------------------------- |
| `status`           | `fireforge status`                                               |                                 |
| `verify`           | `fireforge verify`; warns of a lane's `paths` that match no file |                                 |
| `lint`             | `fireforge lint`, in patch mode with `--per-patch`               |                                 |
| `typecheck`        | `fireforge typecheck`, after `lint`                              | `typecheck` in `fireforge.json` |
| `furnace-validate` | `fireforge furnace validate`                                     | `furnace.json`                  |
| `token-lint`       | `fireforge token lint`                                           | a token file                    |
| `controls`         | The static check of every declared negative control              | `gate.controls`                 |

Up to four steps run side by side. The ones that need an engine share one workspace: `typecheck`, `furnace-validate` and extra steps with `engine`. In patch mode, when one of these has something to do, `check` takes `engine/` before its first step and keeps commands that change it waiting until its last one ends. Components that changed are deployed before that, once no other command uses `engine/`. A step with nothing to run is skipped; `check.failOnSkipped` makes that a failure.

The `controls` step finds a control that cannot run, before a gate does. The diff must read, name files the engine has, fit them, and leave JavaScript that parses. The test must exist. Whether the control catches its mutation only a run shows ([testing.md](testing.md#negative-controls)).

Each row is printed when its step ends. A red or inconclusive step leaves its whole output in `.fireforge/check/runs/<id>/<step>.log`, and its row names the file. An extra step that passes and prints something leaves a file too; `-v` and `--json` name it. [`host.json`](configuration.md#host-configuration) says how long the logs are kept.

Which status codes and how many warnings a step accepts is set in the [`check` section](configuration.md#check).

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

The command runs in the project root, without a shell. Exit 0 passes, exit 14 is inconclusive, anything else fails. A step that reaches its `timeout` fails, or is inconclusive when the host was overloaded.

Do not run a FireForge command in a step that needs a workspace, or in patch mode `engine/`. `check` holds it until its last step ends, so the command can wait for it until the step times out.

| Variable                      | Set to                                                                     |
| ----------------------------- | -------------------------------------------------------------------------- |
| `FIREFORGE_PROJECT_ROOT`      | The project directory                                                      |
| `FIREFORGE_OWNED_PATHS`       | A file that lists the owned engine paths, one per line, without deletions  |
| `FIREFORGE_ENGINE`            | The engine directory, for a step with `engine: true`                       |
| `FIREFORGE_CHECK_LINT_REPORT` | The lint report, when `check.lintReport` is set; needs `"after": ["lint"]` |

#### `paths`

A step with `paths` is left out while its last green run still stands:

```json
{
  "name": "tooling",
  "command": ["node", "tools/check.mjs"],
  "paths": ["tools/**", "tsconfig.json"]
}
```

`paths` are globs of project files. The step stands when it was green on this host, in any worktree of the repository, with the same:

- content, name and executable bit of every file that matches `paths`; a symbolic link counts by its target and by the file behind it, and the step always runs when `paths` or its command name a directory behind a link,
- files the command names, and every file below a directory it names,
- `package.json` and lock file of npm, yarn, pnpm or bun, and what npm recorded as installed,
- entry in `check.extraSteps`,
- list of owned engine paths, and lint report when `check.lintReport` is set,
- engine, with the components deployed, and `workspace.setup`, for a step with `engine: true`,
- FireForge build, Node version, operating system and processor type.

**Name every file the step reads.** FireForge does not look into your scripts. When the step imports or reads a file that `paths` does not match, a change to that file does not run the step, and it stands wrongly. These do not count either:

- files that git ignores, in the project and in the engine, and files of another repository inside the project,
- environment variables, the clock, the network and the history of the repository.

A step that depends on one of these, or that writes a file something else needs, must not have `paths`. For the same reason `paths` is refused on a step that another extra step names in `after`, and on a step that names another extra step there.

- A glob that matches no file ends the check with `config-invalid`.
- Only a green run stands. A red one, also by its timeout, ends an earlier green run of the same content. An inconclusive one changes nothing.
- A green run is not kept when something in the first list changed while the step ran.
- When FireForge cannot tell what a step depends on, the step runs. That is so in a project outside git, and for a command that names a directory outside the project. `-v` says why.
- `fireforge check --fresh` and `fireforge gate --fresh` run every step.

The row of such a step reads `pass` and `stood on its run of <time>`.

### Result

`check` exits 0 when every step that ran passed, 1 when one failed, and 14 when none failed but one was inconclusive ([exit-codes.md](exit-codes.md#check)).
