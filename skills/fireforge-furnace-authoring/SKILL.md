---
name: fireforge-furnace-authoring
description: Create, override, rename, or remove Furnace MozLitElement UI components under components/ and furnace.json, then regenerate types and validate deterministically with FireForge.
---

# Authoring Furnace UI Components

Furnace deterministically deploys (`furnace apply`), validates (`furnace validate`), checks status (`furnace status`), and generates TypeScript/JSConfig bindings (`furnace types`). Create, override, rename, and remove component source files directly.

## 1. Creating a custom component (`moz-<name>`)

1. Pick a valid custom-element tag matching `/^[a-z][a-z0-9]*(-[a-z0-9]+)+$/` (e.g. `moz-acme-chip`).
2. Create `components/custom/<tag>/`:
   - `<tag>.mjs` extending `MozLitElement` (imported from `chrome://global/content/lit-utils.mjs`) with `html` from `chrome://global/content/vendor/lit.all.mjs`, exporting the class, and calling `customElements.define("<tag>", ClassName)`.
   - `<tag>.css` using project design tokens (no raw hardcoded hex/rgb colors) and `:host` scoping.
   - Optional `<tag>.ftl` when `localized: true` (unless using `sharedFtl`).
   - Add the project's SPDX license header to every new file.
3. Add the entry under `"custom"` in `furnace.json`:
   ```json
   "moz-acme-chip": {
     "description": "Short purpose description",
     "targetPath": "toolkit/content/widgets/moz-acme-chip",
     "register": true,
     "localized": false
   }
   ```
   Set `"kind": "library"` and `"register": false` for shared non-element helper modules.
4. Regenerate typing files:
   ```bash
   npx fireforge furnace types
   ```

## 2. Overriding a stock Firefox component

1. Inspect the stock widget files via `npx fireforge upstream <path>` (default upstream location: `toolkit/content/widgets/<tag>/`).
2. Copy the files you intend to replace into `components/overrides/<tag>/` (for CSS-only overrides, copy only the `.css` files and set `"type": "css-only"`; use `"type": "full"` when overriding JS/Fluent as well).
3. Register the override under `"overrides"` in `furnace.json`:
   ```json
   "moz-button": {
     "type": "css-only",
     "description": "Why this stock widget is overridden",
     "basePath": "toolkit/content/widgets/moz-button",
     "baseVersion": "140.9.0esr"
   }
   ```

## 3. Renaming or removing a component

- **Rename:** Move `components/custom/<old>` to `components/custom/<new>`, update filenames, class name, `customElements.define(...)`, `chrome://global/content/elements/<old>.*` imports, `furnace.json` keys/composes, and tests.
- **Remove:** Delete `components/custom/<tag>` (or `components/overrides/<tag>`), remove its entry from `furnace.json`, and remove any manual lines for it if your checkout overrides `src/toolkit/content/jar.mn` or `src/toolkit/content/customElements.js`.
- Always run `npx fireforge furnace types` after any rename or removal.

## 4. Deterministic verification

```bash
npx fireforge furnace types --check
npx fireforge furnace apply --dry-run
npx fireforge furnace validate
```

In source mode, `fireforge build`, `fireforge test`, and `fireforge check` deploy components automatically into leased workspaces.
