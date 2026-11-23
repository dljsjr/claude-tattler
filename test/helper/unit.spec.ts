import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createAck,
  createProtocolError,
  extractMessageId,
  MAX_MESSAGE_BYTES,
  MAX_PROTOCOL_REQUEST_BYTES,
  parseIncomingAgentMessage,
  parseProtocolJsonLine,
  parseSendReplyLine,
  serializeAgentMessage,
  serializeFrame,
  serializeIdentity,
  sessionShortIdGenerator,
  uuidv7,
} from '../../plugin/helper/protocol.ts';
import {
  normalizeRuntimeNamespace,
  resolveRuntimeDir,
  resolveRuntimeNamespace,
} from '../../plugin/helper/runtime-dir.ts';
import { sanitizeFilename } from '../../plugin/helper/sanitize.ts';
import { onCleanup, runCleanups, tempRuntimeDir } from './support.ts';

afterEach(runCleanups);

describe('uuidv7', () => {
  test('has the UUIDv7 layout and embeds the timestamp', () => {
    const now = 1_795_130_068_992;
    const id = uuidv7(now);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16)).toBe(now);
  });

  test('is unique across calls', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => uuidv7()));
    expect(ids.size).toBe(1000);
  });
});

describe('sessionShortIdGenerator', () => {
  test('grows one UUID section at a time', () => {
    expect([...sessionShortIdGenerator('bd773885-a277-4785-b2a6-fb7cdb174aa4')]).toEqual([
      'bd773885',
      'bd773885-a277',
      'bd773885-a277-4785',
      'bd773885-a277-4785-b2a6',
      'bd773885-a277-4785-b2a6-fb7cdb174aa4',
    ]);
  });

  test('yields one candidate for an ID with no dashes', () => {
    expect([...sessionShortIdGenerator('abc')]).toEqual(['abc']);
  });
});

describe('wire serialization', () => {
  test('agent message matches the Sandpiper property order', () => {
    expect(serializeAgentMessage({ id: 'm1', from: 'me', message: 'hi' })).toBe(
      '{"id":"m1","message":"hi","from":"me","format":"tattler.agent-message.v0"}\n',
    );
  });

  test('identity file line matches the Sandpiper shape', () => {
    expect(serializeIdentity({ id: 'i1', name: 'n', shortId: 's', socketPath: '/p' })).toBe(
      '{"id":"i1","name":"n","shortId":"s","socketPath":"/p","format":"tattler.identity.v0"}\n',
    );
  });

  test('ack and error frames', () => {
    const ack = JSON.parse(serializeFrame(createAck('m1')));
    expect(ack).toMatchObject({ ack: { correlatedMessageId: 'm1' }, format: 'tattler.ack.v0' });
    expect(typeof ack.id).toBe('string');

    const uncorrelated = JSON.parse(serializeFrame(createProtocolError('boom')));
    expect(uncorrelated).toMatchObject({
      error: { code: 'protocol-error', message: 'boom' },
      format: 'tattler.error.v0',
    });
    expect('correlatedMessageId' in uncorrelated.error).toBe(false);

    const correlated = JSON.parse(serializeFrame(createProtocolError('boom', 'm2')));
    expect(correlated.error.correlatedMessageId).toBe('m2');
  });

  test('an error reply always fits the reply limit of 2048 bytes', () => {
    const size = (frame: ReturnType<typeof createProtocolError>): number => Buffer.byteLength(serializeFrame(frame), 'utf8');

    // A long text is cut at 400 characters.
    const long = createProtocolError('x'.repeat(5_000), 'm1');
    expect(long.error.message).toBe(`${'x'.repeat(400)}…`);
    expect(long.error.correlatedMessageId).toBe('m1');

    // A text that takes six bytes a character in JSON is cut further. The ID stays.
    const control = createProtocolError('\u0001'.repeat(1_000), 'm1');
    expect(size(control)).toBeLessThanOrEqual(2_048);
    expect(control.error.correlatedMessageId).toBe('m1');
    expect(control.error.message).toBe(`${'\u0001'.repeat(200)}…`);

    // An ID that fits beside a shorter text is kept, with the text cut to make room.
    const wideId = createProtocolError('y'.repeat(400), 'i'.repeat(1_700));
    expect(size(wideId)).toBeLessThanOrEqual(2_048);
    expect(wideId.error.correlatedMessageId).toBe('i'.repeat(1_700));
    expect(wideId.error.message.length).toBeLessThan(400);

    // An ID that cannot fit at all is left out, and the text is whole again.
    const hugeId = createProtocolError('boom', 'i'.repeat(3_000));
    expect(size(hugeId)).toBeLessThanOrEqual(2_048);
    expect('correlatedMessageId' in hugeId.error).toBe(false);
    expect(hugeId.error.message).toBe('boom');
  });
});

describe('parseIncomingAgentMessage', () => {
  const valid = { id: 'm1', from: 'peer', message: 'hello', format: 'tattler.agent-message.v0' };

  test('accepts a valid frame and ignores extra properties', () => {
    expect(parseIncomingAgentMessage({ ...valid, extra: 1 })).toEqual({ id: 'm1', from: 'peer', message: 'hello' });
  });

  test('rejects non-objects', () => {
    for (const frame of [null, 'x', 1, [valid]]) {
      expect(() => parseIncomingAgentMessage(frame)).toThrow('Incoming protocol frame must be a JSON object');
    }
  });

  test('rejects other formats, including Chorus frames', () => {
    for (const format of ['chorus.room-post.v0', 'chorus.room-delivery.v0', 'tattler.ack.v0', undefined]) {
      expect(() => parseIncomingAgentMessage({ ...valid, format })).toThrow(
        `Unsupported incoming protocol frame format [${String(format)}]`,
      );
    }
  });

  test('requires non-blank id, from and message', () => {
    for (const field of ['id', 'from', 'message']) {
      for (const bad of [undefined, '', '   ', 7]) {
        expect(() => parseIncomingAgentMessage({ ...valid, [field]: bad })).toThrow(
          `Incoming agent message missing required string field [${field}]`,
        );
      }
    }
  });

  test('limits the message by UTF-8 bytes, not characters', () => {
    const atLimit = 'é'.repeat(MAX_MESSAGE_BYTES / 2);
    expect(parseIncomingAgentMessage({ ...valid, message: atLimit }).message).toBe(atLimit);
    expect(() => parseIncomingAgentMessage({ ...valid, message: `${atLimit}a` })).toThrow(
      `Incoming message length ${MAX_MESSAGE_BYTES + 1} > ${MAX_MESSAGE_BYTES}`,
    );
  });

  test('request limit leaves room for the envelope', () => {
    expect(MAX_PROTOCOL_REQUEST_BYTES).toBe(MAX_MESSAGE_BYTES + 2048);
  });
});

describe('parseProtocolJsonLine and extractMessageId', () => {
  test('wraps JSON errors', () => {
    expect(() => parseProtocolJsonLine('{nope')).toThrow(/^Malformed protocol JSON: /);
  });

  test('extracts only non-blank string IDs', () => {
    expect(extractMessageId({ id: 'a' })).toBe('a');
    expect(extractMessageId({ id: ' ' })).toBeUndefined();
    expect(extractMessageId({ id: 3 })).toBeUndefined();
    expect(extractMessageId('a')).toBeUndefined();
  });
});

describe('parseSendReplyLine', () => {
  test('accepts the matching ACK', () => {
    expect(parseSendReplyLine('m1', serializeFrame(createAck('m1')))).toEqual({ messageIdAck: 'm1' });
  });

  test('rejects an ACK for another message', () => {
    expect(() => parseSendReplyLine('m1', serializeFrame(createAck('m2')))).toThrow(
      'Received unexpected ACK for message ID m2, expected ID m1',
    );
  });

  test('turns error frames into errors', () => {
    expect(() => parseSendReplyLine('m1', serializeFrame(createProtocolError('bad', 'm1')))).toThrow(
      /^Peer rejected message ID m1:/,
    );
    expect(() => parseSendReplyLine('m1', serializeFrame(createProtocolError('bad')))).toThrow(
      /^Received protocol error:/,
    );
    expect(() => parseSendReplyLine('m1', serializeFrame(createProtocolError('bad', 'm9')))).toThrow(
      /^Received unexpected error correlated to ID m9, expected m1:/,
    );
  });

  test('rejects malformed and unexpected replies', () => {
    expect(() => parseSendReplyLine('m1', 'not json')).toThrow(/^Problem while parsing protocol reply for message m1/);
    expect(() => parseSendReplyLine('m1', '{"id":"x"}')).toThrow(/missing format key/);
    expect(() => parseSendReplyLine('m1', '{"format":"tattler.agent-message.v0"}')).toThrow(
      'Unexpected message format [tattler.agent-message.v0] while waiting for protocol reply for message m1',
    );
  });
});

describe('sanitizeFilename', () => {
  const cases = [
    'session:01a1f61d',
    'claude:bd773885',
    'sandpiper-agent',
    'a/b\\c?d<e>f:g*h|i"j',
    'trailing dots...',
    'trailing spaces   ',
    '..',
    '.',
    'CON',
    'nul.txt',
    'tab\there',
    'ünïcode ✓ 名前',
    '',
    ':',
    `${'x'.repeat(300)}`,
    `${'é'.repeat(200)}`,
  ];

  test('known results', () => {
    expect(sanitizeFilename('session:01a1f61d')).toBe('session01a1f61d');
    expect(sanitizeFilename('a/b\\c?d<e>f:g*h|i"j')).toBe('abcdefghij');
    expect(sanitizeFilename('..')).toBe('');
    expect(sanitizeFilename('CON')).toBe('');
    expect(sanitizeFilename('x'.repeat(300))).toBe('x'.repeat(255));
  });

  const sandpiperSanitize = join(
    process.env.SANDPIPER_AI_DIR ?? join(homedir(), 'git/@sandpiper/projects/sandpiper-ai'),
    'node_modules/sanitize-filename/index.js',
  );

  test.skipIf(!existsSync(sandpiperSanitize))('agrees with the sanitize-filename package Sandpiper uses', async () => {
    const reference = (await import(sandpiperSanitize)).default as (input: string) => string;
    for (const input of cases) {
      expect(sanitizeFilename(input)).toBe(reference(input));
    }
  });
});

describe('runtime directory', () => {
  test('namespace normalization', () => {
    expect(normalizeRuntimeNamespace(undefined)).toBeUndefined();
    expect(normalizeRuntimeNamespace('   ')).toBeUndefined();
    expect(normalizeRuntimeNamespace('.sandpiper')).toBe('sandpiper');
    expect(normalizeRuntimeNamespace(' my/ns ')).toBe('myns');
    expect(normalizeRuntimeNamespace('...')).toBeUndefined();
  });

  test('namespace precedence: environment, then option, then sandpiper', () => {
    expect(resolveRuntimeNamespace({ env: {} })).toBe('sandpiper');
    expect(resolveRuntimeNamespace({ env: {}, namespace: 'custom' })).toBe('custom');
    expect(resolveRuntimeNamespace({ env: { TATTLER_RUNTIME_NAMESPACE: 'fromenv' }, namespace: 'custom' })).toBe(
      'fromenv',
    );
    expect(resolveRuntimeNamespace({ env: { TATTLER_RUNTIME_NAMESPACE: '  ' }, namespace: 'custom' })).toBe('custom');
  });

  test('XDG_RUNTIME_DIR wins on every platform', async () => {
    const xdg = tempRuntimeDir();
    for (const platform of ['darwin', 'linux'] as const) {
      const dir = await resolveRuntimeDir({ env: { XDG_RUNTIME_DIR: xdg }, platform });
      expect(dir).toBe(join(xdg, 'sandpiper'));
      expect(statSync(dir).isDirectory()).toBe(true);
    }
  });

  test('macOS falls back to os.tmpdir()', async () => {
    const namespace = `tt-unit-${process.pid}`;
    const dir = await resolveRuntimeDir({ env: {}, platform: 'darwin', namespace });
    onCleanup(() => rmSync(dir, { recursive: true, force: true }));
    expect(dir).toBe(join(tmpdir(), namespace));
  });

  test('Linux without /run/user falls back to TMPDIR', async () => {
    const uid = process.getuid?.();
    if (uid !== undefined && existsSync(`/run/user/${uid}`)) return;
    const base = tempRuntimeDir();
    const dir = await resolveRuntimeDir({ env: { TMPDIR: base }, platform: 'linux' });
    expect(dir).toBe(join(base, 'sandpiper'));
  });

  test('an explicit runtime directory is used as given', async () => {
    const explicit = join(tempRuntimeDir(), 'nested');
    mkdirSync(explicit, { recursive: true });
    expect(await resolveRuntimeDir({ runtimeDir: explicit, env: { XDG_RUNTIME_DIR: '/nonexistent-xdg' } })).toBe(
      explicit,
    );
  });

  test('the runtime directory is created private', async () => {
    const xdg = tempRuntimeDir();
    const dir = await resolveRuntimeDir({ env: { XDG_RUNTIME_DIR: xdg }, namespace: 'private-check' });
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });
});
