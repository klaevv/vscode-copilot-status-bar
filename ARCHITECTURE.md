# Copilot Status Bar architecture

The invariants hold in every change; the priorities decide the rest. Terms are in [GLOSSARY.md](GLOSSARY.md). Mark a known deviation with `TODO(#issue)`.

## Invariants

1. **One egress:** only `quotaClient` reaches the network, and the token goes only to GitHub's quota endpoint.
2. **Nothing persisted.**
3. **Untrusted input is validated where it enters:** GitHub responses, settings, session logs.
4. **Session logs yield token counts only.** They are read through `logFiles`, and only while the user has opted in.
5. **Logs never hold tokens, response bodies, or session-log content.**
6. **CI runs with least privilege.**
7. **Unshipped features stay out of Marketplace builds.**

## Priorities

Modularity, then maintainability, then security, then speed ([why](docs/adr/0001-quality-priorities.md)). Extend what exists before adding something new.

## Modularity

- **The pure core computes; the shell wires.** Write logic as a function of a snapshot and a timestamp, or of bytes handed in. The shell only connects it to VS Code, the disk, the network, and timers. The architecture test assigns every module a side.
- **One concern, one home.** The network is reached only from `quotaClient` and the disk only from `logFiles`. A new source is an entry in `contextSources` plus a parser.
- **No side effects at module top level**, so a release build can drop unshipped modules.

## Security

Context-usage security bugs, most severe first: a poll that hangs or exhausts resources, a read outside a session root, prototype pollution, and conversation text leaving the process. A wrong or stale figure, metadata read through a swapped path, or a planted hardlink is not a security bug; weigh any fix for one of those against its complexity.

## Boundary changes

Anything that widens what the extension reaches, stores, or runs, or who controls its build and release, needs the maintainer's agreement first. That includes hosts, scopes, persistence, dependencies, telemetry, activation, workflows, `scripts/`, and `.claude/`. Update the README's Privacy section in the same change.

## Verification

`npm run check` passes, and a behavior change gets a regression test. Coverage and mutation score stay at 80% or above, with 90% as the target. `npm run mutation` measures the score; it fails below the floor set in `stryker.config.json`, which sits at the 67% that CI measures on Linux until the score reaches 80% (TODO(#67)). Exercise host behavior in F5.
