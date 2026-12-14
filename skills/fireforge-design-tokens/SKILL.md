---
name: fireforge-design-tokens
description: Add, inspect, or modify CSS design tokens in a FireForge project while preserving theme lockstep, verified deterministically with fireforge token lint and coverage.
---

# Authoring Design Tokens in FireForge

FireForge deterministically enforces theme lockstep (`token-lockstep`), undeclared references (`token-undeclared`), and token coverage (`fireforge token lint` and `fireforge token coverage`). Edit the project's token stylesheet directly.

## 1. Locate the token file and prefix

Check `furnace.json` for:

- `tokenFile` (defaults to `browser/themes/shared/<binaryName>-tokens.css` under `src/` in source mode or `engine/` in patch mode).
- `tokenPrefix` (defaults to `--<binaryName>-`).
- `tokenAllowlist`, `runtimeVariables`, `platformPrefixes`, and `tokenSiblingSheets`.

## 2. Adding or updating a token

1. Read the token file to see its existing category banner comments (`/* === Spacing === */`) and themed blocks (`@media (prefers-color-scheme: dark)`, `:root[data-theme="dark"]`, `:root[data-theme="light"]`, or skin variants).
2. Add the declaration in the base `:root { ... }` block using the project prefix:
   - **Static / platform-adaptive values** (spacing, radii, `light-dark(...)`, or `var(--...)` pointing to adaptive tokens): declare in base `:root` only.
   - **Explicit light/dark overrides**: declare the light default in base `:root`, and mirror the dark value in `@media (prefers-color-scheme: dark) { :root { ... } }` and any explicit `:root[data-theme="dark"]` / `:root[data-theme="light"]` blocks present in the file.
3. Never declare a custom property in a themed block (`@media (prefers-color-scheme: dark)` or `:root[...]`) without also declaring it in the base `:root` block — `token-lockstep` fails on theme-only declarations.

## 3. Deterministic verification

```bash
npx fireforge token lint
npx fireforge token coverage
```

Both checks also run automatically inside `fireforge check` and `fireforge gate`.
