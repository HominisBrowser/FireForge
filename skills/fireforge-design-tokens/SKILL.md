---
name: fireforge-design-tokens
description: Add, change or theme the CSS design tokens of a FireForge project, and check them with fireforge token lint.
---

# Design tokens

A design token is a CSS custom property that the project declares in its token file. Edit that file by hand.

## 1. Find the file and the prefix

`furnace.json` names them. Without these keys the defaults apply:

- `tokenFile`: `browser/themes/shared/<binaryName>-tokens.css`. It is an engine path, so the file lies under `src/` in source mode.
- `tokenPrefix`: `--<binaryName>-`

`binaryName` is in `fireforge.json`.

## 2. Add or change a token

1. Declare the token in the base `:root` block, beside tokens of its kind. Start its name with the prefix.
2. If its value differs by theme, repeat it in each themed block of the file, such as `@media (prefers-color-scheme: dark)` and `:root[data-theme="dark"]`. A value written with `light-dark()` or taken from another themed token needs no repeat.

Never declare a token only in a themed block.

The token file is the one stylesheet that holds raw colours. `lint` reports them (`raw-color-value`) unless `patchLint.rawColorAllowlist` in `fireforge.json` names the file.

## 3. Check

```bash
npx fireforge token lint
```

- `token-lockstep`: a themed block declares a token that the base `:root` block does not. Add it to the base block.
- `token-undeclared`: a stylesheet uses a token that nothing declares. Correct the name or declare it. If a script sets it at run time, add it to `runtimeVariables` in `furnace.json`.

`fireforge check` and the gate run `token lint` too. `fireforge token coverage` measures how much the stylesheets use tokens. Neither of them runs it.
