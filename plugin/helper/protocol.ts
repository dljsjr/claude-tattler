// Tattler v0 wire protocol for direct messages.
//
// Ported from sandpiper-ai `extensions/tattler/tattler-protocol.ts`. Chorus
// frames are intentionally unsupported: a peer that sends one gets a
// `tattler.error.v0` reply.
//
// Wire shape: one JSON object per line. The `format` property names the frame
// type. One request frame and one reply frame per connection.

import { randomBytes } from 'node:crypto';

export const SEND_ACK_TIMEOUT_MS = 5_000;
export const MAX_MESSAGE_BYTES = 4096;
export const MAX_PROTOCOL_REPLY_BYTES = 2048;
export const MAX_PROTOCOL_REQUEST_BYTES = MAX_MESSAGE_BYTES + 2048;

export const FORMAT_IDENTITY = 'tattler.identity.v0';
export const FORMAT_ACK = 'tattler.ack.v0';
export const FORMAT_ERROR = 'tattler.error.v0';
export const FORMAT_AGENT_MESSAGE = 'tattler.agent-message.v0';

/** How a peer is addressed. Every identity property is a route key in v0. */
export const ADDRESS_TYPES = ['name', 'socketPath', 'shortId'] as const;
export type AddressType = (typeof ADDRESS_TYPES)[number];

export interface TattlerIdentity {
  readonly id: string;
  readonly name: string;
  readonly shortId: string;
  readonly socketPath: string;
}

export interface TattlerAgentMessage {
  readonly id: string;
  readonly from: string;
  readonly message: string;
}

export interface TattlerAckFrame {
  readonly id: string;
  readonly ack: { readonly correlatedMessageId: string };
  readonly format: typeof FORMAT_ACK;
}

export interface TattlerErrorFrame {
  readonly id: string;
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly correlatedMessageId?: string;
  };
  readonly format: typeof FORMAT_ERROR;
}

export interface SendResult {
  readonly messageIdAck: string;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** RFC 9562 UUIDv7: 48-bit Unix millisecond timestamp, then random bits. */
export function uuidv7(now: number = Date.now()): string {
  const bytes = randomBytes(16);
  const timestamp = BigInt(Math.max(0, Math.floor(now)));
  for (let index = 0; index < 6; index++) {
    bytes[index] = Number((timestamp >> BigInt(8 * (5 - index))) & 0xffn);
  }
  bytes[6] = 0x70 | ((bytes[6] ?? 0) & 0x0f);
  bytes[8] = 0x80 | ((bytes[8] ?? 0) & 0x3f);
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Yields the candidate short IDs for a session: the first UUID section, then
 * one more section each time. A caller moves to the next candidate when a
 * live socket already owns the current one.
 */
export function* sessionShortIdGenerator(sessionUuid: string): Generator<string> {
  const sections: string[] = [];
  for (const match of sessionUuid.matchAll(/([^-]+)-?/g)) {
    sections.push(match[1] as string);
    yield sections.join('-');
  }
}

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------

export function serializeAgentMessage(message: TattlerAgentMessage): string {
  return `${JSON.stringify({
    id: message.id,
    message: message.message,
    from: message.from,
    format: FORMAT_AGENT_MESSAGE,
  })}\n`;
}

export function serializeIdentity(identity: TattlerIdentity): string {
  return `${JSON.stringify({
    id: identity.id,
    name: identity.name,
    shortId: identity.shortId,
    socketPath: identity.socketPath,
    format: FORMAT_IDENTITY,
  })}\n`;
}

export function createAck(correlatedMessageId: string): TattlerAckFrame {
  return { id: uuidv7(), ack: { correlatedMessageId }, format: FORMAT_ACK };
}

const MAX_ERROR_MESSAGE_CHARS = 400;

function protocolError(message: string, correlatedMessageId: string | undefined): TattlerErrorFrame {
  return {
    id: uuidv7(),
    error: {
      code: 'protocol-error',
      message,
      ...(correlatedMessageId === undefined ? {} : { correlatedMessageId }),
    },
    format: FORMAT_ERROR,
  };
}

/**
 * Builds an error reply that fits the sender's reply limit: a reply over the
 * limit would reach the sender as a different error. A long text is cut, and
 * cut further while the reply does not fit. The ID is left out only when the
 * reply does not fit with any text.
 */
export function createProtocolError(message: string, correlatedMessageId?: string): TattlerErrorFrame {
  const fitted = (id: string | undefined): TattlerErrorFrame | undefined => {
    for (let keep = Math.min(message.length, MAX_ERROR_MESSAGE_CHARS); ; keep = Math.floor(keep / 2)) {
      const text = keep < message.length ? `${message.slice(0, keep)}…` : message;
      const frame = protocolError(text, id);
      if (Buffer.byteLength(JSON.stringify(frame), 'utf8') + 1 <= MAX_PROTOCOL_REPLY_BYTES) {
        return frame;
      }
      if (keep === 0) {
        return undefined;
      }
    }
  };
  return (
    (correlatedMessageId === undefined ? undefined : fitted(correlatedMessageId)) ??
    fitted(undefined) ??
    protocolError('…', undefined)
  );
}

export function serializeFrame(frame: TattlerAckFrame | TattlerErrorFrame): string {
  return `${JSON.stringify(frame)}\n`;
}

// ---------------------------------------------------------------------------
// Incoming request frames
// ---------------------------------------------------------------------------

export function parseProtocolJsonLine(jsonLine: string): unknown {
  try {
    return JSON.parse(jsonLine) as unknown;
  } catch (err) {
    throw new Error(`Malformed protocol JSON: ${errorMessage(err)}`);
  }
}

export function extractMessageId(frame: unknown): string | undefined {
  if (!isRecord(frame) || typeof frame.id !== 'string' || frame.id.trim().length === 0) {
    return undefined;
  }
  return frame.id;
}

function requiredStringField(frame: Record<string, unknown>, fieldName: string): string {
  const value = frame[fieldName];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Incoming agent message missing required string field [${fieldName}]`);
  }
  return value;
}

function requiredMessageField(frame: Record<string, unknown>): string {
  const message = requiredStringField(frame, 'message');
  const messageLength = Buffer.byteLength(message, 'utf8');
  if (messageLength > MAX_MESSAGE_BYTES) {
    throw new Error(`Incoming message length ${messageLength} > ${MAX_MESSAGE_BYTES}`);
  }
  return message;
}

/** Validates a request frame. Only direct agent messages are accepted. */
export function parseIncomingAgentMessage(frame: unknown): TattlerAgentMessage {
  if (!isRecord(frame)) {
    throw new Error('Incoming protocol frame must be a JSON object');
  }
  if (frame.format !== FORMAT_AGENT_MESSAGE) {
    throw new Error(`Unsupported incoming protocol frame format [${String(frame.format)}]`);
  }
  return {
    id: requiredStringField(frame, 'id'),
    from: requiredStringField(frame, 'from'),
    message: requiredMessageField(frame),
  };
}

// ---------------------------------------------------------------------------
// Reply frames (sender side)
// ---------------------------------------------------------------------------

export function parseSendReplyLine(pendingId: string, jsonLine: string): SendResult {
  let reply: Record<string, unknown>;
  try {
    const raw = JSON.parse(jsonLine) as unknown;
    if (!isRecord(raw)) {
      throw new Error('reply is not a JSON object');
    }
    if (raw.format === undefined) {
      throw new Error('missing format key');
    }
    reply = raw;
  } catch (err) {
    throw new Error(`Problem while parsing protocol reply for message ${pendingId}: ${err}`);
  }

  switch (reply.format) {
    case FORMAT_ACK: {
      const correlated = isRecord(reply.ack) ? reply.ack.correlatedMessageId : undefined;
      if (correlated !== pendingId) {
        throw new Error(`Received unexpected ACK for message ID ${String(correlated)}, expected ID ${pendingId}`);
      }
      return { messageIdAck: pendingId };
    }

    case FORMAT_ERROR: {
      const error = isRecord(reply.error) ? reply.error : {};
      const detail = JSON.stringify(error, null, 2);
      if (error.correlatedMessageId === undefined) {
        throw new Error(`Received protocol error:\n${detail}`);
      }
      if (error.correlatedMessageId !== pendingId) {
        throw new Error(
          `Received unexpected error correlated to ID ${String(error.correlatedMessageId)}, expected ${pendingId}:\n${detail}`,
        );
      }
      throw new Error(`Peer rejected message ID ${pendingId}:\n${detail}`);
    }

    default:
      throw new Error(
        `Unexpected message format [${String(reply.format)}] while waiting for protocol reply for message ${pendingId}`,
      );
  }
}
