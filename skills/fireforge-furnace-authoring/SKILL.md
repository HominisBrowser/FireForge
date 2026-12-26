---
name: fireforge-furnace-authoring
description: Create, override, rename or remove the UI components (Furnace, MozLitElement) of a FireForge project under components/ and in furnace.json, and check them.
---

# Furnace components

Components lie under `components/`, and `furnace.json` lists them. Edit both by hand. FireForge copies the components into the engine and registers them.

## 1. Create a component

1. Choose a tag with a hyphen, such as `moz-acme-chip`.
2. Create `components/custom/<tag>/` with the project's license header in every file:
   - `<tag>.mjs`: import `MozLitElement` from `chrome://global/content/lit-utils.mjs` and `html` from `chrome://global/content/vendor/lit.all.mjs`. Export the class and call `customElements.define("<tag>", ClassName)`. Import by `chrome://` or `resource://` URL, never by relative path.
   - `<tag>.css`: use design tokens, not raw colours.
   - `<tag>.ftl`: only with `"localized": true`.
   - Further modules and stylesheets are named `<tag>-<part>.mjs` or `.css`. Subdirectories are not deployed.
3. Add it to `custom` in `furnace.json`:

   ```json
   "moz-acme-chip": {
     "description": "Shows one filter as a chip",
     "targetPath": "toolkit/content/widgets/moz-acme-chip",
     "register": true,
     "localized": false
   }
   ```

   Shared helpers without an element take `"kind": "library"` and `"register": false`.

The file's address in the browser is `chrome://global/content/elements/<file>`.

## 2. Override a component of Firefox

1. Look at the original: `npx fireforge upstream --list toolkit/content/widgets/<tag>`.
2. Copy each file you change: `npx fireforge upstream <path> --out components/overrides/<tag>/<file>`.
3. Add it to `overrides` in `furnace.json`:

   ```json
   "moz-button": {
     "type": "css-only",
     "description": "Rounder buttons",
     "basePath": "toolkit/content/widgets/moz-button",
     "baseVersion": "140.9.0esr"
   }
   ```

   `baseVersion` must be `firefox.version` of `fireforge.json`. Use `"type": "full"` when you override more than stylesheets.

## 3. Rename or remove a component

- **Rename**: change the directory, the file names, the class, the `define` call, the entry in `furnace.json`, `composes` of other components, every `chrome://global/content/elements/` URL and the tests.
- **Remove**: delete the directory and the entry in `furnace.json`. If the project has its own `src/toolkit/content/jar.mn` or `src/toolkit/content/customElements.js`, delete the component's lines there too.

## 4. Check

```bash
npx fireforge furnace types       # after every added, renamed or removed module
npx fireforge furnace validate
npx fireforge build --ui
```

`build`, `test`, `run` and the gate deploy the components by themselves.
