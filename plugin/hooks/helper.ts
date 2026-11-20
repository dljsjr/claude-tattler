// The mod's side of the helper process: how to start it, how to read what it
// writes, and how to run its one-shot commands.

import type { EngineInterface } from 'claude-code'
import type { PendingMessage } from './inbox'

export interface Identity {
  readonly name: string
  readonly shortId: string
  readonly socketPath: string
}

export interface HelperConfig {
  /** `bun` or `node`. */
  readonly runtime: string
  /** Absolute path of `helper/main.ts`. */
  readonly script: string
  /** Options every helper command takes. */
  readonly commonArgs: readonly string[]
  /** Variables that name the session, so the helper can tell when it ends. */
  readonly env: Record<string, string>
}

export type HelperEvent =
  | { readonly event: 'ready'; readonly identity: Identity; readonly runtimeDir: string; readonly warning?: string }
  | { readonly event: 'message'; readonly message: PendingMessage }
  | { readonly event: 'fatal'; readonly message: string }

/** Turns stream pieces into whole lines. A piece may hold part of a line or several lines. */
export class LineSplitter {
  private carry = ''

  push(text: string): string[] {
    this.carry += text
    const lines: string[] = []
    for (let newline = this.carry.indexOf('\n'); newline >= 0; newline = this.carry.indexOf('\n')) {
      const line = this.carry.slice(0, newline).trim()
      this.carry = this.carry.slice(newline + 1)
      if (line !== '') {
        lines.push(line)
      }
    }
    return lines
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseIdentity(value: unknown): Identity | undefined {
  if (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.shortId === 'string' &&
    typeof value.socketPath === 'string'
  ) {
    return { name: value.name, shortId: value.shortId, socketPath: value.socketPath }
  }
  return undefined
}

function parseMessage(value: unknown): PendingMessage | undefined {
  if (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.from === 'string' &&
    typeof value.message === 'string'
  ) {
    return { id: value.id, from: value.from, message: value.message }
  }
  return undefined
}

/** Reads one line of the `listen` command's output. Unknown lines are ignored. */
export function parseHelperEvent(line: string): HelperEvent | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) {
    return undefined
  }
  switch (parsed.event) {
    case 'ready': {
      const identity = parseIdentity(parsed.identity)
      if (!identity || typeof parsed.runtimeDir !== 'string') {
        return undefined
      }
      return typeof parsed.warning === 'string'
        ? { event: 'ready', identity, runtimeDir: parsed.runtimeDir, warning: parsed.warning }
        : { event: 'ready', identity, runtimeDir: parsed.runtimeDir }
    }
    case 'message': {
      const message = parseMessage(parsed.message)
      return message ? { event: 'message', message } : undefined
    }
    case 'fatal':
      return { event: 'fatal', message: typeof parsed.message === 'string' ? parsed.message : 'unknown error' }
    default:
      return undefined
  }
}

export interface HelperSettings {
  readonly runtime: string
  readonly namespace: string
}

/** Picks the program that runs the helper. Returns undefined when none is on PATH. */
export async function resolveHelperConfig(
  $: EngineInterface,
  settings: HelperSettings,
): Promise<HelperConfig | undefined> {
  let runtime: string | undefined
  if (settings.runtime === 'bun' || settings.runtime === 'node') {
    runtime = settings.runtime
  } else {
    const { runtimes } = await $.session.machine()
    runtime = runtimes.includes('bun') ? 'bun' : runtimes.includes('node') ? 'node' : undefined
  }
  if (runtime === undefined) {
    return undefined
  }

  let env: Record<string, string> = {}
  try {
    env = await $.process.hookEnv()
  } catch {
    // The helper still watches its parent process without these.
  }

  return {
    runtime,
    script: `${$.plugin.root}/helper/main.ts`,
    commonArgs: settings.namespace === '' ? [] : [`--namespace=${settings.namespace}`],
    env,
  }
}

export function listenArgv(
  config: HelperConfig,
  sessionId: string,
  namePrefix: string,
  storedName: string | undefined,
): string[] {
  // `--key=value` keeps a value that starts with a dash from reading as an option.
  const argv = [config.runtime, config.script, 'listen', `--session-id=${sessionId}`, ...config.commonArgs]
  if (namePrefix !== '') {
    argv.push(`--name-prefix=${namePrefix}`)
  }
  if (storedName !== undefined) {
    argv.push(`--name=${storedName}`)
  }
  return argv
}

const COMMAND_TIMEOUT_MS = 20_000

/** Runs a one-shot helper command and returns the JSON object it printed. */
export async function runHelperCommand(
  $: EngineInterface,
  config: HelperConfig,
  args: readonly string[],
  stdin?: string,
): Promise<Record<string, unknown>> {
  const ran = await $.process.run([config.runtime, config.script, ...args, ...config.commonArgs], {
    env: config.env,
    timeoutMs: COMMAND_TIMEOUT_MS,
    ...(stdin === undefined ? {} : { stdin }),
  })
  const lastLine = ran.stdout.trim().split('\n').pop() ?? ''
  try {
    const parsed: unknown = JSON.parse(lastLine)
    if (isRecord(parsed)) {
      return parsed
    }
  } catch {
    // Reported below.
  }
  const detail = (ran.stderr.trim() || ran.stdout.trim() || 'no output').slice(0, 400)
  throw new Error(`the Tattler helper exited with code ${ran.exitCode}: ${detail}`)
}

export function parsePeers(value: unknown): Identity[] {
  if (!Array.isArray(value)) {
    return []
  }
  return value.map(parseIdentity).filter((peer): peer is Identity => peer !== undefined)
}
