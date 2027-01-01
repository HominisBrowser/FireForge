// SPDX-License-Identifier: EUPL-1.2
/**
 * The TypeScript compiler as both type passes use it: the native one, a
 * process of its own that answers over its pipes. It gets the in-memory files
 * once, then programs, and is asked for their diagnostics.
 *
 * Several programs are checked at once. A compiler that dies or refuses says
 * nothing about which of them it was: a new one then checks each of them
 * alone, file by file, and the file it fails on is named. A failure is never
 * an empty result.
 */
import { createRequire } from 'node:module';
import { dirname, join, posix } from 'node:path';

import { version } from '@typescript/native';
import type { API, Diagnostic, Program, RawCompilerOptions } from '@typescript/native/async';
import type { AsyncTransport, AsyncTransportResponse } from '@typescript/native/async/transport';

import { ExitCode, FireForgeError, toError } from '../kernel/errors.js';
import { exists, listDir, readText, toPosixPath } from '../kernel/fs.js';
import { parseJson } from '../kernel/json.js';
import { type Conversation, converse } from '../kernel/process/spawn.js';
import { s } from '../kernel/schema.js';

/** The compiler's version, which is part of every answer. */
export const compilerVersion = version;

/** Compiler options by name, those with a set of values as the compiler numbers them. */
export type CompilerOptions = RawCompilerOptions;

/** Programs checked at once. Their checkers hold their types side by side, so this bounds the memory. */
const AT_ONCE = 8;

/** A module specifier of a file, wherever the compiler reads one: a statement, a call, a type, a JSDoc tag. */
export interface ModuleImport {
  readonly specifier: string;
  /** Whether it led to a file. */
  readonly resolved: boolean;
  /** Where the import or export declaration it belongs to lies. */
  readonly statement: { readonly start: number; readonly end: number } | undefined;
}

/** One diagnostic of a program. */
export interface CompilerDiagnostic {
  /** Absolute, or undefined when it is about the program. */
  readonly file: string | undefined;
  readonly start: number;
  /** 1-based, as is the column. */
  readonly line: number;
  readonly column: number;
  readonly code: number;
  readonly severity: 'error' | 'warning';
  /** The message with its nested ones, each indented on a line of its own. */
  readonly message: string;
  /** The files its related notes point into. */
  readonly related: readonly (string | undefined)[];
  /** The module specifiers of the file it is on. */
  readonly imports: () => Promise<readonly ModuleImport[]>;
}

/** A program to check. */
export interface ProgramRequest {
  /** Absolute paths, in the order the compiler reads them. */
  readonly roots: readonly string[];
  readonly options: CompilerOptions;
  /**
   * The files to report on: these, or those of the whole program it picks. Without it every file
   * counts, and what is wrong with the program itself.
   */
  readonly report?: readonly string[] | ((file: string) => boolean);
}

/** Where a compiler failed. What it had answered before still counts. */
export interface CompilerFailure {
  readonly error: Error;
  /** The file it was asked about, or undefined when it did not get that far. */
  readonly file: string | undefined;
}

/** What came of one program. */
export interface ProgramResult<T> {
  readonly findings: readonly T[];
  /** Where the compiler failed on it, if it did. */
  readonly failure: CompilerFailure | undefined;
}

/** Turns what is said about a program into findings, while the program is open. */
export type Judge<T> = (
  request: ProgramRequest,
  diagnostics: readonly CompilerDiagnostic[]
) => Promise<readonly T[]>;

/** What a directory holds directly, by name. */
export interface DirectoryEntries {
  readonly files: readonly string[];
  readonly directories: readonly string[];
}

/** A directory the compiler reads through FireForge instead of from disk. Paths are relative to it, with forward slashes. */
export interface ServedDirectory {
  /** Its absolute path. What lies there on disk is not seen. */
  readonly root: string;
  /** A file's bytes, or undefined when there is no such file. */
  read(path: string): Promise<Uint8Array | undefined>;
  /** What a directory holds, the empty path being the root, or undefined when there is no such directory. */
  list(path: string): Promise<DirectoryEntries | undefined>;
}

/** What a compiler works on. */
export interface CompilerSetup {
  /** Files the compiler finds in memory, over those on disk, by absolute path. */
  readonly files: ReadonlyMap<string, string>;
  /**
   * Leads each module specifier the compiler meets to an absolute path, or to
   * nothing. The compiler asks for every one, so none is resolved behind its
   * back, and nothing is read from disk. Without it the compiler resolves
   * them itself, on disk.
   */
  readonly resolveModule?: (specifier: string) => string | undefined;
  /** A directory that is not on disk. */
  readonly served?: ServedDirectory | undefined;
  /** The program to run as the compiler; {@link compilerBinary} by default. */
  readonly binary?: string;
}

/**
 * The compiler's executable, from the package for this platform that is
 * installed beside FireForge.
 *
 * @param platform - `<os>-<cpu>` as npm names them
 * @throws FireForgeError `typescript-missing` when that package is not installed
 */
export function compilerBinary(platform = `${process.platform}-${process.arch}`): string {
  const name = `@typescript/typescript-${platform}`;
  try {
    const native = createRequire(import.meta.url).resolve('@typescript/native/package.json');
    const manifest = createRequire(native).resolve(`${name}/package.json`);
    return join(dirname(manifest), 'lib', platform.startsWith('win32') ? 'tsc.exe' : 'tsc');
  } catch (error: unknown) {
    throw new FireForgeError(
      'typescript-missing',
      `The TypeScript compiler for this platform (${name}) is not installed.`,
      {
        exitCode: ExitCode.MISSING_DEPENDENCY,
        hint: 'It is an optional dependency that comes with FireForge. Install again without "--omit=optional" or "--no-optional".',
        cause: error,
      }
    );
  }
}

const DOM_CONSTRUCTOR = /declare var (\w+): \{\s*prototype: (\w+);/g;

/**
 * `lib.dom.d.ts` with Gecko's additions: the cross-compartment `isInstance`
 * predicate on every DOM constructor, and `MouseEvent.MOZ_SOURCE_PEN`.
 */
function withGeckoDomTypes(library: string): string {
  return library.replace(
    DOM_CONSTRUCTOR,
    (declaration: string, name: string, instance: string) =>
      `${declaration}\n    isInstance(value: unknown): value is ${instance};` +
      (name === 'MouseEvent' ? '\n    readonly MOZ_SOURCE_PEN: number;' : '')
  );
}

const LIBRARY_DECLARATION =
  /^(?:declare )?(?:abstract )?(?:var|let|const|function|class|interface|type|namespace|module) +([\w$]+)/gm;

/** The compiler's libraries by absolute path, `lib.dom.d.ts` with Gecko's additions. */
async function libraryFiles(): Promise<Map<string, string>> {
  const directory = dirname(compilerBinary());
  const files = new Map<string, string>();
  for (const { name } of await listDir(directory)) {
    if (!name.endsWith('.d.ts')) continue;
    const text = await readText(join(directory, name));
    files.set(join(directory, name), name === 'lib.dom.d.ts' ? withGeckoDomTypes(text) : text);
  }
  return files;
}

/**
 * The global names that are taken in every program: the two of the compiler
 * itself, and those its libraries declare, whichever of them a program takes in.
 *
 * @throws FireForgeError `typescript-missing` when the compiler is not installed
 */
export async function libraryNames(): Promise<Set<string>> {
  const names = new Set(['globalThis', 'undefined']);
  for (const text of (await libraryFiles()).values())
    for (const [, declared = ''] of text.matchAll(LIBRARY_DECLARATION)) names.add(declared);
  return names;
}

const messageSchema = s.object(
  {
    id: s.union(s.number(), s.string()).optional(),
    method: s.string().optional(),
    params: s.unknown().optional(),
    result: s.unknown().optional(),
    error: s.object({ message: s.string() }, { unknownKeys: 'keep' }).optional(),
  },
  { unknownKeys: 'keep' }
);
const binarySchema = s.object({ data: s.string() });

const HEADER_END = '\r\n\r\n';

/** How a compiler process ended, in one line: the crash it reports, or its first word on stderr. */
function ending({ exitCode, stderr }: { exitCode: number; stderr: string }): string {
  const said = /^(?:fatal error|panic|runtime): .*/m.exec(stderr)?.[0] ?? stderr.split('\n')[0];
  return `it ended with exit code ${exitCode}${said === undefined || said === '' ? '' : `: ${said}`}`;
}

type Callback = Parameters<NonNullable<AsyncTransport['registerCallback']>>[1];

/**
 * JSON-RPC over the pipes of a compiler process. Once the process has ended,
 * by itself or not, every request it left unanswered and every later one is
 * rejected.
 */
class Pipes implements AsyncTransport {
  private readonly child: Conversation;
  private readonly waiting = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly callbacks = new Map<string, Callback>();
  private received: Buffer[] = [];
  /** Bytes in `received`, and how many the message under way takes. */
  private held = 0;
  private wanted = 0;
  private nextId = 0;
  private failure: Error | undefined;

  constructor(binary: string, args: readonly string[]) {
    this.child = converse(binary, args, (chunk) => {
      this.receive(chunk);
    });
    void this.child.ended.then((exit) => {
      this.fail(new Error(ending(exit)));
    });
  }

  async request(method: string, payload: string): Promise<AsyncTransportResponse<string>> {
    const result = await this.ask(method, payload);
    const value = result === undefined ? '' : JSON.stringify(result);
    return { value, bytesSent: payload.length, bytesReceived: value.length };
  }

  async requestBinary(
    method: string,
    payload: Uint8Array
  ): Promise<AsyncTransportResponse<Uint8Array>> {
    const answer = binarySchema.validate(
      await this.ask(method, Buffer.from(payload).toString('utf8'))
    );
    const value = answer.ok ? Buffer.from(answer.value.data, 'base64') : new Uint8Array();
    return { value, bytesSent: payload.length, bytesReceived: value.length };
  }

  registerCallback(name: string, callback: Callback): void {
    this.callbacks.set(name, callback);
  }

  unregisterCallback(name: string): void {
    this.callbacks.delete(name);
  }

  close(): Promise<void> {
    return this.child.kill();
  }

  private ask(method: string, payload: string): Promise<unknown> {
    if (this.failure !== undefined) return Promise.reject(this.failure);
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.send(`"id":${id},"method":${JSON.stringify(method)},"params":${payload || 'null'}`);
    });
  }

  private send(members: string): void {
    const body = `{"jsonrpc":"2.0",${members}}`;
    this.child.send(`Content-Length: ${Buffer.byteLength(body)}${HEADER_END}${body}`);
  }

  private fail(error: Error): void {
    this.failure ??= error;
    for (const { reject } of this.waiting.values()) reject(error);
    this.waiting.clear();
  }

  private receive(chunk: Buffer): void {
    this.received.push(chunk);
    this.held += chunk.length;
    if (this.held < this.wanted) return;
    let data = Buffer.concat(this.received);
    this.wanted = 0;
    for (;;) {
      const head = data.indexOf(HEADER_END);
      if (head === -1) break;
      const length = /Content-Length: *(\d+)/i.exec(data.toString('latin1', 0, head))?.[1];
      if (length === undefined) {
        this.fail(new Error('it sent something that is no answer'));
        break;
      }
      const start = head + HEADER_END.length;
      const end = start + Number(length);
      if (data.length < end) {
        this.wanted = end;
        break;
      }
      this.dispatch(data.toString('utf8', start, end));
      data = data.subarray(end);
    }
    this.received = [data];
    this.held = data.length;
  }

  private dispatch(text: string): void {
    let read: unknown;
    try {
      read = parseJson(text);
    } catch {
      // What is no JSON is no message either.
    }
    const message = messageSchema.validate(read);
    if (!message.ok) {
      this.fail(new Error('it sent something that is no answer'));
      return;
    }
    const { id, method, params, result, error } = message.value;
    if (method !== undefined) {
      if (id !== undefined) void this.answer(id, method, params);
      return;
    }
    const request = typeof id === 'number' ? this.waiting.get(id) : undefined;
    if (request === undefined || typeof id !== 'number') return;
    this.waiting.delete(id);
    if (error === undefined) request.resolve(result ?? undefined);
    else request.reject(new Error(error.message));
  }

  /** Answers a question of the compiler: where a module specifier leads. */
  private async answer(id: number | string, method: string, params: unknown): Promise<void> {
    let answer: string;
    try {
      const callback = this.callbacks.get(method);
      if (callback === undefined) throw new Error(`Nothing answers ${method}`);
      answer = `"result":${(await callback(method, JSON.stringify(params))) || 'null'}`;
    } catch (error: unknown) {
      answer = `"error":${JSON.stringify({ code: -32603, message: toError(error).message })}`;
    }
    this.send(`"id":${JSON.stringify(id)},${answer}`);
  }
}

/** What the compiler asks about a path, and how a served directory answers. */
const QUESTIONS: Readonly<
  Record<string, (served: ServedDirectory, path: string) => Promise<unknown>>
> = {
  readFile: async (served, path) => {
    const bytes = await served.read(path);
    return bytes === undefined ? undefined : Buffer.from(bytes).toString('utf8');
  },
  fileExists: async (served, path) =>
    path !== '' &&
    (await served.list(directoryOf(path)))?.files.includes(posix.basename(path)) === true,
  directoryExists: async (served, path) => (await served.list(path)) !== undefined,
  getAccessibleEntries: async (served, path) =>
    (await served.list(path)) ?? { files: [], directories: [] },
};

/** The directory of a relative path, empty at the top. */
function directoryOf(path: string): string {
  const directory = posix.dirname(path);
  return directory === '.' ? '' : directory;
}

/** Answers what the compiler asks about files: for a served directory from it, else from disk. */
function serve(pipes: Pipes, served: ServedDirectory): void {
  const root = `${toPosixPath(served.root)}/`;
  for (const [name, answer] of Object.entries(QUESTIONS)) {
    pipes.registerCallback(name, async (_, asked) => {
      const path = parseJson(asked);
      if (typeof path !== 'string') throw new Error(`${name} names no path`);
      if (!`${path}/`.startsWith(root)) return '{"kind":"useOS"}';
      const value = await answer(served, path.slice(root.length));
      return JSON.stringify(value === undefined ? { kind: 'missing' } : { kind: 'value', value });
    });
  }
}

/** A compiler process that holds the files, ready for programs. */
interface Session {
  readonly api: API;
  readonly native: typeof import('@typescript/native/async');
  open(
    programs: readonly ProgramRequest[]
  ): Promise<{ programs: readonly Program[]; dispose: () => Promise<void> }>;
}

async function startSession(setup: CompilerSetup): Promise<Session> {
  const native = await import('@typescript/native/async');
  const { createFileSystem, createFileSystemLayer } = await import('@typescript/native/fs');
  const binary = compilerBinary();
  const { resolveModule } = setup;
  const files = [...(await libraryFiles()), ...setup.files];
  const fileSystem =
    resolveModule === undefined ? createFileSystemLayer(files) : createFileSystem(files);
  const { served } = setup;
  const callbacks = ['realpath:identity', ...(served === undefined ? [] : Object.keys(QUESTIONS))];
  const args = ['--api', '--async', '--cwd', '/', `--callbacks=${callbacks.join(',')}`];
  const caseSensitive = !(await exists(join(dirname(binary), 'LIB.DOM.D.TS')));
  args.push(`--useCaseSensitiveFileNames=${caseSensitive}`);
  const pipes = new Pipes(setup.binary ?? binary, args);
  if (served !== undefined) serve(pipes, served);
  const api = new native.API({ transport: pipes });
  try {
    const base = await api.createSnapshot({ fileSystem });
    const resolver =
      resolveModule === undefined
        ? undefined
        : await api.createModuleResolver(
            {},
            {
              resolveModuleName: (specifier) => {
                const target = resolveModule(specifier);
                return target === undefined ? {} : { resolvedFileName: target };
              },
            }
          );
    return {
      api,
      native,
      open: async (requests) => {
        const snapshot = await base.update({
          createPrograms: requests.map((request) => ({
            rootFiles: request.roots,
            compilerOptions: request.options,
            ...(resolver === undefined ? {} : { options: { moduleResolver: resolver } }),
          })),
        });
        return {
          programs: snapshot.operation.createdPrograms,
          dispose: () => snapshot.dispose(),
        };
      },
    };
  } catch (error: unknown) {
    await api.close().catch(() => undefined);
    throw error;
  }
}

/** Reads the module specifiers of a program's file from its syntax tree. */
async function importsOf(program: Program, file: string): Promise<ModuleImport[]> {
  const is = await import('@typescript/native/ast/is');
  const source = await program.getSourceFile(file);
  if (source === undefined) return [];
  const imports: ModuleImport[] = [];
  for (const literal of source.imports) {
    if (!is.isStringLiteral(literal) && !is.isNoSubstitutionTemplateLiteral(literal)) continue;
    const { parent } = literal;
    const declaration = is.isImportDeclaration(parent) || is.isExportDeclaration(parent);
    const target = await program.getResolvedModuleFromModuleSpecifier(literal, file);
    imports.push({
      specifier: literal.text,
      resolved: target !== undefined && target.resolvedFileName !== '',
      statement: declaration ? { start: parent.getStart(source), end: parent.end } : undefined,
    });
  }
  return imports;
}

/** The refusal for a compiler nothing can be asked of. An error that names its own cause stays. */
function refusal(what: string, error: unknown): FireForgeError {
  if (error instanceof FireForgeError) return error;
  return new FireForgeError(
    'typescript-failed',
    `The TypeScript compiler ${what}: ${toError(error).message}.`,
    { cause: error }
  );
}

/** The compiler of one pass, from {@link withCompiler}. */
export class Compiler {
  private session: Session | undefined;

  constructor(private readonly setup: CompilerSetup) {}

  /**
   * Reads a `jsconfig.json` or `tsconfig.json` with everything it extends.
   *
   * @param file - Its absolute path
   * @returns The effective options and files, and what is wrong with them;
   *   `options` is undefined when the file itself does not parse
   * @throws FireForgeError `typescript-failed` when the compiler answers nothing
   */
  async readProject(file: string): Promise<{
    options: CompilerOptions | undefined;
    files: readonly string[];
    diagnostics: CompilerDiagnostic[];
  }> {
    const session = await this.running();
    try {
      const read = await session.api.readConfigFile(file);
      if (read.error !== undefined) {
        const diagnostics = [this.diagnostic(session, undefined, read.error)];
        return { options: undefined, files: [], diagnostics };
      }
      const parsed = await session.api.parseConfigFile(file);
      return {
        options: parsed.options,
        files: parsed.fileNames,
        diagnostics: parsed.errors.map((error) => this.diagnostic(session, undefined, error)),
      };
    } catch (error: unknown) {
      throw refusal(`failed on ${file}`, error);
    }
  }

  /**
   * Checks programs and turns what is said about each into findings.
   *
   * @param requests - The programs
   * @param judge - Called with a program's diagnostics while it is open: once
   *   with all of them, or once per file after a failure
   * @returns The programs' results, in their order
   * @throws FireForgeError `typescript-failed` when no compiler can be started
   */
  async check<T>(
    requests: readonly ProgramRequest[],
    judge: Judge<T>
  ): Promise<ProgramResult<T>[]> {
    const checked: ProgramResult<T>[] = [];
    for (let at = 0; at < requests.length; at += AT_ONCE) {
      const batch = requests.slice(at, at + AT_ONCE);
      const session = await this.running();
      const together = await this.together(session, batch, judge).catch(() => undefined);
      if (together !== undefined) {
        checked.push(...together.map((findings) => ({ findings, failure: undefined })));
        continue;
      }
      for (const request of batch) {
        await this.close();
        checked.push(await this.alone(await this.running(), request, judge));
      }
      await this.close();
    }
    return checked;
  }

  /** Ends the compiler process. */
  async close(): Promise<void> {
    const { session } = this;
    this.session = undefined;
    // What a dead process no longer answers needs no closing.
    await session?.api.close().catch(() => undefined);
  }

  private async running(): Promise<Session> {
    try {
      this.session ??= await startSession(this.setup);
      return this.session;
    } catch (error: unknown) {
      throw refusal('could not be started', error);
    }
  }

  private async together<T>(
    session: Session,
    batch: readonly ProgramRequest[],
    judge: Judge<T>
  ): Promise<(readonly T[])[]> {
    const { programs, dispose } = await session.open(batch);
    const findings = await Promise.all(
      batch.map(async (request, index) => {
        const program = this.opened(programs, index);
        const report = await this.reported(program, request);
        if (report?.length === 0) return judge(request, []);
        const said = await Promise.all([
          report === undefined ? this.aboutProgram(program) : [],
          program.getSyntacticDiagnostics(report),
          program.getSemanticDiagnostics(report),
        ]);
        return judge(
          request,
          said.flatMap((part) => this.read(session, program, part))
        );
      })
    );
    await dispose();
    return findings;
  }

  private async alone<T>(
    session: Session,
    request: ProgramRequest,
    judge: Judge<T>
  ): Promise<ProgramResult<T>> {
    const findings: T[] = [];
    let file: string | undefined;
    try {
      const { programs } = await session.open([request]);
      const program = this.opened(programs, 0);
      if (request.report === undefined) {
        const about = await this.aboutProgram(program);
        findings.push(...(await judge(request, this.read(session, program, about))));
      }
      const report = await this.reported(program, request);
      for (file of report ?? (await program.getSourceFileNames())) {
        const said = [
          ...(await program.getSyntacticDiagnostics(file)),
          ...(await program.getSemanticDiagnostics(file)),
        ];
        findings.push(...(await judge(request, this.read(session, program, said))));
      }
      return { findings, failure: undefined };
    } catch (error: unknown) {
      if (error instanceof FireForgeError) throw error;
      return { findings, failure: { error: toError(error), file } };
    }
  }

  private async reported(
    program: Program,
    { report }: ProgramRequest
  ): Promise<readonly string[] | undefined> {
    return typeof report === 'function'
      ? (await program.getSourceFileNames()).filter(report)
      : report;
  }

  private opened(programs: readonly Program[], index: number): Program {
    const program = programs[index];
    if (program === undefined) throw new Error('it did not open the program');
    return program;
  }

  private async aboutProgram(program: Program): Promise<Diagnostic[]> {
    const options = await program.getProgramDiagnostics();
    return [...options, ...(await program.getGlobalDiagnostics())];
  }

  private read(
    session: Session,
    program: Program,
    said: readonly Diagnostic[]
  ): CompilerDiagnostic[] {
    return session.native
      .sortAndDeduplicateDiagnostics(said)
      .map((diagnostic) => this.diagnostic(session, program, diagnostic));
  }

  private diagnostic(
    { native }: Session,
    program: Program | undefined,
    said: Diagnostic
  ): CompilerDiagnostic {
    const file = said.fileName;
    return {
      file,
      start: said.pos,
      line: (said.startPosition?.line ?? 0) + 1,
      column: (said.startPosition?.character ?? 0) + 1,
      code: said.code,
      severity: native.DiagnosticCategory[said.category] === 'Error' ? 'error' : 'warning',
      message: native.flattenDiagnosticMessage(said, '\n'),
      related: (said.relatedInformation ?? []).map((note) => note.fileName),
      imports: () =>
        program === undefined || file === undefined
          ? Promise.resolve([])
          : importsOf(program, file),
    };
  }
}

/**
 * Runs a pass with a compiler and ends its process, however the pass ends. The
 * process starts with the first question.
 */
export async function withCompiler<T>(
  setup: CompilerSetup,
  work: (compiler: Compiler) => Promise<T>
): Promise<T> {
  const compiler = new Compiler(setup);
  try {
    return await work(compiler);
  } finally {
    await compiler.close();
  }
}

/**
 * The finding for a compiler that failed instead of answering, a type built
 * from itself without end among the causes. It sits on the file that was
 * being checked, or on the program when none was.
 *
 * @param failure - Where it failed
 * @param program - The program as the message names it
 */
export function compilerFailure({ error }: CompilerFailure, program: string): string {
  return (
    `The TypeScript compiler failed here (${error.message}), so the rest of ${program} was not checked. ` +
    'A type that is built from itself without end can do this: look at the last type-level edit.'
  );
}
