// SPDX-License-Identifier: EUPL-1.2
/**
 * `gate`: what `fireforge gate` runs on a clean committed tree besides
 * `check`: a build, declared test lanes, repeated lanes, negative controls,
 * smoke starts of the browser, and the decisions only a person can make. A
 * lane is data, not a shell line, so its environment, arguments and
 * validator are closed.
 */
import { type Infer, s, type Schema } from '../../kernel/schema.js';
import { enginePath, positive, projectPath, text, uniqueBy } from './sections.js';

/** Stands for the step's private output directory in a declared value. */
export const ARTIFACTS_PLACEHOLDER = '{artifacts}';

/**
 * Stands for a lane's output directory in a declared value, whichever of its
 * browsers reads it. A lane split over browsers gives each chunk a directory
 * of its own, which {@link ARTIFACTS_PLACEHOLDER} names; in any other entry
 * the two name the same directory.
 */
export const LANE_PLACEHOLDER = '{lane}';

const PLACEHOLDERS = [ARTIFACTS_PLACEHOLDER, LANE_PLACEHOLDER] as const;

/** The placeholder a declared path starts with, when it starts with one: alone, or before a slash. */
export const leadingPlaceholder = (value: string): string | undefined =>
  PLACEHOLDERS.find((name) => value === name || value.startsWith(`${name}/`));

const namesPlaceholder = (value: string): boolean =>
  PLACEHOLDERS.some((name) => value.includes(name));

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

/** Whether a value names a path outside the workspace: absolute, home-relative or climbing out. */
function escapesWorkspace(value: string): boolean {
  return (
    value.startsWith('/') ||
    value.startsWith('~') ||
    /=\//.test(value) ||
    /(^|[=\\/])\.\.([\\/]|$)/.test(value)
  );
}

/**
 * Environment names a declaration never sets: each selects code the run
 * executes, changes how a tool or the build reads, or is owned by FireForge.
 */
const RESERVED_ENV_PREFIXES = [
  'FIREFORGE_',
  'NODE_',
  'NPM_',
  'TSX_',
  'JITI_',
  'MOZ_',
  'MOZBUILD_',
  'MACH',
  'GIT_',
  'PYTHON',
  'PIP_',
  'UV_',
  'VIRTUAL_ENV',
  'CONDA_',
  'DYLD_',
  'LD_',
  'MALLOC',
  'CARGO',
  'RUST',
  'SCCACHE_',
  'CCACHE_',
  'XDG_',
  'LC_',
  'SSH_',
];
const RESERVED_ENV_NAMES = new Set([
  ...['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'PWD', 'OLDPWD', 'IFS', 'ENV', 'BASH_ENV'],
  ...['CDPATH', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LANGUAGE', 'TZ', 'TERM', 'DISPLAY'],
  ...['WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'MOZCONFIG', 'NODEJS', 'CBINDGEN'],
  ...['CC', 'CXX', 'CPP', 'AR', 'AS', 'LD', 'NM', 'STRIP', 'RANLIB', 'OBJCOPY', 'DSYMUTIL'],
  ...['CFLAGS', 'CXXFLAGS', 'CPPFLAGS', 'LDFLAGS', 'HOST_CC', 'HOST_CXX', 'HOST_AR'],
  ...['CLANG_PATH', 'LIBCLANG_PATH', 'WASI_SYSROOT', 'MACOS_SDK_DIR', 'WASM_CC', 'WASM_CXX'],
  'ONNX_RUNTIME',
]);

function environmentProblem(env: Record<string, string>): string | undefined {
  for (const [name, value] of Object.entries(env)) {
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(name)) {
      return `names ${name}: names are upper case letters, digits and _`;
    }
    if (RESERVED_ENV_NAMES.has(name) || RESERVED_ENV_PREFIXES.some((p) => name.startsWith(p))) {
      const hint = name === 'MOZ_UPLOAD_DIR' ? '; set uploadDir instead' : '';
      return `sets ${name}, which FireForge owns${hint}`;
    }
    if (value.length > 4096 || /[\0\r\n]/.test(value)) {
      return `sets ${name} to more than one line of at most 4096 characters`;
    }
    const leading = leadingPlaceholder(value);
    const path = leading === undefined ? value : value.slice(leading.length + 1);
    if (namesPlaceholder(path) || escapesWorkspace(path)) {
      return `sets ${name} to a path outside the run: use a workspace-relative path or start it with ${ARTIFACTS_PLACEHOLDER}`;
    }
  }
  return undefined;
}

const environment = s
  .record(s.string())
  .refine(environmentProblem)
  .describe(
    `Environment of the harness; a value starting ${ARTIFACTS_PLACEHOLDER} names a path in the run's output directory, and one starting ${LANE_PLACEHOLDER} a path in the lane's, which the chunks of a split lane share`
  );

const validator = s
  .object({
    command: s
      .array(s.string({ pattern: /^[^\0]+$/, format: 'a non-empty argument' }), { min: 1 })
      .describe(
        `Argument vector: node <script> or a committed script; ${ARTIFACTS_PLACEHOLDER} and ${LANE_PLACEHOLDER} expand`
      ),
  })
  .refine(({ command }) => {
    const [program = '', script] = command;
    const placed = (arg: string): string =>
      arg.replaceAll(ARTIFACTS_PLACEHOLDER, 'out').replaceAll(LANE_PLACEHOLDER, 'out');
    if (command.some((arg) => escapesWorkspace(placed(arg)))) {
      return `must name no path outside the workspace; use a relative path or ${ARTIFACTS_PLACEHOLDER}`;
    }
    if (program !== 'node' && !program.includes('/')) {
      return 'must run node or a committed script by its path, not a program name';
    }
    return program === 'node' && (script === undefined || script.startsWith('-'))
      ? 'must run node on a committed script: node <script> [arguments]'
      : undefined;
  })
  .describe(
    'Judges what the harness produced, after it exits clean or its tests ran to their end red; nonzero reads red'
  );

/** The one form of mach argument a lane holds: a pref whose value names no path. */
const machArgument = s
  .string({
    pattern: /^--setpref=[A-Za-z][A-Za-z0-9_.-]*=[A-Za-z0-9_.:+,@%-]*$/,
    format: '--setpref=<name>=<value> with a value that names no path',
  })
  .refine((arg) =>
    arg.startsWith('--setpref=marionette.') ? 'must not set a marionette.* pref' : undefined
  );

const id = s.string({ pattern: ID_PATTERN, format: 'a lowercase ID such as "tiles"' });
const tests = s.array(enginePath, { min: 1 });

/** Marks an entry a landing gate leaves out. */
const deep = s
  .boolean()
  .describe('Left out of a landing gate: only a deep run (gate --deep) runs it')
  .default(false);

const laneKeys = {
  id: id.describe('Lane ID'),
  files: tests.describe('Engine-relative globs or literal paths of the tests the lane runs'),
  exclude: tests.describe('Tests left out of files').optional(),
  dispatch: s
    .enum(['shards', 'one-browser', 'standalone'])
    .describe('A browser per file, one browser for all, or a restart between files')
    .default('shards'),
  headed: s.boolean().describe('Runs with a visible window, holding the display').default(false),
  quiet: s
    .boolean()
    .describe(
      'Runs while no compile runs on the host: it waits for compiles, and compiles wait for it'
    )
    .default(false),
  env: environment.optional(),
  uploadDir: s
    .boolean()
    .describe("Gives the harness a MOZ_UPLOAD_DIR in the run's output directory")
    .default(false),
  machArgs: s.array(machArgument, { min: 1 }).describe('Mach --setpref arguments').optional(),
  neutral: s
    .object({
      env: s
        .array(s.string({ pattern: /^[A-Z][A-Z0-9_]{0,63}$/, format: 'an env name' }), { min: 1 })
        .describe("Names of the lane's env that do not change how a test runs")
        .optional(),
      uploadDir: s
        .boolean()
        .describe('The upload directory does not change how a test runs')
        .default(false),
    })
    .describe(
      "What of the lane's own env and upload directory does not change how a test runs, so its green can stand as a control's unmutated run"
    )
    .optional(),
  validate: validator.optional(),
  browsers: positive
    .describe(
      'The most browsers the lane spreads its files over at once, each with a chunk of them (up to gate.browsers per workspace, or gate.browsers * workspaces when laneWorkers > 1, capped at host.browserSlots); 1 keeps it in one. Default: gate.browsers, and 1 for a quiet lane or a lane with a validator or scenes'
    )
    .optional(),
  paths: s
    .array(text, { min: 1 })
    .describe(
      'Globs of repository paths that can affect the lane (a pattern without a slash matches a file name at any depth): the lane is owed only when a path changed since the verified commit matches one'
    )
    .optional(),
  shuffle: s
    .boolean()
    .describe(
      'Permutes the mochitest files with a fresh random seed per run (printed on the lane line)'
    )
    .default(false),
  deep,
};

/** Stays under the entry's output directory: the placeholder alone, or a path below it that never climbs. */
function inArtifacts(value: string): string | undefined {
  const leading = leadingPlaceholder(value);
  const path = value.slice((leading ?? '').length + 1);
  return leading !== undefined && !namesPlaceholder(path) && !/(^|\/)\.\.(\/|$)/.test(path)
    ? undefined
    : `must be ${ARTIFACTS_PLACEHOLDER} or a path under it, such as ${ARTIFACTS_PLACEHOLDER}/captures (${LANE_PLACEHOLDER} in a lane spread over browsers)`;
}

/** When two pictures of a scene count as the same, where a declaration says nothing else. */
export const DEFAULT_SCENE_TOLERANCE = { channel: 24, ratio: 0.0005 } as const;

const sceneGlob = text.describe('Glob over scene names');

const sceneName = s.string({
  pattern: /^[^/\\]+$/,
  format: 'a scene name (a PNG file name without ".png")',
});

/** What a `renames` map cannot say: a scene renamed to itself, two scenes to one name, or a chain. */
function renamesProblem(renames: Readonly<Record<string, string>> | undefined): string | undefined {
  const entries = Object.entries(renames ?? {});
  const targets = new Set<string>();
  for (const [from, to] of entries) {
    if (from === to) return `renames ${from} to itself`;
    if (targets.has(to)) return `renames two scenes to ${to}`;
    targets.add(to);
  }
  const chained = entries.find(([, to]) => renames !== undefined && Object.hasOwn(renames, to));
  return chained === undefined
    ? undefined
    : `renames ${chained[0]} to ${chained[1]}, which it renames again: name the final scene`;
}

/** Default cap on changed scenes that trigger `scenes.recheckChanged`. */
export const DEFAULT_RECHECK_CHANGED_MAX = 15;

const scenesSchema = s.object({
  dir: s
    .string({ pattern: /\S/, format: `a path starting ${ARTIFACTS_PLACEHOLDER}` })
    .refine(inArtifacts)
    .describe(
      'Where the lane writes its scenes, in its output directory: each PNG directly in it is a scene named after the file'
    ),
  tolerance: s
    .object({
      channel: s
        .int({ min: 0, max: 255 })
        .describe('A pixel differs when its red, green, blue or alpha differs by more than this')
        .default(DEFAULT_SCENE_TOLERANCE.channel),
      ratio: s
        .number({ min: 0, max: 1 })
        .describe('A scene has changed when more than this share of its pixels differ')
        .default(DEFAULT_SCENE_TOLERANCE.ratio),
    })
    .describe('When two pictures of a scene count as the same')
    .default({ ...DEFAULT_SCENE_TOLERANCE }),
  masks: s
    .array(
      s.object({
        scene: sceneGlob,
        rect: s
          .array(s.int({ min: 0 }))
          .refine(({ length, 2: width = 0, 3: height = 0 }) =>
            length !== 4
              ? `must be four numbers, [x, y, width, height] (got ${length})`
              : width > 0 && height > 0
                ? undefined
                : 'must have a width and a height above 0'
          )
          .describe('[x, y, width, height] in pixels: what lies inside never counts'),
      }),
      { min: 1 }
    )
    .describe('Regions that vary from run to run, such as a date')
    .optional(),
  volatile: s
    .array(sceneGlob, { min: 1 })
    .describe(
      'Scenes whose content varies from run to run: compared and listed apart, never counted as changed'
    )
    .optional(),
  variants: s
    .array(text, { min: 1 })
    .describe(
      'Name suffixes of the looks of a scene: on the page, a scene named <scene>-<variant> shares the row of <scene>, in this order'
    )
    .optional(),
  renames: s
    .record(sceneName, { key: sceneName })
    .refine(renamesProblem)
    .describe(
      'Scenes that took another name, old name to new: a renamed scene whose picture changed is one changed row, shown before and after'
    )
    .optional(),
  acceptance: id
    .describe(
      'The gate.acceptance entry this comparison decides: owed exactly when a scene changed, was added or was removed'
    )
    .optional(),
  recheckChanged: s
    .boolean()
    .describe(
      'When true and a passing lane has only changed scenes (no added, removed or resized), re-run the capture once to clear transient paint flakes'
    )
    .default(false),
  recheckChangedMax: s
    .int({ min: 0 })
    .describe(
      'Most changed scenes recheckChanged will re-run the capture for (0 means no limit, default 15); above this, skip the re-run and report the first pass'
    )
    .optional(),
});

/** What a lane declares neutral that it does not set: a name not in its env, or an upload directory it has none of. */
function neutralProblem(lane: {
  env?: Readonly<Record<string, string>> | undefined;
  uploadDir: boolean;
  neutral?: { env?: readonly string[] | undefined; uploadDir: boolean } | undefined;
}): string | undefined {
  const unknown = (lane.neutral?.env ?? []).find(
    (name) => lane.env === undefined || !Object.hasOwn(lane.env, name)
  );
  if (unknown !== undefined) return `declares ${unknown} neutral, which its env does not set`;
  return lane.neutral?.uploadDir === true && !lane.uploadDir
    ? 'declares the upload directory neutral and sets no uploadDir'
    : undefined;
}

/** What a lane that asks for several browsers must not also be or name. */
function splitProblem(lane: {
  browsers?: number | undefined;
  headed: boolean;
  quiet: boolean;
  scenes?: { dir: string } | undefined;
}): string | undefined {
  if ((lane.browsers ?? 1) < 2) return undefined;
  if (lane.headed) {
    return 'sets browsers above 1 and is headed: such a lane runs one browser at a time';
  }
  return lane.scenes?.dir.startsWith(ARTIFACTS_PLACEHOLDER) === true
    ? `sets browsers above 1 and reads its scenes from ${ARTIFACTS_PLACEHOLDER}, the directory of one chunk: start scenes.dir with ${LANE_PLACEHOLDER}`
    : undefined;
}

const laneSchema = s
  .object({
    ...laneKeys,
    scenes: scenesSchema
      .describe('Compares the screenshots the lane writes with those of the verified commit')
      .optional(),
  })
  .refine(splitProblem)
  .refine(neutralProblem);

const stressSchema = s
  .object({
    ...laneKeys,
    repeat: positive.describe('How many times the lane runs; every repeat must pass'),
  })
  .refine(splitProblem)
  .refine(neutralProblem);

const gtestFilter = s.string({
  pattern: /^[A-Za-z0-9_.*?/:-]+$/,
  format: 'a googletest filter such as "Suite.*"',
});

const gtestSchema = s
  .object({
    id: id.describe('Native test entry ID'),
    filters: s
      .array(gtestFilter, { min: 1 })
      .describe('googletest filters of the native tests the entry runs, joined into one run'),
    repeat: positive.describe('How many times the tests run; every repeat must pass').optional(),
    env: environment.optional(),
    deep,
  })
  .refine(({ filters }) =>
    filters.length > 1 && filters.some((filter) => filter.includes('-'))
      ? 'combines an excluding filter with another; give one filter'
      : undefined
  );

const controlObject = s.object({
  id: id.describe('Control ID'),
  diff: projectPath.describe('Committed diff holding the mutation'),
  test: enginePath.describe('Engine-relative test that must catch it').optional(),
  gtest: gtestFilter
    .describe('googletest filter that must catch it (alternative to test)')
    .optional(),
  assertions: s
    .array(text)
    .describe(
      'Labels of the reds it must produce, every one, and no other but those in allowed (required unless expectCrash is true)'
    )
    .optional(),
  allowed: s
    .array(text, { min: 1 })
    .describe(
      'Labels of reds it may also produce and need not: a red they name is not held against it'
    )
    .optional(),
  expectCrash: s
    .boolean()
    .describe('The mutation must crash the test process rather than fail named assertions')
    .optional(),
  headed: s
    .boolean()
    .describe('Runs its test with a visible window, holding the display')
    .default(false),
  lane: id
    .describe(
      'A declared lane whose way of running a test it takes: its dispatch, env, mach arguments, upload directory and window'
    )
    .optional(),
  deep,
});

export const controlSchema = controlObject
  .refine(({ test, gtest, headed, lane, expectCrash, assertions, allowed }) => {
    if ((test === undefined) === (gtest === undefined)) {
      return 'must set either test or gtest, not both';
    }
    if (gtest !== undefined && (headed || lane !== undefined)) {
      return 'a gtest control cannot set headed or lane';
    }
    const labels = assertions ?? [];
    if (expectCrash === true) {
      if (gtest !== undefined) return 'a gtest control cannot set expectCrash';
      if (labels.length > 0 || (allowed?.length ?? 0) > 0) {
        return 'expectCrash cannot be combined with assertions or allowed';
      }
      return undefined;
    }
    if (labels.length === 0) {
      return 'must name at least one assertion unless expectCrash is true';
    }
    return undefined;
  })
  .refine(({ assertions, allowed }) => {
    const labels = assertions ?? [];
    const both = (allowed ?? []).find((label) => labels.includes(label));
    return both === undefined
      ? undefined
      : `names ${JSON.stringify(both)} in both assertions and allowed; a label is either required or allowed`;
  });

/** Canonical target identifier recorded for a declared control (`<test>` or `gtest:<filter>`). */
export const controlTarget = (control: {
  test?: string | undefined;
  gtest?: string | undefined;
}): string => (control.gtest !== undefined ? `gtest:${control.gtest}` : (control.test ?? ''));

const runSchema = s.object({
  id: id.describe('Run ID'),
  smokeExit: positive.describe('Seconds the console is watched before the browser is ended'),
  headless: s.boolean().describe('Starts without a window').default(false),
  args: s.array(text, { min: 1 }).describe('Arguments for the browser').optional(),
  consoleAllowFile: projectPath
    .describe('Committed file of console line patterns the smoke start accepts')
    .optional(),
  validate: validator.optional(),
});

const acceptanceSchema = s.object({
  id: id.describe('Acceptance ID'),
  reason: text.describe('What the person decides'),
  evidence: s
    .array(
      s.string({
        pattern: /^(lane|stress|gtest|control|run):/,
        format: 'kind:id, such as lane:captures',
      })
    )
    .describe(
      'Declared lanes, stress runs, native test entries, controls or runs whose outputs the person looks at'
    )
    .optional(),
  paths: s
    .array(text, { min: 1 })
    .describe(
      'Globs of repository paths (a pattern without a slash matches a file name at any depth): the acceptance is owed only when a path changed since the verified commit matches one'
    )
    .optional(),
});

const deepSchema = s.object({
  paths: s
    .array(text, { min: 1 })
    .describe(
      'Globs of repository paths (a pattern without a slash matches a file name at any depth): a change to one since the last deep pass makes a deep run owed'
    )
    .optional(),
  commits: s
    .int({ min: 0 })
    .describe(
      'A deep run is owed when HEAD is more than this many commits ahead of the last deep pass'
    )
    .optional(),
  days: s
    .number({ min: 0 })
    .describe('A deep run is owed when the last deep pass is older than this many days')
    .optional(),
  grace: s
    .number({ min: 0 })
    .describe(
      'Days a deep run may stay owed: after them a landing gate runs the deep entries itself'
    )
    .optional(),
});

const byId = <T extends { id: string }>(schema: Schema<T>, noun: string): Schema<T[]> =>
  s.array(schema).refine(uniqueBy((entry: T) => entry.id, `${noun} ID`));

const gateObject = s.object({
  build: s
    .enum(['ui', 'full'])
    .describe('The build the gate runs; a workspace that needs a full build gets one either way')
    .default('ui'),
  documents: s
    .array(text, { min: 1 })
    .describe(
      'Globs of repository paths that change nothing the gate tests (a pattern without a slash matches a file name at any depth): a commit touching only these needs check alone'
    )
    .optional(),
  lanes: byId(laneSchema, 'lane').describe('Groups of tests run as declared').optional(),
  stress: byId(stressSchema, 'stress').describe('Lanes run repeatedly').optional(),
  gtest: byId(gtestSchema, 'gtest')
    .describe("Native googletest cases of the engine, run through the engine's gtest route")
    .optional(),
  controls: byId(controlSchema, 'control')
    .describe('Expected reds: a mutation each test must catch')
    .optional(),
  controlsDir: projectPath
    .describe(
      'Directory of per-control JSON files (*.json) merged with gate.controls so branches adding controls do not conflict on fireforge.json'
    )
    .optional(),
  runs: byId(runSchema, 'run').describe('Smoke starts of the built browser').optional(),
  acceptance: byId(acceptanceSchema, 'acceptance')
    .describe('Decisions only a person can make, recorded by gate accept')
    .optional(),
  controlWorkers: s
    .int({ min: 1 })
    .describe(
      'The most workspaces the controls of one gate run in at once: its own, and built ones of the pool that are free'
    )
    .default(2),
  controlBaseline: s
    .enum(['invocation', 'file', 'run'])
    .describe(
      'Which pass of a lane of the same gate stands as the unmutated run of a control: "invocation" (an invocation of exactly its test files), "file" (its test files passed in a lane invocation, in lane order), "run" (none: the control runs its tests itself)'
    )
    .default('invocation'),
  controlOverlay: s
    .enum(['off', 'on'])
    .describe(
      'How the mutation of a control reaches the browser: "off" (applied to the engine, built and put back), "on" (laid over a copy-on-write clone of the built application where everything the build installs of the mutated files is a link inside it; only "caught" is taken from a clone, anything else runs in the engine)'
    )
    .default('off'),
  laneWorkers: s
    .int({ min: 1 })
    .describe(
      'The most workspaces the lanes, stress runs and native test entries of one gate run in at once: its own, and built ones of the pool that are free'
    )
    .default(1),
  browsers: s
    .int({ min: 1 })
    .describe(
      'The most browsers one workspace of a gate has at work at once: lanes and stress runs are spread over that many and run beside each other up to it; a headed entry, a default quiet entry (without explicit browsers > 1), and a native test entry run alone in their workspace'
    )
    .default(1),
  controlBrowsers: s
    .int({ min: 1 })
    .describe(
      'The most overlay negative controls one workspace of a gate runs side by side, independent of gate.browsers (defaults to gate.browsers)'
    )
    .optional(),
  controlComponentReach: s
    .enum(['transitive', 'direct'])
    .describe(
      'How component inputs of a control are tracked: "transitive" (default: follows other component names mentioned across component files) or "direct" (only the component directories patched by the diff and their shared fragments)'
    )
    .optional(),
  deepControlsOnChange: s
    .boolean()
    .describe(
      'When true, a landing gate also runs deep controls whose diff, declaration or inputs changed since their last proof (untouched deep controls stay in gate --deep)'
    )
    .optional(),
  flakeRerunOnLoad: s
    .boolean()
    .describe(
      'When true (default), a full gate lane that fails only in untouched test files while host load peaked above 2x CPUs reruns each failing file once in isolation (re-running its validator and scene comparison if declared) and records flaky passes instead of aborting the gate'
    )
    .optional(),
  budgetMinutes: s
    .number({ min: 0 })
    .refine((minutes) => (minutes > 0 ? undefined : 'must be above 0'))
    .describe(
      'Minutes a full gate may take: one that takes longer says so, with its three longest entries; the verdict is unchanged'
    )
    .optional(),
  deep: deepSchema
    .describe(
      'When a deep run is owed; without it none ever is, and no landing gate runs deep entries'
    )
    .optional(),
});

/** The validated `gate` section. */
export type GateConfig = Infer<typeof gateObject>;

/** One declared lane; a stress entry is a lane with `repeat`. */
export type GateLane = Infer<typeof laneSchema> & { repeat?: number };

/** What a lane declares about the screenshots it writes. */
export type GateScenes = Infer<typeof scenesSchema>;

/** An acceptance can only stand on something the gate declares and runs. */
function evidenceProblem(gate: GateConfig): string | undefined {
  const declared = new Set([
    ...(gate.lanes ?? []).map(({ id }) => `lane:${id}`),
    ...(gate.stress ?? []).map(({ id }) => `stress:${id}`),
    ...(gate.gtest ?? []).map(({ id }) => `gtest:${id}`),
    ...(gate.controls ?? []).map(({ id }) => `control:${id}`),
    ...(gate.runs ?? []).map(({ id }) => `run:${id}`),
  ]);
  for (const entry of gate.acceptance ?? []) {
    const missing = (entry.evidence ?? []).find((id) => !declared.has(id));
    if (missing !== undefined) {
      return `has acceptance "${entry.id}" naming ${missing}, which the gate does not declare`;
    }
  }
  return undefined;
}

/** A scene comparison can only decide an acceptance the gate declares. */
function scenesProblem(gate: GateConfig): string | undefined {
  const declared = new Set((gate.acceptance ?? []).map((entry) => entry.id));
  const lost = (gate.lanes ?? []).find(
    (lane) => lane.scenes?.acceptance !== undefined && !declared.has(lane.scenes.acceptance)
  );
  return lost === undefined
    ? undefined
    : `has lane "${lost.id}" naming acceptance "${lost.scenes?.acceptance ?? ''}" in scenes.acceptance, which gate.acceptance does not declare`;
}

/** A control can only take the way of running a test of a lane the gate declares. */
function controlLaneProblem(gate: GateConfig): string | undefined {
  const declared = new Set((gate.lanes ?? []).map((lane) => lane.id));
  const lost = (gate.controls ?? []).find(
    (control) => control.lane !== undefined && !declared.has(control.lane)
  );
  return lost === undefined
    ? undefined
    : `has control "${lost.id}" naming lane "${lost.lane ?? ''}", which gate.lanes does not declare`;
}

/** The `gate` section. */
export const gateSection = gateObject
  .refine(evidenceProblem)
  .refine(scenesProblem)
  .refine(controlLaneProblem)
  .describe('What fireforge gate runs besides check');
