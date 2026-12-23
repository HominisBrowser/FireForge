// SPDX-License-Identifier: EUPL-1.2
/**
 * What a test run reports: the `FIREFORGE-VERDICT:` fields, the results
 * document (`--results` and `--json`), and the lines a person reads.
 */
import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import { type JsonObject, writeJson } from '../kernel/json.js';
import type { GreenSummaryRejection, HarnessVerdict, IncompleteRun } from './classify.js';
import { type ControlResult, describeLabels, type MutatedRun } from './control.js';
import {
  type ChunkResult,
  dispatchReason,
  type DispatchResult,
  type FileResult,
  skippedFiles,
  type TestRunResult,
} from './run.js';

/** `key=value` pairs for `ctx.out.verdict`. */
export type VerdictFields = Record<string, string | number | undefined>;

/** The note a passing dispatch carries when it overruled harness noise. */
function passNote(verdict: HarnessVerdict): string | undefined {
  if (verdict.kind !== 'pass') return undefined;
  if (verdict.note === 'teardown-noise-ignored') return verdict.note;
  return verdict.greenSummaryOverride === true ? 'exit-noise-ignored' : undefined;
}

function incompleteFields(incomplete: IncompleteRun | undefined): VerdictFields {
  if (incomplete === undefined) return {};
  return {
    ...(incomplete.firstUnstarted === undefined
      ? {}
      : {
          started: `${incomplete.started}/${incomplete.requested}`,
          'first-unstarted': incomplete.firstUnstarted,
          'started-source': incomplete.startedSource,
        }),
    unfinished: incomplete.unfinished?.length,
    'app-exit': incomplete.appExit,
  };
}

/**
 * The dispatch that decides the run's reason: the first with the run's
 * reason, which for a run a browser start left inconclusive is that start.
 */
function decidingDispatch(result: TestRunResult): DispatchResult | undefined {
  const deciding = startupDecides(result) ? 'harness-startup' : result.reason;
  return (
    result.dispatches.find((dispatch) => dispatchReason(dispatch.verdict) === deciding) ??
    result.dispatches[0]
  );
}

/** Whether the run is inconclusive because a browser could not start, not because the engine moved. */
const startupDecides = (result: TestRunResult): boolean =>
  result.reason === 'inconclusive' &&
  result.engineMoved === undefined &&
  result.harnessStartup !== undefined;

/**
 * The chunks of a split run that are not a pass. A run whose engine moved
 * names none: nothing of it was judged, whatever its chunks did.
 */
const redChunks = (result: TestRunResult): ChunkResult[] =>
  result.engineMoved === undefined ? (result.chunks ?? []).filter((chunk) => !chunk.pass) : [];

/**
 * Whether a dispatch's summary counted files and no assertion: xpcshell runs
 * several files in parallel and then logs one result per file, so the
 * harness's `Ran N checks` is the number of files.
 */
const countsFiles = (dispatch: DispatchResult): boolean =>
  dispatch.suite === 'xpcshell' &&
  dispatch.paths.length > 1 &&
  dispatch.verdict.checks === dispatch.files.length;

/**
 * The verdict line of a run: `PASS` or `FAIL reason=<reason>`, the summary
 * counts of a single dispatch (`files=` in place of `checks=` when the
 * harness counted files only), `shards=` and `runs=` of several, where an
 * incomplete run stopped, `note=harness-startup` and the `port=` of a browser
 * that could not start, and where its log and results are. A run split over
 * browsers says how many (`browsers=`), which chunks are not a pass
 * (`chunk=`) and where the output of the first of them alone is (`chunk-log=`).
 *
 * @param result - The run
 * @param extra - Further fields: `results=`, `control=`
 */
export function verdictFields(
  result: TestRunResult,
  extra: VerdictFields = {}
): { pass: boolean; fields: VerdictFields } {
  const perRun = result.plan.dispatches.length;
  const single = result.dispatches.length === 1 ? result.dispatches[0] : undefined;
  const deciding = result.pass ? single : decidingDispatch(result);
  const runsPassed = Array.from({ length: result.plan.repeat }, (_, index) =>
    result.dispatches
      .filter((dispatch) => dispatch.run === index + 1)
      .every((dispatch) => dispatch.verdict.kind === 'pass')
  ).filter(Boolean).length;
  const skipped = skippedFiles(result.dispatches).skipped.length;
  const skippedTasks = result.dispatches
    .flatMap((dispatch) => dispatch.files)
    .flatMap((file) => file.skippedTasks ?? []).length;
  const red = redChunks(result);
  const fields: VerdictFields = {
    reason: result.reason,
    note: startupDecides(result)
      ? 'harness-startup'
      : single === undefined
        ? undefined
        : passNote(single.verdict),
    port: startupDecides(result) ? result.harnessStartup?.port : undefined,
    [single !== undefined && countsFiles(single) ? 'files' : 'checks']: single?.verdict.checks,
    unexpected: single?.verdict.unexpected,
    skipped: skipped > 0 ? skipped : undefined,
    'skipped-tasks': skippedTasks > 0 ? skippedTasks : undefined,
    shards:
      perRun > 1 && result.plan.repeat === 1
        ? `${result.dispatches.filter((dispatch) => dispatch.verdict.kind === 'pass').length}/${perRun}`
        : undefined,
    runs: result.plan.repeat > 1 ? `${runsPassed}/${result.plan.repeat}` : undefined,
    ...incompleteFields(deciding?.verdict.incomplete),
    shuffle: result.plan.shuffle,
    'orphans-reaped': result.reaped > 0 ? result.reaped : undefined,
    browsers: result.chunks?.length,
    chunk: red.length > 0 ? red.map((chunk) => chunk.index).join(',') : undefined,
    'chunk-log': red[0]?.log,
    log: result.log,
    ...extra,
  };
  return { pass: result.pass, fields };
}

/**
 * The verdict line of a negative control: the mutated run's line with
 * `control=`, or the baseline's when the mutation was never applied.
 *
 * @param control - The control
 * @param extra - Further fields
 */
function controlVerdictFields(
  control: ControlResult,
  extra: VerdictFields = {}
): { pass: boolean; fields: VerdictFields } {
  const run = control.mutated ?? control.baseline;
  const base = run === undefined ? { fields: extra } : verdictFields(run, extra);
  return {
    pass: control.outcome === 'caught',
    fields: {
      ...base.fields,
      reason:
        control.outcome === 'caught'
          ? undefined
          : control.outcome === 'inconclusive'
            ? 'inconclusive'
            : `control-${control.outcome}`,
      baseline: control.baselineFrom,
      control: control.outcome,
      via: control.via,
      'control-red': control.outcome === 'wrong-red' ? redNames(control) : undefined,
      'control-red-msg': control.outcome === 'wrong-red' ? redMessage(control) : undefined,
      'control-restore-build': control.restoreBuild,
    },
  };
}

/** Red test functions a verdict line names before it counts the rest. */
const NAMED_REDS = 5;

/** The test functions (or, where the harness names none, the messages) a mutated run went red at. */
function redNames(control: ControlResult): string | undefined {
  const names = [
    ...new Set(
      (control.seen ?? []).map((red) => (red.name === '' ? (red.message ?? '') : red.name))
    ),
  ].filter((name) => name !== '');
  if (names.length === 0) return undefined;
  const rest = names.length - NAMED_REDS;
  return `${names.slice(0, NAMED_REDS).join(',')}${rest > 0 ? `,+${rest}` : ''}`;
}

/** First distinct failing assertion message of a wrong-red control, clipped to one compact verdict token. */
function redMessage(control: ControlResult): string | undefined {
  const first = (control.seen ?? []).find(
    (red) => red.message !== undefined && red.message !== '' && red.message !== red.name
  );
  if (first?.message === undefined) return undefined;
  const flat = first.message.replace(/\s+/g, ' ').trim();
  return flat.length <= 160 ? flat : `${flat.slice(0, 160)}…`;
}

/**
 * The verdict line of a run refused before the harness: `reason=preflight`
 * with the refusal's class, or `lock-timeout` when it never got its lock.
 *
 * @param error - What was thrown
 */
export function refusalVerdict(error: unknown): VerdictFields {
  const code = error instanceof FireForgeError ? error.code : 'internal';
  return code === 'lock-timeout' ? { reason: 'lock-timeout' } : { reason: 'preflight', note: code };
}

/**
 * The refusal's own text, for stdout before the verdict line.
 *
 * @param error - What was thrown
 */
export function refusalLines(error: unknown): string[] {
  if (error instanceof FireForgeError) {
    return ['Preflight refused:', error.message, ...(error.hint === undefined ? [] : [error.hint])];
  }
  return ['Preflight refused:', toError(error).message];
}

/** Most reds one file lists in the results document and the lines a person reads. */
const MAX_FAILURES_PER_FILE = 10;
/** Longest assertion or message kept in either, in characters. */
const MAX_FAILURE_TEXT = 400;

function clip(text: string): string {
  return text.length <= MAX_FAILURE_TEXT ? text : `${text.slice(0, MAX_FAILURE_TEXT)}…`;
}

/** One file's reds, each clipped, and how many were left out. */
function boundedFailures(file: FileResult): {
  failures: Array<{ assertion: string; status: string; expected: string; message?: string }>;
  omitted: number;
} {
  return {
    failures: file.failures.slice(0, MAX_FAILURES_PER_FILE).map((failure) => ({
      ...failure,
      assertion: clip(failure.assertion),
      ...(failure.message === undefined ? {} : { message: clip(failure.message) }),
    })),
    omitted: Math.max(0, file.failures.length - MAX_FAILURES_PER_FILE),
  };
}

function verdictJson(verdict: HarnessVerdict): JsonObject {
  return {
    kind: verdict.kind,
    ...(verdict.checks === undefined ? {} : { checks: verdict.checks }),
    ...(verdict.unexpected === undefined ? {} : { unexpected: verdict.unexpected }),
    ...(verdict.signature === undefined ? {} : { signature: { ...verdict.signature } }),
    ...(verdict.failureLine === undefined ? {} : { failureLine: verdict.failureLine }),
    ...(verdict.failureBlocks === undefined
      ? {}
      : { failureBlocks: verdict.failureBlocks.map(clip) }),
    ...(verdict.note === undefined ? {} : { note: verdict.note }),
    ...(verdict.greenSummaryRejected === undefined
      ? {}
      : { greenSummaryRejected: { ...verdict.greenSummaryRejected } }),
    ...(verdict.incomplete === undefined ? {} : { incomplete: { ...verdict.incomplete } }),
  };
}

/**
 * The results document of a run: every dispatch with its verdict, every
 * test file with whether it started and finished, its status and its reds,
 * and the run-level summary.
 */
function resultsDocument(result: TestRunResult): JsonObject {
  const files = result.dispatches.flatMap((dispatch) => dispatch.files);
  return {
    verdict: result.pass ? 'pass' : 'fail',
    pass: result.pass,
    ...(result.reason === undefined ? {} : { reason: result.reason }),
    log: result.log,
    tree: result.tree,
    tests: result.plan.tests.map((test) => ({ ...test })),
    ...(result.chunks === undefined
      ? {}
      : { chunks: result.chunks.map((chunk) => ({ ...chunk })) }),
    dispatches: result.dispatches.map((dispatch) => ({
      run: dispatch.run,
      index: dispatch.index,
      ...(dispatch.chunk === undefined ? {} : { chunk: dispatch.chunk }),
      suite: dispatch.suite,
      paths: dispatch.paths,
      exitCode: dispatch.exitCode,
      attempts: dispatch.attempts,
      verdict: verdictJson(dispatch.verdict),
    })),
    files: files.map(({ tasks, ...file }) => {
      const { failures, omitted } = boundedFailures(file);
      return {
        ...file,
        ...(file.message === undefined ? {} : { message: clip(file.message) }),
        ...(tasks === undefined ? {} : { tasks: tasks.map((task) => ({ ...task })) }),
        failures,
        ...(omitted > 0 ? { failuresOmitted: omitted } : {}),
      };
    }),
    summary: {
      files: files.filter((file) => file.planned).length,
      passed: files.filter(
        (file) => file.planned && file.finished && !file.unexpected && !file.skipped
      ).length,
      skipped: skippedFiles(result.dispatches).skipped.length,
      skippedTasks: files.flatMap((file) => file.skippedTasks ?? []).length,
      failed: files.filter((file) => file.finished && file.unexpected).length,
      unfinished: files.filter((file) => file.started && !file.finished).length,
      neverStarted: files.filter((file) => file.planned && !file.started).length,
      reaped: result.reaped,
    },
    ...(result.built === undefined ? {} : { built: result.built }),
    ...(result.engineMoved === undefined ? {} : { engineMoved: result.engineMoved }),
    ...(result.harnessStartup === undefined
      ? {}
      : { harnessStartup: { ...result.harnessStartup } }),
    ...(result.marionettePort === undefined ? {} : { marionettePort: result.marionettePort }),
    ...(result.validateExit === undefined ? {} : { validateExit: result.validateExit }),
    ...(result.validateFindings === undefined ? {} : { validateFindings: result.validateFindings }),
    ...(result.unstartedFile === undefined ? {} : { unstartedFile: result.unstartedFile }),
  };
}

/**
 * The results document of a negative control: its outcome, and the
 * unmutated and mutated runs.
 *
 * @param control - The control
 */
function controlDocument(control: ControlResult): JsonObject {
  return {
    verdict: control.outcome === 'caught' ? 'pass' : 'fail',
    pass: control.outcome === 'caught',
    control: control.outcome,
    ...(control.why === undefined ? {} : { why: control.why }),
    targets: control.targets,
    ...(control.seen === undefined ? {} : { seen: control.seen.map((red) => ({ ...red })) }),
    ...(control.restoreBuild === undefined ? {} : { restoreBuild: control.restoreBuild }),
    ...(control.via === undefined ? {} : { via: control.via }),
    ...(control.overlay === undefined ? {} : { overlay: control.overlay }),
    ...(control.stopped === undefined ? {} : { stopped: control.stopped }),
    ...(control.baselineFrom === undefined ? {} : { baselineFrom: control.baselineFrom }),
    ...(control.baseline === undefined ? {} : { baseline: resultsDocument(control.baseline) }),
    ...(control.mutated === undefined ? {} : { mutated: resultsDocument(control.mutated) }),
  };
}

/** Version of the results document `--results` writes. */
const RESULTS_SCHEMA_VERSION = 1;

/**
 * Writes a results document to the path `--results` names.
 *
 * @param path - The destination
 * @param document - From {@link resultsDocument} or {@link controlDocument}
 */
export async function writeResults(path: string, document: JsonObject): Promise<void> {
  await writeJson(path, { schemaVersion: RESULTS_SCHEMA_VERSION, ...document });
}

/** Why a green-looking summary was refused. */
function greenSummaryRejectedMessage(rejection: GreenSummaryRejection, exitCode: number): string {
  const evidence = [
    ...(rejection.crashLine === undefined ? [] : [`  - crash evidence: ${rejection.crashLine}`]),
    ...(rejection.exitEvidence === undefined ? [] : [`  - ${rejection.exitEvidence}`]),
    ...(rejection.neverStarted.length === 0
      ? []
      : [`  - requested test file(s) that never started: ${rejection.neverStarted.join(', ')}`]),
    ...(rejection.neverEnded.length === 0
      ? []
      : [`  - test file(s) that started but never finished: ${rejection.neverEnded.join(', ')}`]),
  ];
  return (
    `mach exited ${exitCode} and the embedded suite summary looks green, but it was NOT treated as a pass:\n` +
    `${evidence.join('\n')}\n` +
    'A run cut short by a crash or truncation under-reports: its counts cover only the files that ran before it died.'
  );
}

/** Why a would-be pass was failed by the completeness veto. */
function incompleteRunMessage(evidence: IncompleteRun): string {
  const lines = [
    ...(evidence.firstUnstarted === undefined
      ? []
      : [
          evidence.requested > 0 && evidence.started < evidence.requested
            ? `  - only ${evidence.started} of ${evidence.requested} requested test files started${evidence.skipped === undefined ? '' : ` (${evidence.skipped} skipped)`}; the first that never started is ${evidence.firstUnstarted}`
            : `  - the raw log has no test under the requested ${evidence.firstUnstarted}`,
        ]),
    ...(evidence.unfinished === undefined
      ? []
      : [
          `  - ${evidence.unfinished.length} test file(s) started and never finished: ${evidence.unfinished.join(', ')}`,
        ]),
    ...(evidence.shutdownLine === undefined
      ? []
      : [`  - the browser shut down in the middle of a test: ${evidence.shutdownLine}`]),
    ...(evidence.appExit === undefined ? [] : [`  - the browser died of ${evidence.appExit}`]),
    ...(evidence.unexpected === undefined
      ? []
      : [`  - the suite reported ${evidence.unexpected} unexpected result(s)`]),
  ];
  return `The run is incomplete and was NOT treated as a pass:\n${lines.join('\n')}`;
}

/** What a recognized harness failure was, once its retries were spent or a test had started. */
function crashMessage(verdict: HarnessVerdict, attempts: number): string {
  const signature = verdict.signature;
  if (signature?.verdictReason === 'harness-startup') {
    return (
      `The browser could not start for the harness on all ${attempts} attempt(s), so no test ran: ${signature.line}\n` +
      'That says who else used the host, not how the tests are: another process held the port, or another ' +
      'harness reached this browser. Run again.'
    );
  }
  if (signature?.verdictReason === 'server-startup') {
    const prefix =
      attempts > 1
        ? `A mochitest server could not start on all ${attempts} attempt(s): ${signature.line}`
        : `A mochitest server failed (${signature.reason}): ${signature.line}`;
    return (
      `${prefix}\n` +
      'Another process or harness likely held or disturbed the test server port; run again.'
    );
  }
  const context =
    signature?.harnessLines === undefined
      ? ''
      : `\nHarness lines before the timeout:\n${signature.harnessLines.map((line) => `  ${line}`).join('\n')}\n` +
        'A harness in another workspace holding one of these ports can stall this one.';
  return (
    (attempts > 1
      ? `The harness failed around the tests, not in them, on all ${attempts} attempt(s).\n`
      : 'The harness failed after a test started, so it was not run again.\n') +
    `Recognized: ${signature?.reason ?? 'no recognized shape'}\nEvidence: ${signature?.line ?? '(none)'}${context}`
  );
}

/** The cause a silent SIGSEGV almost always has. */
function silentSegfaultMessage(exitCode: number): string {
  return (
    `The harness died on SIGSEGV (exit ${exitCode}) having printed nothing at all.\n` +
    'Check first: a .sys.mjs that a packaged module imports but whose EXTRA_JS_MODULES (or namespaced ' +
    'module list) registration is missing from moz.build. The module loader faults before any logging ' +
    'exists, so this is all it leaves. "fireforge lint" names a new unregistered module; an import added ' +
    'to an existing module needs "fireforge verify". Only then look for a product crash, which prints a dump.'
  );
}

/** Why nothing ran. */
function noTestsMessage(dispatch: DispatchResult): string {
  const exit =
    dispatch.exitCode === 0
      ? 'The harness exited 0, but a summary without a single test start is not a result.'
      : `The harness exited ${dispatch.exitCode} before any test started.`;
  const zero =
    dispatch.verdict.checks === 0
      ? ' The summary counted zero checks, which is also what a browser dying at startup leaves: a chrome or ' +
        'resource URL that resolves to nothing after a UI build crashes it before any output. A full ' +
        '"fireforge build" is the repair to try.'
      : '';
  return `No requested test ran. ${exit}${zero}\nRequested: ${dispatch.paths.join(', ')}`;
}

/** The harness's summary counts as a dispatch's line shows them: `files=` when it counted files only. */
function summaryCounts(dispatch: DispatchResult): string {
  const { checks, unexpected } = dispatch.verdict;
  return [
    checks === undefined ? '' : ` ${countsFiles(dispatch) ? 'files' : 'checks'}=${checks}`,
    unexpected === undefined ? '' : ` unexpected=${unexpected}`,
  ].join('');
}

const FILES_ONLY =
  '  The harness kept no per-assertion output for files it ran in parallel: files= counts the files, and a file run by itself reports its checks.';

function dispatchLines(dispatch: DispatchResult, label: string): string[] {
  const { verdict } = dispatch;
  const reason = dispatchReason(verdict);
  const lines = [
    `${reason === undefined ? 'PASS' : `FAIL ${reason}`}${summaryCounts(dispatch)}  ${label}`,
    ...(countsFiles(dispatch) ? [FILES_ONLY] : []),
  ];
  for (const file of dispatch.files) {
    const { failures, omitted } = boundedFailures(file);
    for (const failure of failures) {
      lines.push(
        `  ${file.test}: ${failure.status} (expected ${failure.expected}) ${failure.assertion}${failure.message === undefined ? '' : ` - ${failure.message}`}`
      );
    }
    if (omitted > 0) {
      lines.push(
        `  ${file.test}: ${omitted} more failure(s) not shown; the complete output has them`
      );
    }
    if (failures.length === 0 && file.unexpected && file.message !== undefined) {
      lines.push(
        `  ${file.test}: ${file.status ?? 'ended'} (expected ${file.expected ?? 'OK'}) - ${clip(file.message)}`
      );
    }
  }
  if (dispatch.silentSegfault) lines.push(silentSegfaultMessage(dispatch.exitCode));
  else if (verdict.kind === 'crash') lines.push(crashMessage(verdict, dispatch.attempts));
  else if (verdict.kind === 'no-tests') lines.push(noTestsMessage(dispatch));
  if (verdict.greenSummaryRejected !== undefined) {
    lines.push(greenSummaryRejectedMessage(verdict.greenSummaryRejected, dispatch.exitCode));
  }
  if (verdict.incomplete !== undefined && reason !== undefined)
    lines.push(incompleteRunMessage(verdict.incomplete));
  if (
    reason === 'test-failures' &&
    dispatch.files.every((file) => file.failures.length === 0 && file.message === undefined)
  ) {
    lines.push(
      ...(
        verdict.failureBlocks ?? (verdict.failureLine === undefined ? [] : [verdict.failureLine])
      ).map(clip)
    );
  }
  if (verdict.note !== undefined && reason !== undefined) lines.push(`(${verdict.note})`);
  return lines;
}

/**
 * The lines a person reads about a run: one per dispatch with its reds and
 * what its failure means.
 *
 * @param result - The run
 */
function renderRun(result: TestRunResult): string[] {
  const lines: string[] = [];
  for (const dispatch of result.dispatches) {
    const files =
      dispatch.paths.length === 1
        ? (dispatch.paths[0] ?? '')
        : `${dispatch.paths.length} ${dispatch.suite} files`;
    const where = result.plan.repeat > 1 ? `run ${dispatch.run}, ` : '';
    const chunk = dispatch.chunk === undefined ? '' : `chunk ${dispatch.chunk}, `;
    lines.push(...dispatchLines(dispatch, `${chunk}${where}${files}`));
  }
  for (const chunk of redChunks(result)) {
    const why =
      chunk.reason === 'validate'
        ? `its validator rejected what its harness produced (exit ${chunk.validateExit ?? 0})`
        : `reason=${chunk.reason ?? ''}`;
    lines.push(`Chunk ${chunk.index} did not pass (${why}); its output alone is ${chunk.log}`);
  }
  const { skipped, all } = skippedFiles(result.dispatches);
  if (skipped.length > 0) {
    lines.push(
      `${all ? 'No requested test ran: the' : 'The'} harness skipped ${all ? 'every requested file' : `${skipped.length} requested file(s)`} ` +
        `(a condition of the manifest holds for this run, or every test task was skipped), so none of their test tasks ran: ${skipped.join(', ')}`
    );
  }
  if (result.engineMoved !== undefined) {
    lines.push(
      `The engine changed while the harness ran, so the result was discarded: ${result.engineMoved.slice(0, 10).join(', ')}`
    );
  }
  if (startupDecides(result)) {
    lines.push('A browser that could not start is not a test result: the run is inconclusive.');
  }
  const byChunk = (result.chunks ?? []).some((chunk) => chunk.reason === 'validate');
  if (result.validateExit !== undefined && result.validateExit !== 0 && !byChunk) {
    lines.push(`The validator rejected what the harness produced (exit ${result.validateExit}).`);
  }
  lines.push(...(result.validateFindings ?? []).map((finding) => `  ${finding}`));
  if (result.unstartedFile !== undefined) {
    const unstarted = [
      ...new Set(
        result.dispatches.flatMap((dispatch) => dispatch.verdict.incomplete?.unstarted ?? [])
      ),
    ];
    lines.push(
      `${unstarted.length} planned test file(s) never started (listed in ${result.unstartedFile}). ` +
        `Run them with: fireforge test --unstarted ${result.unstartedFile}`
    );
  }
  return lines;
}

/** What each outcome of a control tells a person, and how a failed one ends the command. */
const CONTROL_OUTCOMES: Readonly<
  Record<
    ControlResult['outcome'],
    { line: (why: string) => string; exitCode?: ExitCode; message?: string; hint?: string }
  >
> = {
  caught: {
    line: () => 'Negative control caught: the tests went red at every expected assertion.',
  },
  missed: {
    line: () => 'Negative control MISSED: the tests stayed green with the mutation applied.',
    exitCode: ExitCode.BUILD_ERROR,
    message: 'The tests stayed green with the mutation applied',
    hint: 'Strengthen the tests until they fail on the mutation.',
  },
  'wrong-red': {
    line: (why) => `Negative control FAILED, red at the wrong assertions: ${why}`,
    exitCode: ExitCode.BUILD_ERROR,
    message:
      'The negative control went red, but not at every expected assertion of a run that ended',
    hint: 'Correct --expect when the mutation breaks what the run shows, or narrow the mutation or the tests until the expected assertions fail without a crash or a timeout.',
  },
  'baseline-red': {
    line: (why) => `Negative control FAILED, red without the mutation: ${why}`,
    exitCode: ExitCode.BUILD_ERROR,
    message: 'The negative control was not run',
    hint: 'Make the tests pass without the mutation, then run the control again.',
  },
  inconclusive: {
    line: (why) => `Negative control inconclusive: ${why}`,
    exitCode: ExitCode.INCONCLUSIVE,
    message: 'The negative control proved nothing',
    hint: 'Run the control again once the engine is quiet and no other run takes its ports.',
  },
};

/** What a control outcome tells a person, adjusted for crash-expecting controls. */
function controlOutcomeInfo(control: ControlResult): {
  line: (why: string) => string;
  exitCode?: ExitCode;
  message?: string;
  hint?: string;
} {
  if (control.expectCrash === true) {
    if (control.outcome === 'caught') {
      return { line: () => 'Negative control caught: the mutated run crashed as expected.' };
    }
    if (control.outcome === 'wrong-red') {
      return {
        line: (why) => `Negative control FAILED, did not crash as expected: ${why}`,
        exitCode: ExitCode.BUILD_ERROR,
        message: 'The negative control went red without crashing as expected',
        hint: 'Ensure the mutation triggers a process crash (not a timeout or assertion failure), or switch from --expect-crash to --expect <label>.',
      };
    }
  }
  return CONTROL_OUTCOMES[control.outcome];
}

/**
 * The line that names the reds of a caught control no label names. They say
 * something about the mutation, not that the tests missed it.
 *
 * @param control - The result of the control
 */
export function furtherReds(control: {
  outcome: ControlResult['outcome'];
  unexpected?: readonly string[] | undefined;
}): string[] {
  const { outcome, unexpected = [] } = control;
  return outcome === 'caught' && unexpected.length > 0
    ? [`Also red with the mutation: ${unexpected.join(', ')}.`]
    : [];
}

/**
 * The lines a person reads about a negative control.
 *
 * @param control - The control
 */
function renderControl(control: ControlResult): string[] {
  const runs = [
    ...(control.baseline === undefined
      ? []
      : ['Without the mutation:', ...renderRun(control.baseline)]),
    ...(control.mutated === undefined
      ? []
      : [
          control.via === 'overlay'
            ? 'With the mutation, over a clone of the application:'
            : 'With the mutation:',
          ...renderRun(control.mutated),
        ]),
    ...(control.overlay === undefined
      ? []
      : [`The control ran in the engine: ${control.overlay}.`]),
    ...(control.stopped === true
      ? [
          'The mutated run was judged at the last expected red; the rest of the test file was not run.',
        ]
      : []),
  ];
  return [...runs, ...furtherReds(control), controlOutcomeInfo(control).line(control.why ?? '')];
}

/** Everything a command reports about a finished run or control. */
export interface TestReport {
  /** For a person, on stdout. */
  lines: string[];
  /** The results document. */
  document: JsonObject;
  /** The verdict line. */
  pass: boolean;
  fields: VerdictFields;
  /** What the command ends with when it did not pass: exit 5 for a red or a failed control, 14 for inconclusive. */
  failure?: FireForgeError;
}

/**
 * The report of a finished run.
 *
 * @param result - The run
 * @param extra - Further verdict fields, such as `results=`
 */
export function runReport(result: TestRunResult, extra: VerdictFields = {}): TestReport {
  const { pass, fields } = verdictFields(result, extra);
  const failure =
    result.reason === undefined
      ? undefined
      : result.reason === 'server-startup'
        ? new FireForgeError(
            'test-inconclusive',
            'A mochitest test server could not start or answer; the run is inconclusive.',
            {
              exitCode: ExitCode.INCONCLUSIVE,
              hint: `Run the tests again; the complete output is ${result.log}.`,
            }
          )
        : result.reason === 'inconclusive'
          ? startupDecides(result)
            ? new FireForgeError(
                'test-inconclusive',
                `The browser could not start for the harness (${result.harnessStartup?.line ?? ''}); no test ran, so nothing was judged.`,
                {
                  exitCode: ExitCode.INCONCLUSIVE,
                  hint: 'Run the tests again; "fireforge workspace list" shows what else runs on this host.',
                }
              )
            : new FireForgeError(
                'test-inconclusive',
                `The engine changed while the harness ran (${(result.engineMoved ?? []).slice(0, 5).join(', ')}); the result was discarded.`,
                {
                  exitCode: ExitCode.INCONCLUSIVE,
                  hint: 'Run the tests again once the engine is quiet.',
                }
              )
          : new FireForgeError(
              'test-failure',
              `The tests did not pass (reason=${result.reason}).`,
              {
                exitCode: ExitCode.BUILD_ERROR,
                hint: `The lines above say what failed; the complete output is ${result.log}.`,
              }
            );
  return {
    lines: renderRun(result),
    document: resultsDocument(result),
    pass,
    fields,
    ...(failure === undefined ? {} : { failure }),
  };
}

/**
 * The report of a negative control. A control that failed (`missed`,
 * `wrong-red`, `baseline-red`) ends with `control-<outcome>` and exit 5; one
 * whose engine moved under it, or whose browser could not start, ends with
 * `control-inconclusive` and exit 14.
 *
 * @param control - The control
 * @param extra - Further verdict fields
 */
export function controlReport(control: ControlResult, extra: VerdictFields = {}): TestReport {
  const { pass, fields } = controlVerdictFields(control, extra);
  const { exitCode, message, hint } = controlOutcomeInfo(control);
  const detail = control.outcome === 'missed' ? '' : `: ${control.why ?? ''}`;
  const failure =
    exitCode === undefined
      ? undefined
      : new FireForgeError(`control-${control.outcome}`, `${message ?? ''}${detail}.`, {
          exitCode,
          ...(hint === undefined ? {} : { hint }),
        });
  return {
    lines: renderControl(control),
    document: controlDocument(control),
    pass,
    fields,
    ...(failure === undefined ? {} : { failure }),
  };
}

/**
 * The report of a run that had to stay green under a diff: the run's own
 * report with `control=held`. A red run ends with `control-not-held` and exit
 * 5, naming the first red (`control-red=` on the verdict line); one that
 * judged nothing stays inconclusive.
 *
 * @param held - The run under the diff
 * @param extra - Further verdict fields
 */
export function heldReport(held: MutatedRun, extra: VerdictFields = {}): TestReport {
  const { mutated: run, restoreBuild } = held;
  const report = runReport(run, extra);
  const control = run.pass
    ? 'held'
    : run.reason === 'inconclusive' || run.reason === 'server-startup'
      ? 'inconclusive'
      : 'not-held';
  const fields = { ...report.fields, control, 'control-restore-build': restoreBuild };
  const document = { ...report.document, control };
  if (control !== 'not-held') {
    const lines = run.pass ? ['The tests stayed green with the diff applied.'] : [];
    return { ...report, lines: [...report.lines, ...lines], document, fields };
  }
  const file = run.dispatches.flatMap((entry) => entry.files).find((entry) => entry.unexpected);
  const [red] = file?.failures ?? [];
  const first =
    file === undefined
      ? `reason=${run.reason ?? 'unknown'}`
      : `${file.test}, ${red === undefined ? `which ended ${file.status ?? 'unfinished'}` : describeLabels([red])}`;
  return {
    ...report,
    lines: [
      ...report.lines,
      `Not held: the tests went red with the diff applied, first at ${first}.`,
    ],
    document,
    fields: {
      ...fields,
      reason: 'control-not-held',
      'control-red': red === undefined ? undefined : red.assertion || red.message,
    },
    failure: new FireForgeError(
      'control-not-held',
      `The tests did not stay green with the diff applied: the first red is ${first}.`,
      {
        exitCode: ExitCode.BUILD_ERROR,
        hint: `The lines above say what failed; the complete output is ${run.log}.`,
      }
    ),
  };
}
