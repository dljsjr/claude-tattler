import { afterEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  HELPER_MAIN,
  onCleanup,
  RUNTIMES,
  rawExchange,
  runCleanups,
  runCli,
  sleep,
  socketPathIn,
  startBareSocket,
  startListener,
  tempRuntimeDir,
  waitFor,
} from './support.ts';

afterEach(runCleanups);

const SESSION_A = '11111111-2222-3333-4444-555555555555';
const SESSION_B = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

function frame(overrides: Record<string, unknown> = {}): string {
  return `${JSON.stringify({ id: 'msg-1', message: 'hello', from: 'tester', format: 'tattler.agent-message.v0', ...overrides })}\n`;
}

for (const runtime of RUNTIMES) {
  describe(`helper under ${runtime}`, () => {
    describe('listen', () => {
      test('binds the short-ID socket and writes the identity file', async () => {
        const runtimeDir = tempRuntimeDir();
        const listener = await startListener({ runtime, runtimeDir, sessionId: SESSION_A });

        expect(listener.ready.identity).toEqual({
          name: 'claude:11111111',
          shortId: '11111111',
          socketPath: socketPathIn(runtimeDir, '11111111'),
        });
        expect(listener.ready.runtimeDir).toBe(runtimeDir);
        expect(statSync(listener.ready.identity.socketPath).isSocket()).toBe(true);

        const idFile = join(runtimeDir, 'claude11111111.id');
        expect(listener.ready.idFile).toBe(idFile);
        expect(statSync(idFile).mode & 0o777).toBe(0o644);
        const raw = readFileSync(idFile, 'utf8');
        expect(raw.endsWith('\n')).toBe(true);
        const identity = JSON.parse(raw);
        expect(Object.keys(identity)).toEqual(['id', 'name', 'shortId', 'socketPath', 'format']);
        expect(identity).toMatchObject({
          name: 'claude:11111111',
          shortId: '11111111',
          socketPath: socketPathIn(runtimeDir, '11111111'),
          format: 'tattler.identity.v0',
        });
      });

      test('name precedence: --name, then TATTLER_ID, then <prefix>:<shortId>', async () => {
        const runtimeDir = tempRuntimeDir();
        const stored = await startListener({
          runtime,
          runtimeDir,
          sessionId: SESSION_A,
          name: 'stored-name',
          env: { TATTLER_ID: 'env-name' },
        });
        expect(stored.ready.identity.name).toBe('stored-name');
        expect(existsSync(join(runtimeDir, 'stored-name.id'))).toBe(true);

        const fromEnv = await startListener({
          runtime,
          runtimeDir,
          sessionId: SESSION_B,
          env: { TATTLER_ID: 'env-name' },
        });
        expect(fromEnv.ready.identity.name).toBe('env-name');

        const prefixed = await startListener({
          runtime,
          runtimeDir,
          sessionId: '99999999-0000-0000-0000-000000000000',
          namePrefix: 'cc',
        });
        expect(prefixed.ready.identity.name).toBe('cc:99999999');
      });

      test('a blank name falls back to the default', async () => {
        const runtimeDir = tempRuntimeDir();
        const listener = await startListener({ runtime, runtimeDir, sessionId: SESSION_A, name: '   ' });
        expect(listener.ready.identity.name).toBe('claude:11111111');
      });

      test('a live socket with the same short ID makes the next session grow its ID', async () => {
        const runtimeDir = tempRuntimeDir();
        const first = await startListener({ runtime, runtimeDir, sessionId: SESSION_A });
        const second = await startListener({ runtime, runtimeDir, sessionId: SESSION_A });
        expect(first.ready.identity.shortId).toBe('11111111');
        expect(second.ready.identity.shortId).toBe('11111111-2222');
        expect(second.ready.identity.name).toBe('claude:11111111-2222');
      });

      test('a dead socket file is replaced', async () => {
        const runtimeDir = tempRuntimeDir();
        const first = await startListener({ runtime, runtimeDir, sessionId: SESSION_A });
        await first.stop('SIGKILL');
        // SIGKILL leaves the files behind.
        expect(existsSync(socketPathIn(runtimeDir, '11111111'))).toBe(true);

        const second = await startListener({ runtime, runtimeDir, sessionId: SESSION_A });
        expect(second.ready.identity.shortId).toBe('11111111');
        const reply = JSON.parse(await rawExchange(second.ready.identity.socketPath, frame()));
        expect(reply.format).toBe('tattler.ack.v0');
      });

      test('takes over the socket when the previous instance is shutting down', async () => {
        const runtimeDir = tempRuntimeDir();
        const first = await startListener({ runtime, runtimeDir, sessionId: SESSION_A, name: 'same' });
        const stopping = first.stop('SIGTERM');
        const second = await startListener({ runtime, runtimeDir, sessionId: SESSION_A, name: 'same' });
        await stopping;
        expect(second.ready.identity.shortId).toBe('11111111');
        // The old instance must not remove the new instance's files.
        await sleep(200);
        expect(existsSync(second.ready.identity.socketPath)).toBe(true);
        expect(JSON.parse(readFileSync(join(runtimeDir, 'same.id'), 'utf8')).socketPath).toBe(
          second.ready.identity.socketPath,
        );
      });

      test('requires --session-id', async () => {
        const result = await runCli(runtime, ['listen', '--runtime-dir', tempRuntimeDir()]);
        expect(result.status).toBe(2);
        expect(result.json).toMatchObject({ event: 'fatal' });
      });
    });

    describe('shutdown', () => {
      for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
        test(`${signal} removes the socket and identity file`, async () => {
          const runtimeDir = tempRuntimeDir();
          const listener = await startListener({ runtime, runtimeDir, sessionId: SESSION_A });
          const exitCode = await listener.stop(signal);
          expect(exitCode).toBe(0);
          expect(existsSync(listener.ready.identity.socketPath)).toBe(false);
          expect(existsSync(listener.ready.idFile)).toBe(false);
        });
      }

      test('leaves an identity file that another peer has since claimed', async () => {
        const runtimeDir = tempRuntimeDir();
        const listener = await startListener({ runtime, runtimeDir, sessionId: SESSION_A, name: 'shared' });
        const other = JSON.stringify({
          id: 'x',
          name: 'shared',
          shortId: 'other',
          socketPath: socketPathIn(runtimeDir, 'other'),
          format: 'tattler.identity.v0',
        });
        writeFileSync(listener.ready.idFile, `${other}\n`);
        await listener.stop('SIGTERM');
        expect(readFileSync(listener.ready.idFile, 'utf8')).toBe(`${other}\n`);
      });

      test('exits and cleans up when its parent dies', async () => {
        const runtimeDir = tempRuntimeDir();
        // The shell is the helper's parent; killing it orphans the helper.
        const shell = spawn(
          'sh',
          ['-c', `"$0" "$1" listen --session-id ${SESSION_A} --runtime-dir "$2" >/dev/null 2>&1 & wait`, runtime, HELPER_MAIN, runtimeDir],
          { stdio: 'ignore' },
        );
        onCleanup(() => {
          shell.kill('SIGKILL');
        });
        const socketPath = socketPathIn(runtimeDir, '11111111');
        await waitFor(() => existsSync(join(runtimeDir, 'claude11111111.id')), 10_000, 'helper to start');
        expect(existsSync(socketPath)).toBe(true);

        shell.kill('SIGKILL');
        await waitFor(() => !existsSync(socketPath), 10_000, 'orphaned helper to exit');
        expect(existsSync(join(runtimeDir, 'claude11111111.id'))).toBe(false);
      });
    });

    describe('receive', () => {
      test('acks a valid message and emits it', async () => {
        const runtimeDir = tempRuntimeDir();
        const listener = await startListener({ runtime, runtimeDir, sessionId: SESSION_A });
        const reply = JSON.parse(await rawExchange(listener.ready.identity.socketPath, frame({ message: 'héllo ✓' })));
        expect(reply).toMatchObject({ ack: { correlatedMessageId: 'msg-1' }, format: 'tattler.ack.v0' });
        await waitFor(() => listener.messages().length === 1);
        expect(listener.messages()[0]).toEqual({ id: 'msg-1', from: 'tester', message: 'héllo ✓' });
      });

      test('acks a peer that half-closes after writing', async () => {
        const runtimeDir = tempRuntimeDir();
        const listener = await startListener({ runtime, runtimeDir, sessionId: SESSION_A });
        const reply = JSON.parse(
          await rawExchange(listener.ready.identity.socketPath, frame(), { endAfterWrite: true }),
        );
        expect(reply.format).toBe('tattler.ack.v0');
      });

      test('accepts a message of exactly 4096 bytes and rejects 4097', async () => {
        const runtimeDir = tempRuntimeDir();
        const listener = await startListener({ runtime, runtimeDir, sessionId: SESSION_A });
        const socketPath = listener.ready.identity.socketPath;

        const ok = JSON.parse(await rawExchange(socketPath, frame({ id: 'big', message: 'x'.repeat(4096) })));
        expect(ok.format).toBe('tattler.ack.v0');

        const tooBig = JSON.parse(await rawExchange(socketPath, frame({ id: 'bigger', message: 'x'.repeat(4097) })));
        expect(tooBig).toMatchObject({
          format: 'tattler.error.v0',
          error: {
            code: 'protocol-error',
            message: 'Incoming message length 4097 > 4096',
            correlatedMessageId: 'bigger',
          },
        });
        await waitFor(() => listener.messages().length === 1);
        expect(listener.messages().map((m) => m.id)).toEqual(['big']);
      });

      const rejections: Array<[string, string, string, string | undefined]> = [
        ['malformed JSON', '{nope\n', 'Malformed protocol JSON', undefined],
        ['a non-object frame', '[1,2]\n', 'Incoming protocol frame must be a JSON object', undefined],
        [
          'a Chorus room post',
          frame({ format: 'chorus.room-post.v0', roomId: 'r' }),
          'Unsupported incoming protocol frame format [chorus.room-post.v0]',
          'msg-1',
        ],
        [
          'a Chorus room delivery',
          frame({ format: 'chorus.room-delivery.v0', roomId: 'r', postId: 'p' }),
          'Unsupported incoming protocol frame format [chorus.room-delivery.v0]',
          'msg-1',
        ],
        [
          'a frame with no format',
          frame({ format: undefined }),
          'Unsupported incoming protocol frame format [undefined]',
          'msg-1',
        ],
        [
          'a missing sender',
          frame({ from: undefined }),
          'Incoming agent message missing required string field [from]',
          'msg-1',
        ],
        [
          'a blank message',
          frame({ message: '  ' }),
          'Incoming agent message missing required string field [message]',
          'msg-1',
        ],
        [
          'a missing id',
          frame({ id: undefined }),
          'Incoming agent message missing required string field [id]',
          undefined,
        ],
        ['an empty line', '\n', 'Incoming protocol frame was empty', undefined],
        ['an oversized frame', `${'x'.repeat(7000)}\n`, 'Incoming protocol frame exceeded 6144 bytes', undefined],
      ];

      for (const [label, payload, expectedMessage, correlated] of rejections) {
        test(`rejects ${label}`, async () => {
          const runtimeDir = tempRuntimeDir();
          const listener = await startListener({ runtime, runtimeDir, sessionId: SESSION_A });
          const reply = JSON.parse(await rawExchange(listener.ready.identity.socketPath, payload));
          expect(reply.format).toBe('tattler.error.v0');
          expect(reply.error.code).toBe('protocol-error');
          expect(reply.error.message).toContain(expectedMessage);
          expect(reply.error.correlatedMessageId).toBe(correlated);
          await sleep(50);
          expect(listener.messages()).toEqual([]);
        });
      }

      test('keeps an error reply under the sender\'s reply limit', async () => {
        const runtimeDir = tempRuntimeDir();
        const listener = await startListener({ runtime, runtimeDir, sessionId: SESSION_A });
        const raw = await rawExchange(listener.ready.identity.socketPath, frame({ format: 'x'.repeat(5000) }));
        expect(Buffer.byteLength(raw, 'utf8')).toBeLessThan(2048);
        const reply = JSON.parse(raw);
        expect(reply.error.message).toStartWith('Unsupported incoming protocol frame format [xxxx');
        expect(reply.error.correlatedMessageId).toBe('msg-1');
      });

      test('rejects a partial frame when the peer stops writing', async () => {
        const runtimeDir = tempRuntimeDir();
        const listener = await startListener({ runtime, runtimeDir, sessionId: SESSION_A });
        const reply = JSON.parse(
          await rawExchange(listener.ready.identity.socketPath, '{"id":"partial"', { endAfterWrite: true }),
        );
        expect(reply.error.message).toBe('Peer ended with a partial incoming protocol frame');
      });

      test('a liveness probe gets no reply and does no harm', async () => {
        const runtimeDir = tempRuntimeDir();
        const listener = await startListener({ runtime, runtimeDir, sessionId: SESSION_A });
        const socketPath = listener.ready.identity.socketPath;
        expect(await rawExchange(socketPath, undefined, { endAfterWrite: true })).toBe('');
        const reply = JSON.parse(await rawExchange(socketPath, frame()));
        expect(reply.format).toBe('tattler.ack.v0');
      });

      test('handles many concurrent senders', async () => {
        const runtimeDir = tempRuntimeDir();
        const listener = await startListener({ runtime, runtimeDir, sessionId: SESSION_A });
        const count = 40;
        const replies = await Promise.all(
          Array.from({ length: count }, (_unused, index) =>
            rawExchange(listener.ready.identity.socketPath, frame({ id: `m-${index}`, message: `n${index}` })),
          ),
        );
        expect(replies.every((reply) => JSON.parse(reply).format === 'tattler.ack.v0')).toBe(true);
        await waitFor(() => listener.messages().length === count);
        expect(new Set(listener.messages().map((m) => m.id)).size).toBe(count);
      });
    });

    describe('list', () => {
      test('lists named peers and bare sockets, never itself or dead entries', async () => {
        const runtimeDir = tempRuntimeDir();
        const self = await startListener({ runtime, runtimeDir, sessionId: SESSION_A });
        const named = await startListener({ runtime, runtimeDir, sessionId: SESSION_B, name: 'bob' });
        await startBareSocket(socketPathIn(runtimeDir, 'bare1234'));

        // Stale leftovers: an identity file whose socket is gone, and a dead socket file.
        writeFileSync(
          join(runtimeDir, 'ghost.id'),
          `${JSON.stringify({ id: 'g', name: 'ghost', shortId: 'ghost', socketPath: socketPathIn(runtimeDir, 'ghost'), format: 'tattler.identity.v0' })}\n`,
        );
        writeFileSync(join(runtimeDir, 'garbage.id'), 'not json');
        const dead = await startListener({ runtime, runtimeDir, sessionId: 'dead0000-0000-0000-0000-000000000000' });
        await dead.stop('SIGKILL');

        const result = await runCli(runtime, ['list', '--runtime-dir', runtimeDir, '--self-socket', self.ready.identity.socketPath]);
        expect(result.status).toBe(0);
        expect(result.json).toEqual({
          ok: true,
          runtimeDir,
          peers: [
            { name: 'bob', shortId: 'aaaaaaaa', socketPath: named.ready.identity.socketPath },
            { name: 'session:bare1234', shortId: 'bare1234', socketPath: socketPathIn(runtimeDir, 'bare1234') },
          ],
        });
      });

      test('an empty or missing directory lists no peers', async () => {
        const result = await runCli(runtime, ['list', '--runtime-dir', join(tempRuntimeDir(), 'fresh')]);
        expect(result.json).toMatchObject({ ok: true, peers: [] });
      });
    });

    describe('send', () => {
      test('delivers by name, short ID and socket path', async () => {
        const runtimeDir = tempRuntimeDir();
        const alice = await startListener({ runtime, runtimeDir, sessionId: SESSION_A, name: 'alice' });
        const bob = await startListener({ runtime, runtimeDir, sessionId: SESSION_B, name: 'bob' });
        const base = ['send', '--from', 'alice', '--runtime-dir', runtimeDir, '--self-socket', alice.ready.identity.socketPath];

        const byName = await runCli(runtime, [...base, '--to', 'bob'], 'by name ✓');
        expect(byName.json).toMatchObject({ ok: true, peer: { name: 'bob' } });
        const byShortId = await runCli(runtime, [...base, '--to', 'aaaaaaaa', '--address-type', 'shortId'], 'by short id');
        expect(byShortId.json).toMatchObject({ ok: true });
        const bySocket = await runCli(
          runtime,
          [...base, '--to', bob.ready.identity.socketPath, '--address-type', 'socketPath'],
          'by socket',
        );
        expect(bySocket.json).toMatchObject({ ok: true });

        await waitFor(() => bob.messages().length === 3);
        expect(bob.messages().map((m) => [m.from, m.message])).toEqual([
          ['alice', 'by name ✓'],
          ['alice', 'by short id'],
          ['alice', 'by socket'],
        ]);
        expect(bob.messages()[0]?.id).toBe(byName.json.messageIdAck as string);
        expect(alice.messages()).toEqual([]);
      });

      test('preserves the message text exactly, including surrounding whitespace', async () => {
        const runtimeDir = tempRuntimeDir();
        const bob = await startListener({ runtime, runtimeDir, sessionId: SESSION_B, name: 'bob' });
        const text = '  line one\n\n\tline two "quoted" <tag> & more\n';
        const result = await runCli(runtime, ['send', '--from', 'alice', '--to', 'bob', '--runtime-dir', runtimeDir], text);
        expect(result.json).toMatchObject({ ok: true });
        await waitFor(() => bob.messages().length === 1);
        expect(bob.messages()[0]?.message).toBe(text);
      });

      test('reports an unknown peer', async () => {
        const runtimeDir = tempRuntimeDir();
        const result = await runCli(runtime, ['send', '--from', 'alice', '--to', 'nobody', '--runtime-dir', runtimeDir], 'hi');
        expect(result.status).toBe(0);
        expect(result.json).toEqual({
          ok: false,
          code: 'no-peer',
          error: 'No live peer with id nobody to receive message',
        });
      });

      test('does not send to itself', async () => {
        const runtimeDir = tempRuntimeDir();
        const alice = await startListener({ runtime, runtimeDir, sessionId: SESSION_A, name: 'alice' });
        const result = await runCli(
          runtime,
          ['send', '--from', 'alice', '--to', 'alice', '--runtime-dir', runtimeDir, '--self-socket', alice.ready.identity.socketPath],
          'hi me',
        );
        expect(result.json).toMatchObject({ ok: false, code: 'no-peer' });
      });

      test('rejects an oversized or empty message before sending', async () => {
        const runtimeDir = tempRuntimeDir();
        const bob = await startListener({ runtime, runtimeDir, sessionId: SESSION_B, name: 'bob' });
        const base = ['send', '--from', 'alice', '--to', 'bob', '--runtime-dir', runtimeDir];

        const tooLong = await runCli(runtime, base, 'é'.repeat(2049));
        expect(tooLong.json).toMatchObject({ ok: false, code: 'too-long' });
        expect(String(tooLong.json.error)).toContain('4098 bytes > 4096 bytes');

        const empty = await runCli(runtime, base, '   ');
        expect(empty.json).toMatchObject({ ok: false, code: 'empty' });

        const atLimit = await runCli(runtime, base, 'x'.repeat(4096));
        expect(atLimit.json).toMatchObject({ ok: true });
        await waitFor(() => bob.messages().length === 1);
      });

      test('refuses a message whose encoded frame would exceed the peer\'s frame limit', async () => {
        const runtimeDir = tempRuntimeDir();
        const bob = await startListener({ runtime, runtimeDir, sessionId: SESSION_B, name: 'bob' });
        // 4096 bytes of text, but every quote is two bytes on the wire.
        const result = await runCli(
          runtime,
          ['send', '--from', 'alice', '--to', 'bob', '--runtime-dir', runtimeDir],
          '"'.repeat(4096),
        );
        expect(result.json).toMatchObject({ ok: false, code: 'too-long' });
        expect(String(result.json.error)).toMatch(/^Message frame \d+ bytes > 6144 bytes once encoded; quotes, backslashes, and line breaks count double\. Shorten the message\.$/);
        await sleep(100);
        expect(bob.messages()).toEqual([]);
      });

      test('reports a peer that rejects the message', async () => {
        const runtimeDir = tempRuntimeDir();
        // A peer that answers every frame with a correlated protocol error.
        const net = await import('node:net');
        const socketPath = socketPathIn(runtimeDir, 'grumpy00');
        const server = net.createServer((socket) => {
          socket.setEncoding('utf8');
          socket.once('data', (chunk: string) => {
            const id = JSON.parse(chunk).id;
            socket.end(
              `${JSON.stringify({ id: 'e1', error: { code: 'protocol-error', message: 'no thanks', correlatedMessageId: id }, format: 'tattler.error.v0' })}\n`,
            );
          });
        });
        await new Promise<void>((done) => server.listen(socketPath, () => done()));
        onCleanup(() => new Promise<void>((done) => server.close(() => done())));

        const result = await runCli(
          runtime,
          ['send', '--from', 'alice', '--to', 'grumpy00', '--address-type', 'shortId', '--runtime-dir', runtimeDir],
          'hello',
        );
        expect(result.json).toMatchObject({ ok: false, code: 'send-failed' });
        expect(String(result.json.error)).toMatch(/^Error sending message [0-9a-f-]{36}: Error: Peer rejected message ID /);
        expect(String(result.json.error)).toContain('no thanks');
      });

      test('reports a peer that closes without acknowledging', async () => {
        const runtimeDir = tempRuntimeDir();
        await startBareSocket(socketPathIn(runtimeDir, 'rude0000'));
        const result = await runCli(
          runtime,
          ['send', '--from', 'alice', '--to', 'session:rude0000', '--runtime-dir', runtimeDir],
          'hello',
        );
        expect(result.json).toMatchObject({ ok: false, code: 'send-failed' });
        expect(String(result.json.error)).toContain('ended before acknowledging message');
      });

      test('rejects bad usage', async () => {
        const runtimeDir = tempRuntimeDir();
        expect((await runCli(runtime, ['send', '--to', 'bob', '--runtime-dir', runtimeDir], 'x')).status).toBe(2);
        const badType = await runCli(
          runtime,
          ['send', '--from', 'a', '--to', 'bob', '--address-type', 'email', '--runtime-dir', runtimeDir],
          'x',
        );
        expect(badType.status).toBe(2);
        expect(badType.json).toMatchObject({ ok: false, code: 'usage' });
        expect((await runCli(runtime, ['frobnicate'])).status).toBe(2);

        // An unknown option and an extra argument are wrong usage too, for every command.
        const unknown = await runCli(runtime, ['list', '--bogus', '--runtime-dir', runtimeDir]);
        expect(unknown.status).toBe(2);
        expect(unknown.json).toMatchObject({ ok: false, code: 'usage', error: "Unknown option '--bogus'" });
        const extra = await runCli(runtime, ['send', 'extra', '--from', 'a', '--to', 'bob', '--runtime-dir', runtimeDir], 'x');
        expect(extra.status).toBe(2);
        expect(extra.json).toMatchObject({ ok: false, code: 'usage' });
        expect((await runCli(runtime, ['listen', '--bogus', '--runtime-dir', runtimeDir])).status).toBe(2);
      });
    });
  });
}
