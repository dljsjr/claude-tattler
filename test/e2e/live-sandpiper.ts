// Manual check against a live Sandpiper agent. Not a spec: it joins the
// machine's real Tattler directory and talks to a real peer.
//
//   bun test/e2e/live-sandpiper.ts <peer-name>
//
// It starts a Claude Code session with the mod, has it message the peer, and
// waits for the peer's reply to wake the session.

import { runCleanups, sleep, startClaudeSession, waitFor } from './support.ts';

const peerName = process.argv[2];
if (!peerName) {
  console.error('usage: bun test/e2e/live-sandpiper.ts <peer-name>');
  process.exit(2);
}
const session = startClaudeSession({});
try {
  session.send(
    [
      `Send a Tattler message to the peer named ${peerName}.`,
      'Say that you are a Claude Code session running the Claude Code port of Tattler and that this is an interop test.',
      'Ask it to reply to you with send_peer_message, stating its harness name and quoting the exact envelope your message arrived in.',
      'After the tool call, end your turn with the single word SENT.',
      'When a reply arrives later, answer with one line that starts with REPLY: and summarizes what it said.',
    ].join(' '),
  );
  await session.waitForResults(1);
  const send = session.toolUses().find((use) => use.name === 'mcp__tattler__send_peer_message');
  console.log('SENT', JSON.stringify(send?.input));
  console.log('RESULT', session.toolResults().find((result) => result.id === send?.id)?.text);

  await waitFor(() => session.results().length >= 2, 300_000, `a reply from ${peerName}`);
  await sleep(500);
  const note = session
    .transcript()
    .map((row) => row.attachment as { type?: string; content?: string[] } | undefined)
    .filter((attachment) => attachment?.type === 'plugin_note')
    .map((attachment) => attachment?.content?.[0]);
  console.log('NOTES', JSON.stringify(note, null, 1));
  console.log('ANSWER', String(session.results().at(-1)?.result));
} finally {
  await session.close();
  await runCleanups();
}
