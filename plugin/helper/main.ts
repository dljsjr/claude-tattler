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
import {
  identityFilePath,
  identityFileStem,
  listPeers,
  readIdentityFile,
  sweepDeadEndpoints,
  writeIdentityFile,
} from './identity.ts';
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
  MAX_PROTOCOL_REQUEST_BYTES,
  serializeAgentMessage,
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
/** How often `listen` checks that its session is alive and that its identity file is in place. */
const WATCH_INTERVAL_MS = 1_000;
/** Another session's refused socket is treated as dead only after this long, so one between bind and listen is kept. */
const DEAD_ENDPOINT_MIN_AGE_MS = 10_000;

const EXIT_OK = 0;
const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;

/** Writes one JSON line on stdout. Resolves when the line has left this process. */
function writeJsonLine(value: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(`${JSON.stringify(value)}\n`, (err) => (err ? reject(err) : resolve()));
  });
}

// When the session is gone, stderr is a broken pipe. A failed log line must
// not become an error of its own.
let isStderrUsable = true;
process.stderr.on('error', () => {
  isStderrUsable = false;
});

function logLine(line: string): void {
  if (!isStderrUsable) {
    return;
  }
  try {
    process.stderr.write(`tattler-helper: ${line}\n`);
  } catch {
    isStderrUsable = false;
  }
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

function isSameFileSync(path: string, token: FileToken | undefined): boolean {
  try {
    const stats = statSync(path);
    return token !== undefined && stats.dev === token.dev && stats.ino === token.ino;
  } catch {
    return false;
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
  onMessage: (message: TattlerAgentMessage) => Promise<void>,
  onBound: (bound: BoundSocket) => void,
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
      const bound = { server, shortId, socketPath };
      onBound(bound);
      return bound;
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

/**
 * True when another live peer already answers to this name: its identity file
 * exists and points at a live socket that is not ours. Sandpiper would take
 * the name anyway and leave that peer nameless; this helper does not.
 */
async function isNameTaken(runtimeDir: string, name: string, ownSocketPath: string): Promise<boolean> {
  const existing = await readIdentityFile(identityFilePath(runtimeDir, name));
  if (!existing || normalize(existing.socketPath) === ownSocketPath) {
    return false;
  }
  return (await probeSocket(existing.socketPath)) === 'alive';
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

  // Read before any wait: a parent that dies during startup must be noticed.
  const parentPid = process.ppid;
  const enginePid = Number.parseInt(process.env.CLAUDE_PID ?? '', 10);
  const isSessionGone = (): boolean =>
    process.ppid !== parentPid ||
    !isProcessAlive(parentPid) ||
    (Number.isInteger(enginePid) && enginePid > 1 && !isProcessAlive(enginePid));

  const sessionId = nonEmpty(values['session-id']);
  if (!sessionId) {
    await writeJsonLine({ event: 'fatal', message: 'listen requires --session-id' });
    return EXIT_USAGE;
  }

  // What this process owns so far. The handlers below act on whatever is here,
  // so a signal at any moment after the bind leaves nothing behind.
  let bound: BoundSocket | undefined;
  let socketToken: FileToken | undefined;
  let identity: TattlerIdentity | undefined;
  let idFilePath: string | undefined;
  let idFileToken: FileToken | undefined;
  let pendingIdentityWrite: Promise<unknown> = Promise.resolve();
  let shuttingDown = false;

  const identityFileIsOursSync = (): boolean => {
    if (!idFilePath || !bound || !isSameFileSync(idFilePath, idFileToken)) {
      return false;
    }
    try {
      const parsed = JSON.parse(readFileSync(idFilePath, 'utf8')) as { socketPath?: unknown };
      return parsed.socketPath === bound.socketPath;
    } catch {
      return false;
    }
  };

  const removeIdentityFileSync = (): void => {
    try {
      if (idFilePath && identityFileIsOursSync()) {
        unlinkSync(idFilePath);
      }
    } catch {
      // Best effort.
    }
  };

  const removeOwnFilesSync = (): void => {
    removeIdentityFileSync();
    try {
      if (bound && isSameFileSync(bound.socketPath, socketToken)) {
        unlinkSync(bound.socketPath);
      }
    } catch {
      // Best effort.
    }
  };

  const shutdown = async (exitCode: number): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    // From here on a frame that arrives is refused, not acknowledged and lost.
    shuttingDown = true;
    await pendingIdentityWrite.catch(() => {});
    // The name goes first, so that no peer finds a name whose socket is gone.
    removeIdentityFileSync();
    if (bound && isSameFileSync(bound.socketPath, socketToken)) {
      // Closing the server removes the socket path. It is skipped when another
      // process has taken the path over.
      await shutdownTattlerServer(bound.server);
    }
    removeOwnFilesSync();
    process.exit(exitCode);
  };

  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.on(signal, () => void shutdown(EXIT_OK));
  }
  // `process.exit` paths skip the handlers above; an exit listener may only do
  // synchronous work.
  process.on('exit', removeOwnFilesSync);
  process.stdout.on('error', () => void shutdown(EXIT_OK));
  const onUnexpected = (kind: string, err: unknown): void => {
    if (shuttingDown) {
      // A second failure while shutting down: leave at once, with the files removed.
      removeOwnFilesSync();
      process.exit(EXIT_FAILURE);
    }
    logLine(`${kind}: ${errorMessage(err)}`);
    void shutdown(EXIT_FAILURE);
  };
  process.on('uncaughtException', (err) => onUnexpected('uncaught exception', err));
  process.on('unhandledRejection', (err) => onUnexpected('unhandled rejection', err));
  // The session can end while this process is still starting.
  const startupWatch = setInterval(() => {
    if (isSessionGone()) {
      void shutdown(EXIT_OK);
    }
  }, WATCH_INTERVAL_MS);

  let runtimeDir: string;
  try {
    runtimeDir = await resolveRuntimeDir({ runtimeDir: values['runtime-dir'], namespace: values.namespace });
    await bindSessionSocket(
      runtimeDir,
      sessionId,
      // The ACK waits for this line to leave the process. If the session has
      // stopped reading, the sender gets an error instead of an ACK.
      (message) => (shuttingDown ? Promise.reject(new Error('the session is ending')) : writeJsonLine({ event: 'message', message })),
      (justBound) => {
        bound = justBound;
        socketToken = (() => {
          try {
            const stats = statSync(justBound.socketPath);
            return { dev: stats.dev, ino: stats.ino };
          } catch {
            return undefined;
          }
        })();
      },
    );
  } catch (err) {
    await writeJsonLine({ event: 'fatal', message: errorMessage(err) }).catch(() => {});
    await shutdown(EXIT_FAILURE);
    return EXIT_FAILURE;
  }
  if (!bound || shuttingDown) {
    return EXIT_OK;
  }
  const { shortId, socketPath } = bound as BoundSocket;

  // A stored name wins, then the launch environment, then the default.
  const defaultName = `${nonEmpty(values['name-prefix']) ?? DEFAULT_NAME_PREFIX}:${shortId}`;
  const wantedName = nonEmpty(values.name) ?? nonEmpty(process.env[TATTLER_ID_ENV_KEY]) ?? defaultName;
  let name = wantedName;
  let warning: string | undefined;
  if (wantedName !== defaultName) {
    if (identityFileStem(wantedName) === '') {
      // Peers find a name through its identity file, and this name leaves no file name.
      warning = `The name ${JSON.stringify(wantedName)} cannot be used as a file name, so this session is ${defaultName}.`;
    } else if (await isNameTaken(runtimeDir, wantedName, socketPath)) {
      warning = `The name ${JSON.stringify(wantedName)} belongs to another live peer, so this session is ${defaultName}.`;
    }
    if (warning !== undefined) {
      name = defaultName;
      logLine(warning);
    }
  }
  identity = { id: uuidv7(), name, shortId, socketPath };

  const publishIdentity = async (): Promise<void> => {
    if (!identity) {
      return;
    }
    idFilePath = await writeIdentityFile(runtimeDir, identity);
    idFileToken = await fileToken(idFilePath);
  };

  try {
    pendingIdentityWrite = publishIdentity();
    await pendingIdentityWrite;
  } catch (err) {
    await writeJsonLine({ event: 'fatal', message: `could not write identity file: ${errorMessage(err)}` }).catch(() => {});
    await shutdown(EXIT_FAILURE);
    return EXIT_FAILURE;
  }
  if (shuttingDown) {
    return EXIT_OK;
  }

  // From here on one watch does three things. It ends this process when the
  // session is gone. It ends it when the socket file is gone or replaced (a
  // sweep by another session can remove the file of a peer that was suspended),
  // or when another live peer took the name: the mod then starts a new helper.
  // And it writes the identity file again when it is simply missing.
  clearInterval(startupWatch);
  let isRepairing = false;
  setInterval(() => {
    if (isSessionGone()) {
      void shutdown(EXIT_OK);
      return;
    }
    if (shuttingDown) {
      return;
    }
    if (!isSameFileSync(socketPath, socketToken)) {
      logLine('the socket file is gone or was replaced; exiting so that the session binds a new one');
      void shutdown(EXIT_FAILURE);
      return;
    }
    if (isRepairing || identityFileIsOursSync()) {
      return;
    }
    isRepairing = true;
    void (async () => {
      try {
        if (shuttingDown) {
          return;
        }
        if (await isNameTaken(runtimeDir, name, socketPath)) {
          // Another live peer holds the name now. This session cannot be
          // reached under it, so start over: the next helper takes the
          // default name and says why.
          logLine(`another live peer took the name ${JSON.stringify(name)}; exiting so that the session gets a name of its own`);
          void shutdown(EXIT_FAILURE);
          return;
        }
        pendingIdentityWrite = publishIdentity();
        await pendingIdentityWrite;
        logLine('the identity file was missing and has been written again');
      } catch (err) {
        logLine(`could not restore the identity file: ${errorMessage(err)}`);
      } finally {
        isRepairing = false;
      }
    })();
  }, WATCH_INTERVAL_MS);

  await writeJsonLine({
    event: 'ready',
    identity: { name, shortId, socketPath },
    runtimeDir,
    idFile: idFilePath,
    pid: process.pid,
    ...(warning === undefined ? {} : { warning }),
  }).catch(() => {});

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
  await writeJsonLine({ ok: true, runtimeDir, peers });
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
    await writeJsonLine({ ok: false, code: 'usage', error: 'send requires --from and --to' });
    return EXIT_USAGE;
  }
  if (!isAddressType(addressType)) {
    await writeJsonLine({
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
    await writeJsonLine({ ok: false, code: 'no-peer', error: `No live peer with id ${to} to receive message` });
    return EXIT_OK;
  }

  if (message.trim().length === 0) {
    await writeJsonLine({ ok: false, code: 'empty', error: 'Message is empty; nothing was sent' });
    return EXIT_OK;
  }

  const messageLength = Buffer.byteLength(message, 'utf8');
  if (messageLength > MAX_MESSAGE_BYTES) {
    await writeJsonLine({
      ok: false,
      code: 'too-long',
      error: `Message length ${messageLength} bytes > ${MAX_MESSAGE_BYTES} bytes (maximum allowed message size)`,
    });
    return EXIT_OK;
  }

  const frame: TattlerAgentMessage = { id: uuidv7(), from, message };
  // The peer limits the whole encoded line too, and escapes make it longer
  // than the text. Say so here, where the reason is known.
  const frameLength = Buffer.byteLength(serializeAgentMessage(frame), 'utf8');
  if (frameLength > MAX_PROTOCOL_REQUEST_BYTES) {
    await writeJsonLine({
      ok: false,
      code: 'too-long',
      error: `Message is too long once encoded: ${frameLength} bytes > ${MAX_PROTOCOL_REQUEST_BYTES} bytes. Quotes, backslashes and line breaks each count twice; shorten the message.`,
    });
    return EXIT_OK;
  }
  try {
    const result = await sendAgentMessage(peer, frame);
    await writeJsonLine({ ok: true, messageIdAck: result.messageIdAck, peer });
  } catch (sendErr) {
    await writeJsonLine({
      ok: false,
      code: 'send-failed',
      messageId: frame.id,
      peer,
      // The same text a Sandpiper sender reports.
      error: `Error sending message ${frame.id}: ${String(sendErr)}`,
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

// A one-shot command exits as soon as its answer is written. Nothing left
// over, such as a peer that holds a connection open, may keep it running.
main(process.argv.slice(2)).then(
  (exitCode) => process.exit(exitCode),
  async (err) => {
    // An unknown option or an extra argument is wrong usage, like a missing one.
    const isUsage = String((err as { code?: unknown } | null)?.code).startsWith('ERR_PARSE_ARGS_');
    const code = isUsage ? 'usage' : 'crash';
    await writeJsonLine({ ok: false, event: 'fatal', code, error: errorMessage(err), message: errorMessage(err) }).catch(() => {});
    process.exit(isUsage ? EXIT_USAGE : EXIT_FAILURE);
  },
);
