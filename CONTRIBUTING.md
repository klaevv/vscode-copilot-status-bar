# Contributing

Bug reports, fixes, and focused improvements are welcome. This extension stays
small on purpose, so read this before starting on anything large.

## Before you start

- **Security problems** go through private reporting. See [SECURITY.md](SECURITY.md).
- **Bugs and feature requests** go through the
  [issue forms](https://github.com/klaevv/vscode-copilot-status-bar/issues/new/choose).
- **Larger changes** start with an issue, so we can agree on the approach
  before you write code. Anything under "Boundary changes" in
  [ARCHITECTURE.md](ARCHITECTURE.md#boundary-changes), such as a new network
  host, a runtime dependency, or telemetry, needs the maintainer's agreement
  first.

## Set up

Use Node.js 26 or later; [`.nvmrc`](.nvmrc) names the version CI uses. The
project develops and tests on one LTS line, so `engines.node` in package.json
asks for it. On an older Node,
`npm ci` stops with an engine error (`EBADENGINE`), because
[`.npmrc`](.npmrc) turns on `engine-strict`.

```sh
npm ci --ignore-scripts  # install scripts stay off, as in CI
npm run check            # lint, type-check, tests, and coverage floors
npm run mutation         # mutation score (Stryker, about a minute); CI runs it as its own job
```

Stryker's logging server listens on all network interfaces for the length of a
mutation run and accepts unauthenticated connections. A reachable peer can
interrupt the run, so run `npm run mutation` on a trusted network
(TODO(#72)).

The workspace compiler is TypeScript 7, whose native binary comes from an
optional `@typescript/typescript-<os>-<cpu>` package. It includes no `@types`
packages by default, so `tsconfig.json` names `node` in `types`. CI checks
every installed package against its lockfile hash and, on Linux, runs
`npm audit signatures` to verify registry signatures and attestations.

Use VS Code's bundled TypeScript for editor features. `typescript.tsdk`
expects the legacy `tsserver.js`, which the TypeScript 7 npm package omits.
If `typescript.tsdk` points to `node_modules/typescript/lib`, clear that setting
and select **Use VS Code's Version** with **TypeScript: Select TypeScript Version**.
Editor diagnostics may differ from the workspace compiler. Use `npm run check`
to verify what CI will check.

Press `F5` to launch an Extension Development Host. With context usage
enabled, development builds also read VS Code's shared empty-window chat
logs and session logs under `~/.claude/projects` and `~/.codex/sessions`.
Session prefixes can contain conversation content while being checked for
workspace membership. The retention rules in the README apply to all builds.
`npm run package`
builds and checks the Marketplace VSIX, which excludes context usage pending
live validation. Build a Copilot-only test VSIX with
`npm run package -- --context-preview --out /tmp/copilot-context.vsix`.

To install the preview locally, run `npm run install:local -- --context-preview`
and then **Developer: Reload Window**. Open a local workspace and enable
`copilotStatusBar.showContextUsage` in User Settings. The install uses
`--force` because both builds share the installed version. Pass
`--cli <command>` after the npm argument separator or set `EDITOR_CLI` to
choose a different editor.

Before enabling context usage in the Marketplace package, test the preview
on macOS and Linux with a fresh disposable workspace and both Copilot chat
and the Copilot agent. Compare the exact tooltip count and source with the
completed producer record within two polls after it is saved. Also test a
second workspace, overlapping chats, an unanswered new chat, and toggling the
setting off. Record editor and provider versions. Use disposable prompts and
include only sanitized fixture data in test evidence.

## Making a change

- [ARCHITECTURE.md](ARCHITECTURE.md) gives the invariants every change keeps
  and the priorities that decide the rest. Logic that can be a pure function
  goes in the pure core, with a test. [GLOSSARY.md](GLOSSARY.md) has the terms
  to use in code, docs, and user-facing text.
- `npm run check` must pass; the
  [Verification](ARCHITECTURE.md#verification) section says what it covers and
  which changes need a regression test. Fix lint findings in code.
- The TypeScript caret range allows new minor releases. Dependabot includes
  them in its grouped `dev-dependencies` PRs, where `npm run check` can catch
  stricter compiler checks.
- Update the README and ARCHITECTURE.md when behaviour or what the extension
  reads or sends changes, and add a line under **Unreleased** in
  [CHANGELOG.md](CHANGELOG.md) for anything a user would notice.

## Pull requests

- Keep one topic per pull request and fill in the template.
- CI runs on Linux, macOS, and Windows, and must pass on all three.
- The maintainer reviews and merges.
- Coding agents follow [AGENTS.md](AGENTS.md). Whoever opens the pull request is
  responsible for its contents, however it was written.

By contributing, you agree that your contribution is licensed under the
[MIT License](LICENSE).
