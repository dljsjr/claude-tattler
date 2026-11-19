// Wire compatibility against the real Sandpiper Tattler sources.
//
// These specs import the Sandpiper implementation directly and run it against
// the helper in a private runtime directory. They are skipped when the
// sandpiper-ai checkout (with its node_modules) is not present. Set
// SANDPIPER_AI_DIR to point at another checkout.

import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  onCleanup,
  RUNTIMES,
  runCleanups,
  runCli,
  socketPathIn,
  startListener,
  tempRuntimeDir,
  waitFor,
} from './support.ts';

afterEach(runCleanups);

const SANDPIPER_DIR = process.env.SANDPIPER_AI_DIR ?? join(homedir(), 'git/sandpiper-ai');
const TATTLER_DIR = join(SANDPIPER_DIR, 'extensions/tattler');
const available = existsSync(join(TATTLER_DIR, 'tattler-ipc.ts')) && existsSync(join(SANDPIPER_DIR, 'node_modules/uuid'));

interface SandpiperIdentity {
  readonly name: string;
  readonly shortId: string;
  readonly socketPath: string;
}

interface SandpiperModules {
  readonly ipc: {
    sendAgentMessage(peer: SandpiperIdentity, message: unknown): Promise<{ messageIdAck: string }>;
    createServerWithNotificationSender(runtime: unknown): import('node:net').Server;
    shutdownTattlerServer(server: import('node:net').Server): Promise<void>;
  };
  readonly protocol: {
    buildMessage(format: string, props: Record<string, unknown>): { id: string } & Record<string, unknown>;
    serializeToJsonl(message: unknown): string;
  };
  readonly identity: {
    listPeerSockets(runtimeDir: string, own: SandpiperIdentity): Promise<SandpiperIdentity[]>;
  };
}

async function loadSandpiper(): Promise<SandpiperModules> {
  return {
    ipc: await import(join(TATTLER_DIR, 'tattler-ipc.ts')),
    protocol: await import(join(TATTLER_DIR, 'tattler-protocol.ts')),
    identity: await import(join(TATTLER_DIR, 'tattler-identity.ts')),
  };
}

interface SandpiperPeer {
  readonly identity: SandpiperIdentity;
  readonly delivered: Array<{ content: string; details: { messages: Array<{ id: string; from: string; message: string }> } }>;
}

/** Runs Sandpiper's own server and identity file the way its extension does. */
async function startSandpiperPeer(sandpiper: SandpiperModules, runtimeDir: string, name: string, shortId: string): Promise<SandpiperPeer> {
  const delivered: SandpiperPeer['delivered'] = [];
  const server = sandpiper.ipc.createServerWithNotificationSender({
    events: { on: () => () => {}, emit: () => {} },
    sendMessage: (message: SandpiperPeer['delivered'][number]) => {
      delivered.push(message);
    },
  });
  const socketPath = socketPathIn(runtimeDir, shortId);
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolveListen());
  });
  onCleanup(() => sandpiper.ipc.shutdownTattlerServer(server));

  const identity = sandpiper.protocol.buildMessage('tattler.identity.v0', { name, shortId, socketPath });
  writeFileSync(join(runtimeDir, `${name}.id`), sandpiper.protocol.serializeToJsonl(identity));
  return { identity: { name, shortId, socketPath }, delivered };
}

for (const runtime of RUNTIMES) {
  describe.skipIf(!available)(`Sandpiper interop, helper under ${runtime}`, () => {
    test('Sandpiper sends to the helper', async () => {
      const sandpiper = await loadSandpiper();
      const runtimeDir = tempRuntimeDir();
      const listener = await startListener({ runtime, runtimeDir, sessionId: '11111111-2222-3333-4444-555555555555' });

      const message = sandpiper.protocol.buildMessage('tattler.agent-message.v0', {
        message: 'from sandpiper ✓',
        from: 'piper',
      });
      const result = await sandpiper.ipc.sendAgentMessage(listener.ready.identity, message);
      expect(result.messageIdAck).toBe(message.id);

      await waitFor(() => listener.messages().length === 1);
      expect(listener.messages()[0]).toEqual({ id: message.id, from: 'piper', message: 'from sandpiper ✓' });
    });

    test('Sandpiper is told why the helper rejects a Chorus frame', async () => {
      const sandpiper = await loadSandpiper();
      const runtimeDir = tempRuntimeDir();
      const listener = await startListener({ runtime, runtimeDir, sessionId: '11111111-2222-3333-4444-555555555555' });

      const delivery = sandpiper.protocol.buildMessage('chorus.room-delivery.v0', {
        roomId: 'room',
        from: 'piper',
        message: 'room text',
        postId: 'post-1',
      });
      await expect(sandpiper.ipc.sendAgentMessage(listener.ready.identity, delivery)).rejects.toThrow(
        /Unsupported incoming protocol frame format \[chorus\.room-delivery\.v0\]/,
      );
      expect(listener.messages()).toEqual([]);
    });

    test('Sandpiper discovers the helper by its identity file', async () => {
      const sandpiper = await loadSandpiper();
      const runtimeDir = tempRuntimeDir();
      const listener = await startListener({
        runtime,
        runtimeDir,
        sessionId: '11111111-2222-3333-4444-555555555555',
        name: 'claude-side',
      });
      const own: SandpiperIdentity = { name: 'piper', shortId: 'piper000', socketPath: socketPathIn(runtimeDir, 'piper000') };

      const peers = await sandpiper.identity.listPeerSockets(runtimeDir, own);
      expect(peers.map((peer) => ({ name: peer.name, shortId: peer.shortId, socketPath: peer.socketPath }))).toEqual([
        { name: 'claude-side', shortId: '11111111', socketPath: listener.ready.identity.socketPath },
      ]);
    });

    test('the helper discovers and sends to a Sandpiper peer', async () => {
      const sandpiper = await loadSandpiper();
      const runtimeDir = tempRuntimeDir();
      const piper = await startSandpiperPeer(sandpiper, runtimeDir, 'piper', '01a1f61d');

      const listed = await runCli(runtime, ['list', '--runtime-dir', runtimeDir]);
      expect(listed.json.peers).toEqual([piper.identity]);

      const sent = await runCli(
        runtime,
        ['send', '--from', 'claude:11111111', '--to', 'piper', '--runtime-dir', runtimeDir],
        'from claude <&> "quoted"',
      );
      expect(sent.json).toMatchObject({ ok: true, peer: piper.identity });

      await waitFor(() => piper.delivered.length === 1);
      const batch = piper.delivered[0];
      expect(batch?.details.messages[0]).toMatchObject({
        id: sent.json.messageIdAck as string,
        from: 'claude:11111111',
        message: 'from claude <&> "quoted"',
      });
      expect(batch?.content).toContain('<tattler_inbox pending="1" visibility="hidden">');
    });

    test('Sandpiper rejects a message the helper should not have sent', async () => {
      const sandpiper = await loadSandpiper();
      const runtimeDir = tempRuntimeDir();
      await startSandpiperPeer(sandpiper, runtimeDir, 'piper', '01a1f61d');
      // The helper refuses oversized text itself, so this never reaches the peer.
      const sent = await runCli(runtime, ['send', '--from', 'c', '--to', 'piper', '--runtime-dir', runtimeDir], 'x'.repeat(4097));
      expect(sent.json).toMatchObject({ ok: false, code: 'too-long' });
    });
  });
}
