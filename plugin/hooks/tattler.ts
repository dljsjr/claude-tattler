// Tattler for Claude Code: state and behavior.
//
// A helper process owns the Unix socket (see ../helper/main.ts). The functions
// here start it, serve the model's Tattler tools, and decide when a peer's
// message reaches the model:
//
// - Session idle: the batch starts a turn of its own.
// - Session busy: the message waits in the pending inbox and the model gets a
//   cue. It can call tattler_receive, or keep working and get the batch after
//   the turn.
// - A prompt that starts a turn carries any messages still pending.
//
// Every function that uses the engine takes `$` as its first argument. The
// engine reads this source to see what a mod does with `$`, and follows it only
// into functions declared at the top of a file.

import type { EngineInterface, PluginOptions } from 'claude-code'
import {
  type HelperConfig,
  type Identity,
  LineSplitter,
  listenArgv,
  parseHelperEvent,
  parsePeers,
  resolveHelperConfig,
  runHelperCommand,
} from './helper'
import { type InboxBatch, PendingInbox, type PendingMessage, utf8ByteLength } from './inbox'
import {
  ADDRESS_TYPES,
  batchSummary,
  deliveredText,
  MAX_MESSAGE_BYTES,
  NO_PENDING_TEXT,
  NOT_READY_TEXT,
  PLUGIN_NAME,
  peerListText,
  pendingCueText,
  TOOL_SPECS,
  wakeText,
} from './text'

export const STARTUP_WAIT_MS = 3_000
export const TOOL_READY_WAIT_MS = 5_000
export const RESTART_DELAYS_MS: readonly number[] = [500, 1_000, 2_000, 5_000, 10_000]
/** A helper that stayed up this long is healthy again; restart attempts start over. */
export const HEALTHY_UPTIME_MS = 30_000
export const MAX_STORED_NAMES = 200

export const nameKey = (sessionId: string): string => `name:${sessionId}`
export const inboxKey = (sessionId: string): string => `inbox:${sessionId}`

interface Deferred {
  readonly promise: Promise<void>
  resolve(): void
}

function deferred(): Deferred {
  let resolve: () => void = () => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

export interface Settings {
  readonly namePrefix: string
  readonly namespace: string
  readonly runtime: string
  readonly autoApprove: boolean
  readonly showStatus: boolean
}

export interface TattlerState {
  readonly settings: Settings
  readonly inbox: PendingInbox
  /** The session whose messages the inbox holds. */
  inboxSessionId: string | undefined
  config: HelperConfig | undefined
  identity: Identity | undefined
  runtimeDir: string | undefined
  /** The session the running (or starting) helper listens for. */
  helperSessionId: string | undefined
  /** Counts helper starts. A read loop that sees another value has been replaced. */
  generation: number
  stopHelperStream: (() => void) | undefined
  isStarting: boolean
  startup: Deferred | undefined
  restartAttempts: number
  restartTimer: { cancel(): void } | undefined
  lastError: string | undefined
  /** A name the person chose, kept when `/clear` starts a new session. */
  carriedName: string | undefined
  /** The main conversation's running turn. Undefined while it is idle. */
  mainTurnId: string | undefined
  isCueSent: boolean
  /** Batches handed to the engine as notes, not yet carried by a turn. */
  readonly notedBatches: InboxBatch[]
  persistChain: Promise<void>
}

function optionString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

export function createState(options: PluginOptions): TattlerState {
  return {
    settings: {
      namePrefix: optionString(options.namePrefix, 'claude'),
      namespace: optionString(options.namespace, ''),
      runtime: optionString(options.runtime, 'auto'),
      autoApprove: options.autoApprove !== false,
      showStatus: options.showStatus !== false,
    },
    inbox: new PendingInbox(),
    inboxSessionId: undefined,
    config: undefined,
    identity: undefined,
    runtimeDir: undefined,
    helperSessionId: undefined,
    generation: 0,
    stopHelperStream: undefined,
    isStarting: false,
    startup: undefined,
    restartAttempts: 0,
    restartTimer: undefined,
    lastError: undefined,
    carriedName: undefined,
    mainTurnId: undefined,
    isCueSent: false,
    notedBatches: [],
    persistChain: Promise.resolve(),
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// ---------------------------------------------------------------------------
// Display and persistence
// ---------------------------------------------------------------------------

export function debug($: EngineInterface, text: string): void {
  $.ui.log(`tattler: ${text}`, { to: 'debug' })
}

/**
 * The status row shows only what needs attention: messages waiting, or a
 * helper that is down. The engine leads the row with the plugin's name.
 */
export function updateStatus($: EngineInterface, state: TattlerState): void {
  if (!state.settings.showStatus) {
    return
  }
  if (!state.identity) {
    $.ui.status(state.lastError === undefined ? undefined : 'offline (run /tattler)')
    return
  }
  const waiting = state.inbox.counts().total
  $.ui.status(waiting > 0 ? `${waiting} pending for ${state.identity.name}` : undefined)
}

/** Stores the inbox after every change, so a restart or a resume loses nothing. */
function persistInbox($: EngineInterface, state: TattlerState): void {
  const sessionId = state.inboxSessionId
  if (sessionId === undefined) {
    return
  }
  const snapshot = state.inbox.toSnapshot()
  state.persistChain = state.persistChain
    .then(() =>
      snapshot.items.length === 0 ? $.store.delete(inboxKey(sessionId)) : $.store.set(inboxKey(sessionId), snapshot),
    )
    .catch((error: unknown) => debug($, `could not store the pending inbox: ${errorText(error)}`))
}

function afterInboxChange($: EngineInterface, state: TattlerState): void {
  if (state.inbox.counts().total === 0) {
    state.isCueSent = false
  }
  persistInbox($, state)
  updateStatus($, state)
}

async function pruneStoredNames($: EngineInterface): Promise<void> {
  const names = (await $.store.keys()).filter((key) => key.startsWith('name:'))
  for (const key of names.slice(0, Math.max(0, names.length - MAX_STORED_NAMES))) {
    await $.store.delete(key)
  }
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

function releaseBatch($: EngineInterface, state: TattlerState, batch: InboxBatch, why: string): void {
  state.inbox.releaseBatch(batch.batchId)
  debug($, `batch ${batch.batchId} returned to pending: ${why}`)
  afterInboxChange($, state)
}

function deliverBatch($: EngineInterface, state: TattlerState, batch: InboxBatch): void {
  state.inbox.markBatchDelivered(batch.batchId)
  afterInboxChange($, state)
}

/** Starts a turn of the plugin's own. `onDropped` runs when the engine or a hook refuses the prompt. */
function wake($: EngineInterface, text: string, onEntered: () => void, onDropped: (why: string) => void): void {
  // Not awaited: the call settles only when the turn starts.
  $.prompt.submit({ text }).then(
    (entered) => (entered.drop === undefined ? onEntered() : onDropped(`the prompt was dropped (${entered.drop})`)),
    (error: unknown) => onDropped(`the prompt was refused (${errorText(error)})`),
  )
}

/** The plain way to deliver a batch: the batch is the prompt, so the person sees it. */
function wakeWithBatch($: EngineInterface, state: TattlerState, batch: InboxBatch): void {
  wake(
    $,
    batch.text,
    () => deliverBatch($, state, batch),
    (why) => releaseBatch($, state, batch, why),
  )
}

/**
 * Delivers every pending message to an idle session and starts a turn for
 * them. Does nothing while a turn runs.
 *
 * The batch goes in as a note only the model reads, which is what its
 * `visibility="hidden"` says. The engine holds the note for the next turn, so
 * a short prompt, which the person does see, is enough to start one. The
 * batch counts as delivered when a turn starts (see `confirmNotedBatches`).
 */
export function flushWhenIdle($: EngineInterface, state: TattlerState): void {
  if (state.mainTurnId !== undefined) {
    return
  }
  const batch = state.inbox.reserveBatch()
  if (!batch) {
    return
  }
  state.inbox.markBatchHandedToTurn(batch.batchId)
  $.session.append({ message: { type: 'user', content: [{ type: 'text', text: batch.text }] } }).then(
    (stored) => {
      if (stored.deny !== undefined) {
        debug($, `the batch note was refused (${stored.deny}); sending the batch as a prompt`)
        wakeWithBatch($, state, batch)
        return
      }
      state.notedBatches.push(batch)
      wake(
        $,
        wakeText(batch.items.map((item) => item.message.from)),
        () => {},
        (why) => debug($, `${why}; batch ${batch.batchId} rides on the next turn`),
      )
    },
    (error: unknown) => {
      debug($, `the batch note was refused (${errorText(error)}); sending the batch as a prompt`)
      wakeWithBatch($, state, batch)
    },
  )
}

/** A turn of the main conversation started: it carries every note appended before it. */
export function confirmNotedBatches($: EngineInterface, state: TattlerState): void {
  for (const batch of state.notedBatches.splice(0)) {
    deliverBatch($, state, batch)
  }
}

/** Tells the busy model, once, that messages are waiting. */
function sendCue($: EngineInterface, state: TattlerState): void {
  state.isCueSent = true
  const text = pendingCueText(state.inbox.pendingMessages())
  $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } }).then(
    (stored) => {
      if (stored.deny !== undefined) {
        debug($, `the pending cue was refused: ${stored.deny}`)
      }
    },
    (error: unknown) => debug($, `the pending cue was refused: ${errorText(error)}`),
  )
}

export function onPeerMessage($: EngineInterface, state: TattlerState, message: PendingMessage): void {
  const wasEmpty = state.inbox.counts().total === 0
  if (!state.inbox.enqueue(message).accepted) {
    return
  }
  afterInboxChange($, state)
  if (state.mainTurnId === undefined) {
    flushWhenIdle($, state)
  } else if (wasEmpty && !state.isCueSent) {
    sendCue($, state)
  }
}

// ---------------------------------------------------------------------------
// The helper process
// ---------------------------------------------------------------------------

export function stopHelper(state: TattlerState): void {
  state.generation++
  state.restartTimer?.cancel()
  state.restartTimer = undefined
  state.stopHelperStream?.()
  state.stopHelperStream = undefined
  state.isStarting = false
  state.identity = undefined
  state.startup?.resolve()
}

export function isHelperWanted(state: TattlerState): boolean {
  return !state.isStarting && state.stopHelperStream === undefined && state.restartTimer === undefined
}

function scheduleRestart($: EngineInterface, state: TattlerState): void {
  const delay = RESTART_DELAYS_MS[state.restartAttempts]
  if (delay === undefined) {
    state.lastError = `${state.lastError ?? 'the helper stopped'} (gave up after ${state.restartAttempts} restarts)`
    debug($, state.lastError)
    updateStatus($, state)
    return
  }
  state.restartAttempts++
  state.restartTimer = $.clock.after(delay, () => {
    state.restartTimer = undefined
    void ensureHelper($, state, 'restart')
  })
}

async function onHelperReady(
  $: EngineInterface,
  state: TattlerState,
  sessionId: string,
  ready: Identity,
  runtimeDir: string,
): Promise<void> {
  state.identity = ready
  state.runtimeDir = runtimeDir
  state.lastError = undefined
  state.isStarting = false
  state.startup?.resolve()
  updateStatus($, state)
  debug($, `listening as ${ready.name} [shortId: ${ready.shortId}] in ${runtimeDir}`)
  // Keep the name for a resume of this session, as Sandpiper does.
  if ((await $.store.get(nameKey(sessionId))) === undefined) {
    await $.store.set(nameKey(sessionId), ready.name)
    await pruneStoredNames($)
  }
}

async function runHelper($: EngineInterface, state: TattlerState, mine: number, sessionId: string): Promise<void> {
  let readyAt: number | undefined
  try {
    if (state.inboxSessionId !== sessionId) {
      state.inbox.restore(await $.store.get(inboxKey(sessionId)))
      state.notedBatches.length = 0
      state.inboxSessionId = sessionId
      state.isCueSent = false
    }
    state.config ??= await resolveHelperConfig($, state.settings)
    if (mine !== state.generation) {
      return
    }
    const config = state.config
    if (!config) {
      state.lastError = 'neither bun nor node is on PATH, so the socket helper cannot run'
      debug($, state.lastError)
      state.isStarting = false
      state.startup?.resolve()
      updateStatus($, state)
      return
    }

    let storedName = await $.store.get(nameKey(sessionId))
    if (storedName === undefined && state.carriedName !== undefined) {
      storedName = state.carriedName
      await $.store.set(nameKey(sessionId), state.carriedName)
    }
    state.carriedName = undefined
    if (mine !== state.generation) {
      return
    }

    const child = $.process.spawn({
      argv: listenArgv(
        config,
        sessionId,
        state.settings.namePrefix,
        typeof storedName === 'string' && storedName.trim() !== '' ? storedName : undefined,
      ),
      env: config.env,
    })
    // Leaving the loop early closes the stream; its result then rejects.
    child.result.catch(() => {})
    state.stopHelperStream = () => {
      void child.return({ code: null, signal: null }).catch(() => {})
    }

    const lines = new LineSplitter()
    for await (const piece of child) {
      if (mine !== state.generation) {
        break
      }
      if (piece.stream === 'stderr') {
        debug($, `helper: ${piece.text.trimEnd()}`)
        continue
      }
      for (const line of lines.push(piece.text)) {
        const event = parseHelperEvent(line)
        if (event?.event === 'ready') {
          readyAt = await $.clock.now()
          await onHelperReady($, state, sessionId, event.identity, event.runtimeDir)
        } else if (event?.event === 'message') {
          onPeerMessage($, state, event.message)
        } else if (event?.event === 'fatal') {
          state.lastError = event.message
          debug($, `helper failed: ${event.message}`)
        }
      }
    }
  } catch (error) {
    state.lastError = errorText(error)
    debug($, `helper stopped: ${state.lastError}`)
  }

  if (mine !== state.generation) {
    // Replaced on purpose by a newer start or a stop.
    return
  }
  // The helper ended by itself.
  state.stopHelperStream = undefined
  state.isStarting = false
  state.identity = undefined
  state.lastError ??= 'the socket helper exited'
  state.startup?.resolve()
  updateStatus($, state)
  try {
    if (readyAt !== undefined && (await $.clock.now()) - readyAt >= HEALTHY_UPTIME_MS) {
      state.restartAttempts = 0
    }
  } catch {
    // Keep the attempt count.
  }
  if (mine === state.generation) {
    scheduleRestart($, state)
  }
}

export function beginHelper($: EngineInterface, state: TattlerState, sessionId: string): void {
  stopHelper(state)
  const mine = state.generation
  state.helperSessionId = sessionId
  state.isStarting = true
  state.startup = deferred()
  void runHelper($, state, mine, sessionId)
}

/** Starts the helper unless one already serves the current session. */
export async function ensureHelper($: EngineInterface, state: TattlerState, why: string): Promise<void> {
  let sessionId: string
  try {
    sessionId = await $.session.id()
  } catch (error) {
    debug($, `could not read the session id: ${errorText(error)}`)
    return
  }
  if (sessionId === state.helperSessionId && (state.isStarting || state.stopHelperStream !== undefined)) {
    return
  }
  debug($, `starting the helper (${why})`)
  beginHelper($, state, sessionId)
}

/** Waits a bounded time for the current start attempt to become ready or fail. */
export async function waitForStartup($: EngineInterface, state: TattlerState, timeoutMs: number): Promise<void> {
  const attempt = state.startup
  if (state.identity || !attempt) {
    return
  }
  const timer = new AbortController()
  await Promise.race([attempt.promise, $.clock.sleep(timeoutMs, { signal: timer.signal }).catch(() => {})])
  timer.abort()
}

interface Link {
  readonly config: HelperConfig
  readonly identity: Identity
}

async function connected($: EngineInterface, state: TattlerState): Promise<Link | undefined> {
  if (!state.identity) {
    await ensureHelper($, state, 'tool call')
    await waitForStartup($, state, TOOL_READY_WAIT_MS)
  }
  return state.identity && state.config ? { config: state.config, identity: state.identity } : undefined
}

// ---------------------------------------------------------------------------
// Session lifecycle
// ---------------------------------------------------------------------------

export async function startSession($: EngineInterface, state: TattlerState): Promise<void> {
  for (const spec of TOOL_SPECS) {
    try {
      const { tool } = await $.tool.register(spec)
      if (tool !== `mcp__${PLUGIN_NAME}__${spec.name}`) {
        debug($, `${spec.name} was registered as ${tool}; its hooks will not hear it`)
      }
    } catch (error) {
      debug($, `could not register ${spec.name}: ${errorText(error)}`)
    }
  }
  try {
    await $.command.register({
      name: 'tattler',
      description: 'Show this session\'s Tattler identity and peers, or rename it with "name <new-name>"',
      argumentHint: '[name <new-name>]',
    })
  } catch (error) {
    debug($, `could not register /tattler: ${errorText(error)}`)
  }
  await ensureHelper($, state, 'session start')
  await waitForStartup($, state, STARTUP_WAIT_MS)
}

/** `reason` is the session.end reason. `clear` and `resume` keep the process and change the session. */
export function endSession($: EngineInterface, state: TattlerState, reason: string): void {
  const identity = state.identity
  if (identity && identity.name !== `${state.settings.namePrefix}:${identity.shortId}`) {
    state.carriedName = identity.name
  }
  stopHelper(state)
  state.helperSessionId = undefined
  if (reason === 'clear' || reason === 'resume') {
    // The old session keeps its stored inbox. The new one starts with its own.
    state.inbox.clear()
    state.notedBatches.length = 0
    state.inboxSessionId = undefined
    state.isCueSent = false
    state.mainTurnId = undefined
  }
  updateStatus($, state)
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export type ToolAnswer = { result: string; deny?: undefined } | { deny: string; result?: undefined }

export async function listPeersTool($: EngineInterface, state: TattlerState): Promise<ToolAnswer> {
  const link = await connected($, state)
  if (!link) {
    return { deny: NOT_READY_TEXT }
  }
  const listed = await runHelperCommand($, link.config, ['list', `--self-socket=${link.identity.socketPath}`])
  return { result: peerListText(link.identity, parsePeers(listed.peers)) }
}

/** The tool's arguments as the model gave them: `id`, `message` and the optional `addressType`. */
export type SendArguments = Readonly<Record<string, unknown>>

export async function sendPeerMessageTool(
  $: EngineInterface,
  state: TattlerState,
  args: SendArguments,
): Promise<ToolAnswer> {
  const { id, message } = args
  const addressType = args.addressType ?? 'name'
  if (typeof id !== 'string' || id === '' || typeof message !== 'string') {
    return { deny: 'send_peer_message needs a string `id` and a string `message`.' }
  }
  if (typeof addressType !== 'string' || !(ADDRESS_TYPES as readonly string[]).includes(addressType)) {
    return { deny: `addressType must be one of: ${ADDRESS_TYPES.join(', ')}.` }
  }
  const messageLength = utf8ByteLength(message)
  if (messageLength > MAX_MESSAGE_BYTES) {
    return { deny: `Message length ${messageLength} bytes > ${MAX_MESSAGE_BYTES} bytes (maximum allowed message size)` }
  }
  const link = await connected($, state)
  if (!link) {
    return { deny: NOT_READY_TEXT }
  }
  const sent = await runHelperCommand(
    $,
    link.config,
    [
      'send',
      `--from=${link.identity.name}`,
      `--to=${id}`,
      `--address-type=${addressType}`,
      `--self-socket=${link.identity.socketPath}`,
    ],
    message,
  )
  if (sent.ok !== true) {
    return { deny: typeof sent.error === 'string' ? sent.error : 'The message was not sent.' }
  }
  const peer = parsePeers([sent.peer])[0]
  return { result: deliveredText(String(sent.messageIdAck), peer?.name ?? id) }
}

/** The batch is the tool's answer, so the model reads it in the same turn. */
export function receiveTool(
  $: EngineInterface,
  state: TattlerState,
  agentId: string | undefined,
  isInterrupted: boolean,
): ToolAnswer {
  if (agentId !== undefined) {
    return { deny: 'tattler_receive is only for the main conversation.' }
  }
  const batch = state.inbox.reserveBatch()
  if (!batch) {
    return { result: NO_PENDING_TEXT }
  }
  if (isInterrupted) {
    releaseBatch($, state, batch, 'the call was interrupted')
    return { deny: 'interrupted' }
  }
  deliverBatch($, state, batch)
  return { result: batch.text }
}

/**
 * Takes the pending messages for a prompt that is about to start a turn.
 * The caller settles the batch once it knows whether the prompt entered.
 */
export function takeBatchForPrompt(state: TattlerState): InboxBatch | undefined {
  const batch = state.inbox.reserveBatch()
  if (batch) {
    state.inbox.markBatchHandedToTurn(batch.batchId)
  }
  return batch
}

export function settlePromptBatch(
  $: EngineInterface,
  state: TattlerState,
  batch: InboxBatch,
  dropped: string | undefined,
): void {
  if (dropped === undefined) {
    deliverBatch($, state, batch)
  } else {
    releaseBatch($, state, batch, `the prompt it rode on did not enter (${dropped})`)
  }
}

// ---------------------------------------------------------------------------
// /tattler
// ---------------------------------------------------------------------------

async function statusText($: EngineInterface, state: TattlerState): Promise<string> {
  const { identity, config } = state
  if (!identity || !config) {
    return `Offline${state.lastError === undefined ? '' : `: ${state.lastError}`}`
  }
  const counts = state.inbox.counts()
  const lines = [
    `Connected as ${identity.name} [shortId: ${identity.shortId}]`,
    `Socket: ${identity.socketPath}`,
    `Runtime directory: ${state.runtimeDir ?? 'unknown'}`,
    `Pending messages: ${counts.total}`,
  ]
  if (counts.total > 0) {
    lines.push(
      `  ${batchSummary(
        state.inbox.snapshot().map((item) => item.message.from),
        counts.total,
      )}`,
    )
  }
  try {
    const listed = await runHelperCommand($, config, ['list', `--self-socket=${identity.socketPath}`])
    lines.push(peerListText(undefined, parsePeers(listed.peers)))
  } catch (error) {
    lines.push(`Peers: unavailable (${errorText(error)})`)
  }
  return lines.join('\n')
}

async function rename($: EngineInterface, state: TattlerState, requested: string): Promise<string> {
  const name = requested.trim()
  if (name === '' || /[\x00-\x1f\x7f]/.test(name)) {
    return 'Usage: /tattler name <new-name>  (the name must not be empty or hold control characters)'
  }
  const sessionId = await $.session.id()
  await $.store.set(nameKey(sessionId), name)
  state.restartAttempts = 0
  beginHelper($, state, sessionId)
  await waitForStartup($, state, TOOL_READY_WAIT_MS)
  return state.identity
    ? `Now connected as ${state.identity.name} [shortId: ${state.identity.shortId}]`
    : `The name is stored as ${name}, but the helper is not connected yet. Run /tattler to check.`
}

export async function tattlerCommand($: EngineInterface, state: TattlerState, args: string): Promise<string> {
  const [verb, ...rest] = args.trim().split(/\s+/)
  if (verb === 'name') {
    return rename($, state, rest.join(' '))
  }
  if (!state.identity) {
    await ensureHelper($, state, '/tattler')
    await waitForStartup($, state, TOOL_READY_WAIT_MS)
  }
  return statusText($, state)
}
