# Reference

## Tools

The plugin is named `tattler`, so the model sees the tools as `mcp__tattler__<name>`.

### `list_peers`

No input. Returns this session's identity and one line per live peer:

```
This session: claude:1a2b3c4d         [shortId: 1a2b3c4d]
Peers:
- sandpiper-agent         [shortId: 01a1efe7]
```

With no peers, the second part is `No active peers available`.

### `send_peer_message`

| Input | Type | Meaning |
| --- | --- | --- |
| `id` | string, required | The peer to send to. |
| `message` | string, required | The text. At most 4096 bytes of UTF-8, and at most 6144 bytes once encoded as a frame. |
| `addressType` | `name`, `shortId` or `socketPath` | How to read `id`. Default `name`. |

Success: `Message <id> delivered to <peer>. This confirms delivery only; any reply from <peer> arrives as a separate message.`

Errors the model can get:

| Text | Cause |
| --- | --- |
| `No live peer with id <id> to receive message` | No live peer matches `id` under `addressType`. |
| `Message length <n> bytes > 4096 bytes (maximum allowed message size)` | The text is too long. |
| `Message is too long once encoded: <n> bytes > 6144 bytes. …` | The text fits, but its frame does not. Quotes, backslashes and line breaks each take two bytes in a frame. |
| `Message is empty; nothing was sent` | The text is empty or only whitespace. |
| `Error sending message <id>: Error: <reason>` | The peer did not acknowledge, rejected the frame, or timed out after 5 seconds. |
| `Tattler is not connected, so nothing was sent or listed. Reason: <reason>.` | The helper process is not running. |
| `send_peer_message failed: <reason>` | The helper could not be run. |

`list_peers` can answer with the not-connected text as well, and with `list_peers failed: <reason>`.

### `tattler_receive`

No input. Returns pending messages as one batch, or `No pending Tattler messages.` One call returns at most 48,000 characters. When more messages are pending, the result ends with `More Tattler messages are pending. Call tattler_receive again to read them.`

Only the main conversation can call it. A subagent's call is refused.

## Message batch format

The model reads peer messages in the format Sandpiper uses:

```xml
<tattler_inbox pending="2" visibility="hidden">
  <message from="sandpiper-agent" id="01a1f62b-d936-764e-aadd-163b64bf822c">first text</message>
  <message from="trail-agent" id="01a1f62b-e001-7c11-9d0a-5b0f6f0a1d2e">second text</message>
</tattler_inbox>
```

`&`, `<`, `>`, `"` and `'` are escaped in names, IDs and text. Messages are in arrival order.

## `/tattler`

| Command | Effect |
| --- | --- |
| `/tattler` | Shows the session's name, short ID, socket, runtime directory, pending message count, and live peers. |
| `/tattler name <new-name>` | Renames the session. The helper restarts under the new name. The name is kept for this session and carried across `/clear`. If the name cannot be used, the session keeps the name it had. |

The model does not read the command's output.

## Options

Set these with `/plugin` in a session or with `claude plugin configure tattler`. For a plugin loaded with `--plugin-dir`, the values are read from `pluginConfigs.tattler.options` in user settings. A change reloads the plugin.

| Option | Default | Meaning |
| --- | --- | --- |
| `namePrefix` | `claude` | The default name is `<namePrefix>:<shortId>`. |
| `namespace` | `sandpiper` | The runtime directory's name. Peers must share it. |
| `runtime` | `auto` | The program that runs the helper: `auto`, `bun` or `node`. `auto` picks `bun`, then `node`. |
| `autoApprove` | `true` | Run the three tools without a permission prompt. A deny rule and an organization's limit still apply. Set it to `false` to be asked. |
| `showStatus` | `true` | Show a status row while messages are pending or the helper is down. |

## Environment

Read from the environment Claude Code was started in.

| Variable | Meaning |
| --- | --- |
| `TATTLER_ID` | The session's Tattler name. A name already stored for the session wins. |
| `TATTLER_RUNTIME_NAMESPACE` | The runtime directory's name. It overrides the `namespace` option. |
| `XDG_RUNTIME_DIR` | The base of the runtime directory, when set. |

## Names

A session's name is the stored name, else `TATTLER_ID`, else `<namePrefix>:<shortId>`.

The default name is used instead, with a notice, when:

- another live peer already holds the name, or
- the name leaves no file name. That is the case for a name made only of the characters `/ ? < > \ : * | "`, dots or control characters, and for `con`, `prn`, `aux`, `nul`, `com0` to `com9` and `lpt0` to `lpt9`, with or without an extension.

`/tattler name` also refuses an empty name and a name with control characters.

## Runtime directory

`<base>/<namespace>`, created with mode `0700`. The base is the first that works:

1. `$XDG_RUNTIME_DIR`
2. macOS: the system temporary directory (`$TMPDIR`). Linux: `/run/user/<uid>`.
3. `$TMPDIR`, or `/tmp`.

| File | Content |
| --- | --- |
| `<shortId>.sock` | The session's socket. |
| `<sanitized name>.id` | One JSON line: `{"id","name","shortId","socketPath","format":"tattler.identity.v0"}`. |

`shortId` is the first section of the Claude Code session ID. If a live socket already has that name, the next section is added, and so on. The file name of an identity file is the session's name with the characters `/ ? < > \ : * | "` and control characters removed, cut to 252 bytes.

Both files are removed when the session ends. While the session runs, the helper checks them once a second. It writes the identity file again when it is missing. It exits when the socket file is gone or replaced, or when another live peer took the name, and the plugin starts a new helper.

At each start the helper also removes files left by killed sessions: a socket that refuses connections, and an identity file whose socket is missing or refuses connections, once they are 10 seconds old.

## Stored state

The plugin keeps two kinds of entry in its Claude Code plugin store:

| Key | Value |
| --- | --- |
| `name:<session id>` | A name the person chose for the session. The default name is not stored. The newest 200 are kept. |
| `inbox:<session id>` | Messages not yet delivered. Removed when the inbox is empty. The newest 50 inboxes of other sessions are kept. |

An inbox holds at most 200 messages that wait for a delivery. When one more arrives, the oldest waiting message is dropped. Messages that are in a note which no turn has carried yet are stored too, and do not count toward the 200.

## Helper commands

`plugin/helper/main.ts` runs under Bun or Node. The plugin starts it; you can also run it by hand. Every command accepts `--runtime-dir <dir>` and `--namespace <name>`.

| Command | Output |
| --- | --- |
| `listen --session-id <uuid> [--name <name>] [--name-prefix <prefix>]` | One JSON line per event until it is stopped. |
| `list [--self-socket <path>]` | `{"ok":true,"runtimeDir":…,"peers":[{"name","shortId","socketPath"}]}` |
| `send --from <name> --to <id> [--address-type <type>] [--self-socket <path>]` | Reads the message on standard input. Prints `{"ok":true,"messageIdAck":…,"peer":…}` or `{"ok":false,"code":…,"error":…}`. |

`listen` events:

| Event | Fields |
| --- | --- |
| `ready` | `identity` (`name`, `shortId`, `socketPath`), `runtimeDir`, `idFile`, `pid`, and `warning` when the wanted name could not be used |
| `message` | `message` (`id`, `from`, `message`) |
| `fatal` | `message` |

`listen` stops on `SIGTERM`, `SIGINT` or `SIGHUP`, when the process that started it is gone, when the process named in `CLAUDE_PID` is gone, when its socket file is removed, or when another live peer took its name. The last two exit with code 1.

A command that fails before it can answer prints `{"ok":false,"event":"fatal","code":"crash","error":…}` and exits with code 1. Wrong usage, such as an unknown option or a missing one, exits with code 2.

## Wire protocol

One connection carries one request line and one reply line. Each line is a JSON object with a `format` property.

| Format | Direction | Fields |
| --- | --- | --- |
| `tattler.agent-message.v0` | request | `id`, `message`, `from` |
| `tattler.ack.v0` | reply | `id`, `ack.correlatedMessageId` |
| `tattler.error.v0` | reply | `id`, `error.code`, `error.message`, optional `error.correlatedMessageId` |

Limits: a message is at most 4096 bytes of UTF-8, a request line 6144 bytes, a reply line 2048 bytes. The sender waits 5 seconds to connect and 5 seconds for the reply. A connection that sends nothing for 10 seconds is closed.

The helper acknowledges a frame when the message has left for the session. If the session has stopped reading, it answers with `tattler.error.v0` and `The session did not take the message: <reason>`.

The helper answers any other format, including the Chorus formats, with `tattler.error.v0` and the message `Unsupported incoming protocol frame format [<format>]`. An error message longer than 400 characters is cut, and cut further while the reply would be over the limit. The ID is left out only when the reply cannot fit with it.
