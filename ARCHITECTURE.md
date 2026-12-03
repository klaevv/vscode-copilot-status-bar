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

Modularity, then maintainability, then security, then speed ([why](docs/adr/0001-quality-priorities.md)). Logic goes in the pure core, and the shell only wires it up. Extend what exists before adding something new.

## Security

### What is at stake

These are security bugs, most severe first: a poll that hangs or exhausts resources; reading outside a session root; a session log polluting prototypes; conversation text leaving the process.

### What is not a security bug

A wrong or stale figure, metadata read through a swapped path, or a planted hardlink: these expose nothing. Weigh any fix against its complexity.

## Boundary changes

Anything that widens what the extension reaches, stores, or runs, or who controls its build and release, needs the maintainer's agreement first. That includes hosts, scopes, persistence, dependencies, telemetry, activation, workflows, `scripts/`, and `.claude/`. Update the README's Privacy section in the same change.

## Verification

`npm run check` passes, and a behavior change gets a regression test. Coverage and mutation score stay at 80% or above, with 90% as the target (TODO(#58)). Exercise host behavior in F5.
