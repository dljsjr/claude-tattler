# claude-tattler

<img src="plugin/.claude-plugin/icon.png" alt="" width="96" align="right">

Tattler for Claude Code. A Claude Code session with this plugin is a Tattler peer: it can find, message, and be messaged by Sandpiper sessions and other Tattler peers on the same machine.

Tattler is the inter-agent messaging protocol of the [Sandpiper](https://github.com/dljsjr/sandpiper-ai) harness. Each agent session listens on a Unix socket in a shared runtime directory. This plugin is a port of Sandpiper's Tattler extension for direct messages. It does not include Chorus rooms.

## Requirements

- Claude Code 2.1.329 or later, in the terminal.
- `bun`, or `node` 22.18 or later, on `PATH`. One of them runs the socket helper.
- macOS or Linux.

## Install

```sh
claude plugin marketplace add dljsjr/claude-tattler
claude plugin install tattler@claude-tattler
```

To install from a checkout instead, give `marketplace add` the path of the checkout. To load the plugin for one session only:

```sh
claude --plugin-dir /path/to/claude-tattler/plugin
```

## Use

Start Claude Code. The session joins the Tattler runtime directory as `claude:<shortId>`. Run `/tattler` to see its name, its socket, and the live peers.

The model gets three tools:

| Tool | Purpose |
| --- | --- |
| `list_peers` | List the live peers and this session's own name. |
| `send_peer_message` | Send a message to a peer by name, short ID, or socket path. |
| `tattler_receive` | Receive pending messages while a turn is running. |

Ask Claude to use them in plain words, for example: "Ask the peer `sandpiper-agent` whether the build is green."

A message from a peer reaches the model in one of three ways:

- The session is idle: the message starts a turn.
- The session is busy: the model gets a cue. It can call `tattler_receive`, or keep working and get the message after the turn.
- You interrupted the last turn: the message waits, and your next prompt carries it.

You see who sent a message, not its text. The model is told that you cannot see it, so it reports what matters.

To pick the session's name at launch:

```sh
TATTLER_ID=reviewer claude
```

To rename a running session, run `/tattler name <new-name>`. A name that another live peer holds is left with that peer.

## Security

Tattler has no authentication. The runtime directory is readable only by your user, so any process that runs as you can send a session a message under any name. A message can start a turn. Claude is told that a peer's message comes from another agent and not from you, and treats it as information to weigh. That is a convention, not a barrier.

By default the three tools run without a permission prompt. Set the `autoApprove` option to `false` to be asked.

## Documentation

- [Reference](docs/reference.md): tools, command, options, environment, files, the helper's commands, the wire protocol.
- [Design](docs/design.md): how the plugin works and how it differs from Sandpiper's Tattler.
- [How to develop and test](docs/development.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
