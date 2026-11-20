// Tattler for Claude Code: the hooks module. It wires the engine's events to
// the behavior in ./tattler.ts.

import type { Register } from 'claude-code'
import {
  confirmNotedBatches,
  createState,
  endSession,
  ensureHelper,
  flushWhenIdle,
  isHelperWanted,
  listPeersTool,
  receiveTool,
  sendPeerMessageTool,
  settlePromptBatch,
  startSession,
  takeBatchForPrompt,
  tattlerCommand,
} from './tattler'
import { summarizeBatch } from './text'

export const register: Register = (on, options) => {
  const state = createState(options)

  // -------------------------------------------------------------------------
  // Session lifecycle
  // -------------------------------------------------------------------------

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await startSession($, state)
    return started
  })

  // `/clear` and an in-process resume keep the process and change the session.
  // No session.start follows, so this is where the helper moves to the new one.
  on('classic.SessionStart', async ($, e, next) => {
    const answered = await next(e)
    if (e.source === 'clear' || e.source === 'resume' || e.source === 'fork') {
      void ensureHelper($, state, `session ${e.source}`)
    }
    return answered
  })

  on('session.end', ($, e, next) => {
    endSession($, state, e.reason)
    return next(e)
  })

  // -------------------------------------------------------------------------
  // Turns and prompts
  // -------------------------------------------------------------------------

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) {
      state.mainTurnId = e.turnId
      confirmNotedBatches($, state)
      if (isHelperWanted(state)) {
        void ensureHelper($, state, 'turn start')
      }
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId !== undefined) {
      return next(e)
    }
    state.mainTurnId = undefined
    const answered = await next(e)
    // After an interrupt the person is in control: wait for their next prompt.
    if (e.reason !== 'aborted') {
      flushWhenIdle($, state)
    }
    return answered
  })

  // A prompt that starts a turn carries the messages still pending, as context
  // the model reads and the person does not see.
  on('prompt.submit', async ($, e, next) => {
    if (e.command !== undefined || e.turnId !== undefined) {
      return next(e)
    }
    if (e.origin.kind === 'plugin' && e.origin.name === $.plugin.name) {
      return next(e)
    }
    const batch = takeBatchForPrompt(state)
    if (!batch) {
      return next(e)
    }
    try {
      const entered = await next({ ...e, context: [...(e.context ?? []), batch.text] })
      settlePromptBatch($, state, batch, entered.drop)
      return entered
    } catch (error) {
      settlePromptBatch($, state, batch, String(error))
      throw error
    }
  })

  // -------------------------------------------------------------------------
  // Tools
  // -------------------------------------------------------------------------

  on('tool.run', { tool: 'mcp__tattler__list_peers' }, ($) => listPeersTool($, state)).catch(($, _e, next) => ({
    deny: `list_peers failed: ${next.error.message ?? next.error.kind}`,
  }))

  on('tool.run', { tool: 'mcp__tattler__send_peer_message' }, ($, e) => sendPeerMessageTool($, state, e)).catch(
    ($, _e, next) => ({ deny: `send_peer_message failed: ${next.error.message ?? next.error.kind}` }),
  )

  on('tool.run', { tool: 'mcp__tattler__tattler_receive' }, ($, e, next) =>
    receiveTool($, state, e.agentId, next.signal.aborted),
  ).catch(($, _e, next) => ({ deny: `tattler_receive failed: ${next.error.message ?? next.error.kind}` }))

  // The inbox belongs to the main conversation.
  on('tool.offer', { tool: 'mcp__tattler__tattler_receive' }, ($, e, next) =>
    e.agentId === undefined ? next(e) : { isOffered: false },
  )

  if (state.settings.autoApprove) {
    // Sandpiper asks nobody before these tools run. An explicit deny, and an
    // organization's ceiling, still hold.
    on(
      'tool.check',
      { tool: ['mcp__tattler__list_peers', 'mcp__tattler__send_peer_message', 'mcp__tattler__tattler_receive'] },
      async ($, e, next) => {
        const beneath = await next(e)
        if (beneath.decision !== 'ask' || e.ceiling !== undefined) {
          return beneath
        }
        return { decision: 'allow', reason: 'tattler: messaging between local agent sessions' }
      },
    )
  }

  // -------------------------------------------------------------------------
  // Display
  // -------------------------------------------------------------------------

  // Sandpiper keeps peer messages out of the person's view; the envelope says
  // so (`visibility="hidden"`). This row says that a batch arrived and from
  // whom, and leaves its content to the expanded transcript.
  on('ui.render', { component: 'ToolResult', props: { tool: 'mcp__tattler__tattler_receive' } }, ($, e, next) => {
    const summary = e.props.isErrored ? undefined : summarizeBatch(e.props.output)
    if (e.props.isExpanded === true || summary === undefined) {
      return next(e)
    }
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box>
        <Text dimColor>⎿ ✉ {summary} · hidden (ctrl+o shows it)</Text>
      </Box>
    )
  })

  // -------------------------------------------------------------------------
  // /tattler
  // -------------------------------------------------------------------------

  on('command.run', { command: 'tattler' }, async ($, e) => ({
    text: await tattlerCommand($, state, e.args),
    isTextDisplayOnly: true,
  }))
}
