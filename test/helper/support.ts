// Shared fixtures for the helper specs.

import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import * as net from 'node:net';
import { join, resolve } from 'node:path';

export const HELPER_MAIN = resolve(import.meta.dirname, '../../plugin/helper/main.ts');

function hasRuntime(command: string): boolean {
  return spawnSync(command, ['--version'], { stdio: 'ignore' }).status === 0;
}

/** The helper must behave the same under every runtime the mod may pick. */
export const RUNTIMES: readonly string[] = ['bun', 'node'].filter(hasRuntime);

const cleanups: Array<() => void | Promise<void>> = [];

export function onCleanup(cleanup: () => void | Promise<void>): void {
  cleanups.push(cleanup);
}

export async function runCleanups(): Promise<void> {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch {
      // Best effort.
    }
  }
}

/** Unix socket paths are capped near 104 bytes on macOS; keep the directory short. */
export function tempRuntimeDir(): string {
  const dir = mkdtempSync('/tmp/tt-');
  onCleanup(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function waitFor<T>(
  probe: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 5_000,
  what = 'condition',
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined && value !== false) {
      return value as T;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}`);
    }
    await sleep(25);
  }
}

export interface HelperEvent {
  readonly event: string;
  readonly [key: string]: unknown;
}

export interface ReadyEvent extends HelperEvent {
  readonly identity: { readonly name: string; readonly shortId: string; readonly socketPath: string };
  readonly runtimeDir: string;
  readonly idFile: string;
  readonly pid: number;
}

export interface Listener {
  readonly child: ChildProcess;
  readonly events: HelperEvent[];
  readonly stderr: string[];
  readonly ready: ReadyEvent;
  messages(): Array<{ id: string; from: string; message: string }>;
  stop(signal?: NodeJS.Signals): Promise<number | null>;
}

export interface ListenOptions {
  readonly runtime: string;
  readonly runtimeDir: string;
  readonly sessionId: string;
  readonly name?: string;
  readonly namePrefix?: string;
  readonly env?: Record<string, string>;
}

export async function startListener(options: ListenOptions): Promise<Listener> {
  const args = [HELPER_MAIN, 'listen', '--session-id', options.sessionId, '--runtime-dir', options.runtimeDir];
  if (options.name !== undefined) args.push('--name', options.name);
  if (options.namePrefix !== undefined) args.push('--name-prefix', options.namePrefix);

  const env: NodeJS.ProcessEnv = { ...process.env, ...options.env };
  if (options.env?.TATTLER_ID === undefined) delete env.TATTLER_ID;
  const child = spawn(options.runtime, args, { stdio: ['ignore', 'pipe', 'pipe'], env });

  const events: HelperEvent[] = [];
  const stderr: string[] = [];
  let buffered = '';
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    buffered += chunk;
    for (;;) {
      const newlineIdx = buffered.indexOf('\n');
      if (newlineIdx === -1) break;
      const line = buffered.slice(0, newlineIdx);
      buffered = buffered.slice(newlineIdx + 1);
      if (line.trim().length > 0) events.push(JSON.parse(line) as HelperEvent);
    }
  });
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => stderr.push(chunk));

  const exited = new Promise<number | null>((resolveExit) => child.once('exit', (code) => resolveExit(code)));
  const stop = async (signal: NodeJS.Signals = 'SIGTERM'): Promise<number | null> => {
    if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    return await exited;
  };
  onCleanup(async () => {
    await stop('SIGKILL');
  });

  const first = await waitFor(() => events[0], 10_000, `helper ready event (stderr: ${stderr.join('')})`);
  if (first.event !== 'ready') {
    throw new Error(`helper did not become ready: ${JSON.stringify(first)} ${stderr.join('')}`);
  }

  return {
    child,
    events,
    stderr,
    ready: first as ReadyEvent,
    messages: () =>
      events
        .filter((event) => event.event === 'message')
        .map((event) => event.message as { id: string; from: string; message: string }),
    stop,
  };
}

export interface CliResult {
  readonly status: number | null;
  readonly json: Record<string, unknown>;
  readonly stdout: string;
  readonly stderr: string;
}

export function runCli(runtime: string, args: readonly string[], stdin?: string): Promise<CliResult> {
  // Asynchronous on purpose: specs run peers inside this process, and a
  // synchronous spawn would stop them from answering.
  return new Promise((resolveResult, reject) => {
    const child = spawn(runtime, [HELPER_MAIN, ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('close', (status) => {
      const line = stdout.trim().split('\n').pop() ?? '';
      let json: Record<string, unknown> = {};
      try {
        json = JSON.parse(line) as Record<string, unknown>;
      } catch {
        // Leave empty; the caller asserts on stdout.
      }
      resolveResult({ status, json, stdout, stderr });
    });
    child.stdin.end(stdin ?? '');
  });
}

/** Sends raw bytes on a fresh connection and collects everything the peer writes back. */
export function rawExchange(
  socketPath: string,
  payload: string | undefined,
  options: { readonly endAfterWrite?: boolean; readonly timeoutMs?: number } = {},
): Promise<string> {
  return new Promise((resolveReply, reject) => {
    const socket = net.createConnection({ path: socketPath, allowHalfOpen: true });
    let reply = '';
    const timeout = setTimeout(() => {
      socket.destroy();
      resolveReply(reply);
    }, options.timeoutMs ?? 3_000);
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      reply += chunk;
    });
    // The peer finished its reply; finish our side so the connection closes.
    socket.on('end', () => socket.end());
    socket.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });
    socket.on('close', () => {
      clearTimeout(timeout);
      resolveReply(reply);
    });
    socket.on('connect', () => {
      if (payload !== undefined) socket.write(payload);
      if (options.endAfterWrite) socket.end();
    });
  });
}

/** A socket that accepts connections but has no identity file. */
export async function startBareSocket(socketPath: string): Promise<net.Server> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    socket.resume();
    socket.end();
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolveListen());
  });
  onCleanup(
    () =>
      new Promise<void>((done) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => done());
      }),
  );
  return server;
}

export function socketPathIn(runtimeDir: string, shortId: string): string {
  return join(runtimeDir, `${shortId}.sock`);
}
