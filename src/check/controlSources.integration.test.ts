// SPDX-License-Identifier: EUPL-1.2
/**
 * A negative control written against component sources, through a project
 * with real components: the roots the project gives a control, the judgement
 * before a workspace is leased, and a run that applies the deployed form of
 * the changed source and puts the engine back.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { exists } from '../kernel/fs.js';
import { sleep } from '../kernel/time.js';
import { checkoutEngine, mutationRoots } from '../mode/changes.js';
import { deployComponents, withWorkspace } from '../mode/workspace.js';
import type { Project } from '../project/project.js';
import { runControl } from '../test/control.js';
import { preflightControl } from '../test/controlDiff.js';
import { planTests } from '../test/plan.js';
import { makeEngineProject, makeProjectEngine, useMachSandbox } from '../testing/engine.js';
import { scriptMach } from '../testing/firefox.js';
import { harnessScript, TEST_ENGINE_FILES, TEST_PATHS } from '../testing/harness.js';
import { useTempDir } from '../testing/temp.js';

const dir = useTempDir();
useMachSandbox();

const { browserA: A } = TEST_PATHS;
const CHIP = 'components/custom/moz-acme-chip/moz-acme-chip.css';
const CHIP_ENGINE = 'toolkit/content/widgets/moz-acme-chip/moz-acme-chip.css';
const ROW_ENGINE = 'toolkit/content/widgets/moz-acme-row/moz-acme-row.css';

const widget = (description: string, tag: string): object => ({
  description,
  targetPath: `toolkit/content/widgets/${tag}`,
  register: true,
  localized: false,
});

const MODULE = (tag: string, name: string): string =>
  `import { MozLitElement } from "chrome://global/content/lit-utils.mjs";
export default class ${name} extends MozLitElement {}
customElements.define("${tag}", ${name});
`;

const DEPLOYED_CHIP = [
  ':host { color: red; }',
  '/* @fireforge-include base.css */',
  ':host { display: block; }',
  '/* @fireforge-end-include base.css */',
  '.chip { gap: 0; }',
  '',
].join('\n');

async function project(): Promise<Project> {
  const made = await makeEngineProject(dir(), {
    config: { test: { mochitestPorts: 'auto' } },
    files: {
      'furnace.json': JSON.stringify({
        version: 1,
        componentPrefix: 'moz-',
        custom: {
          'moz-acme-chip': widget('A chip', 'moz-acme-chip'),
          'moz-acme-row': widget('A row', 'moz-acme-row'),
        },
      }),
      'components/custom/moz-acme-chip/moz-acme-chip.mjs': MODULE('moz-acme-chip', 'MozAcmeChip'),
      [CHIP]: ':host { color: red; }\n/* @fireforge-include base.css */\n.chip { gap: 0; }\n',
      'components/custom/moz-acme-row/moz-acme-row.mjs': MODULE('moz-acme-row', 'MozAcmeRow'),
      'components/custom/moz-acme-row/moz-acme-row.css':
        '/* @fireforge-include base.css */\n.row { gap: 0; }\n',
      'components/shared/base.css': ':host { display: block; }\n',
      'components/shared/extra.css': '.extra { gap: 0; }\n',
    },
  });
  await makeProjectEngine(made, TEST_ENGINE_FILES);
  return made;
}

const NO_INCLUDE = [
  `--- a/${CHIP}`,
  `+++ b/${CHIP}`,
  '@@ -1,3 +1,2 @@',
  ' :host { color: red; }',
  '-/* @fireforge-include base.css */',
  ' .chip { gap: 0; }',
  '',
].join('\n');

const FRAGMENT = [
  '--- a/components/shared/base.css',
  '+++ b/components/shared/base.css',
  '@@ -1 +1 @@',
  '-:host { display: block; }',
  '+:host { display: none; }',
  '',
].join('\n');

describe('a control on component sources', () => {
  it('is judged before the wait from the checkout: an include line, a fragment, and what cannot run', async () => {
    const made = await project();
    const judge = async (diff: string): Promise<string[]> => {
      await writeFile(join(made.root, 'c.diff'), diff);
      return preflightControl(made, {
        diff: 'c.diff',
        expect: ['the guard holds'],
        tests: [A],
        roots: await mutationRoots(made),
        engine: await checkoutEngine(made),
      });
    };
    expect(await judge(NO_INCLUDE)).toEqual([CHIP_ENGINE]);
    expect((await judge(FRAGMENT)).sort()).toEqual([CHIP_ENGINE, ROW_ENGINE]);
    await expect(
      judge(
        [
          '--- a/components/shared/extra.css',
          '+++ b/components/shared/extra.css',
          '@@ -1 +1 @@',
          '-.extra { gap: 0; }',
          '+.extra { gap: 9px; }',
          '',
        ].join('\n')
      )
    ).rejects.toThrow(
      /changes components\/shared\/extra\.css, which no component stylesheet includes, so it changes no engine file/
    );
    await expect(
      judge(NO_INCLUDE.replace('-/* @fireforge-include base.css */', '-.gone {}'))
    ).rejects.toThrow(/its hunks fit neither the component source \(.+\) nor the file as deployed/);
  });

  it('gives the engine the deployed form of the changed source for the run, and puts the file back', async () => {
    const made = await project();
    const seen = join(dir(), 'seen.css');
    const result = await withWorkspace(made, { command: 'test' }, async (workspace) => {
      const engineFile = join(workspace.engineDir, CHIP_ENGINE);
      await deployComponents(workspace);
      // Deployment inlined the fragment.
      expect(await readFile(engineFile, 'utf8')).toBe(DEPLOYED_CHIP);
      // The harness copies the stylesheet it runs against, so the test sees what the browser would.
      await scriptMach(workspace.engineDir, 'mochitest', {
        byArg: { [A]: { ...harnessScript([A]), detach: ['cp', engineFile, seen], sleep: 1 } },
      });
      const diff = join(dir(), 'no-include.diff');
      await writeFile(diff, NO_INCLUDE);
      const plan = await planTests(workspace.engineDir, { paths: [A] });
      const ran = await runControl(
        workspace,
        plan,
        { diff, expect: ['the guard holds'], roots: await mutationRoots(made) },
        { build: true }
      );
      expect(await readFile(engineFile, 'utf8')).toBe(DEPLOYED_CHIP);
      return ran;
    });
    // The stand-in harness judges nothing by the stylesheet, so the mutation is not caught; it was applied.
    expect(result).toMatchObject({ outcome: 'missed', targets: [CHIP_ENGINE] });
    for (let waited = 0; waited < 50 && !(await exists(seen)); waited += 1) await sleep(100);
    expect(await readFile(seen, 'utf8')).toBe(':host { color: red; }\n.chip { gap: 0; }\n');
  }, 120_000);
});
