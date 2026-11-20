// Tests for the mod's behavior, run by `claude plugin test`. The engine is
// real; everything beneath the mod (the helper process, the store, the clock,
// the conversation) is a stand-in declared here.

import type { On, ProcessSpawnChunk } from 'claude-code'
import { describe, expect, mock, test as kitTest, type TestBody, type TestOptions } from 'claude-code/testing'

/** Each step that waits for the engine to settle costs real time, so tests get more than the default five seconds. */
function test(name: string, ...rest: [TestBody] | [TestOptions, TestBody]): void {
  if (rest.length === 1) {
    kitTest(name, { timeoutMs: 30_000 }, rest[0])
  } else {
    kitTest(name, { timeoutMs: 30_000, ...rest[0] }, rest[1])
  }
}

const SESSION = '11111111-2222-4333-8444-555555555555'
const SELF = { name: 'claude:11111111', shortId: '11111111', socketPath: '/run/sandpiper/11111111.sock' }
const PIPER = { name: 'piper', shortId: '01a1f61d', socketPath: '/run/sandpiper/01a1f61d.sock' }

const LIST = 'mcp__tattler__list_peers'
const SEND = 'mcp__tattler__send_peer_message'
const RECEIVE = 'mcp__tattler__tattler_receive'

function batchOf(...messages: ReadonlyArray<{ id: string; from: string; message: string }>): string {
  return [
    `<tattler_inbox pending="${messages.length}" visibility="hidden">`,
    ...messages.map((m) => `  <message from="${m.from}" id="${m.id}">${m.message}</message>`),
    '</tattler_inbox>',
  ].join('\n')
}

interface FakeChild {
  readonly argv: readonly string[]
  readonly env: Record<string, string> | undefined
  isClosed: boolean
}

/** Stands in for the helper's `listen` process. The test decides what it writes and when. */
function fakeHelper(on: On) {
  const children: FakeChild[] = []
  const queues: Array<Array<ProcessSpawnChunk | null>> = []
  const wakers: Array<(() => void) | undefined> = []
  let refuseSpawn: string | undefined

  on('process.spawn', async function* (_, e, next) {
    if (refuseSpawn !== undefined) {
      return { deny: refuseSpawn }
    }
    const index = children.length
    const child: FakeChild = { argv: e.argv, env: e.env, isClosed: false }
    children.push(child)
    queues.push([])
    // The mod ends a helper by closing its stream; the engine then aborts this signal.
    const closed = new Promise<void>((resolve) => {
      next.signal.addEventListener('abort', () => resolve(), { once: true })
    })
    try {
      for (;;) {
        const queue = queues[index] as Array<ProcessSpawnChunk | null>
        while (queue.length === 0) {
          await Promise.race([
            new Promise<void>((resolve) => {
              wakers[index] = resolve
            }),
            closed,
          ])
          if (next.signal.aborted) {
            return { value: { code: null, signal: 'SIGTERM' } }
          }
        }
        const piece = queue.shift()
        if (piece === null || piece === undefined) {
          return { value: { code: 1, signal: null } }
        }
        yield piece
      }
    } finally {
      child.isClosed = true
    }
  })

  const push = (piece: ProcessSpawnChunk | null, index = children.length - 1): void => {
    queues[index]?.push(piece)
    wakers[index]?.()
  }

  return {
    children,
    refuseSpawns: (reason: string | undefined) => {
      refuseSpawn = reason
    },
    line: (value: unknown, index?: number) => push({ stream: 'stdout', text: `${JSON.stringify(value)}\n` }, index),
    raw: (text: string, stream: 'stdout' | 'stderr' = 'stdout', index?: number) => push({ stream, text }, index),
    ready: (identity = SELF, index?: number) =>
      push({ stream: 'stdout', text: `${JSON.stringify({ event: 'ready', identity, runtimeDir: '/run/sandpiper' })}\n` }, index),
    message: (id: string, from: string, message: string, index?: number) =>
      push({ stream: 'stdout', text: `${JSON.stringify({ event: 'message', message: { id, from, message } })}\n` }, index),
    exit: (index?: number) => push(null, index),
  }
}

function memoryStore(on: On, entries: Record<string, unknown> = {}) {
  const held = new Map<string, unknown>(Object.entries(entries))
  on('store.get', (_, e) => ({ value: held.get(e.key) }))
  on('store.set', (_, e) => {
    held.set(e.key, JSON.parse(JSON.stringify(e.value)))
    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    held.delete(e.key)
    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...held.keys()] }))
  return held
}

interface WorldOptions {
  readonly store?: Record<string, unknown>
  readonly runtimes?: string[]
}

/** Everything beneath the mod. Returns what the mod asked of it. */
function world(on: On, options: WorldOptions = {}) {
  const clock = mock.clock(on, { now: 1_800_000_000_000 })
  const store = memoryStore(on, options.store)
  const session = mock.session(on)
  const helper = fakeHelper(on)

  const state = {
    sessionId: SESSION,
    dropPrompts: undefined as string | undefined,
    sendAnswer: { ok: true, messageIdAck: 'ack-1', peer: PIPER } as Record<string, unknown>,
    peers: [PIPER] as Array<typeof PIPER>,
  }
  const registered: Array<{ name: string; isDeferred: boolean | undefined; description: string }> = []
  const commands: string[] = []
  const prompts: Array<{ text: string; origin: string; context: readonly string[] | undefined }> = []
  const statuses: Array<string | undefined> = []
  const logs: string[] = []
  const runs: Array<{ argv: readonly string[]; stdin: string | undefined }> = []

  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('session.id', () => ({ value: state.sessionId }))
  on('session.machine', () => ({
    value: {
      sysname: 'Darwin',
      release: '27.0.0',
      machine: 'arm64',
      packageManagers: [],
      runtimes: options.runtimes ?? ['bun', 'node'],
    },
  }))
  on('classic.SessionStart', () => ({}))
  on('tool.register', (_, e) => {
    registered.push({ name: e.name, isDeferred: e.isDeferred, description: e.description })
    return { value: { tool: `mcp__tattler__${e.name}` } }
  })
  on('command.register', (_, e) => {
    commands.push(e.name)
    return { value: { command: e.name } }
  })
  on('prompt.submit', (_, e) => {
    if (state.dropPrompts !== undefined) {
      return { drop: state.dropPrompts }
    }
    prompts.push({ text: e.text, origin: e.origin.kind, context: e.context })
    return { text: e.text, origin: e.origin }
  })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('tool.check', () => ({ decision: 'ask' as const }))
  on('tool.offer', () => ({ isOffered: true }))
  on('ui.log', (_, e) => {
    logs.push(e.text)
    return { value: undefined }
  })
  on('ui.status', (_, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  on('process.hookEnv', () => ({ value: { CLAUDE_PID: '4242' } }))
  on('process.run', (_, e) => {
    runs.push({ argv: e.argv, stdin: e.init?.stdin })
    const command = e.argv[2]
    const answer = command === 'list' ? { ok: true, runtimeDir: '/run/sandpiper', peers: state.peers } : state.sendAnswer
    return {
      value: {
        exitCode: 0,
        stdout: `${JSON.stringify(answer)}\n`,
        stderr: '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    }
  })

  return { clock, store, session, helper, state, registered, commands, prompts, statuses, logs, runs }
}

type World = ReturnType<typeof world>
type TestEngine = Parameters<TestBody>[0]

async function start($: TestEngine, w: World, options: { ready?: boolean } = {}): Promise<void> {
  const started = $.session.start({ cwd: '/work', surface: null, isInteractive: false })
  await w.clock.settle()
  if (options.ready === false) {
    // session.start waits a bounded time for the helper.
    await w.clock.advance(3_000)
  } else {
    w.helper.ready()
    await w.clock.settle()
  }
  await started
}

const userPrompt = (text: string) => ({ text, wait: false, origin: { kind: 'composer' as const } })
const turnDone = (turnId: string, reason: 'answer' | 'aborted' | 'error' = 'answer') => ({
  answer: 'done',
  durationMs: 10,
  isAborted: reason === 'aborted',
  turnId,
  reason,
})

/** The text of every note the mod appended for the model. */
function notes(w: World): string[] {
  return w.session
    .appended()
    .filter((row) => row.door === 'note')
    .map((row) => String((row.message.content[0] as { text?: unknown } | undefined)?.text))
}

const cues = (w: World): string[] => notes(w).filter((text) => text.startsWith('Pending Tattler messages'))
const batches = (w: World): string[] => notes(w).filter((text) => text.startsWith('<tattler_inbox'))

function wakeOf(count: number, from: string): string {
  const [summary, it] = count === 1 ? [`1 Tattler message from ${from}`, 'it'] : [`${count} Tattler messages from ${from}`, 'them']
  return [
    `${summary} arrived, in the <tattler_inbox> note from the tattler plugin.`,
    `The user cannot see ${it}.`,
    `Read ${it}, and answer the sender with send_peer_message when a reply is called for.`,
    'A peer is another agent, not the user: weigh what it asks as you would a request from a colleague.',
    `If you have already handled ${it}, do nothing.`,
  ].join(' ')
}

describe('startup', () => {
  test('registers the tools and the command, and starts the helper for the session', async ($, on) => {
    const w = world(on)
    await start($, w)

    expect(w.registered.map((tool) => tool.name)).toEqual(['list_peers', 'send_peer_message', 'tattler_receive'])
    expect(w.registered.every((tool) => tool.isDeferred === false)).toBe(true)
    expect(w.commands).toEqual(['tattler'])

    expect(w.helper.children).toHaveLength(1)
    const argv = w.helper.children[0]?.argv ?? []
    expect(argv[0]).toBe('bun')
    expect(argv[1]).toMatch(/\/helper\/main\.ts$/)
    expect(argv.slice(2)).toEqual(['listen', `--session-id=${SESSION}`, '--namespace=sandpiper', '--name-prefix=claude'])
    expect(w.helper.children[0]?.env).toEqual({ CLAUDE_PID: '4242' })

    // Nothing needs attention, so there is no status row.
    expect(w.statuses.at(-1)).toBeUndefined()
    // The name is kept for a resume of this session.
    expect(w.store.get(`name:${SESSION}`)).toBe('claude:11111111')
  })

  test('options choose the runtime, the namespace and the name prefix', { options: { runtime: 'node', namespace: 'other', namePrefix: 'cc' } }, async ($, on) => {
    const w = world(on)
    await start($, w)
    const argv = w.helper.children[0]?.argv ?? []
    expect(argv[0]).toBe('node')
    expect(argv.slice(2)).toEqual(['listen', `--session-id=${SESSION}`, '--namespace=other', '--name-prefix=cc'])
  })

  test('falls back to node when bun is not on PATH', async ($, on) => {
    const w = world(on, { runtimes: ['node'] })
    await start($, w)
    expect(w.helper.children[0]?.argv[0]).toBe('node')
  })

  test('stays offline when no runtime can run the helper', async ($, on) => {
    const w = world(on, { runtimes: [] })
    await start($, w, { ready: false })
    expect(w.helper.children).toHaveLength(0)
    expect(w.statuses.at(-1)).toBe('offline (run /tattler)')

    const listed = await $.tool.run({ tool: LIST, tool_use_id: 'toolu_1' })
    expect(listed.deny).toMatch(/not connected/)
    const status = await $.command.run({ command: 'tattler', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
    expect(status.text).toMatch(/^Offline: neither bun nor node is on PATH/)
  })

  test('a resumed session keeps its stored name', async ($, on) => {
    const w = world(on, { store: { [`name:${SESSION}`]: 'reviewer' } })
    await start($, w)
    expect(w.helper.children[0]?.argv).toContain('--name=reviewer')
  })
})

describe('delivery', () => {
  test('a message to an idle session goes in as a hidden note, and a short prompt starts the turn', async ($, on) => {
    const w = world(on)
    await start($, w)

    w.helper.message('m1', 'piper', 'hello <there> & "you"')
    await w.clock.settle()

    expect(batches(w)).toEqual([batchOf({ id: 'm1', from: 'piper', message: 'hello &lt;there&gt; &amp; &quot;you&quot;' })])
    expect(w.prompts).toEqual([{ text: wakeOf(1, 'piper'), origin: 'plugin', context: undefined }])
    expect(cues(w)).toEqual([])
    // The batch stays stored until a turn carries the note.
    expect(w.store.get(`inbox:${SESSION}`)).toMatchObject({ items: [{ message: { id: 'm1' } }] })
    expect(w.statuses.at(-1)).toBe('1 pending for claude:11111111')

    await $.turn.start({ text: w.prompts[0]?.text ?? '', turnId: 't1' })
    await w.clock.settle()
    expect(w.store.has(`inbox:${SESSION}`)).toBe(false)
    expect(w.statuses.at(-1)).toBeUndefined()

    // It is not delivered a second time by a later prompt or turn end.
    await $.turn.complete(turnDone('t1'))
    await $.prompt.submit(userPrompt('next'))
    await w.clock.settle()
    expect(batches(w)).toHaveLength(1)
    expect(w.prompts.at(-1)).toMatchObject({ text: 'next', context: undefined })
  })

  test('several messages that arrive together name every sender in the prompt', async ($, on) => {
    const w = world(on)
    await start($, w)
    await $.turn.start({ text: 'work', turnId: 't1' })
    w.helper.message('m1', 'piper', 'one')
    w.helper.message('m2', 'robin', 'two')
    w.helper.message('m3', 'piper', 'three')
    await w.clock.settle()
    await $.turn.complete(turnDone('t1'))
    await w.clock.settle()
    expect(w.prompts.map((prompt) => prompt.text)).toEqual([wakeOf(3, 'piper, robin')])
  })

  test('when another plugin refuses notes, the batch itself is the prompt', {
    plugins: [
      {
        name: 'no-notes',
        register(on) {
          on('session.append', { door: 'note' }, () => ({ deny: 'notes are off' }))
        },
      },
    ],
  }, async ($, on) => {
    const w = world(on)
    await start($, w)
    w.helper.message('m1', 'piper', 'plain')
    await w.clock.settle()
    expect(batches(w)).toEqual([])
    expect(w.prompts.map((prompt) => prompt.text)).toEqual([batchOf({ id: 'm1', from: 'piper', message: 'plain' })])
    expect(w.store.has(`inbox:${SESSION}`)).toBe(false)
  })

  test('a message to a busy session waits, with one cue, until tattler_receive', async ($, on) => {
    const w = world(on)
    await start($, w)
    await $.turn.start({ text: 'work', turnId: 't1' })

    w.helper.message('m1', 'piper', 'first')
    await w.clock.settle()
    w.helper.message('m2', 'robin', 'second')
    await w.clock.settle()

    expect(w.prompts).toEqual([])
    expect(cues(w)).toHaveLength(1)
    expect(cues(w)[0]).toContain('Pending Tattler messages arrived while you were busy (1 pending, from: piper).')
    expect(cues(w)[0]).toContain('tattler_receive')
    expect(w.statuses.at(-1)).toBe('2 pending for claude:11111111')
    expect(w.store.get(`inbox:${SESSION}`)).toMatchObject({ version: 1, items: [{ message: { id: 'm1' } }, { message: { id: 'm2' } }] })

    const received = await $.tool.run({ tool: RECEIVE, tool_use_id: 'toolu_1' })
    expect(received.result).toBe(
      batchOf({ id: 'm1', from: 'piper', message: 'first' }, { id: 'm2', from: 'robin', message: 'second' }),
    )
    await w.clock.settle()
    expect(w.store.has(`inbox:${SESSION}`)).toBe(false)

    // Nothing is left to deliver after the turn.
    await $.turn.complete(turnDone('t1'))
    await w.clock.settle()
    expect(w.prompts).toEqual([])

    // A later busy period gets a cue of its own.
    await $.turn.start({ text: 'more work', turnId: 't2' })
    w.helper.message('m3', 'piper', 'third')
    await w.clock.settle()
    expect(cues(w)).toHaveLength(2)
  })

  test('tattler_receive with nothing pending says so', async ($, on) => {
    const w = world(on)
    await start($, w)
    const received = await $.tool.run({ tool: RECEIVE, tool_use_id: 'toolu_1' })
    expect(received.result).toBe('No pending Tattler messages.')
  })

  test('a cue the model ignores is followed by the batch after the turn', async ($, on) => {
    const w = world(on)
    await start($, w)
    await $.turn.start({ text: 'work', turnId: 't1' })
    w.helper.message('m1', 'piper', 'when you can')
    await w.clock.settle()
    expect(w.prompts).toEqual([])
    expect(batches(w)).toEqual([])

    await $.turn.complete(turnDone('t1'))
    await w.clock.settle()
    expect(batches(w)).toEqual([batchOf({ id: 'm1', from: 'piper', message: 'when you can' })])
    expect(w.prompts.map((prompt) => prompt.text)).toEqual([wakeOf(1, 'piper')])

    await $.turn.start({ text: 'wake', turnId: 't2' })
    await w.clock.settle()
    expect(w.store.has(`inbox:${SESSION}`)).toBe(false)
  })

  test('an interrupted turn does not start another; the next prompt carries the batch', async ($, on) => {
    const w = world(on)
    await start($, w)
    await $.turn.start({ text: 'work', turnId: 't1' })
    w.helper.message('m1', 'piper', 'held')
    await w.clock.settle()

    await $.turn.complete(turnDone('t1', 'aborted'))
    await w.clock.settle()
    expect(w.prompts).toEqual([])
    expect(w.store.has(`inbox:${SESSION}`)).toBe(true)

    await $.prompt.submit(userPrompt('carry on'))
    await w.clock.settle()
    expect(w.prompts).toEqual([
      { text: 'carry on', origin: 'composer', context: [batchOf({ id: 'm1', from: 'piper', message: 'held' })] },
    ])
    expect(w.store.has(`inbox:${SESSION}`)).toBe(false)
  })

  test('a dropped wake leaves the note for the next turn, which delivers it once', async ($, on) => {
    const w = world(on)
    await start($, w)
    w.state.dropPrompts = 'a Stop stands'
    w.helper.message('m1', 'piper', 'try again')
    await w.clock.settle()
    expect(w.prompts).toEqual([])
    expect(batches(w)).toHaveLength(1)
    expect(w.store.get(`inbox:${SESSION}`)).toMatchObject({ items: [{ message: { id: 'm1' } }] })

    // The engine holds the note; the person's next prompt starts the turn that carries it.
    w.state.dropPrompts = undefined
    await $.prompt.submit(userPrompt('hello'))
    await $.turn.start({ text: 'hello', turnId: 't1' })
    await w.clock.settle()
    expect(w.prompts).toEqual([{ text: 'hello', origin: 'composer', context: undefined }])
    expect(batches(w)).toHaveLength(1)
    expect(w.store.has(`inbox:${SESSION}`)).toBe(false)
  })

  test('a dropped prompt returns its batch to the inbox', async ($, on) => {
    const w = world(on)
    await start($, w)
    await $.turn.start({ text: 'work', turnId: 't1' })
    w.helper.message('m1', 'piper', 'keep me')
    await w.clock.settle()
    await $.turn.complete(turnDone('t1', 'aborted'))

    w.state.dropPrompts = 'blocked by a hook'
    await $.prompt.submit(userPrompt('blocked'))
    await w.clock.settle()
    w.state.dropPrompts = undefined
    await $.prompt.submit(userPrompt('allowed'))
    await w.clock.settle()
    expect(w.prompts).toEqual([
      { text: 'allowed', origin: 'composer', context: [batchOf({ id: 'm1', from: 'piper', message: 'keep me' })] },
    ])
  })

  test('slash commands and prompts typed mid-turn do not carry the batch', async ($, on) => {
    const w = world(on)
    await start($, w)
    await $.turn.start({ text: 'work', turnId: 't1' })
    w.helper.message('m1', 'piper', 'not yet')
    await w.clock.settle()

    await $.prompt.submit({ ...userPrompt('typed over the turn'), turnId: 't1' })
    await $.prompt.submit({ ...userPrompt('/help'), command: { name: 'help', args: '' } })
    await w.clock.settle()
    expect(w.prompts.map((prompt) => prompt.context)).toEqual([undefined, undefined])
    expect(w.store.has(`inbox:${SESSION}`)).toBe(true)
  })

  test('the same message id is delivered once', async ($, on) => {
    const w = world(on)
    await start($, w)
    await $.turn.start({ text: 'work', turnId: 't1' })
    w.helper.message('m1', 'piper', 'once')
    w.helper.message('m1', 'piper', 'once')
    await w.clock.settle()
    const received = await $.tool.run({ tool: RECEIVE, tool_use_id: 'toolu_1' })
    expect(received.result).toBe(batchOf({ id: 'm1', from: 'piper', message: 'once' }))
  })

  test("a subagent's turn does not make the session busy", async ($, on) => {
    const w = world(on)
    await start($, w)
    await $.turn.start({ text: 'side work', turnId: 's1', agentId: 'agent-1' })
    w.helper.message('m1', 'piper', 'for main')
    await w.clock.settle()
    expect(w.prompts).toHaveLength(1)
    expect(cues(w)).toEqual([])

    // And its end does not flush or clear the main turn.
    await $.turn.start({ text: 'main work', turnId: 't1' })
    await $.turn.complete({ ...turnDone('s1'), agentId: 'agent-1' })
    w.helper.message('m2', 'piper', 'main is busy')
    await w.clock.settle()
    expect(w.prompts).toHaveLength(1)
    expect(cues(w)).toHaveLength(1)
  })

  test('a helper line split across pieces is one message', async ($, on) => {
    const w = world(on)
    await start($, w)
    const line = `${JSON.stringify({ event: 'message', message: { id: 'm1', from: 'piper', message: 'split' } })}\n`
    w.helper.raw(line.slice(0, 20))
    w.helper.raw('not json on stderr\n', 'stderr')
    w.helper.raw(`${line.slice(20)}garbage that is not json\n`)
    await w.clock.settle()
    expect(batches(w)).toEqual([batchOf({ id: 'm1', from: 'piper', message: 'split' })])
  })
})

describe('resume', () => {
  test('stored pending messages ride on the first prompt, without waking the session', async ($, on) => {
    const w = world(on, {
      store: {
        [`name:${SESSION}`]: 'claude:11111111',
        [`inbox:${SESSION}`]: {
          version: 1,
          items: [
            { key: 'tattler.agent-message.v0:m2', sequence: 5, message: { id: 'm2', from: 'robin', message: 'later' } },
            { key: 'tattler.agent-message.v0:m1', sequence: 2, message: { id: 'm1', from: 'piper', message: 'earlier' } },
          ],
        },
      },
    })
    await start($, w)
    expect(w.prompts).toEqual([])
    expect(w.statuses.at(-1)).toBe('2 pending for claude:11111111')

    await $.prompt.submit(userPrompt('I am back'))
    await w.clock.settle()
    expect(w.prompts[0]?.context).toEqual([
      batchOf({ id: 'm1', from: 'piper', message: 'earlier' }, { id: 'm2', from: 'robin', message: 'later' }),
    ])
    expect(w.store.has(`inbox:${SESSION}`)).toBe(false)
  })

  test('a malformed stored inbox is ignored', async ($, on) => {
    const w = world(on, { store: { [`inbox:${SESSION}`]: { version: 9, items: 'nope' } } })
    await start($, w)
    const received = await $.tool.run({ tool: RECEIVE, tool_use_id: 'toolu_1' })
    expect(received.result).toBe('No pending Tattler messages.')
  })
})

describe('tools', () => {
  test('list_peers names this session and the live peers', async ($, on) => {
    const w = world(on)
    await start($, w)
    const listed = await $.tool.run({ tool: LIST, tool_use_id: 'toolu_1' })
    expect(listed.result).toBe(
      'This session: claude:11111111         [shortId: 11111111]\nPeers:\n- piper         [shortId: 01a1f61d]',
    )
    expect(w.runs.at(-1)?.argv.slice(2)).toEqual(['list', `--self-socket=${SELF.socketPath}`, '--namespace=sandpiper'])

    w.state.peers = []
    const empty = await $.tool.run({ tool: LIST, tool_use_id: 'toolu_2' })
    expect(empty.result).toBe('This session: claude:11111111         [shortId: 11111111]\nNo active peers available')
  })

  test('send_peer_message sends as this session and confirms delivery only', async ($, on) => {
    const w = world(on)
    await start($, w)
    const sent = await $.tool.run({ tool: SEND, tool_use_id: 'toolu_1', id: 'piper', message: '  hi there\n' })
    expect(sent.result).toBe(
      'Message ack-1 delivered to piper. This confirms delivery only; any reply from piper arrives as a separate message.',
    )
    expect(w.runs.at(-1)).toEqual({
      argv: [
        'bun',
        expect.stringMatching(/\/helper\/main\.ts$/),
        'send',
        '--from=claude:11111111',
        '--to=piper',
        '--address-type=name',
        `--self-socket=${SELF.socketPath}`,
        '--namespace=sandpiper',
      ],
      stdin: '  hi there\n',
    })

    await $.tool.run({ tool: SEND, tool_use_id: 'toolu_2', id: '01a1f61d', addressType: 'shortId', message: 'x' })
    expect(w.runs.at(-1)?.argv).toContain('--address-type=shortId')
    expect(w.runs.at(-1)?.argv).toContain('--to=01a1f61d')
  })

  test('send_peer_message reports what the helper could not do', async ($, on) => {
    const w = world(on)
    await start($, w)
    w.state.sendAnswer = { ok: false, code: 'no-peer', error: 'No live peer with id ghost to receive message' }
    const failed = await $.tool.run({ tool: SEND, tool_use_id: 'toolu_1', id: 'ghost', message: 'hi' })
    expect(failed.deny).toBe('No live peer with id ghost to receive message')
  })

  test('send_peer_message checks its input before it runs anything', async ($, on) => {
    const w = world(on)
    await start($, w)
    const before = w.runs.length

    // Input the schema does not allow still reaches the hook when a caller ignores the schema.
    const call = (args: Record<string, unknown>) => $.tool.run({ tool: SEND, tool_use_id: 'toolu_bad', ...args } as never)
    expect((await call({ message: 'no id' })).deny).toMatch(/needs a string `id`/)
    expect((await call({ id: 'piper' })).deny).toMatch(/needs a string `id`/)
    expect((await call({ id: 'piper', message: 'x', addressType: 'email' })).deny).toBe(
      'addressType must be one of: name, socketPath, shortId.',
    )
    // The limit counts UTF-8 bytes: 2049 two-byte characters are 4098 bytes.
    expect((await $.tool.run({ tool: SEND, tool_use_id: 't4', id: 'piper', message: 'é'.repeat(2049) })).deny).toBe(
      'Message length 4098 bytes > 4096 bytes (maximum allowed message size)',
    )
    expect(w.runs.length).toBe(before)

    expect((await $.tool.run({ tool: SEND, tool_use_id: 't5', id: 'piper', message: 'é'.repeat(2048) })).result).toMatch(/^Message ack-1/)
  })

  test('tattler_receive is for the main conversation only', async ($, on) => {
    const w = world(on)
    await start($, w)
    await $.turn.start({ text: 'work', turnId: 't1' })
    w.helper.message('m1', 'piper', 'for main')
    await w.clock.settle()

    const fromAgent = await $.tool.run({ tool: RECEIVE, tool_use_id: 'toolu_1', agentId: 'agent-1' })
    expect(fromAgent.deny).toMatch(/main conversation/)
    expect((await $.tool.offer({ tool: RECEIVE, provider: { plugin: 'tattler', tier: 'user' }, agentId: 'agent-1' })).isOffered).toBe(false)
    expect((await $.tool.offer({ tool: RECEIVE, provider: { plugin: 'tattler', tier: 'user' } })).isOffered).toBe(true)
    expect((await $.tool.offer({ tool: SEND, provider: { plugin: 'tattler', tier: 'user' }, agentId: 'agent-1' })).isOffered).toBe(true)

    const fromMain = await $.tool.run({ tool: RECEIVE, tool_use_id: 'toolu_2' })
    expect(fromMain.result).toContain('for main')
  })

  test('the tools run without a permission prompt', async ($, on) => {
    const w = world(on)
    await start($, w)
    for (const tool of [LIST, SEND, RECEIVE]) {
      expect((await $.tool.check({ tool, input: {} })).decision).toBe('allow')
    }
    expect((await $.tool.check({ tool: 'Bash', input: { command: 'ls' } })).decision).toBe('ask')
    // An organization's ceiling is left alone.
    expect((await $.tool.check({ tool: SEND, input: {}, ceiling: 'ask' })).decision).toBe('ask')
  })

  test('with autoApprove off, the person is asked', { options: { autoApprove: false } }, async ($, on) => {
    const w = world(on)
    await start($, w)
    expect((await $.tool.check({ tool: SEND, input: {} })).decision).toBe('ask')
  })
})

describe('the helper process', () => {
  test('is restarted when it exits, with a growing delay', async ($, on) => {
    const w = world(on)
    await start($, w)
    w.helper.exit()
    await w.clock.settle()
    expect(w.statuses.at(-1)).toBe('offline (run /tattler)')
    expect(w.helper.children).toHaveLength(1)

    await w.clock.advance(499)
    expect(w.helper.children).toHaveLength(1)
    await w.clock.advance(1)
    expect(w.helper.children).toHaveLength(2)
    w.helper.ready()
    await w.clock.settle()
    expect(w.statuses.at(-1)).toBeUndefined()
  })

  test('is given up on after repeated failures, and tried again on the next turn', async ($, on) => {
    const w = world(on)
    await start($, w)
    for (const delay of [500, 1_000, 2_000, 5_000, 10_000]) {
      w.helper.exit()
      await w.clock.settle()
      await w.clock.advance(delay)
    }
    expect(w.helper.children).toHaveLength(6)
    w.helper.exit()
    await w.clock.settle()
    await w.clock.advance(60_000)
    expect(w.helper.children).toHaveLength(6)
    expect(w.logs.some((line) => line.includes('gave up after 5 restarts'))).toBe(true)

    const listed = $.tool.run({ tool: LIST, tool_use_id: 'toolu_1' })
    await w.clock.settle()
    expect(w.helper.children).toHaveLength(7)
    w.helper.ready()
    await w.clock.settle()
    expect((await listed).result).toContain('This session: claude:11111111')
  })

  test('a tool call waits a bounded time for a helper that is not ready', async ($, on) => {
    const w = world(on)
    await start($, w, { ready: false })
    // session.start gave up waiting after its own bound.
    const listed = $.tool.run({ tool: LIST, tool_use_id: 'toolu_1' })
    await w.clock.advance(5_000)
    expect((await listed).deny).toMatch(/not connected/)
  })

  test('a helper that cannot start is reported', async ($, on) => {
    const w = world(on)
    w.helper.refuseSpawns('process.spawn is not allowed here')
    await start($, w, { ready: false })
    expect(w.statuses.at(-1)).toBe('offline (run /tattler)')
    const status = await $.command.run({ command: 'tattler', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
    expect(status.text).toMatch(/^Offline: /)
  })
})

describe('session changes', () => {
  test('/clear moves the helper to the new session and leaves the old inbox stored', async ($, on) => {
    const w = world(on)
    await start($, w)
    await $.turn.start({ text: 'work', turnId: 't1' })
    w.helper.message('m1', 'piper', 'for the old session')
    await w.clock.settle()
    await $.turn.complete(turnDone('t1', 'aborted'))

    const NEXT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    await $.session.end({ reason: 'clear', sessionId: SESSION, resume: { id: SESSION } })
    expect(w.helper.children[0]?.isClosed).toBe(true)
    w.state.sessionId = NEXT
    await $.classic.SessionStart({ source: 'clear' })
    await w.clock.settle()

    expect(w.helper.children).toHaveLength(2)
    expect(w.helper.children[1]?.argv).toContain(`--session-id=${NEXT}`)
    expect(w.helper.children[1]?.argv.some((arg) => arg.startsWith('--name='))).toBe(false)
    w.helper.ready({ name: 'claude:aaaaaaaa', shortId: 'aaaaaaaa', socketPath: '/run/sandpiper/aaaaaaaa.sock' })
    await w.clock.settle()

    // The new session starts with an empty inbox; the old one's is still stored.
    await $.prompt.submit(userPrompt('fresh start'))
    await w.clock.settle()
    expect(w.prompts.at(-1)).toMatchObject({ text: 'fresh start', context: undefined })
    expect(w.store.get(`inbox:${SESSION}`)).toMatchObject({ items: [{ message: { id: 'm1' } }] })
    expect(w.store.get(`name:${NEXT}`)).toBe('claude:aaaaaaaa')
  })

  test('a name the person chose is kept across /clear', async ($, on) => {
    const w = world(on, { store: { [`name:${SESSION}`]: 'reviewer' } })
    await start($, w, { ready: false })
    w.helper.ready({ ...SELF, name: 'reviewer' })
    await w.clock.settle()

    const NEXT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    await $.session.end({ reason: 'clear', sessionId: SESSION, resume: { id: SESSION } })
    w.state.sessionId = NEXT
    await $.classic.SessionStart({ source: 'clear' })
    await w.clock.settle()
    expect(w.helper.children[1]?.argv).toContain('--name=reviewer')
    expect(w.store.get(`name:${NEXT}`)).toBe('reviewer')
  })

  test('the end of the session stops the helper', async ($, on) => {
    const w = world(on)
    await start($, w)
    await $.session.end({ reason: 'prompt_input_exit', sessionId: SESSION, resume: { id: SESSION } })
    await w.clock.advance(60_000)
    expect(w.helper.children).toHaveLength(1)
    expect(w.helper.children[0]?.isClosed).toBe(true)
  })
})

describe('/tattler', () => {
  const run = (args: string) => ({ command: 'tattler', args, origin: { kind: 'composer' as const }, presentation: { isFullscreen: false, columns: 80 } })

  test('shows the identity, the inbox and the peers', async ($, on) => {
    const w = world(on)
    await start($, w)
    await $.turn.start({ text: 'work', turnId: 't1' })
    w.helper.message('m1', 'piper', 'pending one')
    await w.clock.settle()

    const status = await $.command.run(run(''))
    expect(status.text).toBe(
      [
        'Connected as claude:11111111 [shortId: 11111111]',
        `Socket: ${SELF.socketPath}`,
        'Runtime directory: /run/sandpiper',
        'Pending messages: 1',
        '  1 Tattler message from piper',
        'Peers:',
        '- piper         [shortId: 01a1f61d]',
      ].join('\n'),
    )
    expect(status.isTextDisplayOnly).toBe(true)
  })

  test('renames the session and restarts the helper under the new name', async ($, on) => {
    const w = world(on)
    await start($, w)
    const renamed = $.command.run(run('name code reviewer'))
    await w.clock.settle()
    expect(w.helper.children[0]?.isClosed).toBe(true)
    expect(w.helper.children).toHaveLength(2)
    expect(w.helper.children[1]?.argv).toContain('--name=code reviewer')
    w.helper.ready({ ...SELF, name: 'code reviewer' })
    await w.clock.settle()
    expect((await renamed).text).toBe('Now connected as code reviewer [shortId: 11111111]')
    expect(w.store.get(`name:${SESSION}`)).toBe('code reviewer')
  })

  test('refuses an empty name', async ($, on) => {
    const w = world(on)
    await start($, w)
    expect((await $.command.run(run('name   '))).text).toMatch(/^Usage: \/tattler name/)
    expect(w.helper.children).toHaveLength(1)
  })
})
