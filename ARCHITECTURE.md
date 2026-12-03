# Copilot Status Bar architecture

Shows the Copilot quota and its reset countdown in the VS Code status bar. The invariants below hold in every change; inside them, the priorities decide. Terms are defined in [GLOSSARY.md](GLOSSARY.md). Where code still deviates from this design, a `TODO(#issue)` comment marks the spot; leave one when you knowingly add a deviation.

## Invariants

Each one holds in every change. Changing one is a boundary change.

1. **One egress.** The only network call is the refresh: an authenticated GET from `quotaClient` to `api.github.com/copilot_internal/user`, an undocumented endpoint whose shape may change. The token comes from VS Code's GitHub provider with the `user:email` scope, stays inside `quotaClient`, and goes only to that endpoint; background lookups are silent and only the sign-in command prompts. *Why:* one path out is one place to audit. *Enforced by:* [`test/architecture.test.cjs`](test/architecture.test.cjs), which confines network access to `quotaClient`; the endpoint and token handling are reviewed by hand.
2. **Nothing persisted.** Snapshots, context usage, and every cache live in memory, so a new session starts empty. *Why:* nothing stored is nothing to leak or migrate.
3. **Untrusted input is validated where it enters.** `quotaParser` validates GitHub responses, and upstream field names stop there: everything downstream works with the snapshot. Remote strings render as literal text (`MarkdownString.appendText`, or escape before `appendMarkdown`). Settings are validated and clamped in code, since `minimum` in `package.json` only warns and a workspace can set any value. The extension reads no workspace files, which is why it declares untrusted- and virtual-workspace support. *Why:* the endpoint is undocumented, and a workspace may be hostile. *Enforced by:* the parser and refresh tests.
4. **Session logs yield token counts and nothing else.** They are read only while the application-scoped `showContextUsage` setting is on (so a workspace cannot turn it on), only through `logFiles`, and only below each source's session root. Parsers return only context usage, and nothing from a session log is logged, stored, or sent. *Why:* session logs hold conversations. *Enforced by:* the architecture test, which confines disk access to `logFiles`, and the parser tests, which check that only token fields are kept; that nothing is logged is reviewed by hand.
5. **Logs record a status and a category.** Diagnostics hold the HTTP status and an error category. Tokens, headers, response bodies, and session-log content stay out of logs and test fixtures. *Why:* users paste logs into public issues.
6. **CI runs with least privilege.** Actions are pinned by commit SHA, permissions default to read-only, and npm installs run with `--ignore-scripts`. A workflow that writes runs only on triggers the maintainer controls, never on one an outsider can cause. CI fails on an advisory in a runtime dependency or a package without a valid registry signature. *Enforced by:* [`test/workflows.test.cjs`](test/workflows.test.cjs), which lists each workflow's write scopes.
7. **Unshipped features stay out of Marketplace builds.** Today that is context usage. *Enforced by:* [`scripts/marketplace.cjs`](scripts/marketplace.cjs), which checks the finished `.vsix`; publish only a `.vsix` that `npm run package` built. [RELEASING.md](RELEASING.md) has the release pipeline.

## Priorities

Inside the invariants, when choices conflict, prefer in this order ([why](docs/adr/0001-quality-priorities.md)):

1. **Modularity**: each concern has one home, and the pure core stays apart from the shell.
2. **Maintainability**: the extension stays small enough for one person to read whole.
3. **Security**: hardening beyond the invariants.
4. **Speed**: runtime cost of activation, refreshes, polls, and package size.

Name the tradeoff in the pull request when one priority wins over another.

## Modularity

- **The pure core computes; the shell wires.** Put logic in the pure core whenever it can be written as a function of a snapshot and a timestamp, or of bytes handed in by a reader. Keep the shell (activation, commands, timers, auth, disk, rendering) to wiring around core calls. *Why:* the pure core runs under plain Node, so tests drive it with fixed inputs. *Enforced by:* the architecture test, which assigns every module to one side and fails on a forbidden import; add a new module there.
- **One concern, one home.** Extend the module that owns a concern instead of opening a second path to the same concern: a new source is an entry in `contextSources` plus a parser, with no new file access.
- **Each capability has one gate.** The network is reached only from `quotaClient` and the disk only from `logFiles`. Code above `logFiles` receives a `SessionRoot` and has no other way to open a file. *Why:* an invariant enforced in one module is checked in one place.
- **Features compile out cleanly.** A release build sets build flags to constants and esbuild drops the modules behind them. Write every flag check out in full and keep module top levels free of side effects, so an unused module leaves no trace in the bundle.

## Maintainability

- **Stay small.** Every runtime dependency, setting, command, and module is something the next reader pays for; extend what exists first. The bundle minifies syntax only, so a published copy stays readable and auditable.
- **Degrade to the last snapshot.** A failed refresh keeps the last snapshot and marks it stale; signing out drops it and shows sign-in; a failure before any success shows unavailable. Parsers of undocumented formats return nothing rather than guess.
- **Compile against the oldest host.** Type packages and `tsconfig.json` sit on the `engines.vscode` floor and the Node.js major it ships, so code that needs a newer API fails the check instead of an old host. The guard is by major only: an API added in a later minor still gets through. Raise them only together with `engines.vscode`. *Enforced by:* [`test/runtimeFloor.test.cjs`](test/runtimeFloor.test.cjs).
- **One source of truth.** This file states rules and reasons; code, config, and tests hold the values and mechanisms. Change a rule and its enforcement in the same pull request.

## Security

Hardening beyond the invariants centres on context usage, whose session roots are written by other tools and can hold anything, including a planted link or FIFO.

### What is at stake

Context usage only ever shows a token count and a time. In order of severity, these are security bugs:

1. A poll that hangs, or exhausts memory or CPU.
2. Reading the contents of a file outside the session roots.
3. A replayed session log changing object prototypes.
4. Conversation text leaving the process.

`logFiles` owns (2) and the file half of (1); per-source size caps, chunked reads, and a per-poll read budget own the rest of (1); `contextParser` owns (3); (4) holds because parsers return only context usage. Each safeguard is proven by a test named for the threat it stops. TODO(#60): the non-blocking open has no such test yet.

### What is not a security bug

Showing another window's session, a briefly stale figure, or missing a session log rewritten in place shows a wrong number and exposes nothing. So do directory names or file metadata returned through a path swapped after it was validated: they only steer which logs are opened, and every open refuses links. A hardlink is not detected; planting one needs write access to the user's own tool directories. Treat these as correctness issues and weigh any fix against the complexity it adds.

## Speed

- **The countdown tick never refreshes.** It re-renders from the snapshot and the clock, independent of the refresh interval.
- **Every poll is bounded.** A backlog larger than the read budget is caught up over later polls instead of in one.
- **Size ceilings are tripwires.** The ceilings in `scripts/marketplace.cjs` sit at about twice today's sizes to catch a large file or an unshipped feature coming back, not gradual growth. Raise one only with a reason in the pull request.

## Boundary changes

Anything that widens what the extension can reach, store, or run, or who can change how it is built and released, needs the maintainer's agreement before any code. Then update this file and the README's Privacy section in the same change. Today that covers:

- a new host, endpoint, or auth scope
- anything persisted to disk, `globalState`, or secrets storage
- a runtime dependency, telemetry, or a webview
- a new activation event, an `engines.vscode` bump, or a change to workspace-trust capabilities
- a change to `.github/workflows/`, `.github/dependabot.yml`, `.github/CODEOWNERS`, `SECURITY.md`, `RELEASING.md`, `.oxlintrc.json`, the npm scripts, `scripts/`, or `.claude/`. Hooks and settings in `.claude/` run on the machine of anyone who opens the repository with Claude Code, so review them like CI. `.claude/` is agent tooling only: it never reaches the package, and its tests live in `test/`.

## Verification

- `npm run check` passes: lint, strict compile, and the Node tests, which use synthetic responses and fixed timestamps. Fix lint findings in code.
- A change to parsing, formatting, refresh, or log selection gets a regression test.
- Coverage has a hard floor of 80% and a target of 90%, for line, branch, and function coverage and for mutation score. The floors in the `coverage` script are tripwires, set to the lowest figure across CI platforms because platform-only tests are skipped elsewhere: raise them when coverage rises on every platform, and lower one only with the maintainer's agreement, never below 80%. TODO(#58): mutation score is not measured yet.
- For host behavior (commands, status bar states, auth and config events), run the Extension Development Host (F5) and report what you exercised.
