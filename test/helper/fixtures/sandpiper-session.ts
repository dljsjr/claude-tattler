// Runs Sandpiper's real Tattler extension in this process, with a stand-in
// for the Pi harness, so specs can put a real Sandpiper session next to the
// helper. Started by sandpiper-session.spec.ts with Bun:
//
//   bun sandpiper-session.ts <sandpiper-ai dir> <session id> [tattler id]
//
// It reads commands on stdin, one JSON object per line, and writes one JSON
// object per line on stdout:
//
//   {"do":"list"}                         -> {"event":"listed","text":"…"}
//   {"do":"send","id":"…","message":"…"}  -> {"event":"sent","text":"…","isError":false}
//   {"do":"shutdown"}                     -> runs session_shutdown, then exits
//   {"do":"exit"}                         -> process.exit with no session_shutdown

import { join } from 'node:path';
import { createInterface } from 'node:readline';

const [sandpiperDir, sessionId, tattlerId] = process.argv.slice(2);
if (!sandpiperDir || !sessionId) {
  throw new Error('usage: sandpiper-session.ts <sandpiper-ai dir> <session id> [tattler id]');
}

type Handler = (event: unknown, context: unknown) => unknown;
interface Tool {
  readonly name: string;
  execute(...args: unknown[]): Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>;
}

const emit = (value: unknown): void => {
  process.stdout.write(`${JSON.stringify(value)}\n`);
};

const handlers = new Map<string, Handler>();
const tools = new Map<string, Tool>();
const listeners = new Map<string, Set<(data: unknown) => void>>();

const pi = {
  events: {
    on(channel: string, handler: (data: unknown) => void): () => void {
      const set = listeners.get(channel) ?? new Set();
      listeners.set(channel, set);
      set.add(handler);
      return () => set.delete(handler);
    },
    emit(channel: string, data: unknown): void {
      for (const handler of listeners.get(channel) ?? []) handler(data);
    },
  },
  on(event: string, handler: Handler): void {
    handlers.set(event, handler);
  },
  registerTool(tool: Tool): void {
    tools.set(tool.name, tool);
  },
  registerCommand(): void {},
  registerFlag(): void {},
  registerMessageRenderer(): void {},
  registerEntryRenderer(): void {},
  getFlag: (name: string): string | undefined => (name === 'tattler-id' ? tattlerId : undefined),
  appendEntry(): void {},
  sendMessage(message: { content: string }): void {
    emit({ event: 'delivered', content: message.content });
  },
};

const context = {
  isIdle: () => true,
  sessionManager: { getSessionId: () => sessionId, getEntries: () => [] },
};

const extension = (await import(join(sandpiperDir, 'extensions/tattler/index.ts'))).default as (
  api: unknown,
) => Promise<void>;
await extension(pi);
await handlers.get('session_start')?.({ type: 'session_start', reason: 'startup' }, context);
emit({ event: 'started', tools: [...tools.keys()] });

const textOf = (result: { content: Array<{ type: string; text: string }> }): string =>
  result.content.map((block) => block.text).join('\n');

for await (const line of createInterface({ input: process.stdin })) {
  if (line.trim() === '') continue;
  const command = JSON.parse(line) as { do: string; id?: string; message?: string; addressType?: string };
  if (command.do === 'list') {
    const result = await tools.get('list_peers')?.execute('call', {}, undefined, undefined, {});
    emit({ event: 'listed', text: result ? textOf(result) : '' });
  } else if (command.do === 'send') {
    const result = await tools
      .get('send_peer_message')
      ?.execute(
        'call',
        { id: command.id, message: command.message, addressType: command.addressType },
        undefined,
        undefined,
        {},
      );
    emit({ event: 'sent', text: result ? textOf(result) : '', isError: result?.isError === true });
  } else if (command.do === 'shutdown') {
    await handlers.get('session_shutdown')?.({ type: 'session_shutdown', reason: 'quit' }, context);
    emit({ event: 'stopped' });
    process.exit(0);
  } else if (command.do === 'exit') {
    process.exit(3);
  }
}
