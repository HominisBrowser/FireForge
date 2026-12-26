<!-- SPDX-License-Identifier: EUPL-1.2 -->

# FireForge documentation

Start with [getting-started.md](getting-started.md). `fireforge <command> --help` lists every option of a command. These pages explain what an option list cannot.

Every command takes `-v` or `--verbose` for debug output. `fireforge version` prints the version.

## Using FireForge

| Page                                     | Covers                                                                  |
| ---------------------------------------- | ----------------------------------------------------------------------- |
| [getting-started.md](getting-started.md) | From an empty directory to a running fork, and the daily loop           |
| [source-workflow.md](source-workflow.md) | Source mode: files under `src/`, overrides, exporting, rebasing         |
| [patch-workflow.md](patch-workflow.md)   | Patch mode: applying and building an exported patch queue               |
| [authoring.md](authoring.md)             | Build manifests, design tokens, playbooks for coding agents             |
| [furnace.md](furnace.md)                 | UI components: layout, deployment, checks, typing files                 |
| [quality.md](quality.md)                 | `lint` with its rules and waivers, policy, `typecheck` and `check`      |
| [testing.md](testing.md)                 | `test`: running tests, the verdict, hanging tests, negative controls    |
| [gate.md](gate.md)                       | `gate`: judging a commit, a red or blocked gate, deep runs, scenes      |
| [workspaces.md](workspaces.md)           | Where builds happen: worktrees, the workspace pool, locks, disk use     |
| [configuration.md](configuration.md)     | Every key of `fireforge.json`, `furnace.json` and `host.json`; releases |
| [migrating.md](migrating.md)             | Moving a project to a newer FireForge                                   |

## For scripts and CI

| Page                                   | Covers                                                  |
| -------------------------------------- | ------------------------------------------------------- |
| [exit-codes.md](exit-codes.md)         | Every exit code and what it means                       |
| [machine-output.md](machine-output.md) | The `--json` document and the `FIREFORGE-VERDICT:` line |

Changes between versions are in [`../CHANGELOG.md`](../CHANGELOG.md). Contributors read [`../contributing/architecture.md`](../contributing/architecture.md).
