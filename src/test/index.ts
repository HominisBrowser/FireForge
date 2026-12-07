// SPDX-License-Identifier: EUPL-1.2
/**
 * Test runs: resolving what to run, keeping the host clean around the
 * harness, running mach's test harnesses in a workspace, judging their
 * output into a verdict that a crash, a hang or a cut-off suite cannot fake,
 * and negative controls that prove the tests catch what they claim to.
 */
export {
  adoptBaselines,
  type ControlOutcome,
  type ControlResult,
  type ControlSession,
  controlSession,
  greenDispatches,
  type GreenRun,
  proveBaselines,
  runControl,
  runHeld,
  settleControls,
} from './control.js';
export { controlDiffPaths, preflightControl } from './controlDiff.js';
export { type Mutation, writeControlDiff } from './controlNew.js';
export { type ControlProof, CONTROLS_REF, readControlProofs } from './controlProofs.js';
export {
  cleanCheckout,
  controlPin,
  type ControlRun,
  readControlRuns,
  recordControlRun,
  shareControlRun,
} from './controlRecord.js';
export { gtestReport, planGtest, runGtest } from './gtest.js';
export { requireThrottle, resolveProfileFiles } from './options.js';
export {
  envAssignments,
  globBase,
  isGlob,
  normalizeRequest,
  planTests,
  refuseMissingPaths,
  type TestPlan,
  type TestRequest,
} from './plan.js';
export { describeLostPref, type LostPref, lostPrefs } from './prefPins.js';
export {
  buildIdentity,
  describeInconclusive,
  holdsPortsExclusively,
  lastFailure,
  planKey,
  runTests,
  type TestRunResult,
  validatorEnvironment,
} from './run.js';
export {
  controlReport,
  heldReport,
  refusalLines,
  refusalVerdict,
  runReport,
  type TestReport,
  writeResults,
} from './verdict.js';
