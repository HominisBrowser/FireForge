// SPDX-License-Identifier: EUPL-1.2
/**
 * A lint run: every rule over the owned changes, then the groups' waivers,
 * then one sorted report. The strict typing pass is also offered alone, for
 * `typecheck`, judged and waived the same way.
 */
import type { FireForgeConfig } from '../config/schema/index.js';
import type { ChangeSet } from '../project/changes.js';
import { type CheckJsInput, checkOwnedJs } from './checkjs.js';
import { loadOwnedFiles, type OwnedFiles } from './input.js';
import type { LintReport } from './report.js';
import {
  type Draft,
  type EngineReader,
  type Finding,
  isTestFile,
  type Rule,
  type RuleContext,
  runRule,
  type TokenPolicy,
} from './rule.js';
import { cssRules } from './rules/css.js';
import { javascriptRules } from './rules/javascript.js';
import { licenseRules } from './rules/license.js';
import { policyRules } from './rules/policy.js';
import { registrationRules } from './rules/registration.js';
import { sizeRules } from './rules/size.js';
import { applyWaivers } from './waivers.js';

function checkJsInput(context: RuleContext): CheckJsInput {
  return {
    owned: context.owned,
    engine: context.engine,
    lint: context.config.patchLint,
    projectRoot: context.projectRoot,
    cacheDir: context.cacheDir,
    complete: context.complete,
    selected: context.selected,
  };
}

const checkJs: Rule = {
  id: 'checkjs-type-error',
  severity: 'error',
  async check(context) {
    if (!context.config.patchLint.checkJs) return [];
    const found = await checkOwnedJs(checkJsInput(context));
    const said = new Set(found.map(({ path, line, message }) => `${path}:${line} ${message}`));
    for (const draft of (await context.testTypes) ?? []) {
      const { path, line, message } = draft;
      // The two passes say the same about most errors.
      if (said.has(`${path}:${line} ${message}`)) continue;
      found.push({
        ...draft,
        group: path === undefined ? undefined : context.owned.get(path)?.group,
      });
    }
    return found;
  },
};

/** Every rule; the report sorts findings by group, path, line and rule. */
export const RULES: readonly Rule[] = [
  ...licenseRules,
  ...javascriptRules,
  ...cssRules,
  ...sizeRules,
  ...registrationRules,
  checkJs,
  ...policyRules,
];

/** What {@link runLint} needs besides the changes, the reader and the configuration. */
export interface LintOptions {
  /** Absolute project root: shims and policy documents are project-relative. */
  readonly projectRoot: string;
  /**
   * The groups apply one after another (a patch queue), so a group must not
   * reference a file a later group creates.
   */
  readonly sequential?: boolean;
  /** Design-token naming for `token-prefix-violation`. */
  readonly tokens?: TokenPolicy;
  /** Engine-relative paths (files or directories) to report on; findings about groups always surface. */
  readonly paths?: readonly string[];
  /** Directory of the TypeScript result cache; without it nothing is cached. */
  readonly cacheDir?: string;
  /**
   * Asks the `typecheck.projects` about owned test files, which
   * `checkjs-type-error` then reports beside its own findings. Not asked while
   * that rule or `checkJsTestFiles` is off.
   */
  readonly testTypes?: ((tests: readonly string[]) => Promise<readonly Draft[]>) | undefined;
  /**
   * Engine paths of deployed component files whose sources `furnace
   * validate` judges for the content rules both would otherwise run.
   */
  readonly components?: readonly string[];
}

/**
 * Whether a path is one of `paths` or lies under one.
 *
 * @param paths - Engine-relative files or directories
 */
export function under(paths: readonly string[]): (path: string) => boolean {
  const prefixes = paths.map((path) => path.replace(/\/+$/, ''));
  return (path) => prefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

/** Starts the question to the `typecheck.projects`: their compiler works while the rules run. */
function askTestTypes(
  owned: OwnedFiles,
  selected: (path: string) => boolean,
  config: FireForgeConfig,
  { testTypes }: LintOptions
): RuleContext['testTypes'] {
  const { checkJs: on, checkJsTestFiles, rules } = config.patchLint;
  if (testTypes === undefined || !on || !checkJsTestFiles || rules?.[checkJs.id] === 'off')
    return undefined;
  const tests = owned
    .all()
    .map((file) => file.path)
    .filter((path) => isTestFile(path) && selected(path));
  if (tests.length === 0) return undefined;
  const answer = testTypes(tests);
  // The rule that awaits the answer reports its failure, unless another rule fails first.
  answer.catch(() => undefined);
  return answer;
}

async function contextFor(
  changes: ChangeSet,
  engine: EngineReader,
  config: FireForgeConfig,
  options: LintOptions
): Promise<RuleContext> {
  const owned = await loadOwnedFiles(changes);
  const selected =
    options.paths === undefined || options.paths.length === 0 ? () => true : under(options.paths);
  return {
    changes,
    owned,
    engine,
    config,
    projectRoot: options.projectRoot,
    sequential: options.sequential ?? false,
    tokens: options.tokens,
    cacheDir: options.cacheDir,
    selected,
    testTypes: askTestTypes(owned, selected, config, options),
    complete: options.paths === undefined || options.paths.length === 0,
    component: under(options.components ?? []),
  };
}

function compare(a: Finding, b: Finding): number {
  const key = (finding: Finding): string =>
    [
      finding.group ?? '',
      finding.path ?? '',
      String(finding.line ?? 0).padStart(8, '0'),
      finding.rule,
    ].join('\0');
  return key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
}

/** Applies `patchLint.rules` to the waiver notices, which no rule's run produced. */
function configured(config: FireForgeConfig, finding: Finding): Finding[] {
  const severity = config.patchLint.rules?.['lint-ignore-removable'];
  if (finding.rule !== 'lint-ignore-removable' || severity === undefined) return [finding];
  return severity === 'off' ? [] : [{ ...finding, severity }];
}

/**
 * Runs every rule over the owned changes and applies the groups' waivers.
 *
 * @param changes - The owned changes, from either mode
 * @param engine - Reads engine files around them
 * @param config - The project configuration
 * @throws FireForgeError when checkJs is on and TypeScript or a configured shim is missing
 */
export async function runLint(
  changes: ChangeSet,
  engine: EngineReader,
  config: FireForgeConfig,
  options: LintOptions
): Promise<LintReport> {
  const context = await contextFor(changes, engine, config, options);
  const findings: Finding[] = [];
  try {
    for (const rule of RULES) findings.push(...(await runRule(rule, context)));
  } finally {
    // A rule that fails leaves no compiler at work behind it. What the answer says is its rule's to report.
    await context.testTypes?.catch(() => undefined);
  }
  const outcome = applyWaivers(changes, findings);
  const selected = (finding: Finding): boolean =>
    finding.path === undefined || context.selected(finding.path);
  return {
    findings: outcome.kept
      .filter(selected)
      .flatMap((finding) => configured(config, finding))
      .sort(compare),
    suppressed: outcome.suppressed.filter(selected).sort(compare),
    waivers: outcome.waivers,
  };
}

/**
 * The strict typing pass alone (`checkjs-type-error`), with the severity
 * and waivers `lint` applies to it. Nothing when `patchLint.checkJs` is off.
 *
 * @param changes - The owned changes
 * @param engine - Reads the targets of a reviewed `paths` mapping
 * @param config - The project configuration
 * @param options - The project root and cache directory
 * @throws FireForgeError when TypeScript or a configured shim is missing
 */
export async function checkOwnedTypes(
  changes: ChangeSet,
  engine: EngineReader,
  config: FireForgeConfig,
  options: Pick<LintOptions, 'projectRoot' | 'cacheDir'>
): Promise<Finding[]> {
  if (!config.patchLint.checkJs) return [];
  const context = await contextFor(changes, engine, config, options);
  const findings = await runRule(checkJs, context);
  return applyWaivers(changes, findings)
    .kept.filter((finding) => finding.rule === checkJs.id)
    .sort(compare);
}
