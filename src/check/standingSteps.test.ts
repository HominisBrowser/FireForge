// SPDX-License-Identifier: EUPL-1.2
import { utimes } from 'node:fs/promises';
import { join } from 'node:path';

import { expect, it } from 'vitest';

import { exists } from '../kernel/fs.js';
import { repositoryKey } from '../project/project.js';
import { makeSourceProject } from '../testing/engine.js';
import { useTempDir, writeTree } from '../testing/temp.js';
import { endGreen, keepGreen, standingGreen } from './standingSteps.js';

const dir = useTempDir();

it('lets no green stand that began before another run of the same content was red', async () => {
  const project = await makeSourceProject(dir());
  const began = Date.now() - 1000;
  await endGreen(project, 'key');
  await keepGreen(project, 'key', began);
  expect(await standingGreen(project, 'key')).toBeUndefined();
  await keepGreen(project, 'key', Date.now() + 1000);
  expect(await standingGreen(project, 'key')).toBeDefined();
  await endGreen(project, 'key');
  expect(await standingGreen(project, 'key')).toBeUndefined();
});

it('removes old records beyond the newest 200', async () => {
  const project = await makeSourceProject(dir());
  const records = join(project.host.root, 'steps', repositoryKey(project));
  const names = Array.from({ length: 201 }, (_, index) => `old-${index}`);
  await writeTree(records, Object.fromEntries(names.map((name) => [`${name}/green.json`, ''])));
  for (const [index, name] of names.entries()) await utimes(join(records, name), index, index);
  await keepGreen(project, 'new', Date.now());
  const kept = await Promise.all(
    ['old-0', 'old-1', 'old-2', 'new'].map((name) => exists(join(records, name)))
  );
  expect(kept).toEqual([false, false, true, true]);
});
