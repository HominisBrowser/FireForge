<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Furnace components

Furnace manages the fork's UI components: custom elements the fork adds, and overrides of Firefox's stock widgets. Their sources lie in the project under `components/`, and `furnace.json` describes them. Furnace copies them into the engine and registers them there. It also checks them and generates their types. It works in both modes.

```sh
npx fireforge build --ui            # deploys the components, then builds
npx fireforge furnace validate      # checks them
npx fireforge furnace types         # writes the typing files
npx fireforge furnace status        # says whether the engine holds them
```

## Layout

```
furnace.json
components/
  custom/moz-my-widget/      moz-my-widget.mjs, moz-my-widget.css, moz-my-widget.ftl, moz-my-widget-*.mjs
  overrides/moz-button/      the copied stock files you edit
  shared/                    CSS fragments several components include
```

You write `furnace.json` by hand. The smallest one is `{ "version": 1 }`, and each component adds an entry under `custom` or `overrides`. Its keys are in [configuration.md](configuration.md#furnacejson).

To create, override, rename or remove a component, edit `components/` and `furnace.json`, then run `furnace types` and `furnace validate`. The playbook `skills/fireforge-furnace-authoring/SKILL.md` gives the steps and templates.

## Deploying

`build`, `test`, `run`, `package` and `gate` deploy the components before they start. To deploy without them:

```sh
npx fireforge furnace apply --dry-run
npx fireforge furnace apply
```

Deployment writes only what differs, in one transaction:

- The `.mjs` and `.css` files of a custom component go to its `targetPath`. The `<tag>.ftl` of a localized component without `sharedFtl` goes to `ftlBasePath`.
- The `.mjs` and `.css` files of an override replace the stock files in its `basePath`. Its `.ftl` files go to `ftlBasePath`. A `css-only` override deploys only its `.css` files.
- `toolkit/content/jar.mn` gets one line for each module and stylesheet of a custom component, which packages it as `chrome://global/content/elements/<file>`.
- `customElements.js` gets one entry for each registered element.

You register nothing by hand: a file added to a component is packaged by the next build, and a file taken out loses its line. Files of other kinds and subdirectories are not copied. Two components that would deploy the same file are refused.

A deployed file that no component has any more is removed. The path goes back to the checkout's own copy, or to the upstream file, when there is one. A hand edit of a deployed file in the engine is overwritten.

In source mode the engine is the one in the leased [workspace](workspaces.md). The two registration files are changed there, never in `src/`. If the project owns `src/toolkit/content/jar.mn` or `src/toolkit/content/customElements.js`, these need no entries for components. If they do hold entries of a component, take them out when you remove it, because the build stops at a line without a file.

`furnace status` and `furnace apply --dry-run` report what the next deployment would change, and do not deploy. `furnace validate` deploys first in source mode. In patch mode it judges `engine/` as it is.

## Shared CSS fragments

A widget in a shadow DOM needs its own copy of shared rules. Put such rules in `components/shared/` and include them with a comment on its own line of a component's stylesheet:

```css
/* @fireforge-include base-button.css */
```

The name is a path inside `components/shared/`. The deployed stylesheet has the fragment's text after the comment. The source keeps only the comment. A change to a fragment changes every component that includes it.

A fragment may include other fragments, but not itself through them. A stylesheet holds each fragment once, at the first place that includes it.

A negative control can change a component stylesheet, its include lines or a fragment ([testing.md](testing.md#the-diff)).

## Validating

```sh
npx fireforge furnace validate
npx fireforge furnace validate moz-my-widget --max-warnings 0
```

Errors fail the command. Warnings fail it only above `--max-warnings`, or above `check.maxWarnings.furnace` inside `check`.

The checks read the source text, so the accessibility checks are heuristics. They read `<tag>.mjs` and the `<tag>-*.mjs` modules of a component together, without their comments.

| Check                           | Severity | Finds                                                                      |
| ------------------------------- | -------- | -------------------------------------------------------------------------- |
| `missing-component-dir`         | error    | A `furnace.json` entry whose directory is missing or empty                 |
| `missing-mjs`                   | error    | A custom component without `<tag>.mjs`                                     |
| `missing-css`                   | warning  | A component without `<tag>.css`                                            |
| `missing-ftl`                   | error    | A localized component without `<tag>.ftl` or `sharedFtl`                   |
| `missing-fragment`              | error    | An include of a fragment that `components/shared/` lacks                   |
| `filename-mismatch`             | error    | A module or stylesheet not named `<tag>.*` or `<tag>-*`                    |
| `undeployed-file`               | warning  | A file or subdirectory that deployment does not copy                       |
| `conflict-markers`              | error    | Merge conflict markers                                                     |
| `no-custom-element-define`      | error    | A `<tag>.mjs` that never calls `customElements.define()`                   |
| `not-moz-lit-element`           | error    | A class that extends neither `MozLitElement` nor a class derived from it   |
| `relative-import`               | error    | A relative import in `<tag>.mjs`; use a `chrome://` or `resource://` URL   |
| `unpackaged-element-url`        | error    | A `chrome://global/content/elements/` URL of a file nothing packages       |
| `raw-color-value`               | error    | A raw colour instead of a design token                                     |
| `token-prefix-violation`        | error    | A `var()` without the `tokenPrefix` that `furnace.json` sets               |
| `prefers-color-scheme`          | warning  | A `prefers-color-scheme` query; use tokens for themes                      |
| `missing-reduced-motion`        | warning  | An animation or transition without a `prefers-reduced-motion` query        |
| `excessive-important`           | warning  | More than three `!important`                                               |
| `no-aria-role`                  | warning  | A clickable `<div>` or `<span>` without a role                             |
| `no-keyboard-handler`           | warning  | `@click` without a keyboard handler                                        |
| `no-delegates-focus`            | warning  | An interactive component without `delegatesFocus`                          |
| `positive-tabindex`             | warning  | A positive `tabindex`                                                      |
| `unlabelled-form-input`         | warning  | An input, select or textarea without a label                               |
| `icon-button-label`             | warning  | An icon-only `<moz-button>` without a name; only when `optInChecks` has it |
| `hardcoded-text`                | warning  | Text that should be a `data-l10n-id`                                       |
| `compose-not-referenced`        | warning  | A `composes` entry that the component never uses                           |
| `override-base-version-drift`   | error    | An override whose `baseVersion` is not the project's Firefox version       |
| `typing-drift`                  | error    | A [typing file](#typing-files) out of date                                 |
| `deployment-stale`              | error    | Components not deployed as the project has them, or not deployable         |
| `component-floor`               | error    | Fewer components than `minComponents`                                      |
| `validation-exception-on-error` | error    | A `validationExceptions` entry for an error                                |
| `stale-validation-exception`    | warning  | A `validationExceptions` entry that matches nothing                        |

- While a component cannot be deployed, as with a missing directory, `unpackaged-element-url` and the comparison with the engine are left out. Everything else is still judged.
- `unpackaged-element-url` does not see a URL that is put together at run time. Such a URL matters: a browser that loads one without a file stops at startup.
- The names in `tokenAllowlist` and `runtimeVariables` may be used without the prefix. An override may also use the variables its upstream stylesheet uses.
- A comment `// furnace-ignore: hardcoded-text` exempts its module from `hardcoded-text`.

### Accepting a warning

An entry in `validationExceptions` of `furnace.json` accepts a warning somebody has reviewed. It names the component, the check and the reason. `tag` narrows it to one element, or `file` to one file; an entry takes only one of them.

```json
{
  "validationExceptions": [
    {
      "component": "moz-my-widget",
      "check": "hardcoded-text",
      "file": "moz-my-widget-debug.mjs",
      "reason": "Developer-only panel, not shipped in a release"
    }
  ]
}
```

An error cannot be accepted.

## Typing files

```sh
npx fireforge furnace types
npx fireforge furnace types --check
```

`furnace types` writes the files that two keys of `furnace.json` name. They give types to code that imports a component module or creates its element.

- `typecheckJsconfig` names one or more `jsconfig.json` files that exist. Each gets a `compilerOptions.paths` entry per component module, from its chrome URL to its source. Your other entries stay.
- `typecheckTagMap` names a declaration file that Furnace owns as a whole. It adds each registered element to `HTMLElementTagNameMap` when its module exports its class.

A path that starts with `engine/` means that engine file: under `engine/` in patch mode and under `src/` in source mode. Any other path is relative to the project.

`--check` writes nothing and fails when a file is out of date. `typecheck`, `furnace validate` and `doctor` report such a file too.
