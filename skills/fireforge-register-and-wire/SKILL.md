---
name: fireforge-register-and-wire
description: Register new files of a FireForge project in jar.mn, moz.build and test manifests, and load chrome scripts from browser-main.js, browser-init.js or browser.xhtml.
---

# Registering and wiring files

Firefox uses a new file only when a manifest lists it. Edit the manifests under `src/` by hand.

## 1. Declare an upstream manifest first

Before you edit a manifest or startup file that Firefox has:

```bash
npx fireforge override <engine-path>    # such as browser/base/jar.mn
```

This copies the file to `src/<engine-path>`. If you already edited it there, move your edit aside, run the command, and put it back.

## 2. List the file

Copy the form and the order of the neighbouring lines.

| New file                            | Manifest                               | Entry                                              |
| ----------------------------------- | -------------------------------------- | -------------------------------------------------- |
| `src/browser/base/content/<file>`   | `src/browser/base/jar.mn`              | `content/browser/<file> (content/<file>)`          |
| `src/browser/themes/shared/<f>.css` | `src/browser/themes/shared/jar.inc.mn` | `skin/classic/browser/<f>.css (../shared/<f>.css)` |
| `src/browser/modules/<Mod>.sys.mjs` | `src/browser/modules/moz.build`        | `"<Mod>.sys.mjs"` in `EXTRA_JS_MODULES`            |
| A test                              | The `.toml` in the test's directory    | `["<file>"]`                                       |

- `moz.build` lists are sorted without regard to case. `lint` reports a wrong order.
- A new directory with its own `moz.build` goes into `DIRS` of the parent's `moz.build`.
- Helper files of a test go into `support-files` or `head` of the manifest.
- A new test manifest goes into the nearest `moz.build`: `browser.toml` under `BROWSER_CHROME_MANIFESTS`, `xpcshell.toml` under `XPCSHELL_TESTS_MANIFESTS`, `mochitest.toml` under `MOCHITEST_MANIFESTS`.
- Files of a Furnace component need no entry.

## 3. Load a script in the browser window

1. Load the script in `browser-main.js`, as its neighbours do.
2. Start it in `_delayedStartup` of `browser-init.js`. Remove its listeners and observers in `onUnload` there.
3. Put markup into a `.inc.xhtml` file and include it in `browser.xhtml` with `#include`.

## 4. Check

```bash
npx fireforge status --check
npx fireforge lint
npx fireforge build --ui
npx fireforge test <test-path>
```

- `status` reports an upstream file edited without an override.
- `lint` reports an entry for a missing file, an unsorted `moz.build` list, and an imported module that no `moz.build` lists.
- `lint` does not notice a missing `jar.mn` or test entry. `build` warns about a changed file that is not packaged, and `test` refuses a test that no manifest lists.
