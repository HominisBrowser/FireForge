<!-- SPDX-License-Identifier: EUPL-1.2 -->

# Authoring: tokens, registration, wiring

Firefox uses a new file only when a build manifest lists it, and a new token only when the token file declares it. You make these edits by hand. FireForge checks them.

Four short playbooks in the package describe the steps. They are written for coding agents and useful to people:

| Playbook in `skills/`                  | Covers                                                            |
| -------------------------------------- | ----------------------------------------------------------------- |
| `fireforge-register-and-wire/SKILL.md` | Listing files in build manifests, and loading scripts in a window |
| `fireforge-design-tokens/SKILL.md`     | Adding and theming design tokens                                  |
| `fireforge-furnace-authoring/SKILL.md` | Creating, overriding, renaming and removing Furnace components    |
| `fireforge-negative-controls/SKILL.md` | Proving that a test fails when the behaviour it guards is broken  |

## Build-manifest registration and chrome wiring

| File                                  | Manifest                                   |
| ------------------------------------- | ------------------------------------------ |
| Scripts, styles and markup of windows | `jar.mn`                                   |
| `.sys.mjs` modules                    | `moz.build`                                |
| Tests                                 | `browser.toml`, `xpcshell.toml` and others |

Furnace registers its components itself.

In source mode an upstream manifest needs an [override](source-workflow.md#declaring-an-upstream-file-override) before you edit it.

These checks find mistakes:

- `lint` reports an entry for a file that does not exist (`dangling-registration`) and a module that no `moz.build` installs where its resource URL looks (`unregistered-system-module`).
- `build` warns about changed front-end files that nothing packages.
- `test` refuses a test file that no manifest lists.

## Design tokens: `token`

A design token is a CSS custom property, such as `--mybrowser-space-small`. The project declares its tokens in one token file and uses them everywhere else.

```sh
npx fireforge token lint
npx fireforge token coverage --min 80
```

`token lint` finds two faults:

- `token-lockstep`: a themed block of the token file, such as `@media (prefers-color-scheme: dark)`, declares a token that the base `:root` block does not. In every other theme that token is empty.
- `token-undeclared`: a stylesheet uses a project token that nothing declares, and gives no fallback.

`token coverage` measures how much of the project's stylesheets uses tokens. It divides the uses of project tokens by those uses plus raw colours and unknown custom properties. The names in `runtimeVariables` and `tokenAllowlist` count as neither. `--min <percent>` fails below that share.

Both judge the stylesheets the project creates or changes and those its Furnace components deploy. A component's stylesheet is judged as deployed, with its [fragments](furnace.md#shared-css-fragments) in place, so a line number counts in that text.

[`check`](quality.md#check) runs `token lint`. It does not run `token coverage`.

Two keys of `furnace.json` name the tokens:

- `tokenFile` is the engine path of the token file. The default is `browser/themes/shared/<binaryName>-tokens.css`.
- `tokenPrefix` is what every project token starts with. The default is `--<binaryName>-`.

A token may also be declared in the stylesheet that uses it, or in one that loads beside it: two stylesheets linked from one document, or one that imports the other. `tokenSiblingSheets` names pairs that no link shows. `runtimeVariables` and `tokenAllowlist` list custom properties that need no declaration ([configuration.md](configuration.md#furnacejson)).

The lint rules `raw-color-value`, `token-prefix-violation` and `token-scale` judge the stylesheets you change ([quality.md](quality.md#rules)). The token file is where raw colours belong, so name it in [`patchLint.rawColorAllowlist`](quality.md#raw-colours).

## Making the playbooks available to an agent

The playbooks lie in `node_modules/@hominis/fireforge/skills/`. Coding agents do not look there, so connect them in one of two ways:

- **Refer to them** by path from a skill or an instruction file of the project, such as `.claude/skills/<name>/SKILL.md` or `CLAUDE.md`. Choose this when the project has its own rules on the subject.
- **Link them** into the directory the agent reads. The agent then finds each by its description, and you can call it by name, such as `/fireforge-register-and-wire` in Claude Code:

  ```sh
  mkdir -p .claude/skills
  ln -s ../../node_modules/@hominis/fireforge/skills/fireforge-register-and-wire .claude/skills/
  ```

Do not do both for one playbook, or the agent finds two skills for one task. Either way the text is that of the installed version.
