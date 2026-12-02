# Copilot Status Bar architecture

Shows Copilot premium-request quota and its reset countdown in the VS Code status bar. The plugin stays small by holding three lines: a **pure core** separate from the VS Code shell, **one egress** to GitHub, and **boundary changes** that go through the maintainer. These rules describe the target design; where code still deviates, a `TODO(#issue)` comment marks the spot.

## Pure core and shell

- **Pure core** — [`quotaParser.ts`](src/quotaParser.ts), [`quotaFormatting.ts`](src/quotaFormatting.ts), [`quotaRefresh.ts`](src/quotaRefresh.ts), [`contextParser.ts`](src/contextParser.ts), [`contextSelection.ts`](src/contextSelection.ts), [`contextSources.ts`](src/contextSources.ts), [`sessionLog.ts`](src/sessionLog.ts), [`types.ts`](src/types.ts): data in, data out. They import neither `vscode` nor any I/O module; the unit tests load them under plain Node, and [`test/architecture.test.cjs`](test/architecture.test.cjs) fails `npm run check` on a forbidden import. Put new logic here whenever it can be written as a function of a snapshot and a timestamp, or of bytes handed in by a reader.
- **Shell** — [`extension.ts`](src/extension.ts) (activation, commands, settings, timers, the last snapshot), [`quotaClient.ts`](src/quotaClient.ts) (auth and the quota request), [`logFiles.ts`](src/logFiles.ts) (all disk access for context usage), [`contextReader.ts`](src/contextReader.ts) (the context poll and its caches), [`statusBar.ts`](src/statusBar.ts) (rendering). Shell code is wiring around core functions. Every module is listed in the architecture test, so a new one must be placed on one side.
- **Context usage** is layered so each concern has one home: `contextSources` says where each tool keeps logs, `logFiles` opens them, `sessionLog` turns bytes into a parser feed and decides when a log must be read again, `contextParser` turns lines into a token count, `contextSelection` picks which logs to check and which reply wins, and `contextReader` keeps the state between polls.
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
  - **What is at stake.** The feature's only output is a token count and a time, shown in the status bar. Directory contents are written by other tools and can be anything, including a planted link or FIFO. The risks are, in order: (1) a poll that hangs or exhausts memory or CPU; (2) reading the contents of a file outside the four session directories; (3) a replayed chat log changing object prototypes; (4) conversation text leaving the process. These are security bugs.
  - **Where each is handled.** (2) and the file half of (1) live only in `logFiles`: regular files only, no link followed below a session root (each path must already be canonical, and the open refuses links: `O_NOFOLLOW_ANY` on macOS, and on Linux the opened descriptor's path is checked through `/proc/self/fd`), and non-blocking open. Hardlinks are not detected; planting one needs write access to the user's own tool directories. Code above it receives a `SessionRoot` and has no other way to open a file. The memory and CPU half of (1) is bounded by per-source size caps in `contextSources`, chunked reads in `sessionLog`, a per-poll read budget in `contextReader`, and a chat parser that keeps only token fields between reads. (3) lives in `contextParser`. (4) holds because parsers return only `ContextUsage`, and nothing in the context path writes a log line or a file.
  - **What is not a security bug.** Showing another window's session, a briefly stale figure, or missing a log that was rewritten in place shows a wrong number and exposes nothing. Neither do directory names or file metadata that `list` or `stat` return through a path swapped after it was validated: they only steer which logs are opened, and every open refuses links as above. Treat these as correctness issues and weigh any fix against the complexity it adds.
- **Diagnostics.** Log HTTP status and an error category. Tokens, headers, and response bodies stay out of logs and test fixtures.
- **Build and CI.** Workflows pin every action by commit SHA, default to read-only permissions, and run npm installs with `--ignore-scripts`. A job may add only the write scopes allowed in [`test/workflows.test.cjs`](test/workflows.test.cjs): today `security-events` for uploading scan results, `id-token` for Scorecard, which signs and publishes its results to OpenSSF, and `issues` for the weekly triage reminder. A workflow that writes must not run on a trigger outsiders can cause, such as `pull_request_target` or `issue_comment`. That test checks each of these rules. CI fails on an advisory in a runtime dependency or a package without a valid registry signature. Dependabot version updates wait 7 days after a release; security updates, once enabled in the repository settings, are not delayed.

## Boundary changes

Stop and get the maintainer's agreement before any of these, then update this file and the README's Privacy section in the same change:

- a new host, endpoint, or auth scope
- anything persisted to disk, `globalState`, or secrets storage
- a runtime dependency, telemetry, or a webview
- a new activation event, an `engines.vscode` bump, or a change to workspace-trust capabilities
- a change to `.github/workflows/`, `.github/dependabot.yml`, `.github/CODEOWNERS`, `SECURITY.md`, `.oxlintrc.json`, the npm scripts, or `.claude/`. Hooks and settings in `.claude/` run on the machine of anyone who opens the repository with Claude Code, so review them like CI. `.claude/` is agent tooling only: it is left out of the package, and its tests live in `test/`.

## Verification

- `npm run check` lints, compiles under strict TypeScript, and runs the Node tests with synthetic responses and fixed timestamps. Changes to parsing, formatting, or refresh decisions get a regression test there.
- Lint is [oxlint](.oxlintrc.json) with type information: its correctness rules, plus errors for `eval`, `new Function`, and promises that are dropped, misused, or awaited when they are not promises. Warnings fail the check too. Filesystem and network confinement are enforced by the architecture test, not the linter.
- The check also fails if coverage of `out/` and `.claude/` falls below the line, branch, and function floors in the `coverage` script in `package.json`. Platform-only tests are skipped elsewhere, so each floor is the lowest figure across the CI platforms (Windows today). Raise a floor when coverage rises on every platform; lowering one needs the maintainer's agreement.
- `tsconfig.json` names its `node` types: the type-aware lint runs a TypeScript 7 based checker, which includes no `@types` packages by default.
- For host behavior (commands, status bar states, auth and config events), run the Extension Development Host (F5) and report what you exercised.
