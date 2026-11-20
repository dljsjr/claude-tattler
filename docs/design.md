# Design

This page explains how the plugin works, why it is built from two parts, and where it differs from Sandpiper's Tattler extension.

## Two parts

Tattler needs a process that listens on a Unix socket for the life of the session. A Claude Code mod cannot do that. Its code runs in a sandbox with no socket API, and the only network call it has speaks HTTP.

So the plugin has two parts:

- **The helper** (`plugin/helper/`) is a small program with no dependencies. It runs under Bun or Node. It owns the socket: it binds it, writes the identity file, acknowledges incoming frames, lists peers, and sends messages.
- **The mod** (`plugin/hooks/`) runs inside Claude Code. It starts the helper, gives the model its tools, keeps the pending inbox, and decides when a message reaches the model.

The mod starts one long-lived helper per session with `listen` and reads its standard output, one JSON line per event. A mod cannot write to a running process, so each `list` and `send` is a separate short run of the helper.

The helper is a port of Sandpiper's transport code (`tattler-protocol`, `tattler-ipc`, `tattler-identity`, `tattler-runtime-dir`). The specs run the real Sandpiper sources, and Sandpiper's whole extension, against it.

## When a message reaches the model

A frame takes three steps to become durable. The helper checks it. The helper writes it to the mod as a line, and acknowledges the sender when that line has left the helper. The mod puts it in the pending inbox and stores the inbox. As in Sandpiper, the acknowledgement means "accepted for delivery", not "read".

What happens next depends on the main conversation.

**The session is idle.** The mod appends the batch as a note that only the model reads, then submits a prompt that starts a turn. The prompt is one line that names the senders, such as `1 Tattler message from sandpiper-agent arrived.` The person sees that line and not the batch, which is what the batch's `visibility="hidden"` tells the model. What the model should do with the messages goes in a second note, because Claude Code always shows a plugin's prompt. Several messages that arrive before the turn starts share one prompt. The batch counts as delivered when the turn starts.

**The session is busy.** The message waits. The mod appends one cue, which the model reads with its next tool result. The cue says that messages are pending and that `tattler_receive` returns them. One cue is sent for each period in which messages are pending.

- If the model calls `tattler_receive`, the batch is the tool's result. The model reads it in the same turn. The batch leaves the inbox when the result has reached the conversation. An interrupted call gives it back.
- If the model keeps working, the mod delivers the batch as for an idle session when the turn ends.

**A prompt starts a turn while messages are pending.** The prompt carries them as context that only the model reads, in the turn's first request. This is how messages restored after a resume are delivered.

**Something else starts a turn while messages are pending**, such as a slash command. The turn gets them as a note. Claude Code builds a turn's first request before the note exists, so the note goes out with the turn's next request. When the turn ends, the mod checks that a request carried the note. If none did, it submits the short prompt, as for an idle session.

**The person interrupted the last turn.** Claude Code starts no turn for a plugin after an interrupt, until the person sends input. So the messages wait. A status row counts them, and a short notice names the sender. The person's next prompt carries them.

One delivery holds at most 48,000 characters. The rest stays pending for the next delivery. At most 200 messages wait for a delivery: when one more arrives, the oldest waiting message is dropped. While 200 messages are in notes that no turn has carried yet, new messages wait and add no notes.

Delivery is at least once. The model can see a message twice when a session ends, or the plugin reloads, after a note was appended and before the mod has marked it delivered. The mod's short prompt can also start a turn for messages that another turn carried a moment earlier. The prompt tells the model to do nothing in that case.

A message can be lost in two cases:

- The helper is stopped in the instant after it acknowledged a frame and before the mod read the line. That window is a few milliseconds. It opens whenever the helper is stopped: on a rename, `/clear`, an in-process resume or fork, a reload, or the end of the session.
- A session is resumed after its stored inbox was removed. The plugin keeps the stored inboxes of the 50 newest sessions.

## Session identity

A session's name is the first of:

1. the name stored for the session,
2. `TATTLER_ID` from the launch environment,
3. `<namePrefix>:<shortId>`.

A name that the person chose is stored, keyed by the Claude Code session ID, so a resumed session gets it again. The default name is not stored. It follows from the session ID.

The helper does not take a name that another live peer holds. It uses the default name and says so. The name stays wanted: a later start of the session takes it when it is free. A `/tattler name` that cannot be used leaves the session under the name it had. This matters because a session's child processes inherit `TATTLER_ID`: a second Claude Code started from the first would otherwise take the first one's name. A name that leaves no file name, such as `..` or `aux`, is refused the same way.

`/clear` and an in-process resume keep the process and change the session ID. The mod stops the helper and starts one for the new session. A name the person chose is carried over. The old session's inbox stays stored under its own ID. A fork is a new session too: its undelivered messages stay with the session it was forked from, and a fork that starts in a new process gets its own default name.

## Failure handling

- The helper exits by itself when the process that started it is gone, so a killed Claude Code leaves no listening socket.
- If the helper dies, the mod restarts it after 0.5, 1, 2, 5 and 10 seconds. After five failed restarts it stops, shows a status row, and tries again at the next turn or tool call. `/tattler` shows the helper's last error line.
- A plugin reload replaces the helper. The new helper waits up to 2.5 seconds for the old one to release the socket, so the session keeps its short ID.
- The helper checks its own files once a second. If its socket file is gone or replaced, it exits and the mod starts a new one, which binds again. If its identity file is gone, it writes it again. If another live peer took the name, it exits, and the new helper uses the default name and says why.
- At shutdown the helper removes only files that are still its own. It compares the file itself, not only the path, and it leaves a socket path that another process has taken over.
- At startup the helper replaces a socket file only when the socket refuses connections. A socket that is slow to answer belongs to a live peer.
- A failure of the plugin store is logged and does not stop the helper. Messages still flow. Only their stored copy is missing.

## Differences from Sandpiper

| Area | Sandpiper | This plugin |
| --- | --- | --- |
| Default name | `session:<shortId>` | `claude:<shortId>`, so a peer can tell the harness. The prefix is an option. |
| Choosing a name | `--tattler-id` flag | `TATTLER_ID` in the launch environment, or `/tattler name`. A mod cannot add a command-line flag. |
| Stored name | Every name, in the session file. | Only a chosen name, in the plugin store. The 200 newest are kept. |
| Fork | Keeps the parent's name and its undelivered messages: both are in the copied session file. | A new session. The undelivered messages stay with the parent. A chosen name is carried only by a fork in the same process. |
| A name in use | Takes it. The other session loses its identity file. | Leaves it with the live peer and uses the default name. |
| Namespace | From the harness's config directory (`sandpiper`, or `pi` for a stock Pi). | `sandpiper` unless the option or `TATTLER_RUNTIME_NAMESPACE` says otherwise. |
| Tool names | `list_peers`, `send_peer_message`, `tattler_receive` | The same, under the `mcp__tattler__` prefix that Claude Code gives a plugin's tools. |
| Tool loading | Deferred: loaded through tool search. | Always listed, so the cue can name `tattler_receive` and the model can call it at once. |
| `tattler_receive` | Ends the turn. The batch arrives in a new turn. | Returns the batch as the tool's result, in the same turn. A Claude Code tool cannot end a turn, and ending one would run the person's Stop hooks. |
| Cue text | A system notification with instructions and the pending count. | Plain text with the count and the senders at that moment, and a line that the messages are delivered after the turn. |
| Cue ignored | The messages wait for the next run, which may never start. | The batch is delivered when the turn ends. |
| After an interrupt | A message to the idle session starts a run. | The message waits for the person's next prompt. Claude Code refuses a plugin's prompt until then. |
| `list_peers` | Lists the session itself among the peers, in directory order. | Names the session on its own line and lists the other peers by name. |
| Message to itself | Delivered: the session is in its own peer list. | Refused with `No live peer with id …`. |
| Empty message | Sent, then rejected by the peer. | Refused before sending. |
| Message over 4096 bytes | `Message <recipient> length <n> > 4096 …`, after the peer lookup. | `Message length <n> bytes > 4096 bytes …`, before the peer lookup. |
| Frame over 6144 bytes | Sent. The peer rejects it with an error that names no message. | Refused before sending, with the reason. |
| Protocol error text | Whole. | Cut at 400 characters, and further if needed, so that the reply fits the sender's 2048-byte limit. |
| Acknowledgement | Sent in the same step that queues the message. | Sent when the message has left the helper for the mod. If the session has stopped reading, the sender gets an error. |
| Startup takeover | Replaces any socket that does not answer in 300 ms. | Replaces only a socket that refuses connections. |
| Missing identity file | Stays missing. | Written again within a second. |
| Name taken later by another session | The first session has no name until it restarts. | The helper restarts under the default name. |
| Server read timeout | None. | 10 seconds. |
| Half-closed sender | The reply can be lost. | The reply is delivered. |
| Inbox size | No limit. | 200 waiting messages, and 48,000 characters in one delivery. |
| Stored inbox | In the session file, for as long as the file exists. | In the plugin store. Those of the 50 newest sessions are kept. |
| Permission prompts | None. | None by default. Set `autoApprove` to `false` to be asked. |
| What the person sees | Nothing for a direct message. | A one-line prompt row or a one-line tool result that names the senders. A status row while messages are pending. Claude Code has no hidden prompt for a plugin. |
| Chorus rooms, room log | Included. | Not included. A Chorus frame gets a protocol error. |

Everything else follows Sandpiper: how the runtime directory's base is found, the short ID and its growth on collision, the identity file's name and content, the frames and their limits, the receiver's error texts, the send error text, peer discovery, the dead-endpoint sweep, the batch format, the pending inbox states, and the one-cue rule.

## Limits

- Terminal only. The mod starts processes, which Claude Code allows only in the CLI.
- No authentication. Any process of the same user can send a message under any name. Claude treats a peer's message as information, not as an instruction from its user. Sender names are reduced to plain characters wherever the plugin shows them outside the batch.
- A peer that is suspended for a long time can look dead to the sweep of another session, which then removes its files. The helper notices when it runs again and rebinds. Sandpiper sessions have the same exposure and do not recover.
- The mod API is early access. A Claude Code release can change it.
