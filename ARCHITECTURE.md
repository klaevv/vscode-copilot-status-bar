# Copilot Status Bar architecture

Shows Copilot premium-request quota and its reset countdown in the VS Code status bar. The plugin stays small by holding three lines: a **pure core** separate from the VS Code shell, **one egress** to GitHub, and **boundary changes** that go through the maintainer. These rules describe the target design; where code still deviates, a `TODO(#issue)` comment marks the spot.

## Pure core and shell

- **Pure core** — [`quotaParser.ts`](src/quotaParser.ts), [`quotaFormatting.ts`](src/quotaFormatting.ts), [`quotaRefresh.ts`](src/quotaRefresh.ts), [`contextParser.ts`](src/contextParser.ts), [`contextSelection.ts`](src/contextSelection.ts), [`types.ts`](src/types.ts): data in, data out. They import neither `vscode` nor any I/O module; the unit tests load them under plain Node, so a `vscode` import fails `npm run check`. Put new logic here whenever it can be written as a function of a snapshot and a timestamp.
- **Shell** — [`extension.ts`](src/extension.ts) (activation, commands, settings, timers, the last snapshot), [`quotaClient.ts`](src/quotaClient.ts) (auth and the quota request), [`contextReader.ts`](src/contextReader.ts) (local chat logs), [`statusBar.ts`](src/statusBar.ts) (rendering). Shell code is wiring around core functions.
- Upstream JSON field names stop at the parser; everything downstream works with `QuotaSnapshot`.

## One egress

- The only network call is the authenticated GET in `quotaClient` to `api.github.com/copilot_internal/user`, an undocumented endpoint whose shape may change. Every other feature derives from the last snapshot and the local clock, except the opt-in, experimental context usage, which reads local chat logs.
- A failed refresh keeps the last snapshot and marks it stale; no GitHub session clears it and shows sign-in; a failure before any success shows unavailable.
- The countdown timer re-renders from the snapshot and never fetches; keep it independent of the refresh interval.
- Snapshots live in memory, so a new session starts empty.

## Trust boundaries

- **Token.** VS Code's GitHub provider, `user:email` scope. Background lookups stay silent; only the sign-in command prompts. The token stays inside `quotaClient` and is sent only to the quota endpoint.
- **GitHub responses.** Untrusted until the parser validates them. Render remote strings as literal text: in tooltips, use `MarkdownString.appendText` or escape before `appendMarkdown`.
- **Workspace.** The extension declares untrusted- and virtual-workspace support, so it reads no workspace files and treats settings as untrusted input. Clamp numeric settings in code; `minimum` in `package.json` only warns in the editor.
- **Chat logs (experimental).** Read only while `showContextUsage` is on, from VS Code's chat session directory, `~/.copilot/session-state`, `~/.claude/projects`, and `~/.codex/sessions`; the setting is application-scoped so a workspace cannot enable it. The files hold conversation content and use an internal VS Code format: take token counts only, and never log or persist anything from them.
- **Diagnostics.** Log HTTP status and an error category. Tokens, headers, and response bodies stay out of logs and test fixtures.

## Boundary changes

Stop and get the maintainer's agreement before any of these, then update this file and the README's Privacy section in the same change:

- a new host, endpoint, or auth scope
- anything persisted to disk, `globalState`, or secrets storage
- a runtime dependency, telemetry, or a webview
- a new activation event, an `engines.vscode` bump, or a change to workspace-trust capabilities

## Verification

- `npm run check` compiles under strict TypeScript and runs the Node tests with synthetic responses and fixed timestamps. Changes to parsing, formatting, or refresh decisions get a regression test there.
- For host behavior (commands, status bar states, auth and config events), run the Extension Development Host (F5) and report what you exercised.
