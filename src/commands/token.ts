// SPDX-License-Identifier: EUPL-1.2
import { defineCommand, lockOptions, lockWaitMs, opt } from '../cli/command.js';
import type { CommandContext } from '../cli/context.js';
import { loadFurnaceConfig } from '../furnace/config.js';
import { FireForgeError } from '../kernel/errors.js';
import { exists } from '../kernel/fs.js';
import { type OwnedFiles, ownedFiles } from '../mode/changes.js';
import { withOwnedRead } from '../mode/workspace.js';
import { loadProject, type Project } from '../project/project.js';
import { lintTokens, measureCoverage } from '../tokens/lint.js';
import { type TokenSettings, tokenSettings } from '../tokens/model.js';

/** The project's token file and conventions. */
interface TokenTarget {
  project: Project;
  /** Engine path of the token file. */
  path: string;
  settings: TokenSettings;
}

async function target(ctx: CommandContext): Promise<TokenTarget> {
  const project = await loadProject(ctx.cwd, ctx.env);
  const furnace = (await exists(project.paths.furnace))
    ? await loadFurnaceConfig(project)
    : undefined;
  const settings = tokenSettings(furnace, project.config.binaryName);
  return { project, path: settings.file, settings };
}

/** Runs `judge` over the files the project owns, held still for the duration. */
function withOwnedFiles<T>(
  { project }: TokenTarget,
  wait: { command: string; waitLock: number | undefined },
  judge: (owned: OwnedFiles) => Promise<T>
): Promise<T> {
  const options = { command: wait.command, waitMs: lockWaitMs(wait.waitLock) };
  return withOwnedRead(project, options, async () => judge(await ownedFiles(project)));
}

const lint = defineCommand({
  name: 'lint',
  summary: 'Check themed blocks against the base block and token references against declarations',
  options: { ...lockOptions },
  json: true,
  run: async (ctx, _args, opts) => {
    const tokens = await target(ctx);
    const { filesScanned, findings } = await withOwnedFiles(
      tokens,
      { command: 'token lint', waitLock: opts.waitLock },
      (owned) => lintTokens(tokens.path, owned, tokens.settings)
    );
    for (const finding of findings) {
      ctx.out.line(`${finding.file}:${finding.line} [${finding.check}] ${finding.message}`);
    }
    ctx.out.line(`${filesScanned} stylesheet(s) scanned`);
    ctx.out.json({ filesScanned, findings: findings.map((finding) => ({ ...finding })) });
    if (findings.length > 0) {
      throw new FireForgeError(
        'token-lint-failed',
        `Token lint found ${findings.length} finding(s).`,
        {
          hint: 'Fix each finding in the project token file as its message says.',
        }
      );
    }
  },
});

const coverage = defineCommand({
  name: 'coverage',
  summary: 'Measure how much of the owned stylesheets uses project tokens',
  options: {
    min: opt.integer('Fail when coverage is below this percentage', {
      min: 0,
      max: 100,
      valueName: 'percent',
    }),
    ...lockOptions,
  },
  json: true,
  run: async (ctx, _args, opts) => {
    const tokens = await target(ctx);
    const report = await withOwnedFiles(
      tokens,
      { command: 'token coverage', waitLock: opts.waitLock },
      (owned) => measureCoverage(tokens.path, owned, tokens.settings)
    );
    for (const file of report.files) {
      ctx.out.line(
        `${file.file}  tokens ${file.tokenUsages} | allowlisted ${file.allowlisted} | unknown ${file.unknownVars} | raw colors ${file.rawColors}`
      );
    }
    for (const name of report.foreignDeclarations) {
      ctx.out.line(`token file declares ${name}, which is outside the project prefix`);
    }
    ctx.out.line(
      `Token coverage ${report.percent}%: ${report.tokenUsages} tokens, ${report.rawColors} raw colors, ${report.unknownVars} unknown variables in ${report.files.length} stylesheet(s)`
    );
    ctx.out.json({ ...report, files: report.files.map((file) => ({ ...file })) });
    if (opts.min !== undefined && report.percent < opts.min) {
      throw new FireForgeError(
        'token-coverage-low',
        `Token coverage ${report.percent}% is below ${opts.min}%.`,
        {
          hint: 'Replace the raw colors and unknown variables listed above with project tokens.',
        }
      );
    }
  },
});

export const token = defineCommand({
  name: 'token',
  summary: 'Design tokens: lint and coverage',
  group: 'Authoring',
  subcommands: [lint, coverage],
});
