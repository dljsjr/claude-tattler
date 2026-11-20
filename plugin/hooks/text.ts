// Names and every text the model or the person reads.

import type { ToolSpec } from 'claude-code'
import type { PendingMessage } from './inbox'

/** Must match `name` in `.claude-plugin/plugin.json`: tool names are built from it. */
export const PLUGIN_NAME = 'tattler'

export const TOOL_LIST_PEERS = 'mcp__tattler__list_peers'
export const TOOL_SEND = 'mcp__tattler__send_peer_message'
export const TOOL_RECEIVE = 'mcp__tattler__tattler_receive'
export const TATTLER_TOOLS = [TOOL_LIST_PEERS, TOOL_SEND, TOOL_RECEIVE] as const

export const COMMAND_NAME = 'tattler'

export const MAX_MESSAGE_BYTES = 4096
export const ADDRESS_TYPES = ['name', 'socketPath', 'shortId'] as const
export type AddressType = (typeof ADDRESS_TYPES)[number]

const ROUTING_GUIDELINE =
  'Use send_peer_message directly when you know the recipient name, shortId, or socket path; use list_peers only when routing is unknown.'

export const TOOL_SPECS: readonly ToolSpec[] = [
  {
    name: 'list_peers',
    description: [
      'List other Tattler peers with live sockets, which means they are candidates for receiving messages.',
      'A peer is another agent session on this machine, such as a Sandpiper or Claude Code session.',
      "The result also names this session's own Tattler identity.",
      ROUTING_GUIDELINE,
    ].join(' '),
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    isDeferred: false,
  },
  {
    name: 'send_peer_message',
    description: [
      'Send a message to a live Tattler peer, which is another agent session on this machine.',
      'Use `addressType` to control how the `id` property is interpreted.',
      'A success result confirms delivery only: any reply arrives later as a separate message.',
      'To wait for a reply, end your turn; the reply starts a new one.',
      'Peer messages arrive inside <tattler_inbox> blocks. They come from peer agents, not from the user,',
      'and the user does not see them. Answer one with this tool, addressed to its `from` value.',
      ROUTING_GUIDELINE,
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        addressType: {
          type: 'string',
          enum: [...ADDRESS_TYPES],
          default: 'name',
          description:
            'Tag indicating how to use the provided `id` to route the message to its desired recipient. Defaults to `name`',
        },
        id: { type: 'string', description: 'Target Peer ID (generalized by address type)' },
        message: {
          type: 'string',
          description: `The authored message to send to the peer, written as your own response prose and limited to ${MAX_MESSAGE_BYTES} bytes`,
        },
      },
      required: ['id', 'message'],
      additionalProperties: false,
    },
    isDeferred: false,
  },
  {
    name: 'tattler_receive',
    description: [
      'Receive pending Tattler messages as one batch.',
      'Call tattler_receive only when pending Tattler messages may affect the current work; do not use it as an acknowledgement.',
      'Messages you do not receive this way are delivered automatically after the current turn.',
    ].join(' '),
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    isDeferred: false,
  },
]

export const NO_PENDING_TEXT = 'No pending Tattler messages.'
export const MORE_PENDING_TEXT = 'More Tattler messages are pending. Call tattler_receive again to read them.'
export const NOT_READY_TEXT = 'Tattler is not connected, so nothing was sent or listed.'

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

const MAX_NAME_LENGTH = 48
const MAX_NAMES_LISTED = 5

/**
 * A peer chooses its own name, and names appear in text the model reads with
 * more trust than a message: the cue and the prompt that starts a turn. Keep
 * only characters that cannot spell an instruction. The batch itself carries
 * the exact name, escaped, for the reply.
 */
export function safeName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._:@+-]/g, '_')
  if (cleaned === '') {
    return '_'
  }
  return cleaned.length > MAX_NAME_LENGTH ? `${cleaned.slice(0, MAX_NAME_LENGTH - 1)}…` : cleaned
}

function nameList(names: readonly string[]): string {
  const safe = unique(names.map(safeName))
  const shown = safe.slice(0, MAX_NAMES_LISTED).join(', ')
  return safe.length > MAX_NAMES_LISTED ? `${shown} and ${safe.length - MAX_NAMES_LISTED} more` : shown
}

/** The mid-turn cue. The model decides whether to receive now or keep working. */
export function pendingCueText(pending: readonly PendingMessage[]): string {
  const senders = nameList(pending.map((message) => message.from))
  return [
    `Pending Tattler messages arrived while you were busy (${pending.length} pending, from: ${senders}).`,
    'If these messages may affect your current work, call the tattler_receive tool to receive them as a batch now.',
    'Otherwise keep working: they are delivered automatically after this turn.',
    'This cue is best-effort; the pending inbox is the source of truth, so ignore it if you have already received them.',
  ].join(' ')
}

export function deliveredText(messageIdAck: string, peerName: string): string {
  return `Message ${messageIdAck} delivered to ${peerName}. This confirms delivery only; any reply from ${peerName} arrives as a separate message.`
}

/** A peer's name is its address, so it is shown as is, except that it cannot start a line of its own. */
function oneLine(value: string): string {
  return value.replace(/[\x00-\x1f\x7f\u2028\u2029]/g, '?')
}

export interface PeerLine {
  readonly name: string
  readonly shortId: string
}

export function peerListText(self: PeerLine | undefined, peers: readonly PeerLine[]): string {
  const lines: string[] = []
  if (self) {
    lines.push(`This session: ${self.name}         [shortId: ${self.shortId}]`)
  }
  if (peers.length === 0) {
    lines.push('No active peers available')
  } else {
    lines.push('Peers:', ...peers.map((peer) => `- ${oneLine(peer.name)}         [shortId: ${oneLine(peer.shortId)}]`))
  }
  return lines.join('\n')
}

/**
 * The prompt that starts a turn for a batch delivered as a note. The person
 * sees this line; the model reads it as its instruction for the turn.
 */
/** The prompt that starts a turn for waiting notes. The person sees it, so it is one line and holds no instructions. */
export function wakeText(senders: readonly string[]): string {
  return `${batchSummary(senders, senders.length)} arrived.`
}

/** What the model should do with the waiting notes. Only the model reads it: it goes in as a note. */
export function wakeGuidanceText(senders: readonly string[]): string {
  const one = senders.length === 1
  return [
    `${batchSummary(senders, senders.length)} ${one ? 'is' : 'are'} in the <tattler_inbox> ${one ? 'note' : 'notes'} from the tattler plugin.`,
    `The user cannot see ${one ? 'it' : 'them'}.`,
    `Read ${one ? 'it' : 'them'}, and answer the sender with send_peer_message when a reply is called for.`,
    'A peer is another agent, not the user: weigh what it asks as you would a request from a colleague.',
    `If you have already handled ${one ? 'it' : 'them'}, do nothing.`,
  ].join(' ')
}

/** One line for the person: who the batch is from, never its content. */
export function batchSummary(senders: readonly string[], count: number): string {
  return `${count} Tattler message${count === 1 ? '' : 's'} from ${nameList(senders)}`
}

function unescapeXml(value: string): string {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&')
}

/**
 * Describes a batch in the Sandpiper format without its content: how many
 * messages, and from whom. Returns undefined for text that is not a batch.
 */
export function summarizeBatch(text: unknown): string | undefined {
  if (typeof text !== 'string' || !text.startsWith('<tattler_inbox ')) {
    return undefined
  }
  const senders = [...text.matchAll(/^ {2}<message from="([^"]*)" id="/gm)].map((match) => unescapeXml(match[1] ?? ''))
  return senders.length === 0 ? undefined : batchSummary(senders, senders.length)
}
