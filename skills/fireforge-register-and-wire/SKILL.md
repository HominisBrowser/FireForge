---
name: fireforge-register-and-wire
description: Register new Firefox fork files in jar.mn, moz.build, and test manifests, and wire chrome scripts into browser-main.js, browser-init.js, or browser.xhtml, verified deterministically by FireForge.
---

# Registering and Wiring Fork Files in FireForge

FireForge enforces registration and manifest ordering deterministically in `fireforge lint` and `fireforge check`. Author the manifest and chrome-wiring edits directly in `src/` instead of using a code generator.

## 1. Declare upstream files before editing

Before editing any upstream Firefox manifest or startup file (`jar.mn`, `moz.build`, `browser.toml`, `browser-main.js`, `browser-init.js`, `browser.xhtml`), claim it in source mode:

```bash
npx fireforge override <engine-relative-path>
```

Check `src/<path>` exists afterwards. Never edit an upstream file without an override record under `upstream/overrides/`.

## 2. Registering files by kind

- **Browser chrome scripts/styles/markup (`src/browser/base/content/<file>`)**
  - Edit `src/browser/base/jar.mn`.
  - Add `content/browser/<file>    (content/<file>)` matching neighboring indentation and sort order.
- **Shared browser stylesheets (`src/browser/themes/shared/<name>.css`)**
  - Edit `src/browser/themes/shared/jar.inc.mn`.
  - Add `skin/classic/browser/<name>.css    (../shared/<name>.css)` in sorted order.
- **ES modules (`src/browser/modules/<dir>/<Mod>.sys.mjs`)**
  - Edit the directory's `moz.build` (e.g., `src/browser/modules/<dir>/moz.build` or `src/browser/modules/moz.build`).
  - Add the filename to `EXTRA_JS_MODULES += [...]` in case-insensitive alphabetical order (moz.build enforces sorted lists).
  - If creating a new subdirectory `moz.build`, register the directory in the parent `moz.build`'s `DIRS += [...]`.
- **Tests (`browser_*.js`, `test_*.js`, `test_*.html`)**
  - Add a `["<filename>"]` section in byte-sorted order to the directory's manifest (`browser.toml`, `xpcshell.toml`, or `mochitest.toml`).
  - List any helper/fixture files in `support-files = [...]` or `head = "..."`.
  - If creating a new test manifest, register it in the nearest parent `moz.build` under `BROWSER_CHROME_MANIFESTS`, `XPCSHELL_TESTS_MANIFESTS`, or `MOCHITEST_MANIFESTS`.

## 3. Wiring chrome scripts into the browser window

1. Inspect neighboring entries in `src/browser/base/content/browser-main.js` (subscript/module loading), `src/browser/base/content/browser-init.js` (`_delayedStartup` / `onUnload` init & teardown hooks), and `src/browser/base/content/browser.xhtml` (`#include` directives for `.inc.xhtml` fragments).
2. Match the exact loading pattern used by neighboring fork features (lazy `ChromeUtils.defineESModuleGetters` or `Services.scriptloader.loadSubScript` where appropriate).
3. Include clean teardown in `onUnload` whenever listeners or observers are registered.

## 4. Deterministic verification

Run these commands after editing:

```bash
npx fireforge status --check
npx fireforge lint
```

`fireforge lint` verifies `unregistered-file`, `mozbuild-unsorted`, `missing-license-header`, and strict `checkJs` rules over every owned file.
