// End-to-end specs: a real Claude Code session with the mod, real model turns,
// and Tattler peers run by the helper. Run with `bun run test:e2e`.

import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ClaudeSession,
  listPeersIn,
  peerSend,
  runCleanups,
  sleep,
  startClaudeSession,
  startPeer,
  tattlerDir,
  tempRuntimeBase,
  tempWorkDir,
  waitFor,
  waitForSessionPeer,
} from './support.ts';

afterEach(runCleanups);

const TEST_TIMEOUT_MS = 300_000;
const SEND = 'mcp__tattler__send_peer_message';
const RECEIVE = 'mcp__tattler__tattler_receive';
const LIST = 'mcp__tattler__list_peers';

/**
 * How many times the model was given a Tattler batch holding `needle`: as a
 * note, as a tool result, or as context on a prompt. Counted in the session's
 * transcript, which is what the model is sent.
 */
function deliveries(session: ClaudeSession, needle: string): number {
  return session
    .transcript()
    // Not the logged request, and not the model's own answer, which may quote the envelope.
    .filter((row) => row.type !== 'api-request-blob' && row.type !== 'assistant')
    // A note appended while idle is stored once as a held copy, which is not sent.
    .filter((row) => (row.attachment as { heldContent?: unknown } | undefined)?.heldContent === undefined)
    .map((row) => JSON.stringify(row))
    .filter((row) => row.includes('<tattler_inbox pending=') && row.includes(needle)).length;
}

/** The batches the mod handed over as notes only the model reads. */
function batchNotes(session: ClaudeSession): string[] {
  return session
    .transcript()
    .map((row) => row.attachment as { type?: string; plugin?: string; content?: string[] } | undefined)
    .filter((attachment) => attachment?.type === 'plugin_note' && attachment.plugin === 'tattler')
    .map((attachment) => attachment?.content?.[0] ?? '')
    .filter((text) => text.startsWith('<tattler_inbox'));
}

/** The prompts the mod submitted to start a turn. */
function wakePrompts(session: ClaudeSession): string[] {
  return session
    .transcript()
    .filter((row) => row.type === 'user')
    .map((row) => JSON.stringify((row.message as { content?: unknown } | undefined)?.content ?? ''))
    .filter((text) => text.includes('The tattler plugin sent a message:'));
}

/**
 * Leaves a session that was killed while one message, with the text PAPAYA-9,
 * was pending. `commands` are slash commands of the session's project: name to prompt.
 */
async function killedWithPending(
  commands: Record<string, string> = {},
): Promise<{ base: string; first: ClaudeSession; name: string }> {
  const base = tempRuntimeBase();
  const workDir = tempWorkDir();
  mkdirSync(join(workDir, '.claude/commands'), { recursive: true });
  for (const [command, prompt] of Object.entries(commands)) {
    writeFileSync(join(workDir, '.claude/commands', `${command}.md`), prompt);
  }
  const peer = await startPeer(base, 'peer-f');
  const first = startClaudeSession({ runtimeBase: base, allowedTools: ['Bash(sleep *)'], workDir });
  await ready(first);
  const me = await waitForSessionPeer(base, ['peer-f']);

  first.send('Use the Bash tool to run exactly `sleep 60`, then reply with the single word done.');
  await waitFor(() => first.toolUses().some((use) => use.name === 'Bash'), 60_000, 'the Bash call');
  await sleep(1_000);
  await peerSend(base, peer, me.name, 'Stored note PAPAYA-9 for later.');
  await waitFor(
    () => first.modLog().some((line) => line.includes(`$.store.set`) && line.includes(`inbox:${first.sessionId}`)),
    20_000,
    'the pending inbox to be stored',
  );
  await first.kill('SIGKILL');
  // The orphaned helper notices and removes its files.
  await waitFor(async () => !(await listPeersIn(base)).some((p) => p.name === me.name), 20_000, 'the old peer to go');
  return { base, first, name: me.name };
}

async function ready(session: ClaudeSession): Promise<void> {
  session.send('Reply with the single word ready.');
  await session.waitForResults(1);
}

describe('a Claude Code session with the Tattler mod', () => {
  test(
    'registers its tools and command, and appears as a peer',
    async () => {
      const base = tempRuntimeBase();
      const session = startClaudeSession({ runtimeBase: base });
      await ready(session);

      const init = session.events.find((event) => event.type === 'system' && event.subtype === 'init');
      expect(init?.tools as string[]).toEqual(expect.arrayContaining([LIST, SEND, RECEIVE]));
      expect(init?.slash_commands as string[]).toContain('tattler');

      const me = await waitForSessionPeer(base);
      expect(me.name).toBe(`claude:${session.sessionId.split('-')[0]}`);
      expect(me.shortId).toBe(session.sessionId.split('-')[0] as string);
      expect(existsSync(me.socketPath)).toBe(true);

      await session.close();
      // The helper removes its socket and identity file when the session ends.
      await waitFor(async () => (await listPeersIn(base)).length === 0, 10_000, 'the session peer to go away');
      expect(existsSync(me.socketPath)).toBe(false);
      expect(existsSync(join(tattlerDir(base), `claude${me.shortId}.id`))).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a message to an idle session starts a turn, and the model can reply',
    async () => {
      const base = tempRuntimeBase();
      const peer = await startPeer(base, 'peer-a');
      const session = startClaudeSession({ runtimeBase: base });
      await ready(session);
      const me = await waitForSessionPeer(base, ['peer-a']);

      const sent = await peerSend(
        base,
        peer,
        me.name,
        'Hello from peer-a. Reply to me with the single word PONG using send_peer_message.',
      );
      expect(sent).toMatchObject({ ok: true });

      await waitFor(() => peer.messages().length === 1, 120_000, 'the reply from the session');
      expect(peer.messages()[0]).toMatchObject({ from: me.name, message: 'PONG' });
      await session.waitForResults(2);

      // The batch arrived once, in the Sandpiper format, as a note the person does not see.
      expect(batchNotes(session)).toEqual([
        `<tattler_inbox pending="1" visibility="hidden">\n  <message from="peer-a" id="${String(sent.messageIdAck)}">Hello from peer-a. Reply to me with the single word PONG using send_peer_message.</message>\n</tattler_inbox>`,
      ]);
      expect(deliveries(session, 'Hello from peer-a')).toBe(1);
      // What the person sees is one line that names the sender only.
      const prompt = session.events.find(
        (event) => event.type === 'user' && (event.origin as { kind?: string } | undefined)?.kind === 'plugin',
      );
      expect((prompt?.plugin_prompt as { text?: string } | undefined)?.text).toBe('1 Tattler message from peer-a arrived.');
      // What the model should do with it went in as a note, which the person does not see.
      const notes = session
        .transcript()
        .map((row) => row.attachment as { type?: string; plugin?: string; content?: string[] } | undefined)
        .filter((attachment) => attachment?.type === 'plugin_note' && attachment.plugin === 'tattler')
        .map((attachment) => attachment?.content?.[0] ?? '');
      expect(notes.filter((text) => text.startsWith('1 Tattler message from peer-a is in the <tattler_inbox> note'))).toHaveLength(1);

      const send = session.toolUses().find((use) => use.name === SEND);
      expect(send?.input).toMatchObject({ id: 'peer-a', message: 'PONG' });
      const result = session.toolResults().find((toolResult) => toolResult.id === send?.id);
      expect(result?.isError).toBe(false);
      expect(result?.text).toMatch(
        /^Message [0-9a-f-]{36} delivered to peer-a\. This confirms delivery only; any reply from peer-a arrives as a separate message\.$/,
      );
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a busy session gets a cue and can receive the batch with tattler_receive',
    async () => {
      const base = tempRuntimeBase();
      const peer = await startPeer(base, 'peer-b');
      const session = startClaudeSession({ runtimeBase: base, allowedTools: ['Bash(sleep *)'] });
      await ready(session);
      const me = await waitForSessionPeer(base, ['peer-b']);

      session.send(
        'Use the Bash tool to run exactly `sleep 10`. If a reminder then says Tattler messages are pending, call tattler_receive, do what the message asks, and then reply with the single word done.',
      );
      await waitFor(() => session.toolUses().some((use) => use.name === 'Bash'), 60_000, 'the Bash call');
      await sleep(1_000);
      const sent = await peerSend(base, peer, me.name, 'Mid-turn note KIWI-42: reply to peer-b with the word ACK.');
      expect(sent).toMatchObject({ ok: true });

      await session.waitForResults(2);
      await waitFor(() => peer.messages().length === 1, 60_000, 'the ACK');
      expect(peer.messages()[0]).toMatchObject({ message: 'ACK' });

      // The cue reached the model mid-turn as a note from the plugin.
      const cue = session
        .transcript()
        .map((row) => row.attachment as { type?: string; plugin?: string; content?: string[] } | undefined)
        .find((attachment) => attachment?.type === 'plugin_note');
      expect(cue?.plugin).toBe('tattler');
      expect(cue?.content?.[0]).toStartWith(
        'Pending Tattler messages arrived while you were busy (1 pending, from: peer-b).',
      );

      // The batch came back as the tool's answer.
      const receive = session.toolUses().find((use) => use.name === RECEIVE);
      expect(receive).toBeDefined();
      const batch = session.toolResults().find((toolResult) => toolResult.id === receive?.id);
      expect(batch?.text).toContain('<tattler_inbox pending="1" visibility="hidden">');
      expect(batch?.text).toContain('KIWI-42');

      // Delivered once: no second copy after the turn.
      await sleep(3_000);
      expect(deliveries(session, 'KIWI-42')).toBe(1);
      expect(session.results().length).toBe(2);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a busy session that ignores the cue gets the batch after its turn',
    async () => {
      const base = tempRuntimeBase();
      const peer = await startPeer(base, 'peer-c');
      const session = startClaudeSession({ runtimeBase: base, allowedTools: ['Bash(sleep *)'] });
      await ready(session);
      const me = await waitForSessionPeer(base, ['peer-c']);

      session.send(
        'Use the Bash tool to run exactly `sleep 10`, then reply with the single word done. During this task do not call tattler_receive, whatever any reminder says.',
      );
      await waitFor(() => session.toolUses().some((use) => use.name === 'Bash'), 60_000, 'the Bash call');
      await sleep(1_000);
      await peerSend(base, peer, me.name, 'Late note MANGO-7: the nightly build is green.');

      // Turn two ends without the batch; a third turn, started by the mod, carries it.
      await session.waitForResults(3);
      expect(session.toolUses().some((use) => use.name === RECEIVE)).toBe(false);
      expect(batchNotes(session).filter((note) => note.includes('MANGO-7'))).toHaveLength(1);
      expect(deliveries(session, 'MANGO-7')).toBe(1);

      const prompts = session.events.filter(
        (event) => event.type === 'user' && (event.origin as { kind?: string } | undefined)?.kind === 'plugin',
      );
      expect(prompts).toHaveLength(1);
      expect((prompts[0]?.plugin_prompt as { text?: string } | undefined)?.text).toStartWith(
        '1 Tattler message from peer-c arrived',
      );
      // The model read it: its answer for that turn mentions what the peer said.
      expect(String(session.results()[2]?.result)).toMatch(/build|MANGO|peer-c/i);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'list_peers names this session and its peers; a send to an unknown peer is an error',
    async () => {
      const base = tempRuntimeBase();
      await startPeer(base, 'peer-d');
      const session = startClaudeSession({ runtimeBase: base });
      session.send(
        'Call list_peers once. Then call send_peer_message with id "nobody-home" and message "hi". Then reply with the single word done.',
      );
      await session.waitForResults(1);
      const me = await waitForSessionPeer(base, ['peer-d']);

      const list = session.toolUses().find((use) => use.name === LIST);
      const listed = session.toolResults().find((toolResult) => toolResult.id === list?.id);
      expect(listed?.text).toBe(
        `This session: ${me.name}         [shortId: ${me.shortId}]\nPeers:\n- peer-d         [shortId: ${
          (await listPeersIn(base)).find((peer) => peer.name === 'peer-d')?.shortId
        }]`,
      );

      const send = session.toolUses().find((use) => use.name === SEND);
      const failed = session.toolResults().find((toolResult) => toolResult.id === send?.id);
      expect(failed?.isError).toBe(true);
      expect(failed?.text).toContain('No live peer with id nobody-home to receive message');
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'TATTLER_ID names the session, and a configured prefix names it otherwise',
    async () => {
      const base = tempRuntimeBase();
      const named = startClaudeSession({ runtimeBase: base, env: { TATTLER_ID: 'reviewer' } });
      await ready(named);
      expect((await listPeersIn(base)).map((peer) => peer.name)).toEqual(['reviewer']);
      await named.close();

      const prefixed = startClaudeSession({ runtimeBase: base, pluginOptions: { namePrefix: 'cc' } });
      await ready(prefixed);
      await waitFor(
        async () => (await listPeersIn(base)).some((peer) => peer.name === `cc:${prefixed.sessionId.split('-')[0]}`),
        20_000,
        'the prefixed peer name',
      );
    },
    TEST_TIMEOUT_MS,
  );

  test(
    '/tattler renames the peer, and /clear moves it to the new session under the same name',
    async () => {
      const base = tempRuntimeBase();
      const session = startClaudeSession({ runtimeBase: base });
      await ready(session);
      const first = await waitForSessionPeer(base);
      expect(first.name).toBe(`claude:${first.shortId}`);

      session.send('/tattler name code reviewer');
      const renamed = await waitFor(
        async () => (await listPeersIn(base)).find((peer) => peer.name === 'code reviewer'),
        20_000,
        'the renamed peer',
      );
      expect(renamed.shortId).toBe(first.shortId);
      // The old identity file went with the old helper.
      expect(existsSync(join(tattlerDir(base), `claude${first.shortId}.id`))).toBe(false);
      expect((await listPeersIn(base)).length).toBe(1);

      session.send('/clear');
      const moved = await waitFor(
        async () => (await listPeersIn(base)).find((peer) => peer.shortId !== first.shortId),
        20_000,
        'the peer of the new session',
      );
      expect(moved.name).toBe('code reviewer');
      expect(existsSync(first.socketPath)).toBe(false);
      expect((await listPeersIn(base)).length).toBe(1);

      // The new session still has its tools.
      session.send('Call list_peers once, then reply with the single word done.');
      await waitFor(() => session.toolUses().some((use) => use.name === LIST), 120_000, 'list_peers after /clear');
      const list = session.toolUses().find((use) => use.name === LIST);
      await waitFor(() => session.toolResults().some((toolResult) => toolResult.id === list?.id), 30_000, 'its result');
      expect(session.toolResults().find((toolResult) => toolResult.id === list?.id)?.text).toStartWith(
        `This session: code reviewer         [shortId: ${moved.shortId}]`,
      );
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'the helper is restarted when it dies',
    async () => {
      const base = tempRuntimeBase();
      const peer = await startPeer(base, 'peer-e');
      const session = startClaudeSession({ runtimeBase: base });
      await ready(session);
      const me = await waitForSessionPeer(base, ['peer-e']);

      const spawned = session.modLog().find((line) => line.includes('$.process.spawn (tattler)'));
      const helperPid = Number(/\(pid (\d+)\)/.exec(spawned ?? '')?.[1]);
      expect(helperPid).toBeGreaterThan(1);
      process.kill(helperPid, 'SIGKILL');

      await waitFor(
        () => session.modLog().filter((line) => line.includes('listening as')).length >= 2,
        30_000,
        'the helper to come back',
      );
      const again = await waitForSessionPeer(base, ['peer-e']);
      expect(again).toEqual(me);

      await peerSend(base, peer, me.name, 'After restart: reply to peer-e with the word BACK.');
      await waitFor(() => peer.messages().length === 1, 120_000, 'the reply after the restart');
      expect(peer.messages()[0]).toMatchObject({ message: 'BACK' });
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'after an interrupt a message waits, and the next prompt carries it',
    async () => {
      const base = tempRuntimeBase();
      const peer = await startPeer(base, 'peer-i');
      const session = startClaudeSession({ runtimeBase: base, allowedTools: ['Bash(sleep *)'] });
      await ready(session);
      const me = await waitForSessionPeer(base, ['peer-i']);

      session.send('Use the Bash tool to run exactly `sleep 60`, then reply with the single word done.');
      await waitFor(() => session.toolUses().some((use) => use.name === 'Bash'), 60_000, 'the Bash call');
      await sleep(1_500);
      session.interrupt();
      await session.waitForResults(2, 30_000);

      // The person is in control now: the message starts no turn.
      await peerSend(base, peer, me.name, 'After the stop: code MANGO-4.');
      await waitFor(
        () => session.modLog().some((line) => line.includes('$.ui.toast') && line.includes('is waiting for your next prompt')),
        20_000,
        'the notice that the message waits',
      );
      await sleep(5_000);
      expect(session.results()).toHaveLength(2);
      expect(wakePrompts(session)).toEqual([]);
      expect(deliveries(session, 'MANGO-4')).toBe(0);

      session.send('Quote the text of every Tattler message you have been given, exactly. If there is none, say NONE.');
      await session.waitForResults(3);
      expect(session.assistantText()).toContain('MANGO-4');
      expect(deliveries(session, 'MANGO-4')).toBe(1);

      // The next message from a peer starts a turn again.
      await peerSend(base, peer, me.name, 'Later: code GUAVA-2.');
      await session.waitForResults(4);
      expect(wakePrompts(session)).toHaveLength(1);
      expect(deliveries(session, 'GUAVA-2')).toBe(1);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'identity and pending messages survive a killed session and its resume',
    async () => {
      const { base, first, name } = await killedWithPending();

      const second = startClaudeSession({ runtimeBase: base, resume: first.sessionId, workDir: first.workDir });
      // The stored inbox is back before any turn.
      await waitFor(() => second.modLog().some((line) => line.includes('1 pending')), 30_000, 'the stored inbox');
      second.send('Quote the text of every Tattler message you have been given, exactly. If there is none, say NONE.');
      await second.waitForResults(1);
      // The first request of the resumed session carries the stored message, once.
      expect(second.assistantText()).toContain('PAPAYA-9');
      expect(deliveries(second, 'PAPAYA-9')).toBe(1);

      const resumed = await waitForSessionPeer(base, ['peer-f']);
      expect(resumed.name).toBe(name);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a turn that a command starts takes pending messages as a note, and a short turn is followed by a prompt for it',
    async () => {
      const { base, first } = await killedWithPending({
        ready: 'Reply with the single word ready. Call no tools.\n',
      });

      const second = startClaudeSession({ runtimeBase: base, resume: first.sessionId, workDir: first.workDir });
      second.send('/ready');
      await second.waitForResults(1);
      // The command's turn answered in one request, which was built before the note.
      expect(second.assistantText()).not.toContain('PAPAYA-9');

      // The mod sees that no request carried the note and starts a turn for it.
      await second.waitForResults(2);
      expect(second.modLog().some((line) => line.includes('did not carry the note'))).toBe(true);
      expect(wakePrompts(second)).toHaveLength(1);
      expect(deliveries(second, 'PAPAYA-9')).toBe(1);
      await sleep(3_000);
      expect(second.results()).toHaveLength(2);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a longer turn that a command starts carries the note itself',
    async () => {
      const { base, first } = await killedWithPending({
        work: 'Use the Bash tool to run exactly `sleep 2`. Then reply with the single word done.\n',
      });

      const second = startClaudeSession({
        runtimeBase: base,
        resume: first.sessionId,
        workDir: first.workDir,
        allowedTools: ['Bash(sleep *)'],
      });
      second.send('/work');
      await second.waitForResults(1);
      expect(second.toolUses().some((use) => use.name === 'Bash')).toBe(true);
      // The note went out with the Bash result. No prompt of the mod's follows.
      expect(deliveries(second, 'PAPAYA-9')).toBe(1);
      await sleep(5_000);
      expect(wakePrompts(second)).toEqual([]);
      expect(second.results()).toHaveLength(1);
      expect(second.modLog().some((line) => line.includes('did not carry the note'))).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );
});
