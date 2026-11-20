// Edge cases found in review: peers that hang, timeouts, ownership of files,
// signals at awkward moments. One file so the slow cases are easy to find.

import { afterEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, readdirSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import * as net from 'node:net';
import { join } from 'node:path';
import { sweepDeadEndpoints } from '../../plugin/helper/identity.ts';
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

function leftovers(runtimeDir: string): string[] {
  return readdirSync(runtimeDir).filter((name) => name.endsWith('.sock') || name.endsWith('.id'));
}

/** A server that accepts connections and never reads, writes or closes. */
async function startSilentSocket(socketPath: string): Promise<void> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
  });
  await new Promise<void>((done) => server.listen(socketPath, () => done()));
  onCleanup(
    () =>
      new Promise<void>((done) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => done());
      }),
  );
}

for (const runtime of RUNTIMES) {
  describe(`helper robustness under ${runtime}`, () => {
    test('list and send finish at once while another peer is suspended', async () => {
      const runtimeDir = tempRuntimeDir();
      const good = await startListener({ runtime, runtimeDir, sessionId: SESSION_A, name: 'good' });
      const stuck = await startListener({ runtime, runtimeDir, sessionId: SESSION_B, name: 'stuck' });
      // A stopped process still accepts connections in the kernel, and never answers.
      process.kill(stuck.ready.pid, 'SIGSTOP');
      onCleanup(() => {
        process.kill(stuck.ready.pid, 'SIGCONT');
      });

      const started = Date.now();
      const listed = await runCli(runtime, ['list', `--runtime-dir=${runtimeDir}`]);
      expect((listed.json.peers as Array<{ name: string }>).map((peer) => peer.name)).toEqual(['good', 'stuck']);
      const sent = await runCli(runtime, ['send', '--from=tester', '--to=good', `--runtime-dir=${runtimeDir}`], 'hi');
      expect(sent.json).toMatchObject({ ok: true });
      expect(Date.now() - started).toBeLessThan(3_000);
      await waitFor(() => good.messages().length === 1);
    }, 20_000);

    test('a send to a peer that never answers fails after five seconds, with the reason', async () => {
      const runtimeDir = tempRuntimeDir();
      await startSilentSocket(socketPathIn(runtimeDir, 'silent00'));
      const started = Date.now();
      const sent = await runCli(
        runtime,
        ['send', '--from=tester', '--to=silent00', '--address-type=shortId', `--runtime-dir=${runtimeDir}`],
        'anyone there?',
      );
      const elapsed = Date.now() - started;
      expect(sent.json).toMatchObject({ ok: false, code: 'send-failed' });
      expect(String(sent.json.error)).toMatch(
        /^Error sending message [0-9a-f-]{36}: Error: Timed out waiting for ACK from session:silent00 for message /,
      );
      expect(elapsed).toBeGreaterThan(4_500);
      expect(elapsed).toBeLessThan(9_000);
    }, 20_000);

    test('a connection that sends nothing, or half a frame, is closed after ten seconds', async () => {
      const runtimeDir = tempRuntimeDir();
      const listener = await startListener({ runtime, runtimeDir, sessionId: SESSION_A });
      const started = Date.now();
      const [silent, partial] = await Promise.all([
        rawExchange(listener.ready.identity.socketPath, undefined, { timeoutMs: 14_000 }),
        rawExchange(listener.ready.identity.socketPath, '{"id":"partial"', { timeoutMs: 14_000 }),
      ]);
      const elapsed = Date.now() - started;
      expect(silent).toBe('');
      expect(partial).toBe('');
      expect(elapsed).toBeGreaterThan(9_000);
      expect(elapsed).toBeLessThan(13_000);
      // The helper still serves others.
      expect(JSON.parse(await rawExchange(listener.ready.identity.socketPath, frame())).format).toBe('tattler.ack.v0');
    }, 30_000);

    test('a frame is acknowledged only when the session has taken it', async () => {
      const runtimeDir = tempRuntimeDir();
      const listener = await startListener({ runtime, runtimeDir, sessionId: SESSION_A });
      // The session stops reading the helper's output.
      listener.child.stdout?.destroy();
      await sleep(100);
      const raw = await rawExchange(listener.ready.identity.socketPath, frame({ id: 'lost-1' })).catch(() => '');
      // No ACK: an error, or a closed socket if the helper is already gone.
      expect(raw).not.toContain('tattler.ack.v0');
      if (raw !== '') {
        expect(JSON.parse(raw)).toMatchObject({
          format: 'tattler.error.v0',
          error: { correlatedMessageId: 'lost-1' },
        });
        expect(JSON.parse(raw).error.message).toStartWith('The session did not take the message');
      }
      // A helper nobody reads gives up its socket.
      await waitFor(() => leftovers(runtimeDir).length === 0, 5_000, 'the helper to exit and clean up');
    }, 20_000);

    test('a sender that is still writing a large frame reads the rejection, not a broken pipe', async () => {
      const runtimeDir = tempRuntimeDir();
      const listener = await startListener({ runtime, runtimeDir, sessionId: SESSION_A });
      // Larger than the socket buffer, so the helper replies while bytes are still on their way.
      const huge = frame({ message: 'x'.repeat(200_000) });
      const replies = await Promise.all(
        Array.from({ length: 10 }, () => rawExchange(listener.ready.identity.socketPath, huge).catch((err) => String(err))),
      );
      for (const reply of replies) {
        expect(reply).toContain('Incoming protocol frame exceeded 6144 bytes');
      }
    }, 20_000);

    test('a second start waits for the first one to leave and keeps the short ID', async () => {
      const runtimeDir = tempRuntimeDir();
      const first = await startListener({ runtime, runtimeDir, sessionId: SESSION_A, name: 'same' });
      // The second starts while the first still listens, as after a reload.
      const starting = startListener({ runtime, runtimeDir, sessionId: SESSION_A, name: 'same' });
      await sleep(400);
      expect(first.child.exitCode).toBeNull();
      await first.stop('SIGTERM');
      const second = await starting;

      expect(second.ready.identity.shortId).toBe('11111111');
      expect(second.ready.identity.name).toBe('same');
      await sleep(200);
      expect(existsSync(second.ready.identity.socketPath)).toBe(true);
      expect(JSON.parse(readFileSync(join(runtimeDir, 'same.id'), 'utf8')).socketPath).toBe(second.ready.identity.socketPath);
      expect(JSON.parse(await rawExchange(second.ready.identity.socketPath, frame())).format).toBe('tattler.ack.v0');
    }, 20_000);

    test('shutdown leaves an identity file that was written again by someone else, even with the same content', async () => {
      const runtimeDir = tempRuntimeDir();
      const listener = await startListener({ runtime, runtimeDir, sessionId: SESSION_A, name: 'shared' });
      const content = readFileSync(listener.ready.idFile, 'utf8');
      unlinkSync(listener.ready.idFile);
      writeFileSync(listener.ready.idFile, content);
      // Stop before the helper's watch can notice.
      await listener.stop('SIGTERM');
      expect(existsSync(listener.ready.idFile)).toBe(true);
    });

    test('shutdown leaves a socket path that another process has taken over', async () => {
      const runtimeDir = tempRuntimeDir();
      const listener = await startListener({ runtime, runtimeDir, sessionId: SESSION_A });
      const socketPath = listener.ready.identity.socketPath;
      unlinkSync(socketPath);
      const other = net.createServer((socket) => socket.end());
      await new Promise<void>((done) => other.listen(socketPath, () => done()));
      onCleanup(() => new Promise<void>((done) => other.close(() => done())));

      await listener.stop('SIGTERM');
      expect(existsSync(socketPath)).toBe(true);
    });

    test('the identity file is written again when it goes missing', async () => {
      const runtimeDir = tempRuntimeDir();
      const listener = await startListener({ runtime, runtimeDir, sessionId: SESSION_A, name: 'keeper' });
      unlinkSync(listener.ready.idFile);
      await waitFor(() => existsSync(listener.ready.idFile), 5_000, 'the identity file to come back');
      expect(JSON.parse(readFileSync(listener.ready.idFile, 'utf8'))).toMatchObject({
        name: 'keeper',
        socketPath: listener.ready.identity.socketPath,
      });
    }, 20_000);

    test('a name that a live peer holds is not taken; a free name is', async () => {
      const runtimeDir = tempRuntimeDir();
      const holder = await startListener({ runtime, runtimeDir, sessionId: SESSION_A, env: { TATTLER_ID: 'reviewer' } });
      expect(holder.ready.identity.name).toBe('reviewer');

      // A child session inherits TATTLER_ID. It must not take the parent's name.
      const child = await startListener({ runtime, runtimeDir, sessionId: SESSION_B, env: { TATTLER_ID: 'reviewer' } });
      expect(child.ready.identity.name).toBe('claude:aaaaaaaa');
      expect(String(child.ready.warning)).toBe(
        'The name "reviewer" belongs to another live peer, so this session is claude:aaaaaaaa.',
      );
      expect(JSON.parse(readFileSync(join(runtimeDir, 'reviewer.id'), 'utf8')).socketPath).toBe(
        holder.ready.identity.socketPath,
      );
      const delivered = await runCli(runtime, ['send', '--from=x', '--to=reviewer', `--runtime-dir=${runtimeDir}`], 'to the holder');
      expect(delivered.json).toMatchObject({ ok: true });
      await waitFor(() => holder.messages().length === 1);
      expect(child.messages()).toEqual([]);

      // Once the holder is gone, the name is free.
      await holder.stop('SIGTERM');
      await child.stop('SIGTERM');
      const next = await startListener({ runtime, runtimeDir, sessionId: SESSION_B, name: 'reviewer' });
      expect(next.ready.identity.name).toBe('reviewer');
      expect(next.ready.warning).toBeUndefined();
    }, 30_000);

    test('exits so that the session can bind again when its socket file is removed', async () => {
      const runtimeDir = tempRuntimeDir();
      const listener = await startListener({ runtime, runtimeDir, sessionId: SESSION_A });
      // What another session's sweep does to a peer it takes for dead.
      unlinkSync(listener.ready.identity.socketPath);
      const exitCode = await waitFor(
        () => (listener.child.exitCode === null ? undefined : { code: listener.child.exitCode }),
        6_000,
        'the helper to exit',
      );
      expect(exitCode.code).toBe(1);
      expect(listener.stderr.join('')).toContain('the socket file is gone or was replaced');
      expect(leftovers(runtimeDir)).toEqual([]);
    }, 20_000);

    test('a helper whose output pipes are broken exits cleanly instead of spinning', async () => {
      const runtimeDir = tempRuntimeDir();
      const listener = await startListener({ runtime, runtimeDir, sessionId: SESSION_A });
      // What a killed session leaves: nobody reads stdout or stderr any more.
      listener.child.stdout?.destroy();
      listener.child.stderr?.destroy();
      await sleep(100);
      // A peer that sends half a frame makes the helper log and reply.
      await rawExchange(listener.ready.identity.socketPath, '{"id":"half', { endAfterWrite: true }).catch(() => '');
      await rawExchange(listener.ready.identity.socketPath, frame()).catch(() => '');
      await waitFor(() => listener.child.exitCode !== null, 6_000, 'the helper to exit');
      expect(leftovers(runtimeDir)).toEqual([]);
    }, 20_000);

    test('a name that leaves no file name is refused; a very long name is cut in the file name only', async () => {
      const runtimeDir = tempRuntimeDir();
      for (const bad of ['aux', '..', '::', 'nul.txt']) {
        const listener = await startListener({ runtime, runtimeDir, sessionId: SESSION_A, name: bad });
        expect(listener.ready.identity.name).toBe('claude:11111111');
        expect(String(listener.ready.warning)).toBe(
          `The name ${JSON.stringify(bad)} cannot be used as a file name, so this session is claude:11111111.`,
        );
        await listener.stop('SIGTERM');
      }

      const long = 'x'.repeat(300);
      const listener = await startListener({ runtime, runtimeDir, sessionId: SESSION_A, name: long });
      expect(listener.ready.identity.name).toBe(long);
      expect(listener.ready.idFile).toBe(join(runtimeDir, `${'x'.repeat(252)}.id`));
      const peers = (await runCli(runtime, ['list', `--runtime-dir=${runtimeDir}`])).json.peers as Array<{ name: string }>;
      expect(peers.map((peer) => peer.name)).toEqual([long]);
    }, 30_000);

    test('of two helpers that start at once under one name, one keeps it and the other steps back', async () => {
      const runtimeDir = tempRuntimeDir();
      for (let round = 0; round < 4; round++) {
        const [first, second] = await Promise.all([
          startListener({ runtime, runtimeDir, sessionId: `0000000${round}-aaaa-4000-8000-000000000000`, name: 'shared' }),
          startListener({ runtime, runtimeDir, sessionId: `0000000${round}-bbbb-4000-8000-000000000000`, name: 'shared' }),
        ]);
        // Both started. If both believe they hold the name, the one whose file
        // lost exits within a second, so that its session can restart it.
        const holder = JSON.parse(readFileSync(join(runtimeDir, 'shared.id'), 'utf8')).socketPath as string;
        const believers = [first, second].filter((listener) => listener.ready.identity.name === 'shared');
        expect(believers.length).toBeGreaterThan(0);
        for (const listener of believers) {
          if (listener.ready.identity.socketPath !== holder) {
            await waitFor(() => listener.child.exitCode !== null, 6_000, 'the helper without the name to exit');
            expect(listener.child.exitCode).toBe(1);
          }
        }
        expect(JSON.parse(readFileSync(join(runtimeDir, 'shared.id'), 'utf8')).socketPath).toBe(holder);
        await first.stop('SIGTERM');
        await second.stop('SIGTERM');
      }
    }, 60_000);

    test('steps back when a peer that does not follow the name rule takes its name', async () => {
      const runtimeDir = tempRuntimeDir();
      const helper = await startListener({ runtime, runtimeDir, sessionId: '11111111-2222-3333-4444-555555555555', name: 'reviewer' });
      // An older peer replaces the identity file with its own, as Sandpiper did before 2026-11-20.
      const otherSocket = join(runtimeDir, '01a1f61d.sock');
      await startBareSocket(otherSocket);
      const theirs = { id: 'x', name: 'reviewer', shortId: '01a1f61d', socketPath: otherSocket, format: 'tattler.identity.v0' };
      writeFileSync(helper.ready.idFile, `${JSON.stringify(theirs)}\n`);

      // The helper exits, so that the plugin starts it again, and leaves the file to its new owner.
      await waitFor(() => helper.child.exitCode !== null, 6_000, 'the helper to exit');
      expect(helper.child.exitCode).toBe(1);
      expect(helper.stderr.join('')).toContain('another live peer took the name "reviewer"');
      expect(JSON.parse(readFileSync(helper.ready.idFile, 'utf8')).shortId).toBe('01a1f61d');

      // The next helper of the session has a name of its own.
      const next = await startListener({ runtime, runtimeDir, sessionId: '11111111-2222-3333-4444-555555555555', name: 'reviewer' });
      expect(next.ready.identity.name).toBe('claude:11111111');
      expect(String(next.ready.warning)).toContain('"reviewer" belongs to another live peer');
    }, 30_000);

    test('exits and cleans up when the Claude Code process named in CLAUDE_PID is gone', async () => {
      const runtimeDir = tempRuntimeDir();
      const engine = spawn('sleep', ['300'], { stdio: 'ignore' });
      onCleanup(() => {
        engine.kill('SIGKILL');
      });
      // This test process stays the helper's parent; only the engine dies.
      const listener = await startListener({
        runtime,
        runtimeDir,
        sessionId: SESSION_A,
        env: { CLAUDE_PID: String(engine.pid) },
      });
      engine.kill('SIGKILL');
      await waitFor(() => listener.child.exitCode !== null, 6_000, 'the helper to exit');
      expect(leftovers(runtimeDir)).toEqual([]);
    }, 20_000);

    test('a signal at any moment during startup leaves no files', async () => {
      for (const delay of [0, 5, 10, 15, 20, 30, 45, 60, 80, 120]) {
        const runtimeDir = tempRuntimeDir();
        const child = spawn(runtime, [HELPER_MAIN, 'listen', `--session-id=${SESSION_A}`, `--runtime-dir=${runtimeDir}`], {
          stdio: 'ignore',
        });
        const exited = new Promise<void>((done) => child.once('exit', () => done()));
        await sleep(delay);
        child.kill('SIGTERM');
        await exited;
        expect({ delay, left: leftovers(runtimeDir) }).toEqual({ delay, left: [] });
      }
    }, 60_000);

    test('a socket that cannot be probed is not treated as dead', async () => {
      const runtimeDir = tempRuntimeDir();
      // A live peer whose socket answers the probe with an error other than "refused".
      const peer = await startListener({ runtime, runtimeDir, sessionId: SESSION_A, name: 'locked' });
      chmodSync(peer.ready.identity.socketPath, 0o000);
      onCleanup(() => chmodSync(peer.ready.identity.socketPath, 0o755));
      const old = new Date(Date.now() - 60_000);
      utimesSync(peer.ready.identity.socketPath, old, old);
      utimesSync(peer.ready.idFile, old, old);

      // The sweep keeps both of its files.
      expect(await sweepDeadEndpoints(runtimeDir, { minAgeMs: 10_000 })).toEqual([]);
      expect(leftovers(runtimeDir).sort()).toEqual(['11111111.sock', 'locked.id']);

      // A session with the same short ID does not replace the socket: it takes the next candidate.
      const next = await startListener({ runtime, runtimeDir, sessionId: SESSION_A });
      expect(next.ready.identity.shortId).toBe('11111111-2222');
      expect(existsSync(peer.ready.identity.socketPath)).toBe(true);
    }, 20_000);
  });
}
