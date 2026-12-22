<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Authoring: tokens, registration, wiring

FireForge enforces conventions for design tokens, build manifests, and chrome wiring via static checks (`token lint`, `token coverage`, `lint`, `furnace validate`, `check`) and ships concise agent skill playbooks under `skills/` explaining how to edit those files directly:

- `skills/fireforge-design-tokens/SKILL.md` — adding and theming CSS custom properties in the token file
- `skills/fireforge-register-and-wire/SKILL.md` — registering files in `jar.mn`, `moz.build`, and test manifests, and wiring chrome subscripts / DOM fragments
- `skills/fireforge-furnace-authoring/SKILL.md` — creating, overriding, renaming, and removing Furnace components under `components/`
- `skills/fireforge-negative-controls/SKILL.md` — writing minimal negative-control diffs

In source mode, declare an override record (`fireforge override <path> --classification registration`) before editing an upstream build manifest or chrome file ([source-workflow.md](source-workflow.md#declaring-an-upstream-file-override)).

### Making the playbooks available to an agent

Installing the package registers nothing. The playbooks are files under `node_modules/@hominis/fireforge/skills/`, and coding agents do not look for skills there. A project connects them in one of two ways:

- **Refer to them** from a skill or an instruction file of the project (`.claude/skills/<name>/SKILL.md`, `CLAUDE.md`), by path. The project's own skill then decides when it applies and adds its own rules, and the playbook supplies the mechanics. Prefer this where the project has rules of its own on the subject.
- **Link them** into the directory the agent reads, which makes each a skill of its own that the agent finds by its description, and that a person can call by name (`/fireforge-register-and-wire` in Claude Code):

  ```sh
  mkdir -p .claude/skills
  ln -s ../../node_modules/@hominis/fireforge/skills/fireforge-register-and-wire .claude/skills/
  ```

Either way the text follows the installed version. Do not link a playbook that a skill of the project already refers to: the agent would find two skills for one task.

## Design tokens: `token`

A design token is a CSS custom property the project declares in one token file and uses everywhere else. The token commands read two keys of `furnace.json`:

- `tokenFile`: the engine path of the token file. Default `browser/themes/shared/<binaryName>-tokens.css`.
- `tokenPrefix`: the prefix every project token starts with. Default `--<binaryName>-`.

The token file's base `:root` block is divided into categories by banner comments, one line (`/* = Spacing = */`) or a boxed block whose first text line is the name. Themed blocks (the dark `@media (prefers-color-scheme: dark)` mirror, `:root[<variant>]` blocks) override values.

### Checking token use

```sh
npx fireforge token lint
npx fireforge token coverage --min 80
```

`token lint` runs two checks:

- `token-lockstep`: a themed block declares only tokens the base `:root` declares; otherwise every other theme resolves the token to nothing.
- `token-undeclared`: a `var(--<prefix>...)` in the token file or an owned stylesheet names a token nothing declares. Declarations in the same sheet or in a sibling sheet, a reference with a fallback, and the names in `tokenAllowlist` and `runtimeVariables` do not count.

Sibling sheets are stylesheets that load together: linked from one document (`<link rel="stylesheet">`, `<?xml-stylesheet?>`), or one `@import`ing the other. `tokenSiblingSheets` adds pairings no link shows.

`token coverage` measures how many values in the owned stylesheets come from a project token, against raw colours and custom properties nobody the project knows declares. `--min <percent>` fails below that share. Both run as steps of `fireforge check` (`token-lint`, `token-coverage`, with `check.minTokenCoverage`).

Inside owned changes, the lint rules `raw-color-value`, `token-prefix-violation` and `token-scale` enforce token use line by line ([quality.md](quality.md#rules)).

## Build-manifest registration and chrome wiring

Files Firefox packages or runs must be listed in the appropriate manifest (`jar.mn` for chrome content/skin/widgets, `moz.build` for `.sys.mjs` modules and test manifests, `browser.toml`/`xpcshell.toml` for test files). Follow `skills/fireforge-register-and-wire/SKILL.md` when adding or wiring new scripts and fragments.

Lint's `dangling-registration` and `unregistered-system-module` rules catch registrations that name missing files and modules nothing installs, and `build` audits unpackaged owned files.
