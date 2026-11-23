// A real Sandpiper Tattler session next to the helper.
//
// The fixture runs Sandpiper's own extension (its startup, tools, sweep,
// shutdown and exit cleanup) in a child process. These specs check what the
// two do to each other in one runtime directory. They are skipped when the
// sandpiper-ai checkout is not present.

import { afterEach, describe, expect, test } from 'bun:test';
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { onCleanup, RUNTIMES, runCleanups, runCli, sleep, startListener, waitFor } from './support.ts';

afterEach(runCleanups);

const SANDPIPER_DIR = process.env.SANDPIPER_AI_DIR ?? join(homedir(), 'git/@sandpiper/projects/sandpiper-ai');
const FIXTURE = resolve(import.meta.dirname, 'fixtures/sandpiper-session.ts');
const NAMESPACE = 'tt-ns';
const available =
  existsSync(join(SANDPIPER_DIR, 'extensions/tattler/index.ts')) && existsSync(join(SANDPIPER_DIR, 'node_modules/uuid'));

interface SandpiperSession {
  readonly child: ChildProcess;
  readonly events: Array<Record<string, unknown>>;
  /** Sends a command and waits for the event that answers it. */
  ask(command: Record<string, unknown>, answer: string): Promise<Record<string, unknown>>;
  /** Ends the process: `shutdown` runs session_shutdown, `exit` skips it. */
  end(how: 'shutdown' | 'exit'): Promise<void>;
}

/** The base directory holds `<base>/<namespace>`, as Sandpiper resolves it. */
function runtimeBase(): { base: string; dir: string } {
  const base = mkdtempSync('/tmp/tt-');
  onCleanup(() => rmSync(base, { recursive: true, force: true }));
  return { base, dir: join(base, NAMESPACE) };
}

async function startSandpiper(base: string, sessionId: string, tattlerId?: string): Promise<SandpiperSession> {
  const child = spawn('bun', [FIXTURE, SANDPIPER_DIR, sessionId, ...(tattlerId ? [tattlerId] : [])], {
    env: { ...process.env, XDG_RUNTIME_DIR: base, TATTLER_RUNTIME_NAMESPACE: NAMESPACE },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const events: Array<Record<string, unknown>> = [];
  let buffered = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    buffered += chunk;
    for (let newline = buffered.indexOf('\n'); newline >= 0; newline = buffered.indexOf('\n')) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      try {
        events.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // Sandpiper logs warnings as plain text.
      }
    }
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const exited = new Promise<void>((done) => child.once('exit', () => done()));
  onCleanup(async () => {
    child.kill('SIGKILL');
    await exited;
  });

  await waitFor(() => events.some((event) => event.event === 'started'), 20_000, `Sandpiper to start: ${stderr}`);
  return {
    child,
    events,
    async ask(command, answer) {
      const before = events.length;
      child.stdin.write(`${JSON.stringify(command)}\n`);
      return await waitFor(
        () => events.slice(before).find((event) => event.event === answer),
        15_000,
        `Sandpiper to answer ${String(command.do)}: ${stderr}`,
      );
    },
    async end(how) {
      child.stdin.write(`${JSON.stringify({ do: how })}\n`);
      await exited;
    },
  };
}

function age(path: string, seconds: number): void {
  const time = new Date(Date.now() - seconds * 1000);
  utimesSync(path, time, time);
}

const HELPER_SESSION = '11111111-2222-3333-4444-555555555555';
const PIPER_SESSION = '01a1f61d-816b-73ad-a13e-8fe568ec5c39';

for (const runtime of RUNTIMES) {
  describe.skipIf(!available)(`a real Sandpiper session beside the helper under ${runtime}`, () => {
    test('they list each other and exchange messages with their own tools', async () => {
      const { base, dir } = runtimeBase();
      const helper = await startListener({ runtime, runtimeDir: dir, sessionId: HELPER_SESSION });
      // The helper's files look old to Sandpiper's startup sweep, which must keep them.
      age(helper.ready.identity.socketPath, 60);
      age(helper.ready.idFile, 60);
      const piper = await startSandpiper(base, PIPER_SESSION, 'piper');
      await sleep(300);
      expect(existsSync(helper.ready.identity.socketPath)).toBe(true);
      expect(existsSync(helper.ready.idFile)).toBe(true);

      // Sandpiper's list_peers shows the helper, and names itself on a line of its own.
      const listed = await piper.ask({ do: 'list' }, 'listed');
      expect(String(listed.text)).toContain('- claude:11111111         [shortId: 11111111]');

      // The helper lists the Sandpiper session by the name in its identity file.
      const peers = (await runCli(runtime, ['list', `--runtime-dir=${dir}`, `--self-socket=${helper.ready.identity.socketPath}`])).json.peers;
      expect(peers).toEqual([{ name: 'piper', shortId: '01a1f61d', socketPath: join(dir, '01a1f61d.sock') }]);

      // Sandpiper -> helper, with Sandpiper's own tool.
      const sent = await piper.ask({ do: 'send', id: 'claude:11111111', message: 'from the real <Sandpiper> & co' }, 'sent');
      expect(sent.isError).toBe(false);
      expect(String(sent.text)).toMatch(/^Message \S+ delivered to claude:11111111\. This confirms delivery only;/);
      await waitFor(() => helper.messages().length === 1);
      expect(helper.messages()[0]).toMatchObject({ from: 'piper', message: 'from the real <Sandpiper> & co' });

      // Helper -> Sandpiper. Sandpiper hands its model the batch envelope.
      const before = piper.events.length;
      const reply = await runCli(
        runtime,
        ['send', '--from=claude:11111111', '--to=piper', `--runtime-dir=${dir}`, `--self-socket=${helper.ready.identity.socketPath}`],
        'from the helper "quoted"',
      );
      expect(reply.json).toMatchObject({ ok: true });
      const delivered = await waitFor(() => piper.events.slice(before).find((event) => event.event === 'delivered'));
      expect(delivered.content).toBe(
        `<tattler_inbox pending="1" visibility="hidden">\n  <message from="claude:11111111" id="${String(reply.json.messageIdAck)}">from the helper &quot;quoted&quot;</message>\n</tattler_inbox>`,
      );

      // Sandpiper's shutdown leaves the helper alone.
      await piper.end('shutdown');
      expect(existsSync(helper.ready.identity.socketPath)).toBe(true);
      expect(existsSync(helper.ready.idFile)).toBe(true);
    }, 60_000);

    test('the helper does not take the name of a live Sandpiper session', async () => {
      const { base, dir } = runtimeBase();
      const piper = await startSandpiper(base, PIPER_SESSION, 'reviewer');
      const helper = await startListener({ runtime, runtimeDir: dir, sessionId: HELPER_SESSION, name: 'reviewer' });

      expect(helper.ready.identity.name).toBe('claude:11111111');
      expect(String(helper.ready.warning)).toContain('"reviewer" belongs to another live peer');
      expect(JSON.parse(readFileSync(join(dir, 'reviewer.id'), 'utf8')).shortId).toBe('01a1f61d');

      // Both draw the list the same way.
      const listed = await piper.ask({ do: 'list' }, 'listed');
      expect(String(listed.text)).toBe(
        'This session: reviewer [shortId: 01a1f61d]\nPeers:\n- claude:11111111         [shortId: 11111111]',
      );
    }, 60_000);

    test('a Sandpiper session does not take the name of a live helper', async () => {
      const { base, dir } = runtimeBase();
      const helper = await startListener({ runtime, runtimeDir: dir, sessionId: HELPER_SESSION, name: 'reviewer' });
      const piper = await startSandpiper(base, PIPER_SESSION, 'reviewer');

      // Sandpiper falls back to its default name. The name's file still names the helper.
      expect(JSON.parse(readFileSync(join(dir, 'reviewer.id'), 'utf8')).shortId).toBe('11111111');
      const listed = await piper.ask({ do: 'list' }, 'listed');
      expect(String(listed.text)).toBe(
        'This session: session:01a1f61d [shortId: 01a1f61d]\nPeers:\n- reviewer         [shortId: 11111111]',
      );
      const peers = (await runCli(runtime, ['list', `--runtime-dir=${dir}`, `--self-socket=${helper.ready.identity.socketPath}`])).json.peers;
      expect(peers).toEqual([{ name: 'session:01a1f61d', shortId: '01a1f61d', socketPath: join(dir, '01a1f61d.sock') }]);

      // The Sandpiper session's exit leaves the helper's files alone.
      await piper.end('exit');
      await sleep(1_500);
      expect(helper.child.exitCode).toBeNull();
      expect(existsSync(helper.ready.idFile)).toBe(true);
      expect(JSON.parse(readFileSync(join(dir, 'reviewer.id'), 'utf8')).shortId).toBe('11111111');
    }, 60_000);
  });
}
