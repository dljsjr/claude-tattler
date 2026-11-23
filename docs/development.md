# How to develop and test

## Set up

```sh
bun install
```

The mod is type-checked against the declarations that Claude Code writes into `plugin/.claude-plugin/types/`. They belong to the installed Claude Code build, so they are not in the repository. Claude Code writes them when it loads the plugin in an interactive session, and only then:

```sh
claude --plugin-dir "$PWD/plugin"
```

Until you have done that once, `bun run typecheck:mod` stops and says so. The plugin's validation, the helper's specs and the mod's tests do not need the declarations.

Leave that session open while you edit. Claude Code reloads the plugin when a file in `plugin/` changes.

## Check everything

```sh
bun run check
```

This runs the steps below in order.

| Command | What it checks |
| --- | --- |
| `bun run typecheck` | The helper and its specs (`tsconfig.helper.json`), then the mod (`tsconfig.mod.json`). |
| `bun run validate` | `claude plugin validate plugin`: the manifest and what the engine reads from the mod's source. |
| `bun run test:helper` | The helper, under Bun and Node, with real sockets in a private directory. Includes interop specs that load the Sandpiper sources and run Sandpiper's own extension beside the helper. Takes about 90 seconds: some specs wait for real timeouts. |
| `bun run test:mod` | `claude plugin test plugin`: the mod inside the real engine, with the helper, store, clock and conversation replaced by stand-ins. Takes about three minutes. |

The interop specs need a `sandpiper-ai` checkout with its dependencies installed. They look in `~/git/sandpiper-ai`. Set `SANDPIPER_AI_DIR` to use another path. Without it they are skipped.

## Run the end-to-end specs

```sh
bun run test:e2e
```

Each spec starts a real Claude Code session with the plugin and real model turns, and runs Tattler peers with the helper. The specs use a private runtime directory, so live peers are not touched. They need a logged-in `claude` and cost a few cents. Set `TATTLER_E2E_MODEL` to change the model (default `haiku`).

## Talk to a live Sandpiper agent

```sh
bun test/e2e/live-sandpiper.ts <peer-name>
```

This starts a Claude Code session in the machine's real Tattler directory, has it message the named peer, and waits for the reply.

## Where things are

| Path | Content |
| --- | --- |
| `plugin/helper/` | The socket helper. Plain TypeScript with erasable syntax only, so Node runs it without a build. |
| `plugin/hooks/register.tsx` | The hooks module: one `on(...)` per engine event. |
| `plugin/hooks/tattler.ts` | The mod's state and behavior. |
| `plugin/hooks/inbox.ts` | The pending inbox and the batch format. |
| `plugin/hooks/helper.ts` | How the mod starts the helper and reads its output. |
| `plugin/hooks/text.ts` | Tool specs and the texts the model or the person reads. |
| `plugin/hooks/tattler.test.ts` | The mod's tests. |
| `test/helper/` | The helper's specs. |
| `test/e2e/` | End-to-end specs and the live interop script. |
| `assets/icon.svg` | The source of the plugin's icon, `plugin/.claude-plugin/icon.png` (1024 px). |

## Rules the engine enforces on the mod

- A function that receives `$` must be declared at the top level of a file of the mod. The engine reads the source to see what the mod does with `$` and follows it only into such functions.
- The mod has no timers, no `console`, and no Node API. Wait with `$.clock`. Log with `$.ui.log`.
- A hook must match tools by exact name. A broad matcher changes how other tools run.
