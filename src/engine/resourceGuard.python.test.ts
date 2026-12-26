// SPDX-License-Identifier: EUPL-1.2
/**
 * The Python guard, run by python3 against a stand-in psutil that answers a
 * given number of calls and fails after that, and its installation. The runs
 * are skipped when python3 is not on PATH.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { useTempDir, writeTree } from '../testing/temp.js';
import { GUARD_MODULE_NAME, GUARD_PYTHON_SOURCE, installResourceGuard } from './resourceGuard.js';

const pythonAvailable = spawnSync('python3', ['--version']).status === 0;

const PSUTIL = `
import os
from collections import namedtuple

svmem = namedtuple("svmem", ["total", "available"])
sswap = namedtuple("sswap", ["total", "sin", "sout"])
scputimes = namedtuple("scputimes", ["user", "idle"])
calls = 0


def _read():
    global calls
    calls += 1
    if calls > int(os.environ["GOOD_CALLS"]):
        raise RuntimeError("host_statistics64(HOST_VM_INFO64) syscall failed")
    return calls


def virtual_memory():
    return svmem(64, _read())


def swap_memory():
    return sswap(8, 0, _read())


def cpu_percent(interval=None, percpu=False):
    return [float(_read())] if percpu else float(_read())


def cpu_times(percpu=False):
    return [scputimes(_read(), 1)] if percpu else scputimes(_read(), 1)
`;

/** How many readings the guard takes before it trusts psutil. */
const PROBED = 8;

describe.skipIf(!pythonAvailable)('the Python guard', () => {
  const dir = useTempDir();

  /** Runs a script behind the guard; without `goodCalls` there is no psutil. */
  async function python(
    script: readonly string[],
    goodCalls?: number
  ): Promise<{ stdout: string[]; stderr: string }> {
    await writeTree(dir(), {
      [`${GUARD_MODULE_NAME}.py`]: GUARD_PYTHON_SOURCE,
      'psutil.py': goodCalls === undefined ? 'raise ImportError("no psutil")\n' : PSUTIL,
      'script.py': [`import ${GUARD_MODULE_NAME}`, ...script, ''].join('\n'),
    });
    const { status, stdout, stderr } = spawnSync('python3', [join(dir(), 'script.py')], {
      encoding: 'utf8',
      env: { ...process.env, GOOD_CALLS: String(goodCalls ?? 0) },
      timeout: 30_000,
    });
    expect(stderr).not.toContain('Traceback');
    expect(status).toBe(0);
    return { stdout: stdout.trim().split('\n'), stderr };
  }

  /** Says whether psutil can be imported, as mach and its harnesses ask. */
  const ASK = [
    'try:',
    '    import psutil',
    '    print("there")',
    'except ImportError:',
    '    print("none")',
  ];

  it('leaves the readings of a psutil that works as they are, and says nothing', async () => {
    const { stdout, stderr } = await python(
      ['import psutil', 'for _ in range(2): print(psutil.virtual_memory())'],
      1_000
    );
    expect(stdout).toEqual([
      `svmem(total=64, available=${PROBED + 1})`,
      `svmem(total=64, available=${PROBED + 2})`,
    ]);
    expect(stderr).toBe('');
  });

  it.each([0, 1, PROBED - 1])(
    'hides a psutil that fails after %i readings at the start, also from the processes started then, and says so once',
    async (goodCalls) => {
      const child = [
        'import subprocess, sys',
        `child = "import ${GUARD_MODULE_NAME}\\n" + ${JSON.stringify(ASK.join('\n'))}`,
        'sys.stdout.flush()',
        'subprocess.run([sys.executable, "-c", child], cwd=sys.path[0], check=True)',
      ];
      const { stdout, stderr } = await python([...ASK, ...child], goodCalls);
      expect(stdout).toEqual(['none', 'none']);
      expect(stderr).toBe(
        'FireForge: host resource monitor degraded (host_statistics64(HOST_VM_INFO64) syscall failed); mach runs without psutil.\n'
      );
    }
  );

  it('repeats the last good reading of a psutil that fails later, in the form it was asked for', async () => {
    const { stdout, stderr } = await python(
      [
        'import psutil',
        'print(psutil.virtual_memory())',
        'for _ in range(2): print(psutil.virtual_memory())',
        'print(psutil.swap_memory()._fields)',
        'print(psutil.cpu_percent(None, True), psutil.cpu_percent())',
        'print(len(psutil.cpu_times(True)), psutil.cpu_times(False)._fields)',
      ],
      PROBED + 1
    );
    const last = `svmem(total=64, available=${PROBED + 1})`;
    expect(stdout).toEqual([
      ...[last, last, last],
      "('total', 'sin', 'sout')",
      '[4.0] 3.0',
      "1 ('user', 'idle')",
    ]);
    expect(stderr).toBe('');
  });

  it('leaves a missing psutil missing, without a word', async () => {
    expect(await python(ASK)).toEqual({ stdout: ['none'], stderr: '' });
  });
});

describe('installing the guard', () => {
  const dir = useTempDir();
  const sitePackages = 'obj-fireforge/_virtualenvs/build/lib/python3.11/site-packages';

  /** mach's name for a source directory under `srcdirs/`. */
  const srcdirName = (path: string): string =>
    `engine-${createHash('sha256').update(path).digest('hex').slice(0, 12)}`;

  async function install(): Promise<{ env: Record<string, string>; engine: string }> {
    const engine = join(dir(), 'engine');
    const state = join(dir(), 'mozbuild');
    await writeTree(engine, { [`${sitePackages}/.keep`]: '', 'obj-fireforge/dist/.keep': '' });
    await writeTree(state, {
      [`srcdirs/${srcdirName(engine)}/_virtualenvs/mach/lib/python3.11/site-packages/.keep`]: '',
      'srcdirs/other-0123456789ab/_virtualenvs/mach/lib/python3.11/site-packages/.keep': '',
    });
    await writeTree(dir(), {
      'release/obj/_virtualenvs/build/lib/python3.11/site-packages/.keep': '',
    });
    const env = await installResourceGuard(engine, {
      cache: join(dir(), 'host/cache'),
      objDirs: [join(dir(), 'release/obj')],
      env: { MOZBUILD_STATE_PATH: state, PYTHONPATH: '/already/there' },
    });
    return { env, engine };
  }

  it('writes the module and its .pth into every virtualenv of the engine, and returns a PYTHONPATH fallback', async () => {
    const { env, engine } = await install();
    // Another source tree's virtualenv is not this engine's to change.
    await expect(
      readFile(
        join(
          dir(),
          `mozbuild/srcdirs/other-0123456789ab/_virtualenvs/mach/lib/python3.11/site-packages/${GUARD_MODULE_NAME}.py`
        )
      )
    ).rejects.toThrow();
    for (const target of [
      join(engine, sitePackages),
      join(
        dir(),
        `mozbuild/srcdirs/${srcdirName(engine)}/_virtualenvs/mach/lib/python3.11/site-packages`
      ),
      join(dir(), 'release/obj/_virtualenvs/build/lib/python3.11/site-packages'),
    ]) {
      expect(await readFile(join(target, `${GUARD_MODULE_NAME}.py`), 'utf8')).toBe(
        GUARD_PYTHON_SOURCE
      );
      expect(await readFile(join(target, `${GUARD_MODULE_NAME}.pth`), 'utf8')).toBe(
        `import ${GUARD_MODULE_NAME}\n`
      );
    }
    const fallback = join(dir(), 'host/cache/mach-guard');
    expect(env['PYTHONPATH']).toBe(`${fallback}${delimiter}/already/there`);
    expect(await readFile(join(fallback, 'sitecustomize.py'), 'utf8')).toBe(GUARD_PYTHON_SOURCE);
    // Whatever the umask: another account that could write here would run code in every mach.
    expect((await stat(fallback)).mode & 0o777).toBe(0o700);
  });

  it.skipIf(!pythonAvailable)(
    'is loaded by Python from a site directory through the .pth, with no PYTHONPATH',
    async () => {
      const { engine } = await install();
      const probe = spawnSync(
        'python3',
        [
          '-I',
          '-c',
          'import site, sys; site.addsitedir(sys.argv[1]); print("fireforge_mach_guard" in sys.modules)',
          join(engine, sitePackages),
        ],
        { encoding: 'utf8', timeout: 30_000 }
      );
      expect(probe.stdout.trim()).toBe('True');
    }
  );
});
