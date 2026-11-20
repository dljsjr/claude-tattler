// Socket transport. Ported from sandpiper-ai `extensions/tattler/tattler-ipc.ts`.
//
// One connection carries one request line and one reply line.

import * as net from 'node:net';
import {
  createAck,
  createProtocolError,
  errorMessage,
  extractMessageId,
  MAX_PROTOCOL_REPLY_BYTES,
  MAX_PROTOCOL_REQUEST_BYTES,
  parseIncomingAgentMessage,
  parseProtocolJsonLine,
  parseSendReplyLine,
  SEND_ACK_TIMEOUT_MS,
  type SendResult,
  serializeAgentMessage,
  serializeFrame,
  type TattlerAckFrame,
  type TattlerAgentMessage,
  type TattlerErrorFrame,
} from './protocol.ts';

export const SOCKET_PROBE_TIMEOUT_MS = 300;
/** A peer that connects and then stays silent is dropped after this long. */
export const RECEIVE_IDLE_TIMEOUT_MS = 10_000;
const SERVER_CLOSE_TIMEOUT_MS = 2_000;

const ignoreError = (): void => {};

export async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    clearTimeout(timeout);
  }
}

/** `refused` means no process listens on the socket file; a timeout or other error is `unknown`. */
export type SocketProbeResult = 'alive' | 'refused' | 'unknown';

export async function probeSocket(
  socketPath: string,
  timeoutMs: number = SOCKET_PROBE_TIMEOUT_MS,
): Promise<SocketProbeResult> {
  return await new Promise((resolve) => {
    const socket = net.createConnection(socketPath);
    let settled = false;
    const finish = (result: SocketProbeResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      socket.removeAllListeners();
      socket.on('error', ignoreError);
      // Destroy, not end: a peer that never closes its side must not keep
      // this socket, and with it a one-shot command, alive.
      socket.destroy();
      resolve(result);
    };
    const timeout = setTimeout(() => finish('unknown'), timeoutMs);
    socket.once('connect', () => finish('alive'));
    socket.once('error', (error: NodeJS.ErrnoException) => {
      finish(error.code === 'ECONNREFUSED' ? 'refused' : 'unknown');
    });
  });
}

/** True when something accepts connections on the socket path. */
export async function isSocketAlive(socketPath: string, timeoutMs: number = SOCKET_PROBE_TIMEOUT_MS): Promise<boolean> {
  return (await probeSocket(socketPath, timeoutMs)) === 'alive';
}

interface FirstLine {
  /** Text before the first newline. Absent when the stream ended first. */
  readonly line?: string;
  /** Everything read so far. */
  readonly buffered: string;
  readonly exceeded: boolean;
}

/** Reads until the first newline, the byte limit, or the end of the stream. */
function readFirstLine(socket: net.Socket, maxBytes: number): Promise<FirstLine> {
  return new Promise((resolve, reject) => {
    let buffered = '';
    const cleanup = (): void => {
      socket.off('data', onData);
      socket.off('end', onEnd);
      socket.off('close', onEnd);
      socket.off('error', onError);
    };
    const onData = (chunk: string | Buffer): void => {
      buffered += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (Buffer.byteLength(buffered, 'utf8') > maxBytes) {
        cleanup();
        resolve({ buffered, exceeded: true });
        return;
      }
      const newlineIdx = buffered.indexOf('\n');
      if (newlineIdx !== -1) {
        cleanup();
        resolve({ line: buffered.slice(0, newlineIdx), buffered, exceeded: false });
      }
    };
    const onEnd = (): void => {
      cleanup();
      resolve({ buffered, exceeded: false });
    };
    const onError = (err: Error): void => {
      cleanup();
      reject(err);
    };
    socket.on('data', onData);
    socket.once('end', onEnd);
    socket.once('close', onEnd);
    socket.once('error', onError);
  });
}

function writeFrame(socket: net.Socket, frame: TattlerAckFrame | TattlerErrorFrame): void {
  if (socket.destroyed || !socket.writable) {
    return;
  }
  socket.write(serializeFrame(frame));
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

export interface TattlerServerHooks {
  /**
   * Hands an accepted message to the session. The ACK is sent when this
   * resolves. A rejection becomes a protocol error for the sender, so a
   * message that could not be handed over is never acknowledged.
   */
  onMessage(message: TattlerAgentMessage): Promise<void> | void;
  onLog?(line: string): void;
}

/** How long a replied connection may stay open while the peer finishes writing and closes. */
const CLOSE_LINGER_MS = 2_000;

async function readIncomingFrameLine(socket: net.Socket): Promise<string | undefined> {
  const result = await readFirstLine(socket, MAX_PROTOCOL_REQUEST_BYTES);
  if (result.exceeded) {
    throw new Error(`Incoming protocol frame exceeded ${MAX_PROTOCOL_REQUEST_BYTES} bytes`);
  }
  if (result.line !== undefined) {
    const line = result.line.trim();
    if (line.length === 0) {
      throw new Error('Incoming protocol frame was empty');
    }
    return line;
  }
  if (result.buffered.trim().length === 0) {
    // A liveness probe: the peer connected and left without sending.
    return undefined;
  }
  throw new Error('Peer ended with a partial incoming protocol frame');
}

async function handleConnection(socket: net.Socket, hooks: TattlerServerHooks): Promise<void> {
  socket.setEncoding('utf8');
  socket.on('error', (err) => {
    hooks.onLog?.(`socket error while receiving message: ${errorMessage(err)}`);
  });
  socket.setTimeout(RECEIVE_IDLE_TIMEOUT_MS, () => socket.destroy());

  try {
    const line = await readIncomingFrameLine(socket);
    if (line === undefined) {
      return;
    }

    const frame = parseProtocolJsonLine(line);
    const correlatedMessageId = extractMessageId(frame);

    let message: TattlerAgentMessage;
    try {
      message = parseIncomingAgentMessage(frame);
    } catch (protocolErr) {
      writeFrame(socket, createProtocolError(errorMessage(protocolErr), correlatedMessageId));
      return;
    }

    try {
      await hooks.onMessage(message);
    } catch (handoffErr) {
      hooks.onLog?.(`could not hand over message ${message.id}: ${errorMessage(handoffErr)}`);
      writeFrame(
        socket,
        createProtocolError(`The session did not take the message: ${errorMessage(handoffErr)}`, message.id),
      );
      return;
    }
    writeFrame(socket, createAck(message.id));
  } catch (receiveErr) {
    writeFrame(socket, createProtocolError(errorMessage(receiveErr)));
  } finally {
    closeAfterReply(socket);
  }
}

/**
 * Ends our side and waits a short time for the peer to end its own. A sender
 * that is still writing (a frame larger than the socket buffer) can then read
 * the reply instead of failing on a closed socket. A peer that never closes
 * is cut off when the time is up.
 */
function closeAfterReply(socket: net.Socket): void {
  if (socket.destroyed) {
    return;
  }
  socket.setTimeout(0);
  socket.end();
  socket.resume();
  const linger = setTimeout(() => socket.destroy(), CLOSE_LINGER_MS);
  linger.unref?.();
  socket.once('close', () => clearTimeout(linger));
}

const serverConnections = new WeakMap<net.Server, Set<net.Socket>>();

export function createTattlerServer(hooks: TattlerServerHooks): net.Server {
  // allowHalfOpen: a peer may finish writing before it reads the reply.
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    void handleConnection(socket, hooks);
  });
  const connections = new Set<net.Socket>();
  serverConnections.set(server, connections);
  server.on('connection', (socket) => {
    connections.add(socket);
    socket.once('close', () => connections.delete(socket));
  });
  return server;
}

export function listenOnSocket(server: net.Server, socketPath: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
}

/** Closes the server. Open connections are destroyed so close cannot hang. */
export async function shutdownTattlerServer(
  server: net.Server,
  timeoutMs: number = SERVER_CLOSE_TIMEOUT_MS,
): Promise<void> {
  for (const socket of serverConnections.get(server) ?? []) {
    socket.destroy();
  }
  try {
    await withTimeout(
      new Promise<void>((resolve) => server.close(() => resolve())),
      timeoutMs,
      'Timed out waiting for the Tattler server to close',
    );
  } catch {
    // Shutdown continues to file cleanup regardless.
  }
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export interface SendTarget {
  readonly name: string;
  readonly socketPath: string;
}

async function readProtocolReplyLine(socket: net.Socket, peer: SendTarget, messageId: string): Promise<string> {
  const result = await readFirstLine(socket, MAX_PROTOCOL_REPLY_BYTES);
  if (result.exceeded) {
    throw new Error(`Protocol reply from ${peer.name} exceeded ${MAX_PROTOCOL_REPLY_BYTES} bytes`);
  }
  if (result.line !== undefined) {
    return result.line.trim();
  }
  if (result.buffered.trim().length > 0) {
    throw new Error(`Peer ${peer.name} ended with a partial protocol reply for message ${messageId}`);
  }
  throw new Error(`Peer ${peer.name} ended before acknowledging message ${messageId}`);
}

/** Delivers one message and waits for the peer's ACK. Rejects on any failure. */
export async function sendAgentMessage(
  peer: SendTarget,
  message: TattlerAgentMessage,
  timeoutMs: number = SEND_ACK_TIMEOUT_MS,
): Promise<SendResult> {
  const socket = new net.Socket();
  socket.setEncoding('utf8');
  try {
    const connected = new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('error', reject);
    });
    socket.connect(peer.socketPath);
    await withTimeout(connected, timeoutMs, `Timed out connecting to ${peer.name}`);

    const replyLine = withTimeout(
      readProtocolReplyLine(socket, peer, message.id),
      timeoutMs,
      `Timed out waiting for ACK from ${peer.name} for message ${message.id}`,
    );
    socket.write(serializeAgentMessage(message));

    return parseSendReplyLine(message.id, await replyLine);
  } finally {
    socket.on('error', ignoreError);
    socket.destroy();
  }
}
