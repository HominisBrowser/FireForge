// SPDX-License-Identifier: EUPL-1.2
/**
 * Every top-level command, in the order the root help lists them. A command
 * lives in its own file here, declares itself with `defineCommand`, and calls
 * one feature function.
 */
import type { Command } from '../cli/command.js';
import type { ProgramSpec } from '../cli/program.js';
import { cliVersion, issuesUrl } from '../cli/version.js';
import { register, wire } from './authoring.js';
import { build, packageCommand, run, watch } from './build.js';
import { bootstrap, download, rebase } from './engine.js';
import { furnace } from './furnace.js';
import { gate } from './gate.js';
import { config, doctor, setup, version, worktree } from './project.js';
import { check, control, lint, scenes, status, typecheck, verify } from './quality.js';
import {
  exportCommand,
  importCommand,
  mergeDriver,
  override,
  restore,
  upstream,
} from './source.js';
import { test } from './test.js';
import { token } from './token.js';
import { workspace } from './workspace.js';

export const commands: readonly Command[] = [
  // Project
  setup,
  config,
  rebase,
  doctor,
  // Engine
  download,
  bootstrap,
  workspace,
  worktree,
  // Daily
  status,
  lint,
  typecheck,
  verify,
  check,
  build,
  run,
  test,
  control,
  gate,
  scenes,
  watch,
  packageCommand,
  exportCommand,
  // Patches
  importCommand,
  // Source
  override,
  restore,
  upstream,
  mergeDriver,
  // Authoring
  register,
  wire,
  token,
  // Components
  furnace,
  version,
];

/** The `fireforge` program. */
export const program: ProgramSpec = {
  name: 'fireforge',
  description: 'Maintain a Firefox fork: source, patches, quality rules, builds and tests',
  version: cliVersion,
  commands,
  issuesUrl,
};
