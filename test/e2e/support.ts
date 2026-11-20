// End-to-end fixtures: a real Claude Code session with the mod loaded from
// disk, driven over stream-json, plus Tattler peers run by the helper.
//
// These specs start model turns, so they cost a little and need a logged-in
// `claude`. They use a private runtime directory and never touch live peers.

import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import {
  type Listener,
  onCleanup,
  runCli,
  sleep,
  startListener,
  waitFor,
} from '../helper/support.ts';

export { onCleanup, runCleanups, sleep, waitFor } from '../helper/support.ts';

export const PLUGIN_DIR = resolve(import.meta.dirname, '../../plugin');
export const E2E_MODEL = process.env.TATTLER_E2E_MODEL ?? 'haiku';
export const TURN_TIMEOUT_MS = 120_000;

export interface StreamEvent {
  readonly type: string;
  readonly subtype?: string;
  readonly [key: string]: unknown;
}

export interface ToolUse {
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly id: string;
}

export interface ClaudeSession {
  readonly child: ChildProcess;
  readonly sessionId: string;
  readonly workDir: string;
  readonly events: StreamEvent[];
  readonly debugLog: string;
  readonly stderr: string[];
  /** Sends a user prompt. */
  send(text: string): void;
  /** Stops the running turn, as Esc does in the terminal. */
  interrupt(): void;
  /** Completed turns so far. */
  results(): StreamEvent[];
  /** Waits until `count` turns have completed in total. */
  waitForResults(count: number, timeoutMs?: number): Promise<StreamEvent[]>;
  toolUses(): ToolUse[];
  toolResults(): Array<{ id: string; text: string; isError: boolean }>;
  assistantText(): string;
  /** Lines the mod wrote to the debug log. */
  modLog(): string[];
  /** The rows of the session's transcript file. */
  transcript(): Array<Record<string, unknown>>;
  close(): Promise<number | null>;
  kill(signal?: NodeJS.Signals): Promise<number | null>;
}

export interface SessionOptions {
  /**
   * `XDG_RUNTIME_DIR` for the session: the Tattler directory is
   * `<runtimeBase>/sandpiper`. Leave it out to join the machine's live peers.
   */
  readonly runtimeBase?: string;
  readonly sessionId?: string;
  readonly resume?: string;
  readonly env?: Record<string, string>;
  readonly allowedTools?: readonly string[];
  readonly pluginOptions?: Record<string, unknown>;
  /** The working directory. A resume must use the directory of the session it resumes. */
  readonly workDir?: string;
}

export function tempRuntimeBase(): string {
  const dir = mkdtempSync('/tmp/tt-e2e-');
  onCleanup(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function tattlerDir(runtimeBase: string): string {
  return join(runtimeBase, 'sandpiper');
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block: { type?: string; text?: string; content?: unknown }) =>
      block.type === 'text' ? (block.text ?? '') : block.type === 'tool_result' ? textOf(block.content) : '',
    )
    .join('');
}

/** A working directory for a session. The session that uses it removes it. */
export function tempWorkDir(): string {
  return realpathSync(mkdtempSync('/tmp/tt-e2e-work-'));
}

export function startClaudeSession(options: SessionOptions): ClaudeSession {
  const sessionId = options.resume ?? options.sessionId ?? crypto.randomUUID();
  const workDir = options.workDir ?? tempWorkDir();
  // Claude Code keeps each working directory's transcripts in a folder named
  // after its path. Remove the one this session makes.
  const projectDir = join(homedir(), '.claude', 'projects', workDir.replace(/[^A-Za-z0-9]/g, '-'));
  onCleanup(() => {
    rmSync(workDir, { recursive: true, force: true });
    if (basename(projectDir).endsWith(basename(workDir))) {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });
  const debugLog = join(workDir, `debug-${Date.now().toString(36)}.log`);

  const args = [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--replay-user-messages',
    '--plugin-dir',
    PLUGIN_DIR,
    '--model',
    E2E_MODEL,
    '--debug-file',
    debugLog,
    '--max-budget-usd',
    '2',
    ...(options.resume ? ['--resume', options.resume] : ['--session-id', sessionId]),
  ];
  if (options.allowedTools?.length) {
    args.push('--allowedTools', options.allowedTools.join(','));
  }
  if (options.pluginOptions) {
    args.push('--settings', JSON.stringify({ pluginConfigs: { tattler: { options: options.pluginOptions } } }));
  }

  const env: NodeJS.ProcessEnv = { ...process.env, ...options.env };
  if (options.runtimeBase !== undefined) env.XDG_RUNTIME_DIR = options.runtimeBase;
  delete env.TATTLER_RUNTIME_NAMESPACE;
  if (options.env?.TATTLER_ID === undefined) delete env.TATTLER_ID;
  const child = spawn('claude', args, { cwd: workDir, env, stdio: ['pipe', 'pipe', 'pipe'] });

  const events: StreamEvent[] = [];
  const stderr: string[] = [];
  let buffered = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    buffered += chunk;
    for (let newline = buffered.indexOf('\n'); newline >= 0; newline = buffered.indexOf('\n')) {
      const line = buffered.slice(0, newline).trim();
      buffered = buffered.slice(newline + 1);
      if (line === '') continue;
      try {
        events.push(JSON.parse(line) as StreamEvent);
      } catch {
        stderr.push(`unparsed stdout: ${line}`);
      }
    }
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => stderr.push(chunk));

  const exited = new Promise<number | null>((done) => child.once('exit', (code) => done(code)));
  const isRunning = (): boolean => child.exitCode === null && child.signalCode === null;
  const kill = async (signal: NodeJS.Signals = 'SIGKILL'): Promise<number | null> => {
    if (isRunning()) child.kill(signal);
    return await exited;
  };
  onCleanup(async () => {
    await kill('SIGKILL');
  });

  const results = (): StreamEvent[] => events.filter((event) => event.type === 'result');
  const blocks = (type: 'assistant' | 'user'): Array<Record<string, unknown>> =>
    events
      .filter((event) => event.type === type)
      .flatMap((event) => {
        const content = (event.message as { content?: unknown } | undefined)?.content;
        return Array.isArray(content) ? (content as Array<Record<string, unknown>>) : [];
      });

  return {
    child,
    sessionId,
    workDir,
    events,
    debugLog,
    stderr,
    send(text: string): void {
      child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: text } })}\n`);
    },
    interrupt(): void {
      const request = { type: 'control_request', request_id: `interrupt-${events.length}`, request: { subtype: 'interrupt' } };
      child.stdin.write(`${JSON.stringify(request)}\n`);
    },
    results,
    async waitForResults(count: number, timeoutMs: number = TURN_TIMEOUT_MS): Promise<StreamEvent[]> {
      await waitFor(
        () => {
          if (!isRunning() && results().length < count) {
            throw new Error(`claude exited early: ${stderr.join('').slice(-2000)}`);
          }
          return results().length >= count;
        },
        timeoutMs,
        `${count} completed turn(s); saw ${results().length}. stderr: ${stderr.join('').slice(-500)}`,
      );
      return results();
    },
    toolUses: () =>
      blocks('assistant')
        .filter((block) => block.type === 'tool_use')
        .map((block) => ({
          name: String(block.name),
          input: (block.input ?? {}) as Record<string, unknown>,
          id: String(block.id),
        })),
    toolResults: () =>
      blocks('user')
        .filter((block) => block.type === 'tool_result')
        .map((block) => ({
          id: String(block.tool_use_id),
          text: textOf(block.content),
          isError: block.is_error === true,
        })),
    assistantText: () =>
      blocks('assistant')
        .filter((block) => block.type === 'text')
        .map((block) => String(block.text))
        .join('\n'),
    modLog: () => {
      try {
        return readFileSync(debugLog, 'utf8')
          .split('\n')
          .filter((line) => /tattler/i.test(line) && !line.includes('MCP server "tattler"'));
      } catch {
        return [];
      }
    },
    transcript: () => {
      const file = join(projectDir, `${sessionId}.jsonl`);
      if (!existsSync(file)) {
        return [];
      }
      return readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => line.trim() !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    },
    async close(): Promise<number | null> {
      child.stdin.end();
      const timer = setTimeout(() => void kill('SIGKILL'), 15_000);
      const code = await exited;
      clearTimeout(timer);
      return code;
    },
    kill,
  };
}

/** A Tattler peer run by the helper, in the session's runtime directory. */
export async function startPeer(runtimeBase: string, name: string): Promise<Listener> {
  return await startListener({
    runtime: 'bun',
    runtimeDir: tattlerDir(runtimeBase),
    sessionId: crypto.randomUUID(),
    name,
  });
}

export async function peerSend(
  runtimeBase: string,
  peer: Listener,
  to: string,
  message: string,
): Promise<Record<string, unknown>> {
  const result = await runCli(
    'bun',
    [
      'send',
      `--from=${peer.ready.identity.name}`,
      `--to=${to}`,
      `--runtime-dir=${tattlerDir(runtimeBase)}`,
      `--self-socket=${peer.ready.identity.socketPath}`,
    ],
    message,
  );
  return result.json;
}

export interface PeerInfo {
  readonly name: string;
  readonly shortId: string;
  readonly socketPath: string;
}

export async function listPeersIn(runtimeBase: string, selfSocket?: string): Promise<PeerInfo[]> {
  const args = ['list', `--runtime-dir=${tattlerDir(runtimeBase)}`];
  if (selfSocket) args.push(`--self-socket=${selfSocket}`);
  return ((await runCli('bun', args)).json.peers ?? []) as PeerInfo[];
}

/** Waits for the Claude session's own Tattler peer to appear and returns it. */
export async function waitForSessionPeer(runtimeBase: string, except: readonly string[] = []): Promise<PeerInfo> {
  return await waitFor(
    async () => (await listPeersIn(runtimeBase)).find((peer) => !except.includes(peer.name)),
    30_000,
    'the Claude session to appear as a Tattler peer',
  );
}

export { sleep as pause };
