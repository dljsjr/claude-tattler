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
| `message` | string, required | The text. At most 4096 bytes of UTF-8. |
| `addressType` | `name`, `shortId` or `socketPath` | How to read `id`. Default `name`. |

Success: `Message <id> delivered to <peer>. This confirms delivery only; any reply from <peer> arrives as a separate message.`

Errors the model can get:

| Text | Cause |
| --- | --- |
| `No live peer with id <id> to receive message` | No live peer matches `id` under `addressType`. |
| `Message length <n> bytes > 4096 bytes (maximum allowed message size)` | The text is too long. |
| `Message is empty; nothing was sent` | The text is empty or only whitespace. |
| `Error sending message <id>: <reason>` | The peer did not acknowledge, rejected the frame, or timed out after 5 seconds. |
| `Tattler is not connected: …` | The helper process is not running. |

### `tattler_receive`

No input. Returns every pending message as one batch, or `No pending Tattler messages.` Only the main conversation can call it. A subagent's call is refused.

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
| `/tattler name <new-name>` | Renames the session. The helper restarts under the new name. The name is kept for this session and carried across `/clear`. |

The model does not read the command's output.

## Options

Set these in Claude Code's plugin configuration (`/plugin`, or `pluginConfigs.tattler.options` in user settings). A change reloads the plugin.

| Option | Default | Meaning |
| --- | --- | --- |
| `namePrefix` | `claude` | The default name is `<namePrefix>:<shortId>`. |
| `namespace` | `sandpiper` | The runtime directory's name. Peers must share it. |
| `runtime` | `auto` | The program that runs the helper: `auto`, `bun` or `node`. `auto` picks `bun`, then `node`. |
| `autoApprove` | `true` | Run the three tools without a permission prompt. A deny rule and an organization's limit still apply. |
| `showStatus` | `true` | Show a status row while messages are pending or the helper is down. |

## Environment

Read from the environment Claude Code was started in.

| Variable | Meaning |
| --- | --- |
| `TATTLER_ID` | The session's Tattler name. A name already stored for the session wins. |
| `TATTLER_RUNTIME_NAMESPACE` | The runtime directory's name. It overrides the `namespace` option. |
| `XDG_RUNTIME_DIR` | The base of the runtime directory, when set. |

## Runtime directory

`<base>/<namespace>`, created with mode `0700`. The base is the first that works:

1. `$XDG_RUNTIME_DIR`
2. macOS: the system temporary directory (`$TMPDIR`). Linux: `/run/user/<uid>`.
3. `$TMPDIR`, or `/tmp`.

| File | Content |
| --- | --- |
| `<shortId>.sock` | The session's socket. |
| `<sanitized name>.id` | One JSON line: `{"id","name","shortId","socketPath","format":"tattler.identity.v0"}`. |

`shortId` is the first section of the Claude Code session ID. If a live socket already has that name, the next section is added, and so on. The file name of an identity file is the session's name with the characters `/ ? < > \ : * | "` and control characters removed.

Both files are removed when the session ends. At each start the helper also removes files left by killed sessions: a socket that refuses connections, and an identity file whose socket is missing or refuses connections, once they are 10 seconds old.

## Stored state

The plugin keeps two kinds of entry in its Claude Code plugin store:

| Key | Value |
| --- | --- |
| `name:<session id>` | The session's Tattler name. The newest 200 are kept. |
| `inbox:<session id>` | Messages not yet delivered. Removed when the inbox is empty. |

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
| `ready` | `identity` (`name`, `shortId`, `socketPath`), `runtimeDir`, `idFile`, `pid` |
| `message` | `message` (`id`, `from`, `message`) |
| `fatal` | `message` |

`listen` stops on `SIGTERM`, `SIGINT` or `SIGHUP`, or when the process that started it is gone.

## Wire protocol

One connection carries one request line and one reply line. Each line is a JSON object with a `format` property.

| Format | Direction | Fields |
| --- | --- | --- |
| `tattler.agent-message.v0` | request | `id`, `message`, `from` |
| `tattler.ack.v0` | reply | `id`, `ack.correlatedMessageId` |
| `tattler.error.v0` | reply | `id`, `error.code`, `error.message`, optional `error.correlatedMessageId` |

Limits: a message is at most 4096 bytes of UTF-8, a request line 6144 bytes, a reply line 2048 bytes. The sender waits 5 seconds to connect and 5 seconds for the reply. A connection that sends nothing for 10 seconds is closed.

The helper answers any other format, including the Chorus formats, with `tattler.error.v0` and the message `Unsupported incoming protocol frame format [<format>]`.
