// Tattler helper process for the Claude Code mod.
//
// A mod's hooks module cannot open sockets, so this process does the socket
// work. It runs under Bun or Node 22.18+ and has no dependencies.
//
//   main.ts listen --session-id <uuid> [--name <name>] [--name-prefix <p>]
//   main.ts list   [--self-socket <path>]
//   main.ts send   --from <name> --to <id> [--address-type name|shortId|socketPath]
//                  [--self-socket <path>]            (message text on stdin)
//
// All commands accept --runtime-dir <dir> and --namespace <name>.
//
// `listen` writes one JSON object per line on stdout for the life of the
// session. `list` and `send` write one JSON object and exit.

import { readFileSync, statSync, unlinkSync } from 'node:fs';
import { stat, unlink } from 'node:fs/promises';
import type * as net from 'node:net';
import { join, normalize } from 'node:path';
import { parseArgs } from 'node:util';
import { listPeers, removeIdentityFileIfOwned, sweepDeadEndpoints, writeIdentityFile } from './identity.ts';
import {
  createTattlerServer,
  listenOnSocket,
  probeSocket,
  type SocketProbeResult,
  sendAgentMessage,
  shutdownTattlerServer,
} from './ipc.ts';
import {
  ADDRESS_TYPES,
  type AddressType,
  errorMessage,
  MAX_MESSAGE_BYTES,
  sessionShortIdGenerator,
  type TattlerAgentMessage,
  type TattlerIdentity,
  uuidv7,
} from './protocol.ts';
import { resolveRuntimeDir } from './runtime-dir.ts';

export const TATTLER_ID_ENV_KEY = 'TATTLER_ID';
export const DEFAULT_NAME_PREFIX = 'claude';

/** How long `listen` waits for an earlier instance of the same session to let go of its socket. */
const SELF_COLLISION_GRACE_MS = 2_500;
const SELF_COLLISION_POLL_MS = 100;
const PARENT_POLL_MS = 1_000;
/** Another session's refused socket is treated as dead only after this long, so one between bind and listen is kept. */
const DEAD_ENDPOINT_MIN_AGE_MS = 10_000;

const EXIT_OK = 0;
const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;

function writeJsonLine(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function logLine(line: string): void {
  process.stderr.write(`tattler-helper: ${line}\n`);
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.trim().length > 0 ? value : undefined;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface FileToken {
  readonly dev: number;
  readonly ino: number;
}

async function fileToken(path: string): Promise<FileToken | undefined> {
  try {
    const stats = await stat(path);
    return { dev: stats.dev, ino: stats.ino };
  } catch {
    return undefined;
  }
}

/** Unlinks the path only if it is still the file we created. */
async function unlinkIfSame(path: string, token: FileToken | undefined): Promise<void> {
  const current = await fileToken(path);
  if (token && current && current.dev === token.dev && current.ino === token.ino) {
    await unlink(path).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// listen
// ---------------------------------------------------------------------------

interface BoundSocket {
  readonly server: net.Server;
  readonly shortId: string;
  readonly socketPath: string;
}

/**
 * Probes a socket path that already exists. A live socket gets `graceMs` to
 * go away before the answer is final.
 */
async function probeWithGrace(socketPath: string, graceMs: number): Promise<SocketProbeResult> {
  const deadline = Date.now() + graceMs;
  for (;;) {
    const result = await probeSocket(socketPath);
    if (result !== 'alive' || Date.now() >= deadline) {
      return result;
    }
    await sleep(SELF_COLLISION_POLL_MS);
  }
}

/**
 * Binds `<runtimeDir>/<shortId>.sock`. A socket file that refuses connections
 * is dead and is replaced. Any other existing file belongs to someone else
 * (another session owns that short ID, or is slow to answer), so the next,
 * longer candidate is tried.
 */
async function bindSessionSocket(
  runtimeDir: string,
  sessionId: string,
  onMessage: (message: TattlerAgentMessage) => void,
): Promise<BoundSocket> {
  let isFirstCandidate = true;
  for (const shortId of sessionShortIdGenerator(sessionId)) {
    const socketPath = normalize(join(runtimeDir, `${shortId}.sock`));
    // The first candidate gets a grace period: after a reload, the previous
    // helper of this same session may still be shutting down.
    const graceMs = isFirstCandidate ? SELF_COLLISION_GRACE_MS : 0;
    isFirstCandidate = false;

    if ((await fileToken(socketPath)) !== undefined) {
      const probe = await probeWithGrace(socketPath, graceMs);
      if (probe !== 'refused' && (await fileToken(socketPath)) !== undefined) {
        continue;
      }
      await unlink(socketPath).catch(() => {});
    }

    const server = createTattlerServer({ onMessage, onLog: logLine });
    try {
      await listenOnSocket(server, socketPath);
      return { server, shortId, socketPath };
    } catch (netErr) {
      server.close();
      logLine(`error creating UDS IPC server at ${socketPath}: ${errorMessage(netErr)}`);
    }
  }
  throw new Error("Couldn't create IPC server");
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function runListen(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      'session-id': { type: 'string' },
      name: { type: 'string' },
      'name-prefix': { type: 'string' },
      'runtime-dir': { type: 'string' },
      namespace: { type: 'string' },
    },
  });

  const sessionId = nonEmpty(values['session-id']);
  if (!sessionId) {
    writeJsonLine({ event: 'fatal', message: 'listen requires --session-id' });
    return EXIT_USAGE;
  }

  let bound: BoundSocket;
  let runtimeDir: string;
  try {
    runtimeDir = await resolveRuntimeDir({ runtimeDir: values['runtime-dir'], namespace: values.namespace });
    bound = await bindSessionSocket(runtimeDir, sessionId, (message) => {
      writeJsonLine({ event: 'message', message });
    });
  } catch (err) {
    writeJsonLine({ event: 'fatal', message: errorMessage(err) });
    return EXIT_FAILURE;
  }

  const { server, shortId, socketPath } = bound;
  const socketToken = await fileToken(socketPath);

  // A stored name wins, then the launch environment, then the default.
  const name =
    nonEmpty(values.name) ??
    nonEmpty(process.env[TATTLER_ID_ENV_KEY]) ??
    `${nonEmpty(values['name-prefix']) ?? DEFAULT_NAME_PREFIX}:${shortId}`;
  const identity: TattlerIdentity = { id: uuidv7(), name, shortId, socketPath };

  let idFilePath: string | undefined;
  let idFileToken: FileToken | undefined;
  let shuttingDown = false;
  const shutdown = async (exitCode: number): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    // Order matters: a new helper of the same session cannot bind this socket
    // until the server closes, so our identity file is gone before it writes
    // its own.
    if (idFilePath) {
      const current = await fileToken(idFilePath);
      if (!idFileToken || (current && current.ino === idFileToken.ino && current.dev === idFileToken.dev)) {
        await removeIdentityFileIfOwned(idFilePath, socketPath).catch(() => {});
      }
    }
    await shutdownTattlerServer(server);
    // Node removes the socket file on close. Bun does not.
    await unlinkIfSame(socketPath, socketToken);
    process.exit(exitCode);
  };

  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.on(signal, () => void shutdown(EXIT_OK));
  }
  process.stdout.on('error', () => void shutdown(EXIT_OK));
  process.on('uncaughtException', (err) => {
    logLine(`uncaught exception: ${errorMessage(err)}`);
    void shutdown(EXIT_FAILURE);
  });
  process.on('unhandledRejection', (err) => {
    logLine(`unhandled rejection: ${errorMessage(err)}`);
    void shutdown(EXIT_FAILURE);
  });

  // `process.exit` paths skip the handlers above; an exit listener may only do
  // synchronous work.
  const isSameFileSync = (path: string, token: FileToken | undefined): boolean => {
    try {
      const stats = statSync(path);
      return token !== undefined && stats.dev === token.dev && stats.ino === token.ino;
    } catch {
      return false;
    }
  };
  const identityFileIsOursSync = (): boolean => {
    if (!idFilePath || !isSameFileSync(idFilePath, idFileToken)) {
      return false;
    }
    try {
      const parsed = JSON.parse(readFileSync(idFilePath, 'utf8')) as { socketPath?: unknown };
      return parsed.socketPath === socketPath;
    } catch {
      return false;
    }
  };
  process.on('exit', () => {
    try {
      if (idFilePath && identityFileIsOursSync()) {
        unlinkSync(idFilePath);
      }
      if (isSameFileSync(socketPath, socketToken)) {
        unlinkSync(socketPath);
      }
    } catch {
      // Best effort.
    }
  });

  // The session that started us is gone if our parent changes or its process ends.
  const parentPid = process.ppid;
  const enginePid = Number.parseInt(process.env.CLAUDE_PID ?? '', 10);
  setInterval(() => {
    const parentGone = process.ppid !== parentPid || !isProcessAlive(parentPid);
    const engineGone = Number.isInteger(enginePid) && enginePid > 1 && !isProcessAlive(enginePid);
    if (parentGone || engineGone) {
      void shutdown(EXIT_OK);
    }
  }, PARENT_POLL_MS);

  try {
    idFilePath = await writeIdentityFile(runtimeDir, identity);
    idFileToken = await fileToken(idFilePath);
  } catch (err) {
    writeJsonLine({ event: 'fatal', message: `could not write identity file: ${errorMessage(err)}` });
    await shutdown(EXIT_FAILURE);
    return EXIT_FAILURE;
  }

  writeJsonLine({
    event: 'ready',
    identity: { name, shortId, socketPath },
    runtimeDir,
    idFile: idFilePath,
    pid: process.pid,
  });

  // A killed session leaves its socket and identity file; clear those without delaying startup.
  void sweepDeadEndpoints(runtimeDir, { minAgeMs: DEAD_ENDPOINT_MIN_AGE_MS }).catch(() => {});

  // The server keeps the process alive until a signal or the parent's exit.
  return await new Promise<number>(() => {});
}

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------

async function runList(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      'self-socket': { type: 'string' },
      'runtime-dir': { type: 'string' },
      namespace: { type: 'string' },
    },
  });

  const runtimeDir = await resolveRuntimeDir({ runtimeDir: values['runtime-dir'], namespace: values.namespace });
  const peers = await listPeers(runtimeDir, nonEmpty(values['self-socket']));
  writeJsonLine({ ok: true, runtimeDir, peers });
  return EXIT_OK;
}

// ---------------------------------------------------------------------------
// send
// ---------------------------------------------------------------------------

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function isAddressType(value: string): value is AddressType {
  return (ADDRESS_TYPES as readonly string[]).includes(value);
}

async function runSend(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      from: { type: 'string' },
      to: { type: 'string' },
      'address-type': { type: 'string' },
      'self-socket': { type: 'string' },
      'runtime-dir': { type: 'string' },
      namespace: { type: 'string' },
      message: { type: 'string' },
    },
  });

  const from = nonEmpty(values.from);
  const to = nonEmpty(values.to);
  const addressType = values['address-type'] ?? 'name';
  if (!from || !to) {
    writeJsonLine({ ok: false, code: 'usage', error: 'send requires --from and --to' });
    return EXIT_USAGE;
  }
  if (!isAddressType(addressType)) {
    writeJsonLine({
      ok: false,
      code: 'usage',
      error: `Unknown address type ${addressType}; use one of: ${ADDRESS_TYPES.join(', ')}`,
    });
    return EXIT_USAGE;
  }

  const message = values.message ?? (await readStdin());

  const runtimeDir = await resolveRuntimeDir({ runtimeDir: values['runtime-dir'], namespace: values.namespace });
  const peers = await listPeers(runtimeDir, nonEmpty(values['self-socket']));
  const peer = peers.find((candidate) => candidate[addressType] === to);
  if (!peer) {
    writeJsonLine({ ok: false, code: 'no-peer', error: `No live peer with id ${to} to receive message` });
    return EXIT_OK;
  }

  if (message.trim().length === 0) {
    writeJsonLine({ ok: false, code: 'empty', error: 'Message is empty; nothing was sent' });
    return EXIT_OK;
  }

  const messageLength = Buffer.byteLength(message, 'utf8');
  if (messageLength > MAX_MESSAGE_BYTES) {
    writeJsonLine({
      ok: false,
      code: 'too-long',
      error: `Message length ${messageLength} bytes > ${MAX_MESSAGE_BYTES} bytes (maximum allowed message size)`,
    });
    return EXIT_OK;
  }

  const frame: TattlerAgentMessage = { id: uuidv7(), from, message };
  try {
    const result = await sendAgentMessage(peer, frame);
    writeJsonLine({ ok: true, messageIdAck: result.messageIdAck, peer });
  } catch (sendErr) {
    writeJsonLine({
      ok: false,
      code: 'send-failed',
      messageId: frame.id,
      peer,
      error: `Error sending message ${frame.id}: ${errorMessage(sendErr)}`,
    });
  }
  return EXIT_OK;
}

// ---------------------------------------------------------------------------

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case 'listen':
      return await runListen(rest);
    case 'list':
      return await runList(rest);
    case 'send':
      return await runSend(rest);
    default:
      process.stderr.write('usage: main.ts <listen|list|send> [options]\n');
      return EXIT_USAGE;
  }
}

main(process.argv.slice(2)).then(
  (exitCode) => {
    process.exitCode = exitCode;
  },
  (err) => {
    writeJsonLine({ ok: false, event: 'fatal', code: 'crash', error: errorMessage(err), message: errorMessage(err) });
    process.exitCode = EXIT_FAILURE;
  },
);
