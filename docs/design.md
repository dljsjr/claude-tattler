# Design

This page explains how the plugin works, why it is built from two parts, and where it differs from Sandpiper's Tattler extension.

## Two parts

Tattler needs a process that listens on a Unix socket for the life of the session. A Claude Code mod cannot do that. Its code runs in a sandbox with no socket API, and the only network call it has speaks HTTP.

So the plugin has two parts:

- **The helper** (`plugin/helper/`) is a small program with no dependencies. It runs under Bun or Node. It owns the socket: it binds it, writes the identity file, acknowledges incoming frames, lists peers, and sends messages.
- **The mod** (`plugin/hooks/`) runs inside Claude Code. It starts the helper, gives the model its tools, keeps the pending inbox, and decides when a message reaches the model.

The mod starts one long-lived helper per session with `listen` and reads its standard output, one JSON line per event. A mod cannot write to a running process, so each `list` and `send` is a separate short run of the helper.

The helper is a port of Sandpiper's transport code (`tattler-protocol`, `tattler-ipc`, `tattler-identity`, `tattler-runtime-dir`). The specs run the real Sandpiper sources against it in both directions.

## When a message reaches the model

The helper acknowledges a frame as soon as it is valid. The acknowledgement means "accepted for delivery", not "read". That is Sandpiper's rule too.

The mod then puts the message in the pending inbox and stores the inbox. What happens next depends on the main conversation.

**The session is idle.** The mod appends the batch as a note that only the model reads, then submits a short prompt that starts a turn. The prompt names the senders. The person sees the prompt and not the batch, which is what the batch's `visibility="hidden"` tells the model. The batch counts as delivered when the turn starts.

**The session is busy.** The message waits. The mod appends one cue, which the model reads with its next tool result. The cue says that messages are pending and that `tattler_receive` returns them. One cue is sent for each period in which the inbox is not empty.

- If the model calls `tattler_receive`, the batch is the tool's result. The model reads it in the same turn.
- If the model keeps working, the mod delivers the batch as for an idle session when the turn ends.
- If the person interrupts the turn, the mod does not start a new one. The messages wait for the person's next prompt.

**A prompt starts a turn while messages are pending.** The mod attaches the batch to the prompt as context that the model reads and the person does not see. This is how messages restored after a resume are delivered.

A message that was handed over but not confirmed returns to the inbox. Delivery is at least once: after a crash at the wrong moment the model can see a message twice. It does not lose one.

## Session identity

A session's name is the first of:

1. the name stored for the session,
2. `TATTLER_ID` from the launch environment,
3. `<namePrefix>:<shortId>`.

The mod stores the name on first start, keyed by the Claude Code session ID. A resumed session gets the same name. The pending inbox is stored the same way.

`/clear` and an in-process resume keep the process and change the session ID. The mod stops the helper and starts one for the new session. A name the person chose is carried over. The old session's inbox stays stored under its own ID.

## Failure handling

- The helper exits by itself when the process that started it is gone, so a killed Claude Code leaves no listening socket.
- If the helper dies, the mod restarts it after 0.5, 1, 2, 5 and 10 seconds. After five failed restarts it stops, shows a status row, and tries again at the next turn or tool call.
- A plugin reload replaces the helper. The new helper waits up to 2.5 seconds for the old one to release the socket, so the session keeps its short ID.
- At shutdown the helper removes only files it still owns. It compares the file's identity, not only its path.
- At startup the helper replaces a socket file only when the socket refuses connections. A socket that is slow to answer belongs to a live peer.

## Differences from Sandpiper

| Area | Sandpiper | This plugin |
| --- | --- | --- |
| Default name | `session:<shortId>` | `claude:<shortId>`, so a peer can tell the harness. The prefix is an option. |
| Choosing a name | `--tattler-id` flag | `TATTLER_ID` in the launch environment, or `/tattler name`. A mod cannot add a command-line flag. |
| Tool names | `list_peers`, `send_peer_message`, `tattler_receive` | The same, under the `mcp__tattler__` prefix that Claude Code gives a plugin's tools. |
| `tattler_receive` | Ends the turn. The batch arrives in a new turn. | Returns the batch as the tool's result, in the same turn. A Claude Code tool cannot end a turn, and ending one would run the person's Stop hooks. |
| Cue ignored | The messages wait for the next run, which may never start. | The batch is delivered when the turn ends. |
| `list_peers` | Lists the session itself among the peers. | Names the session on its own line and lists only other peers. |
| Empty message | Sent, then rejected by the peer. | Refused before sending. |
| Startup takeover | Replaces any socket that does not answer in 300 ms. | Replaces only a socket that refuses connections. |
| Server read timeout | None. | 10 seconds. |
| Half-closed sender | The reply can be lost. | The reply is delivered. |
| Permission prompts | None. | None by default. `autoApprove` turns them on. |
| What the person sees | Nothing for a direct message. | A short prompt row or a one-line tool result that names the senders. A status row while messages are pending. |
| Chorus rooms, room log | Included. | Not included. A Chorus frame gets a protocol error. |

Everything else follows Sandpiper: the runtime directory, the short ID and its growth on collision, the identity file, the frames and their limits, the error texts, peer discovery, the dead-endpoint sweep, the batch format, the pending inbox states, and the one-cue rule.

## Limits

- Terminal only. The mod starts processes, which Claude Code allows only in the CLI.
- No authentication. Any process of the same user can send a message under any name. Claude treats a peer's message as information, not as an instruction from its user.
- The mod API is early access. A Claude Code release can change it.
- After a hot reload of the plugin during development, a batch that was handed over but not yet confirmed can be delivered twice.
