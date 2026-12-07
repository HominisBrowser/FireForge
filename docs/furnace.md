<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Furnace components

Furnace manages the fork's UI components: custom elements the fork adds, and overrides of Firefox's stock widgets. Their sources live in the project under `components/`, described by `furnace.json`; Furnace deploys them into the engine a command builds in, validates them, scaffolds, renames and removes them, and generates the typing files that make them typed for the code that uses them. It works the same in both modes.

```sh
npx fireforge furnace create moz-my-widget -d "A widget" --localized --tests browser-chrome
npx fireforge furnace override moz-button --css-only -d "Brand colours"
npx fireforge furnace status
npx fireforge furnace validate
npx fireforge build --ui
```

## Layout

```
furnace.json
components/
  custom/moz-my-widget/      moz-my-widget.mjs, moz-my-widget.css, moz-my-widget.ftl, moz-my-widget-*.mjs
  overrides/moz-button/      the copied stock files you edit
  shared/                    CSS fragments several components include
```

`furnace.json` is created with `"componentPrefix": "moz-"` the first time a command writes it. Its full schema is in [configuration.md](configuration.md#furnacejson).

## Creating and overriding

`furnace create <tag>` writes a custom component: `<tag>.mjs` (a class extending `MozLitElement` that calls `customElements.define`), `<tag>.css`, and with `--localized` its own `<tag>.ftl`, plus its `furnace.json` entry. The tag must start with `componentPrefix`.

- `-d, --description <text>`: what the component is.
- `--localized`: give it its own Fluent file. `--shared-ftl <path>` shares an existing feature Fluent file instead.
- `--register` (the default) marks the element for `toolkit/content/customElements.js` so it is defined lazily; `--no-register` leaves it out. `create` writes only the component's sources and its `furnace.json` entry: the `customElements.js` entry and the `jar.mn` lines are written into the engine when the component is deployed (see [Deploying](#deploying)), so the first `build` has them.
- `--compose <tag>`: a component it renders in its template.
- `--tests browser-chrome|mochikit|xpcshell`: scaffold a test in that harness and register it in its manifest.
- `--dry-run`: show what would change: the same list of files the command then changes, the generated typing files included.

`furnace override <name>` copies a stock component from the engine (`toolkit/content/widgets/<name>`, or `--from <dir>`) into `components/overrides/<name>/` and records the Firefox version it was taken from. `--css-only` copies and deploys only its stylesheets.

`furnace rename <from> <to>` renames a component, its files, its tests and every reference to it. `furnace remove <name>` removes a component, its tests and its `furnace.json` entry; for a custom component it also takes the component's tag out of the project's tracked copy of `toolkit/content/customElements.js` and its lines out of the tracked copy of `toolkit/content/jar.mn`, so neither names a file that is gone (an engine file the project does not track, such as an upstream `jar.mn` in source mode without an owned copy, is not touched: the deployment registered it in the workspace and the next one unregisters it there). `--dry-run` lists those files with the rest. Each of these is one transaction over `components/`, `furnace.json`, the typing files, the component's tests and, for a removal, the two registration files. None of them touches a workspace; the next deployment adds and removes what changed.

In source mode the engine files a component brings along (its tests and their manifests) are written under `src/`, and a first edit of an upstream manifest declares its override as a registration.

## Deploying

`build`, `test`, `run`, `package`, `watch` and `gate` deploy the components into their workspace before they start, so you rarely deploy by hand. `furnace apply` does it on its own:

```sh
npx fireforge furnace apply --dry-run
npx fireforge furnace apply
```

Deployment compares what the components want the engine to hold with what it holds, and writes the difference in one transaction:

- each custom component's files into `toolkit/content/widgets/<tag>/` (or its `targetPath`), and its Fluent file into `ftlBasePath` (default `toolkit/locales/en-US/toolkit/global`);
- each override's files over the stock files;
- one `toolkit/content/jar.mn` line per module and stylesheet of a custom component, packaged as `chrome://global/content/elements/<file>`;
- one `customElements.js` entry per registered element, in the list that matches how it loads (ES modules in the list imported on `DOMContentLoaded`).

Registration is part of every deployment, in both modes. The `jar.mn` lines and the `customElements.js` entries are written into the engine of the workspace from the files each component's directory holds at that moment. A module or stylesheet added to a component is packaged by the next `build`, `test`, `run`, `package`, `watch` or `gate` with nothing to register by hand, and a file that leaves a component loses its line.

- In **patch mode** the workspace is the project's `engine/`, and the lines are written into its `toolkit/content/jar.mn`.
- In **source mode** the workspace is the leased pool workspace. The lines are written into its `toolkit/content/jar.mn` after the checkout's owned files are materialized, so they hold whether or not the checkout owns that file. A deployment never edits `src/toolkit/content/jar.mn` or `src/toolkit/content/customElements.js`: an owned copy needs no line for a component file. A line it does hold for a file of a component directory stays while a component has the file and is dropped from the workspace when none has.

Deployment copies what it registers and nothing else. From a custom component's directory that is each `.mjs` and `.css` file and, for a localized component without `sharedFtl`, its `<tag>.ftl`; from an override's directory each `.mjs`, `.css` and `.ftl` file, or only the `.css` files of a `css-only` one. Files of any other kind and subdirectories stay in the project: `furnace validate` reports them (`undeployed-file`), and refuses a `chrome://global/content/elements/` URL that names a file nothing packages (`unpackaged-element-url`), since a browser that loads such a URL stops at startup.

A deployment record in the workspace says what each component deployed, so a deployed file the component does not have, or a component `furnace.json` does not list, is taken away, and an override's file goes back to the upstream bytes. A path that any component still wants is never taken away, whichever component it moves from or to. A project without `furnace.json` is deployed too, as an empty set: in source mode, where a workspace serves any checkout, it takes away what another checkout deployed into it. Everything else is decided from the bytes on disk: an unchanged component costs a read and a hash, and a reset engine or a lost record is repaired by the next deployment.

`furnace status` lists the components and whether the engine holds them as the project has them. `furnace diff [name]` shows how a custom component differs from its deployed copy, or an override from the stock files, and what the next deployment would take away: a file a component dropped, a component `furnace.json` no longer lists, an override file going back to its upstream bytes (shown as the engine's copy against what the engine will hold).

`furnace apply --dry-run`, `furnace status`, `furnace diff` and `furnace override` bring a source-mode workspace to the checkout's owned files but never deploy the components into it first, so they report the state the next deployment would start from. In source mode `furnace validate` deploys first, so it judges the files the project deploys. In patch mode it judges `engine/` as it stands and reports a component the engine does not hold as the project has it (`deployment-stale`); `furnace apply` deploys it.

## Shared CSS fragments

Shadow DOM gives every widget stylesheet its own copy of shared rules. Put them in `components/shared/` and include them from a component stylesheet with a directive on its own line:

```css
/* @fireforge-include base-button.css */
```

The deployed copy has the fragment inlined after the directive and fenced by an end marker; the project's source keeps only the directive. A fragment may include fragments itself: they expand in place, a cycle of includes is refused, and a stylesheet holds each fragment once, at the first place it reaches it (a later include of it stays a bare directive). Editing a fragment changes the deployed content of every component that includes it, directly or through another fragment. A negative control is written against these sources and reaches the engine the same way: a diff of a component stylesheet may change an include line, and a diff of a fragment changes every stylesheet that includes it ([testing.md](testing.md#the-diff)).

## Validating

```sh
npx fireforge furnace validate
npx fireforge furnace validate moz-my-widget --max-warnings 0
```

`furnace validate` checks every component against the rules below and ends with a verdict line. `unpackaged-element-url` reads URLs written out in the source, outside comments: one assembled at run time is not judged. Errors fail; warnings fail past `--max-warnings` (or `check.maxWarnings.furnace` inside `check`). The accessibility checks read the composed component (`<tag>.mjs` and its `<tag>-*.mjs` modules together) and are heuristics over source text.

| Check                           | Severity | Finds                                                                                                                                                       |
| ------------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `missing-mjs`                   | error    | A custom component without `<tag>.mjs`                                                                                                                      |
| `missing-css`                   | warning  | A component without `<tag>.css`                                                                                                                             |
| `missing-ftl`                   | error    | A localized component without its `.ftl` (and no `sharedFtl`)                                                                                               |
| `conflict-markers`              | error    | Unresolved merge conflict markers                                                                                                                           |
| `filename-mismatch`             | error    | Files not named `<tag>.*` or `<tag>-*`                                                                                                                      |
| `undeployed-file`               | warning  | A file or subdirectory of the component's directory that deployment does not copy into the engine                                                           |
| `missing-fragment`              | error    | An include, direct or through a fragment, of a fragment `components/shared/` does not have                                                                  |
| `no-aria-role`                  | warning  | Generic interactive markup without native semantics or `role=`                                                                                              |
| `no-keyboard-handler`           | warning  | `@click` without a keyboard handler                                                                                                                         |
| `hardcoded-text`                | warning  | Text that should be a `data-l10n-id` (a `// furnace-ignore: hardcoded-text` comment exempts a module)                                                       |
| `no-delegates-focus`            | warning  | An interactive component without `delegatesFocus`                                                                                                           |
| `positive-tabindex`             | warning  | A positive `tabindex`                                                                                                                                       |
| `unlabelled-form-input`         | warning  | An input, select or textarea without a label: a wrapping `<label>` with text, `aria-label`, `aria-labelledby`, or a `<label for>` with text naming its `id` |
| `icon-button-label`             | warning  | An icon-only `<moz-button>` without an accessible name; runs only when `optInChecks` lists it                                                               |
| `relative-import`               | error    | A relative import instead of a `chrome://` or `resource://` URL                                                                                             |
| `no-custom-element-define`      | error    | A module that never calls `customElements.define()`                                                                                                         |
| `not-moz-lit-element`           | error    | A class that extends neither `MozLitElement` nor a class the engine's `lit-utils.mjs` exports and derives from it                                           |
| `raw-color-value`               | error    | A raw colour instead of a design token                                                                                                                      |
| `token-prefix-violation`        | error    | A `var()` outside the token prefix, `tokenAllowlist` and `runtimeVariables`                                                                                 |
| `excessive-important`           | warning  | More than three `!important`                                                                                                                                |
| `missing-reduced-motion`        | warning  | An animation or transition without a `prefers-reduced-motion` query                                                                                         |
| `prefers-color-scheme`          | warning  | A `prefers-color-scheme` query; theme through tokens instead                                                                                                |
| `compose-not-referenced`        | warning  | A `composes` entry the template and stylesheet never reference                                                                                              |
| `override-base-version-drift`   | error    | An override taken from another Firefox version than the project builds                                                                                      |
| `missing-component-dir`         | error    | A `furnace.json` entry whose directory is missing or empty                                                                                                  |
| `component-floor`               | error    | Fewer components judged than `minComponents`                                                                                                                |
| `typing-drift`                  | error    | A generated typing file out of date                                                                                                                         |
| `deployment-stale`              | error    | The engine does not hold a component as the project has it                                                                                                  |
| `unpackaged-element-url`        | error    | A `chrome://global/content/elements/` URL naming a file that nothing packages                                                                               |
| `validation-exception-on-error` | error    | A `validationExceptions` entry that matches an error                                                                                                        |
| `stale-validation-exception`    | warning  | A `validationExceptions` entry that matches nothing                                                                                                         |

`furnace.json#validationExceptions` accepts reviewed warnings: `{ "component", "check", "reason" }`, narrowed with `tag` or `file`. An exception never accepts an error.

```json
{
  "validationExceptions": [
    {
      "component": "moz-my-widget",
      "check": "hardcoded-text",
      "file": "moz-my-widget-debug.mjs",
      "reason": "Developer-only panel, not shipped in release"
    }
  ]
}
```

## Typing files

```sh
npx fireforge furnace types
npx fireforge furnace types --check
```

`furnace types` writes two files from the components, so code that imports a component module or creates its element is typed:

- `typecheckJsconfig`: in each named `jsconfig.json`, a `compilerOptions.paths` entry per component module, mapping its chrome URL to its source in `components/custom/`. Other entries are left alone.
- `typecheckTagMap`: a declaration file adding each registered element whose module exports its class to `HTMLElementTagNameMap`. Furnace owns the whole file.

A path starting `engine/` names the project's tracked copy of that engine file (`engine/` itself in patch mode, `src/` in source mode); any other path is relative to the project root. `--check` writes nothing and fails while a file is out of date. `typecheck`, `furnace validate` and `doctor` all refuse or report stale typing files.

See [authoring.md](authoring.md) for design tokens, manifest registration and chrome script wiring.
