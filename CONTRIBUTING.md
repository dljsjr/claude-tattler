# Contributing

Bug reports and pull requests are welcome.

## Scope

This plugin ports the direct messages of Sandpiper's Tattler to Claude Code. Two things are out of scope here:

- **The wire protocol.** Sandpiper owns it. A change to a frame, a limit, or the file layout belongs in [sandpiper-ai](https://github.com/dljsjr/sandpiper-ai) first. This plugin then follows.
- **Chorus rooms.** They are not ported.

Where the plugin differs from Sandpiper on purpose, [the design page](docs/design.md#differences-from-sandpiper) says so. A change that adds or removes a difference updates that table.

## Report a bug

Open an issue with:

- the Claude Code version (`claude --version`) and the runtime that runs the helper (`bun --version` or `node --version`),
- the operating system,
- the output of `/tattler`,
- what you did, what you expected, and what happened.

For a message that did not arrive, say what the receiving session was doing: idle, in a turn, or stopped with Esc.

## Make a change

[How to develop and test](docs/development.md) covers setup, the checks, and the layout of the code.

Before you open a pull request:

1. Run `bun run check`. It must pass.
2. Run `bun run test:e2e` if you changed when or how a message reaches the model. These specs start real Claude Code sessions and cost a few cents.
3. Update the docs that describe what you changed. `docs/reference.md` holds every text the plugin prints.

A fix comes with a spec that fails without it.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/): a type, an optional scope (`helper`, `mod`), and a subject that says what changed for the reader, such as `fix(helper): Leave a suspended peer's socket in place`. The body says why.

## License

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
