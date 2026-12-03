# Copilot Status Bar architecture

Shows the Copilot quota and its reset countdown in the VS Code status bar. The invariants hold in every change; inside them, the priorities decide. Terms are in [GLOSSARY.md](GLOSSARY.md). Mark a known deviation with `TODO(#issue)`.

## Invariants

Changing one is a boundary change.

1. **One egress.** The only network call is the refresh: `quotaClient` GETs `api.github.com/copilot_internal/user`, an undocumented endpoint, with a `user:email` token that never leaves that module. Only the sign-in command prompts.
2. **Nothing persisted.** All state lives in memory.
3. **Untrusted input is validated where it enters.** `quotaParser` turns GitHub responses into a snapshot, remote strings render as literal text, and settings are validated in code, because a workspace can set any value. No workspace file is read.
4. **Session logs yield token counts only.** They are read only while the application-scoped `showContextUsage` is on, only through `logFiles`, and only below a session root. Nothing from them is logged, stored, or sent.
5. **Logs hold a status and a category,** never tokens, headers, response bodies, or session-log content. Test fixtures follow the same rule.
6. **CI runs with least privilege:** actions pinned by SHA, read-only permissions by default, `--ignore-scripts`, and no writing workflow on a trigger outsiders control.
7. **Unshipped features stay out of Marketplace builds.** Publish only a `.vsix` that `npm run package` built and checked.

The architecture, parser, refresh, workflow, and marketplace tests enforce what they can; review covers the rest.

## Priorities

Modularity, then maintainability, then security, then speed ([why](docs/adr/0001-quality-priorities.md)). Name the tradeoff in the pull request when one wins.

- **Modularity.** The pure core computes from a snapshot and a timestamp, or from bytes handed in; the shell only wires it to VS Code, the disk, the network, and timers. Each concern has one home: the network only in `quotaClient`, the disk only in `logFiles`. The architecture test assigns every module a side. Module top levels stay free of side effects, so a release build drops unshipped modules.
- **Maintainability.** Extend what exists before adding a dependency, setting, command, or module. A failed refresh keeps the last snapshot as stale; parsers of undocumented formats return nothing rather than guess. Code compiles against the oldest supported host.
- **Security.** Hardening beyond the invariants, mostly for context usage (below).
- **Speed.** Runtime cost only. The countdown tick never refreshes, every poll stays within a read budget, and the size ceilings in `scripts/marketplace.cjs` are tripwires.

## Security

Session roots are written by other tools and can hold anything, including a planted link or FIFO.

### What is at stake

In order of severity, these are security bugs: (1) a poll that hangs or exhausts memory or CPU; (2) reading a file outside the session roots; (3) a session log changing object prototypes; (4) conversation text leaving the process. Each safeguard has a test named for its threat. TODO(#60): the non-blocking open has none yet.

### What is not a security bug

Another window's session, a briefly stale figure, a missed log that was rewritten in place, metadata read through a path swapped after validation, or an undetected hardlink (planting one needs write access to the user's own tool directories). These show a wrong number and expose nothing; weigh any fix against its complexity.

## Boundary changes

Anything that widens what the extension reaches, stores, or runs, or who can change how it is built and released, needs the maintainer's agreement before any code. Update this file and the README's Privacy section in the same change. Examples: a new host or auth scope; persisted state; a runtime dependency, telemetry, or a webview; an activation event, an `engines.vscode` bump, or a workspace-trust change; a change to `.github/workflows/`, `dependabot.yml`, `CODEOWNERS`, `SECURITY.md`, `RELEASING.md`, `.oxlintrc.json`, the npm scripts, `scripts/`, or `.claude/` (agent tooling that runs on contributors' machines and never ships).

## Verification

- `npm run check` passes. Changes to parsing, formatting, refresh, or log selection get a regression test.
- Coverage and mutation score have a hard floor of 80% and a target of 90%. The floors in the `coverage` script are the lowest figure across CI platforms and only rise; lowering one needs the maintainer, and never below 80%. TODO(#58): mutation score is not measured yet.
- For host behavior, run the Extension Development Host (F5) and report what you exercised.
