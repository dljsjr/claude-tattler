// Tattler for Claude Code: state and behavior.
//
// A helper process owns the Unix socket (see ../helper/main.ts). The functions
// here start it, serve the model's Tattler tools, and decide when a peer's
// message reaches the model:
//
// - Session idle: the batch goes in as a note only the model reads, and a
//   short prompt starts a turn.
// - Session busy: the message waits in the pending inbox and the model gets a
//   cue. It can call tattler_receive, or keep working and get the batch after
//   the turn.
// - A turn starts while messages are pending: it carries them as a note.
// - The person interrupted the last turn: messages wait for their next prompt.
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
  MORE_PENDING_TEXT,
  NO_PENDING_TEXT,
  NOT_READY_TEXT,
  PLUGIN_NAME,
  peerListText,
  pendingCueText,
  TOOL_SPECS,
  wakeGuidanceText,
  wakeText,
} from './text'

export const STARTUP_WAIT_MS = 3_000
export const TOOL_READY_WAIT_MS = 5_000
export const RESTART_DELAYS_MS: readonly number[] = [500, 1_000, 2_000, 5_000, 10_000]
/** A helper that stayed up this long is healthy again; restart attempts start over. */
export const HEALTHY_UPTIME_MS = 30_000
/** How long a submitted wake prompt may go without a turn before another may be sent. */
export const WAKE_RETRY_AFTER_MS = 15_000
/** One delivery holds at most this much text. The rest stays pending for the next one. */
export const MAX_BATCH_CHARS = 48_000
/**
 * The inbox keeps at most this many messages that wait for a delivery, and
 * hands at most about this many to notes that no turn has carried yet. When
 * one more arrives, the oldest waiting message is dropped.
 */
export const MAX_INBOX_MESSAGES = 200
export const MAX_STORED_NAMES = 200
export const MAX_STORED_INBOXES = 50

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

interface Timer {
  cancel(): void
}

/** A batch that is in the conversation as a note, and that note's id. */
interface NotedBatch {
  readonly batch: InboxBatch
  readonly noteId: string
}

export interface TattlerState {
  readonly settings: Settings
  readonly inbox: PendingInbox
  /** The session whose messages the inbox holds. */
  inboxSessionId: string | undefined

  // The helper process.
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
  restartTimer: Timer | undefined
  hasGivenUp: boolean
  lastError: string | undefined
  /** What the running helper said about its start, such as a name it could not take. */
  lastWarning: string | undefined
  /** A name the person chose (TATTLER_ID or /tattler name). It is kept when `/clear` starts a new session. */
  chosenName: string | undefined

  // Delivery.
  /** The main conversation's running turn. Undefined while it is idle. */
  mainTurnId: string | undefined
  /** The person interrupted the last turn. The engine starts no turn for a plugin until they send input. */
  isStopped: boolean
  isCueSent: boolean
  /** Batches handed to the engine as notes while idle, not yet carried by a turn. */
  readonly notedBatches: NotedBatch[]
  /** Batches whose note was appended while a turn ran, until that turn's end shows whether a request carried it. */
  readonly ridingBatches: NotedBatch[]
  /** Goes up when `/clear` or an in-process resume changes the session. Work that waited across it stops. */
  sessionEpoch: number
  /** Batches returned by tattler_receive, by tool call, until the result is known to have landed. */
  readonly receivedBatches: Map<string, InboxBatch>
  /** A prompt that starts a turn for the noted batches is on its way. */
  isWakePending: boolean
  /** Goes up with every prompt the mod starts or gives up, so that a late step of an older one stops. */
  wakeSerial: number
  wakeTimer: Timer | undefined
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
    hasGivenUp: false,
    lastError: undefined,
    lastWarning: undefined,
    chosenName: undefined,
    mainTurnId: undefined,
    isStopped: false,
    isCueSent: false,
    notedBatches: [],
    ridingBatches: [],
    sessionEpoch: 0,
    receivedBatches: new Map(),
    isWakePending: false,
    wakeSerial: 0,
    wakeTimer: undefined,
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

function offlineReason(state: TattlerState): string {
  const reason = state.lastError ?? 'the socket helper is not running'
  return state.hasGivenUp
    ? `${reason} (gave up after ${RESTART_DELAYS_MS.length} restarts; it is tried again at the next turn)`
    : reason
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
  if (state.inbox.counts().pending === 0) {
    state.isCueSent = false
  }
  persistInbox($, state)
  updateStatus($, state)
}

/**
 * Keeps the store small: the newest names, and the newest stored inboxes of
 * sessions that were never resumed. The current session's entries stay.
 */
async function pruneStore($: EngineInterface, currentSessionId: string): Promise<void> {
  const keys = await $.store.keys()
  const stale = (prefix: string, keep: number): string[] => {
    const matching = keys.filter((key) => key.startsWith(prefix) && key !== `${prefix}${currentSessionId}`)
    return matching.slice(0, Math.max(0, matching.length - keep))
  }
  for (const key of [...stale('name:', MAX_STORED_NAMES), ...stale('inbox:', MAX_STORED_INBOXES)]) {
    await $.store.delete(key)
  }
}

/**
 * Keeps a chosen name for a resume of this session. The default name is not
 * stored: it follows from the session ID.
 */
async function persistName($: EngineInterface, sessionId: string, name: string | undefined): Promise<void> {
  if (name !== undefined && (await $.store.get(nameKey(sessionId))) !== name) {
    await $.store.set(nameKey(sessionId), name)
  }
  await pruneStore($, sessionId)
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

function takeBatch(state: TattlerState): InboxBatch | undefined {
  const batch = state.inbox.reserveBatch(MAX_BATCH_CHARS)
  if (batch) {
    state.inbox.markBatchHandedToTurn(batch.batchId)
    if (state.inbox.counts().pending === 0) {
      // Nothing waits any more, so the next arrival starts a new pending period with its own cue.
      state.isCueSent = false
    }
  }
  return batch
}

/**
 * Appends a note only the model reads. Resolves the note's id, or undefined
 * when the engine or another plugin refuses it.
 */
async function appendNote($: EngineInterface, text: string, what: string): Promise<string | undefined> {
  try {
    const stored = await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } })
    if (stored.deny === undefined) {
      return stored.uuid
    }
    debug($, `${what} was refused (${stored.deny})`)
  } catch (error) {
    debug($, `${what} was refused (${errorText(error)})`)
  }
  return undefined
}

function appendBatchNote($: EngineInterface, batch: InboxBatch): Promise<string | undefined> {
  return appendNote($, batch.text, 'the batch note')
}

/**
 * True when a model request has carried the note. A note that still waits has
 * nothing after it in the conversation. An answer that cannot be read counts
 * as "not carried": the worst case is one extra prompt, never a lost message.
 */
async function wasNoteCarried($: EngineInterface, noteId: string): Promise<boolean> {
  try {
    const after = await $.session.messages({ after: noteId })
    return Array.isArray(after) && after.length > 0
  } catch {
    return false
  }
}

/** Starts a turn of the plugin's own. `onDropped` runs when the engine or a hook refuses the prompt. */
function wake($: EngineInterface, text: string, onEntered: () => void, onDropped: (why: string) => void): void {
  // Not awaited: the call settles only when the turn starts.
  $.prompt.submit({ text }).then(
    (entered) => (entered.drop === undefined ? onEntered() : onDropped(`the prompt was dropped (${entered.drop})`)),
    (error: unknown) => onDropped(`the prompt was refused (${errorText(error)})`),
  )
}

/** The plain way to deliver a batch: the batch is the prompt, so the person sees it. Used when notes are refused. */
function wakeWithBatch($: EngineInterface, state: TattlerState, batch: InboxBatch): void {
  wake(
    $,
    batch.text,
    () => deliverBatch($, state, batch),
    (why) => releaseBatch($, state, batch, why),
  )
}

function clearWakePending(state: TattlerState): void {
  state.wakeTimer?.cancel()
  state.wakeTimer = undefined
  state.isWakePending = false
  state.wakeSerial++
}

/**
 * The prompt entered. If no turn follows, allow another prompt later. Until
 * the prompt has entered, no second one is sent: it is still on its way.
 */
function armWakeRetry($: EngineInterface, state: TattlerState): void {
  if (!state.isWakePending || state.mainTurnId !== undefined) {
    return
  }
  state.wakeTimer?.cancel()
  state.wakeTimer = $.clock.after(WAKE_RETRY_AFTER_MS, () => {
    state.wakeTimer = undefined
    state.isWakePending = false
  })
}

/**
 * Starts a turn for notes that no turn has carried yet. One prompt is enough
 * for every note waiting, so a second call while one is on its way does
 * nothing.
 */
export function wakeForNotes($: EngineInterface, state: TattlerState): void {
  if (state.isWakePending || state.isStopped || state.mainTurnId !== undefined || state.notedBatches.length === 0) {
    return
  }
  state.isWakePending = true
  const serial = ++state.wakeSerial
  const senders = state.notedBatches.flatMap((noted) => noted.batch.items.map((item) => item.message.from))
  // The person sees the prompt, so it is one line. What the model should do
  // with the notes is for the model only: it goes in first, as a note.
  void appendNote($, wakeGuidanceText(senders), 'the guidance note').then(() => {
    if (serial !== state.wakeSerial || !state.isWakePending || state.mainTurnId !== undefined || state.isStopped) {
      // A turn started meanwhile and carries the notes, or the session changed.
      return
    }
    wake(
      $,
      wakeText(senders),
      () => armWakeRetry($, state),
      (why) => {
        clearWakePending(state)
        debug($, `${why}; the noted messages ride on the next turn`)
      },
    )
  })
}

/**
 * Delivers pending messages to an idle session and starts a turn for them.
 * Does nothing while a turn runs, or after the person interrupted one.
 *
 * The batch goes in as a note only the model reads, which is what its
 * `visibility="hidden"` says. The engine holds the note for the next turn, so
 * a short prompt, which the person does see, is enough to start one. The
 * batch counts as delivered when a turn starts (see `startMainTurn`).
 */
export function flushWhenIdle($: EngineInterface, state: TattlerState): void {
  if (state.mainTurnId !== undefined || state.isStopped) {
    return
  }
  if (state.inbox.counts().handedToTurn >= MAX_INBOX_MESSAGES) {
    // Enough notes wait for a turn already. The rest stays pending, where the inbox bound applies.
    return
  }
  const batch = takeBatch(state)
  if (!batch) {
    return
  }
  const epoch = state.sessionEpoch
  void appendBatchNote($, batch).then((noteId) => {
    if (epoch !== state.sessionEpoch) {
      // The session changed while the note was on its way. The batch is the old session's.
      return
    }
    if (noteId === undefined) {
      wakeWithBatch($, state, batch)
    } else if (state.mainTurnId !== undefined) {
      // A turn started first. Its end checks whether a request carried the note.
      state.ridingBatches.push({ batch, noteId })
    } else {
      state.notedBatches.push({ batch, noteId })
      wakeForNotes($, state)
    }
  })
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
  const hadPending = state.inbox.counts().pending > 0
  if (!state.inbox.enqueue(message).accepted) {
    return
  }
  while (state.inbox.counts().pending > MAX_INBOX_MESSAGES) {
    const dropped = state.inbox.dropOldestPending()
    if (!dropped) {
      break
    }
    debug($, `the inbox is full; dropped message ${dropped.id}`)
  }
  afterInboxChange($, state)

  if (state.mainTurnId !== undefined) {
    if (!hadPending && !state.isCueSent) {
      sendCue($, state)
    }
  } else if (state.isStopped) {
    // The engine starts no turn for a plugin after a Stop. Say why the message waits.
    $.ui.toast(`${batchSummary([message.from], 1)} is waiting for your next prompt`)
  } else {
    flushWhenIdle($, state)
  }
}

/**
 * A turn of the main conversation starts. It carries every note that was
 * appended while the session was idle.
 *
 * Messages still pending go in as a note of their own. The turn's first
 * request is already built by now, so that note rides a later request of the
 * turn, if there is one. `endMainTurn` checks.
 */
export async function startMainTurn($: EngineInterface, state: TattlerState, turnId: string): Promise<void> {
  state.mainTurnId = turnId
  state.isStopped = false
  clearWakePending(state)
  for (const noted of state.notedBatches.splice(0)) {
    deliverBatch($, state, noted.batch)
  }

  const batch = takeBatch(state)
  if (!batch) {
    return
  }
  const epoch = state.sessionEpoch
  const noteId = await appendBatchNote($, batch)
  if (epoch !== state.sessionEpoch) {
    return
  }
  if (noteId === undefined) {
    releaseBatch($, state, batch, 'the note was refused')
  } else {
    state.ridingBatches.push({ batch, noteId })
  }
}

/** A turn of the main conversation ended. `reason` is the turn.complete reason. */
export async function endMainTurn(
  $: EngineInterface,
  state: TattlerState,
  turnId: string,
  reason: string,
): Promise<void> {
  if (state.mainTurnId !== undefined && state.mainTurnId !== turnId) {
    debug($, `turn ${turnId} ended while turn ${state.mainTurnId} is the running one`)
    return
  }
  state.mainTurnId = undefined
  // The person is in control after an interrupt: nothing below starts a turn.
  state.isStopped = reason === 'aborted'

  // A tattler_receive answer that never landed (the call was interrupted) is not lost.
  for (const [toolUseId, batch] of [...state.receivedBatches]) {
    state.receivedBatches.delete(toolUseId)
    releaseBatch($, state, batch, 'its tattler_receive result did not land')
  }
  // A note appended while the turn ran was read if a later request carried
  // it. If none did, the note still waits: it rides the next turn, like a
  // note appended while idle.
  const epoch = state.sessionEpoch
  for (const riding of state.ridingBatches.splice(0)) {
    const isCarried = await wasNoteCarried($, riding.noteId)
    if (epoch !== state.sessionEpoch) {
      return
    }
    if (isCarried) {
      deliverBatch($, state, riding.batch)
    } else if (state.mainTurnId !== undefined) {
      // Another turn started while this one was being settled. Its end asks again.
      state.ridingBatches.push(riding)
    } else {
      debug($, `turn ${turnId} did not carry the note of batch ${riding.batch.batchId}; it rides on the next turn`)
      state.notedBatches.push(riding)
    }
  }
  if (state.mainTurnId !== undefined) {
    return
  }
  flushWhenIdle($, state)
  wakeForNotes($, state)
}

/** A batch that rides on a prompt, and the session it was taken in. */
export interface PromptBatch {
  readonly batch: InboxBatch
  readonly epoch: number
}

/**
 * Takes the pending messages for a prompt that is about to start a turn, so
 * that the turn's first request carries them. The caller settles the batch
 * once it knows what entered. Returns undefined while a turn runs, or when
 * nothing is pending.
 */
export function takeBatchForPrompt(state: TattlerState): PromptBatch | undefined {
  const batch = state.mainTurnId === undefined ? takeBatch(state) : undefined
  return batch ? { batch, epoch: state.sessionEpoch } : undefined
}

/**
 * `entered` is what the prompt's chain answered: a drop, or the context that
 * reached the engine. The answer comes when the prompt's turn has started, so
 * a batch that is given back then waits in a running turn and gets a cue.
 */
export function settlePromptBatch(
  $: EngineInterface,
  state: TattlerState,
  taken: PromptBatch,
  entered: { readonly drop?: string | undefined; readonly context?: readonly string[] | undefined },
): void {
  if (taken.epoch !== state.sessionEpoch) {
    return
  }
  const { batch } = taken
  if (entered.drop === undefined && entered.context?.includes(batch.text) === true) {
    deliverBatch($, state, batch)
    return
  }
  const why =
    entered.drop === undefined ? 'the prompt entered without it' : `the prompt it rode on did not enter (${entered.drop})`
  releaseBatch($, state, batch, why)
  if (state.mainTurnId !== undefined && !state.isCueSent) {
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
    state.hasGivenUp = true
    debug($, offlineReason(state))
    updateStatus($, state)
    return
  }
  state.restartAttempts++
  state.restartTimer = $.clock.after(delay, () => {
    state.restartTimer = undefined
    void ensureHelper($, state, 'restart')
  })
}

function isDefaultName(state: TattlerState, identity: Identity): boolean {
  return identity.name === `${state.settings.namePrefix}:${identity.shortId}`
}

function onHelperReady(
  $: EngineInterface,
  state: TattlerState,
  sessionId: string,
  ready: Identity,
  runtimeDir: string,
): void {
  state.identity = ready
  state.runtimeDir = runtimeDir
  state.lastError = undefined
  state.lastWarning = undefined
  state.hasGivenUp = false
  state.isStarting = false
  if (!isDefaultName(state, ready)) {
    state.chosenName = ready.name
  }
  // Under the default name, a name the person chose stays wanted: a later start takes it when it is free.
  state.startup?.resolve()
  updateStatus($, state)
  debug($, `listening as ${ready.name} [shortId: ${ready.shortId}] in ${runtimeDir}`)
  // Storing the name is not worth a working helper: a failure is only logged.
  persistName($, sessionId, state.chosenName).catch((error: unknown) =>
    debug($, `could not store the session's name: ${errorText(error)}`),
  )
}

/**
 * Reads what a start needs from the store: the session's inbox and the name
 * to listen under, if one was chosen. A store that fails means an empty inbox
 * and no stored name.
 *
 * Returns false when a newer start replaced this one while it waited. That
 * start owns the state now, so this one must not touch it.
 */
async function loadSession(
  $: EngineInterface,
  state: TattlerState,
  mine: number,
  sessionId: string,
): Promise<{ name: string | undefined } | false> {
  if (state.inboxSessionId !== sessionId) {
    let stored: unknown
    try {
      stored = await $.store.get(inboxKey(sessionId))
    } catch (error) {
      debug($, `could not read the stored inbox: ${errorText(error)}`)
    }
    if (mine !== state.generation) {
      return false
    }
    if (state.inboxSessionId !== sessionId) {
      state.inbox.restore(stored)
      state.notedBatches.length = 0
      state.ridingBatches.length = 0
      state.receivedBatches.clear()
      state.inboxSessionId = sessionId
      state.isCueSent = false
      updateStatus($, state)
    }
  }

  let storedName: unknown
  try {
    storedName = await $.store.get(nameKey(sessionId))
  } catch (error) {
    debug($, `could not read the stored name: ${errorText(error)}`)
  }
  if (mine !== state.generation) {
    return false
  }
  if (typeof storedName === 'string' && storedName.trim() !== '') {
    state.chosenName = storedName
    return { name: storedName }
  }
  // A name chosen in the session that `/clear` ended moves to the new one.
  return { name: state.chosenName }
}

async function runHelper($: EngineInterface, state: TattlerState, mine: number, sessionId: string): Promise<void> {
  let readyAt: number | undefined
  let failure: string | undefined
  let lastStderrLine: string | undefined
  try {
    const loaded = await loadSession($, state, mine, sessionId)
    if (loaded === false) {
      return
    }
    const { name } = loaded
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

    const child = $.process.spawn({
      argv: listenArgv(config, sessionId, state.settings.namePrefix, name),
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
        const text = piece.text.trim()
        if (text !== '') {
          lastStderrLine = text.split('\n').pop()
          debug($, `helper: ${text}`)
        }
        continue
      }
      for (const line of lines.push(piece.text)) {
        const event = parseHelperEvent(line)
        if (event?.event === 'ready') {
          onHelperReady($, state, sessionId, event.identity, event.runtimeDir)
          if (event.warning !== undefined) {
            state.lastWarning = event.warning
            debug($, event.warning)
            $.ui.toast(event.warning)
          }
          readyAt = await $.clock.now()
        } else if (event?.event === 'message') {
          onPeerMessage($, state, event.message)
        } else if (event?.event === 'fatal') {
          failure = event.message
        }
      }
    }
  } catch (error) {
    failure ??= errorText(error)
  }

  if (mine !== state.generation) {
    // Replaced on purpose by a newer start or a stop.
    return
  }
  // The helper ended by itself.
  state.stopHelperStream = undefined
  state.isStarting = false
  state.identity = undefined
  state.lastError = failure ?? lastStderrLine?.slice(0, 300) ?? 'the socket helper exited'
  debug($, `helper stopped: ${state.lastError}`)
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
  state.hasGivenUp = false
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

function notConnectedText(state: TattlerState): string {
  return `${NOT_READY_TEXT} Reason: ${offlineReason(state)}.`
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
  stopHelper(state)
  clearWakePending(state)
  state.helperSessionId = undefined
  if (reason === 'clear' || reason === 'resume') {
    // The old session keeps its stored inbox. The new one starts with its own.
    state.inbox.clear()
    state.notedBatches.length = 0
    state.ridingBatches.length = 0
    state.receivedBatches.clear()
    state.inboxSessionId = undefined
    state.isCueSent = false
    state.isStopped = false
    state.mainTurnId = undefined
    state.sessionEpoch++
  }
  updateStatus($, state)
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export type ToolAnswer = { result: string; deny?: undefined } | { deny: string; result?: undefined }

async function listPeers($: EngineInterface, link: Link): Promise<Identity[]> {
  const listed = await runHelperCommand($, link.config, ['list', `--self-socket=${link.identity.socketPath}`])
  if (listed.ok !== true) {
    throw new Error(typeof listed.error === 'string' ? listed.error : 'the helper could not list the peers')
  }
  return parsePeers(listed.peers)
}

export async function listPeersTool($: EngineInterface, state: TattlerState): Promise<ToolAnswer> {
  const link = await connected($, state)
  if (!link) {
    return { deny: notConnectedText(state) }
  }
  return { result: peerListText(link.identity, await listPeers($, link)) }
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
    return { deny: notConnectedText(state) }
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

/**
 * The batch is the tool's answer, so the model reads it in the same turn. The
 * batch stays in the inbox until the result is known to have landed (see
 * `confirmReceived`). A call that was interrupted gives it back.
 */
export function receiveTool(
  $: EngineInterface,
  state: TattlerState,
  toolUseId: string,
  agentId: string | undefined,
): ToolAnswer {
  if (agentId !== undefined) {
    return { deny: 'tattler_receive is only for the main conversation.' }
  }
  const batch = takeBatch(state)
  if (!batch) {
    return { result: NO_PENDING_TEXT }
  }
  state.receivedBatches.set(toolUseId, batch)
  afterInboxChange($, state)
  return { result: state.inbox.counts().pending > 0 ? `${batch.text}\n\n${MORE_PENDING_TEXT}` : batch.text }
}

/** The result of a tattler_receive call reached the conversation. */
export function confirmReceived($: EngineInterface, state: TattlerState, toolUseId: string): void {
  const batch = state.receivedBatches.get(toolUseId)
  if (batch) {
    state.receivedBatches.delete(toolUseId)
    deliverBatch($, state, batch)
  }
}

// ---------------------------------------------------------------------------
// /tattler
// ---------------------------------------------------------------------------

async function statusText($: EngineInterface, state: TattlerState): Promise<string> {
  const { identity, config } = state
  if (!identity || !config) {
    return `Offline: ${offlineReason(state)}`
  }
  const counts = state.inbox.counts()
  const lines = [
    ...(state.lastWarning === undefined ? [] : [state.lastWarning]),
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
    lines.push(peerListText(undefined, await listPeers($, { config, identity })))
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
  const previous = state.chosenName
  state.chosenName = name
  try {
    await $.store.set(nameKey(sessionId), name)
  } catch (error) {
    debug($, `could not store the session's name: ${errorText(error)}`)
  }
  state.restartAttempts = 0
  beginHelper($, state, sessionId)
  await waitForStartup($, state, TOOL_READY_WAIT_MS)
  if (!state.identity) {
    return `The name is set to ${name}, but the helper is not connected yet. Run /tattler to check.`
  }
  if (state.lastWarning === undefined) {
    return `Now connected as ${state.identity.name} [shortId: ${state.identity.shortId}]`
  }
  // The helper could not take the name. The session goes back to the name it wanted before.
  const warning = state.lastWarning
  state.chosenName = previous
  try {
    if (previous === undefined) {
      await $.store.delete(nameKey(sessionId))
    } else {
      await $.store.set(nameKey(sessionId), previous)
    }
  } catch (error) {
    debug($, `could not restore the stored name: ${errorText(error)}`)
  }
  if (previous !== undefined) {
    beginHelper($, state, sessionId)
    await waitForStartup($, state, TOOL_READY_WAIT_MS)
  }
  return state.identity
    ? `${warning} Still connected as ${state.identity.name} [shortId: ${state.identity.shortId}].`
    : `${warning} The helper is not connected yet. Run /tattler to check.`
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
