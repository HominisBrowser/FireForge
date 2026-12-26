// SPDX-License-Identifier: EUPL-1.2
/**
 * A minimal synthetic Firefox source tree: enough real-shaped files for the
 * commands to work on, and a stand-in `mach` that records how it was called.
 * Tests add the files their scenario needs on top.
 */
import { execFile } from 'node:child_process';
import { chmod, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { type FileTree, writeTree } from './temp.js';

const execFileAsync = promisify(execFile);

/** Paths inside the synthetic tree that tests refer to. */
export const SYNTHETIC_FIREFOX_PATHS = {
  browserScript: 'browser/base/content/browser.js',
  serviceModule: 'toolkit/components/example/service.sys.mjs',
  mozbuild: 'browser/modules/moz.build',
  jarManifest: 'browser/base/jar.mn',
  mozConfigure: 'browser/moz.configure',
  brandingPng: 'browser/branding/unofficial/default16.png',
  /** The jar manifest component files are packaged by. */
  widgetsJar: 'toolkit/content/jar.mn',
  /** The lazy custom-element registry, with a subscript list and a module list. */
  customElements: 'toolkit/content/customElements.js',
  /** A stock widget's directory (`moz-card.mjs`, `moz-card.css`). */
  stockWidget: 'toolkit/content/widgets/moz-card',
  /** The moz.build that registers browser-chrome test manifests. */
  browserBaseMozbuild: 'browser/base/moz.build',
  /** Every `mach` call, one JSON object per line; read it with `readMachLog`. */
  machLog: '.mach-state/commands.jsonl',
  /** Written by `mach build`. */
  buildStamp: 'obj-fireforge/dist/bin/.built',
  /** Written by `mach configure` and `mach build`. */
  mozinfo: 'obj-fireforge/mozinfo.json',
} as const;

/** The Python 3 a test runs the stand-in `mach` with directly: Windows installs it as `python`. */
export const HOST_PYTHON = process.platform === 'win32' ? 'python' : 'python3';

/**
 * What a test tells the stand-in `mach` to do for one command, written with
 * {@link scriptMach}. Without a script a command prints `<command> complete`
 * and exits 0.
 */
export interface MachScript {
  /** Lines written to stdout, in order. */
  stdout?: readonly string[];
  /** Lines written to stderr, after stdout's. */
  stderr?: readonly string[];
  /** Exit status (default 0). */
  exit?: number;
  /** Seconds to stay alive after the output, for a test that interrupts or times out. */
  sleep?: number;
  /** Files written after the output, by absolute path, as a program writes what it was asked for. */
  writes?: Readonly<Record<string, string>>;
  /** Skip what the command would write into the object directory. */
  noArtifacts?: boolean;
  /** Scripts used instead when an argument equals their key, such as one test file per call. */
  byArg?: Readonly<Record<string, MachScript>>;
  /**
   * Records written, one JSON object per line, to the file a `--log-raw=<path>`
   * argument names, or for `gtest` to the file `MOZ_GTEST_LOG_PATH` names.
   */
  rawLog?: readonly unknown[];
  /** An argument vector started in a session of its own before the output, and left running. */
  detach?: readonly string[];
  /** As `detach`, in the command's own process group. */
  helper?: readonly string[];
  /**
   * A file the command waits for after its output and before it exits, for
   * a test that holds a command at work until a state is reached: an
   * absolute path, or one relative to the tree. After two minutes without it
   * the command exits 3.
   */
  waitFor?: string;
  /**
   * An absolute path of a file the command appends one JSON line to when it
   * ends: `{ engine, args, started, ended }`, the tree it ran in and the
   * seconds since the epoch at both ends, so a test can tell which calls
   * overlapped. A command ended by a signal leaves no line.
   */
  timesLog?: string;
  /**
   * Play a harness that keeps what it runs in files, the way the real ones
   * do, for a test of several harnesses in one tree. It judges the test files
   * named on its command line: each passes unless `reds` names the assertion
   * it fails at. Before that it writes its test list into the object
   * directory (under the name `--testrun-manifest-file=` gives, else the one
   * name every harness uses), an owner mark into a profile of a fixed name
   * under its temporary folder, and one into `modifiedPrefs.json` under
   * `MOZ_UPLOAD_DIR` when that is set. With `together` it then waits until
   * that many harnesses of the tree have written theirs, and for the file
   * `waitFor` names. Then it reads all three back: what another harness
   * wrote over is a failed assertion of its first test file. `stdout`, `exit`
   * and `rawLog` are ignored.
   *
   * With `reads` it also plays a browser that runs what its app holds: the
   * app is the one `--appname=` or `--xpcshell=` names (a binary inside a
   * bundle), else what the build left: the bundle on macOS, `dist/bin`
   * elsewhere. Each entry names a file under the bundle's
   * `Contents/Resources` or under `dist/bin`; unless that file holds the
   * text, the entry's test file fails at the entry's assertion.
   *
   * With `browser` it leaves a process running that names that app and has a
   * session of its own, as a browser has that outlived its harness, and
   * appends its pid to `.mach-state/browsers`. Like a browser it starts
   * another content process, which names the engine as well, whenever one
   * ends. The harness goes on for a second, so that whoever samples its
   * processes has seen them.
   */
  harness?: {
    reds?: Readonly<Record<string, string>>;
    together?: number;
    reads?: readonly { file: string; holds: string; test: string; red: string }[];
    browser?: boolean;
  };
}

/**
 * What the stand-in `mach build` installs when `.mach-state/install.json`
 * holds one of these, the way the real build fills its application: paths
 * under `dist/bin`, mirrored into the macOS bundle's `Contents/Resources`,
 * each from an engine file. It also writes the install manifests a real
 * object directory has (`faster/install_dist_bin`, and
 * `_build_manifests/install/_tests` for `tests`), and an `xpcshell` beside
 * the browser binary.
 */
export interface MachInstall {
  /** Installed as symlinks into the engine source. */
  links?: Readonly<Record<string, string>>;
  /** Installed as regular files with the source's content, as a preprocessed file is. */
  copies?: Readonly<Record<string, string>>;
  /** Installed as symlinks under `_tests`, where a harness reads its own files. */
  tests?: Readonly<Record<string, string>>;
}

/**
 * The stand-in `mach`. It appends `{ args, env }` to the mach log (`env`
 * holds the `MOZ*` variables and those named in `.mach-state/record-env`),
 * follows `.mach-state/script-<command>.json` (a {@link MachScript}), and
 * fails when `.mach-state/fail-<command>` exists. A script can stand in for a
 * test harness: it writes a mozlog raw log where `--log-raw=` says, can
 * leave a helper running in a session of its own, can wait for a file and
 * can record when it started and ended. With `harness` it judges the test
 * files it is given and keeps its test list, profile and upload census in
 * files, which another harness in the same tree overwrites unless each was
 * given its own.
 *
 * It keeps an object directory the way the real one does: the directory the
 * active mozconfig (`$MOZCONFIG`, else `mozconfig`) declares with
 * `MOZ_OBJDIR`, else `obj-fireforge`. `configure` and `build` record the
 * absolute source and object directories in `mozinfo.json` and
 * `config.status`; `build` also leaves a build stamp and a stand-in for the
 * browser binary named by `.mach-state/binary-name` (default `firefox`, with
 * `.exe` on Windows), which is found but never launched; `package` leaves
 * `dist/<binary>.package`. The Python range it declares is wide on purpose:
 * it runs on whatever Python 3 the host has.
 */
const MACH_SCRIPT = `#!/usr/bin/env python3
MIN_PYTHON_VERSION = (3, 8)
MAX_PYTHON_VERSION_TO_CONSIDER = (3, 20)

import json
import os
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path


def object_directory(engine: Path) -> Path:
    mozconfig = Path(os.environ.get("MOZCONFIG") or engine / "mozconfig")
    declared = None
    if mozconfig.is_file():
        for match in re.finditer(
            r"^\\s*mk_add_options\\s+MOZ_OBJDIR\\s*=\\s*[\\"']?([^\\"'\\s#]+)",
            mozconfig.read_text(encoding="utf-8"),
            re.M,
        ):
            declared = match.group(1)
    if declared is None:
        return engine / "obj-fireforge"
    return Path(declared.replace("@TOPSRCDIR@", str(engine)))


def write_artifacts(engine: Path, state: Path, command: str, args: list) -> None:
    objdir = object_directory(engine)
    if command in ("configure", "build"):
        objdir.mkdir(parents=True, exist_ok=True)
        mozconfig = os.environ.get("MOZCONFIG") or str(engine / "mozconfig")
        (objdir / "mozinfo.json").write_text(
            json.dumps({"topsrcdir": str(engine), "topobjdir": str(objdir), "mozconfig": mozconfig})
            + "\\n",
            encoding="utf-8",
        )
        (objdir / "config.status").write_text(
            f"topsrcdir = {str(engine)!r}\\ntopobjdir = {str(objdir)!r}\\n", encoding="utf-8"
        )
    name_file = state / "binary-name"
    name = name_file.read_text(encoding="utf-8").strip() if name_file.exists() else "firefox"
    if command == "build":
        stamp = objdir / "dist" / "bin" / ".built"
        stamp.parent.mkdir(parents=True, exist_ok=True)
        stamp.write_text(json.dumps({"args": args}) + "\\n", encoding="utf-8")
        binaries = [objdir / "dist" / "bin" / (f"{name}.exe" if sys.platform == "win32" else name)]
        if sys.platform == "darwin":
            binaries.append(objdir / "dist" / "Synthetic.app" / "Contents" / "MacOS" / name)
        for binary in binaries:
            binary.parent.mkdir(parents=True, exist_ok=True)
            binary.write_text("#!/bin/sh\\nexit 0\\n", encoding="utf-8")
            binary.chmod(0o755)
        install_files(engine, state, objdir)
    if command == "package":
        (objdir / "dist").mkdir(parents=True, exist_ok=True)
        (objdir / "dist" / f"{name}.package").write_text("package\\n", encoding="utf-8")


def place(target: Path, source: Path, link: bool) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.is_symlink() or target.exists():
        target.unlink()
    if link:
        target.symlink_to(source)
    else:
        target.write_bytes(source.read_bytes())


def install_files(engine: Path, state: Path, objdir: Path) -> None:
    described = state / "install.json"
    if not described.exists():
        return
    install = json.loads(described.read_text(encoding="utf-8"))
    roots = [objdir / "dist" / "bin"]
    if sys.platform == "darwin":
        bundle = objdir / "dist" / "Synthetic.app" / "Contents"
        roots.append(bundle / "Resources")
        shell = bundle / "MacOS" / "xpcshell"
        shell.write_text("#!/bin/sh\\nexit 0\\n", encoding="utf-8")
        shell.chmod(0o755)
        (bundle / "Resources").mkdir(parents=True, exist_ok=True)
        (bundle / "Resources" / "application.ini").write_text("[App]\\n", encoding="utf-8")
    sep = chr(31)
    app = ["5"]
    for kind, link in (("links", True), ("copies", False)):
        for dest, source in sorted((install.get(kind) or {}).items()):
            for root in roots:
                place(root / dest, engine / source, link)
            fields = ["1", dest, str(engine / source)]
            if not link:
                fields = ["7", dest, str(engine / source), str(objdir / "faster" / ".deps" / "x"), "#", "{}", "0"]
            app.append(sep.join(fields))
    tests = ["5"]
    for dest, source in sorted((install.get("tests") or {}).items()):
        place(objdir / "_tests" / dest, engine / source, True)
        tests.append(sep.join(["1", dest, str(engine / source)]))
    for path, lines in (
        (objdir / "faster" / "install_dist_bin", app),
        (objdir / "_build_manifests" / "install" / "_tests", tests),
    ):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("\\n".join(lines) + "\\n", encoding="utf-8")
    # The faster backend's Makefile names the base each of its manifests installs into.
    (objdir / "faster" / "Makefile").write_text("INSTALL_MANIFESTS = dist/bin\\n", encoding="utf-8")


BROWSER = """
import os, subprocess, sys
content = [sys.executable, "-c", "import time; time.sleep(300)", sys.argv[1], os.environ["FIREFORGE_TEST_ENGINE"]]
while True:
    subprocess.call(content)
"""


def app_resources(engine: Path, args: list) -> Path:
    for arg in args:
        if arg.startswith("--appname=") or arg.startswith("--xpcshell="):
            return Path(arg.split("=", 1)[1]).parent.parent / "Resources"
    dist = object_directory(engine) / "dist"
    if sys.platform == "darwin":
        return dist / "Synthetic.app" / "Contents" / "Resources"
    return dist / "bin"


def wait_for(engine: Path, command: str, script: dict) -> bool:
    waited = time.time()
    while script.get("waitFor") and not (engine / script["waitFor"]).exists():
        if time.time() - waited > 120:
            print(f"{command} waited in vain for {script['waitFor']}", file=sys.stderr)
            return False
        time.sleep(0.05)
    return True


def play_harness(engine: Path, state: Path, args: list, raw_log, script: dict) -> int:
    play = script["harness"]
    tests = [arg for arg in args[1:] if not arg.startswith("-")]
    owner = str(os.getpid())
    kept = []
    if args[0] == "mochitest":
        name = next(
            (arg.split("=", 1)[1] for arg in args if arg.startswith("--testrun-manifest-file=")),
            "tests.json",
        )
        listed = object_directory(engine) / "_tests" / "testing" / "mochitest" / name
        listed.parent.mkdir(parents=True, exist_ok=True)
        listed.write_text(json.dumps(tests), encoding="utf-8")
        kept.append((listed, json.dumps(tests), "ran the test list of another harness"))
    profile = Path(tempfile.gettempdir()) / "stand-in-profile"
    profile.mkdir(parents=True, exist_ok=True)
    (profile / "owner").write_text(owner, encoding="utf-8")
    kept.append((profile / "owner", owner, "found another harness in its profile"))
    upload = os.environ.get("MOZ_UPLOAD_DIR")
    if upload:
        census = Path(upload) / "modifiedPrefs.json"
        census.parent.mkdir(parents=True, exist_ok=True)
        census.write_text(owner, encoding="utf-8")
        kept.append((census, owner, "found another harness's census in its upload folder"))
    ready = object_directory(engine) / ".harness-ready"
    ready.mkdir(parents=True, exist_ok=True)
    (ready / owner).write_text("", encoding="utf-8")
    # A harness whose first test has started is up: the next one may start.
    print(f" 0:00.24 SUITE_START: stand-in - running {len(tests)} tests", flush=True)
    for test in tests[:1]:
        print(f" 0:01.00 TEST_START: {test}", flush=True)
    if play.get("browser"):
        browser = subprocess.Popen(
            [sys.executable, "-c", BROWSER, str(app_resources(engine, args))],
            start_new_session=True,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        with (state / "browsers").open("a", encoding="utf-8", newline="\\n") as pids:
            pids.write(f"{browser.pid}\\n")
        time.sleep(1)
    waited = time.time()
    while len(list(ready.iterdir())) < play.get("together", 0):
        if time.time() - waited > 120:
            print("the harness waited in vain for another", file=sys.stderr)
            return 3
        time.sleep(0.05)
    if not wait_for(engine, args[0], script):
        return 3
    reds = dict(play.get("reds") or {})
    for rule in play.get("reads") or []:
        held = app_resources(engine, args) / rule["file"]
        if rule["holds"] not in held.read_text(encoding="utf-8"):
            reds[rule["test"]] = rule["red"]
    shared = [label for path, mine, label in kept if path.read_text(encoding="utf-8") != mine]
    if shared and tests:
        reds[tests[0]] = shared[0]
    records = [{"action": "suite_start", "tests": {"default": tests}}]
    for test in tests:
        if test != tests[0]:
            print(f" 0:01.00 TEST_START: {test}", flush=True)
        records.append({"action": "test_start", "test": test, "time": 1000})
        if test in reds:
            print(f" 0:01.50 TEST-UNEXPECTED-FAIL | {test} | {reds[test]}", flush=True)
            records.append(
                {
                    "action": "test_status",
                    "test": test,
                    "subtest": reds[test],
                    "status": "FAIL",
                    "expected": "PASS",
                }
            )
        print(f" 0:02.00 TEST_END: {'Test FAIL' if test in reds else 'Test PASS'}", flush=True)
        records.append({"action": "test_end", "test": test, "status": "OK", "time": 1400})
    records.append({"action": "suite_end"})
    failed = len([test for test in tests if test in reds])
    print(" 0:03.00 SUITE_END")
    print(f"Ran {len(tests) * 3} checks ({len(tests) * 3} subtests, 0 tests)")
    print(f"Unexpected results: {failed}")
    print("OK" if failed == 0 else "FAILED", flush=True)
    if raw_log is not None:
        with open(raw_log, "w", encoding="utf-8", newline="\\n") as raw:
            raw.write("".join(json.dumps(record) + "\\n" for record in records))
    return 0 if failed == 0 else 1


def main() -> int:
    started = time.time()
    status, script = run()
    if script and script.get("timesLog"):
        engine = Path(__file__).resolve().parent
        line = {"engine": str(engine), "args": sys.argv[1:], "started": started, "ended": time.time()}
        with open(script["timesLog"], "a", encoding="utf-8", newline="\\n") as times:
            times.write(json.dumps(line) + "\\n")
    return status


def run():
    engine = Path(__file__).resolve().parent
    state = engine / ".mach-state"
    # Lines end the same way on every host.
    sys.stdout.reconfigure(newline="\\n")
    sys.stderr.reconfigure(newline="\\n")
    args = sys.argv[1:]
    state.mkdir(parents=True, exist_ok=True)
    names = [name for name in os.environ if name.startswith("MOZ")]
    wanted = state / "record-env"
    if wanted.exists():
        names += wanted.read_text(encoding="utf-8").split()
    env = {name: os.environ[name] for name in sorted(set(names)) if name in os.environ}
    with (state / "commands.jsonl").open("a", encoding="utf-8", newline="\\n") as log:
        log.write(json.dumps({"args": args, "env": env}) + "\\n")
    if not args:
        print("No mach command provided", file=sys.stderr)
        return 2, None
    command = args[0]
    if (state / f"fail-{command}").exists():
        print(f"{command} failed", file=sys.stderr)
        return 1, None
    script_file = state / f"script-{command}.json"
    script = json.loads(script_file.read_text(encoding="utf-8")) if script_file.exists() else None
    by_arg = (script or {}).get("byArg") or {}
    script = next((by_arg[arg] for arg in args if arg in by_arg), script)
    if script is None or not script.get("noArtifacts"):
        write_artifacts(engine, state, command, args)
    if script is None:
        print(f"{command} complete")
        return 0, None
    raw_log = next((arg[len("--log-raw="):] for arg in args if arg.startswith("--log-raw=")), None)
    if raw_log is None and command == "gtest":
        raw_log = os.environ.get("MOZ_GTEST_LOG_PATH")
    if script.get("harness") is not None:
        return play_harness(engine, state, args, raw_log, script), script
    if raw_log is not None and "rawLog" in script:
        with open(raw_log, "w", encoding="utf-8", newline="\\n") as raw:
            raw.write("".join(json.dumps(record) + "\\n" for record in script["rawLog"]))
    for key, own_session in (("detach", True), ("helper", False)):
        if script.get(key):
            subprocess.Popen(
                script[key],
                start_new_session=own_session,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
    for line in script.get("stdout", []):
        print(line, flush=True)
    for line in script.get("stderr", []):
        print(line, file=sys.stderr, flush=True)
    for path, text in (script.get("writes") or {}).items():
        Path(path).write_text(text, encoding="utf-8")
    if not wait_for(engine, command, script):
        return 3, script
    time.sleep(script.get("sleep", 0))
    return script.get("exit", 0), script


if __name__ == "__main__":
    raise SystemExit(main())
`;

/** The smallest valid PNG: one transparent pixel. */
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVQI12NgAAIABQABNl7BcQAAAABJRU5ErkJggg==',
  'base64'
);

/** The files of the synthetic tree. */
export const SYNTHETIC_FIREFOX_FILES: FileTree = {
  '.gitignore': '.mach-state/\nobj-*/\n',
  mach: MACH_SCRIPT,
  'browser/moz.configure': 'imply_option("MOZ_APP_VENDOR", "Mozilla")\n',
  'browser/base/content/browser.js': 'export const browserTitle = "baseline";\n',
  'browser/base/jar.mn':
    'browser.jar:\n        content/browser/browser.js              (content/browser.js)\n',
  'browser/modules/moz.build': 'DIRS += ["newtab"]\n',
  'browser/branding/unofficial/moz.build': 'DIRS += ["content"]\n',
  'browser/branding/unofficial/default16.png': TINY_PNG,
  'browser/branding/unofficial/locales/en-US/brand.ftl':
    '-brand-shorter-name = Firefox\n-brand-short-name = Firefox\n-brand-full-name = Firefox\n',
  'toolkit/components/example/service.sys.mjs': 'export const version = 1;\n',
  'browser/base/moz.build':
    'BROWSER_CHROME_MANIFESTS += [\n    "content/test/about/browser.toml",\n]\n\nJAR_MANIFESTS += ["jar.mn"]\n',
  'toolkit/content/jar.mn': [
    'toolkit.jar:',
    '%  content global %content/global/ contentaccessible=yes',
    '   content/global/customElements.js',
    '   content/global/elements/findbar.js    (widgets/findbar.js)',
    '   content/global/elements/moz-card.css    (widgets/moz-card/moz-card.css)',
    '   content/global/elements/moz-card.mjs    (widgets/moz-card/moz-card.mjs)',
    '   content/global/elements/moz-toggle.mjs    (widgets/moz-toggle/moz-toggle.mjs)',
    '',
  ].join('\n'),
  'toolkit/content/customElements.js': `"use strict";

(() => {
  const loadExtraCustomElements = true;
  if (loadExtraCustomElements) {
    for (let [tag, script] of [
      ["findbar", "chrome://global/content/elements/findbar.js"],
      ["menulist", "chrome://global/content/elements/menulist.js"],
      ["named-deck", "chrome://global/content/elements/named-deck.js"],
    ]) {
      customElements.setElementCreationCallback(tag, () => {
        Services.scriptloader.loadSubScript(script, window);
      });
    }

    let acornElements = [
      ["moz-card", "chrome://global/content/elements/moz-card.mjs"],
      [
        "moz-toggle",
        "chrome://global/content/elements/moz-toggle.mjs",
      ],
    ];

    document.addEventListener(
      "DOMContentLoaded",
      () => {
        for (let [tag, script] of acornElements) {
          customElements.setElementCreationCallback(tag, () => {
            ChromeUtils.importESModule(script, { global: "current" });
          });
        }
      },
      { once: true }
    );
  }
})();
`,
  'toolkit/content/widgets/moz-card/moz-card.mjs': `import { html } from "chrome://global/content/vendor/lit.all.mjs";
import { MozLitElement } from "chrome://global/content/lit-utils.mjs";

export default class MozCard extends MozLitElement {
  render() {
    return html\`<link rel="stylesheet" href="chrome://global/content/elements/moz-card.css" /><slot></slot>\`;
  }
}
customElements.define("moz-card", MozCard);
`,
  'toolkit/content/widgets/moz-card/moz-card.css':
    ':host {\n  display: block;\n  color: var(--text-color);\n}\n',
};

/**
 * Writes the synthetic tree into a directory.
 *
 * @param directory - Where the tree goes
 * @param extra - Files to add or replace on top of the base tree
 */
export async function writeSyntheticFirefox(
  directory: string,
  extra: FileTree = {}
): Promise<void> {
  await writeTree(directory, { ...SYNTHETIC_FIREFOX_FILES, ...extra });
  await chmod(join(directory, 'mach'), 0o755);
}

/**
 * The file of a synthetic tree that tells its stand-in `mach build` what to
 * install, for the files a tree is made with.
 *
 * @param install - See {@link MachInstall}
 */
export function installFile(install: MachInstall): FileTree {
  return { '.mach-state/install.json': JSON.stringify(install) };
}

/**
 * Scripts what the stand-in `mach` of a synthetic tree does for one command.
 *
 * @param engineDir - The synthetic tree
 * @param command - The mach command, such as `build`
 * @param script - See {@link MachScript}
 */
export async function scriptMach(
  engineDir: string,
  command: string,
  script: MachScript
): Promise<void> {
  await writeTree(engineDir, { [`.mach-state/script-${command}.json`]: JSON.stringify(script) });
}

/** One call the stand-in `mach` received. */
interface MachCall {
  args: string[];
  /** The `MOZ*` variables it ran with, and those named in `.mach-state/record-env`. */
  env: Record<string, string>;
}

/**
 * The calls the stand-in `mach` of a synthetic tree has received, oldest first.
 *
 * @param engineDir - The synthetic tree
 */
export async function readMachLog(engineDir: string): Promise<MachCall[]> {
  let text: string;
  try {
    text = await readFile(join(engineDir, SYNTHETIC_FIREFOX_PATHS.machLog), 'utf8');
  } catch {
    return [];
  }
  return text
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as MachCall);
}

/**
 * Packs the synthetic tree the way Mozilla ships source: a `.tar.xz` whose
 * single top-level directory is `firefox-<version>`.
 *
 * @param workDir - Scratch directory the archive is created in
 * @param version - The Firefox version the archive claims
 * @param extra - Files to add or replace on top of the base tree
 * @returns The archive's path
 */
export async function makeSyntheticFirefoxArchive(
  workDir: string,
  version = '140.9.0esr',
  extra: FileTree = {}
): Promise<string> {
  const top = `firefox-${version}`;
  await writeSyntheticFirefox(join(workDir, 'archive-source', top), extra);
  const archive = join(workDir, `${top}.source.tar.xz`);
  await execFileAsync('tar', ['-cJf', archive, '-C', join(workDir, 'archive-source'), top]);
  return archive;
}
