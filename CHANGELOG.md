# Changelog

## Unreleased

- Ship the extension as one bundled file, and shrink the package from 1.1 MB
  to under 50 KB with a smaller icon.
- Log a failed quota request as its status and a category, such as
  `429 rate limited`, instead of the start of the response body, and log a
  response that is not JSON without quoting it (#6).
- Show the plan name in the tooltip as plain text, so a link or image in it
  does not render (#7).
<!-- context-usage:start -->
- Context tokens: show the figure when not signed in to GitHub or when the quota
  is unavailable, follow a symlinked `~/.claude`, `~/.copilot`, or `~/.codex`,
  read large session logs in bounded chunks, and stop re-checking sessions that
  have no log every 5 seconds.
- Context tokens: keep the last figure while a session is being written or a
  check fails, instead of blanking it or briefly showing an older session's.
- Context tokens: skip an agent log line longer than 8 MiB instead of the whole
  session. VS Code chat logs accept lines up to their 32 MiB size limit.
- Context tokens: keep only token counts from VS Code chat logs in memory, and
  read at most 64 MiB of session logs per check, so a large backlog is caught up
  over the next checks instead of in one burst.
- Context tokens: retry a session log that failed to open, for example when too
  many files are open, instead of hiding that session until its log changes.
<!-- context-usage:end -->

<!-- context-usage:start -->
## 1.1.0

- Experimental, off by default: show how many tokens the latest Copilot, Claude,
  or Codex chat reply had in context. Turn on
  `copilotStatusBar.showContextUsage`. This reads local session logs, which
  contain your conversations; see the README for details. Tested on macOS only.
<!-- context-usage:end -->

## 1.0.0

- Update the extension description and icon.
- Extract quota parsing and formatting into testable modules and add unit
  tests and CI (#1).

## 0.1.0

- Show GitHub Copilot premium-request usage and the reset countdown in the
  status bar.
- Show plan, quota, reset, and update details in a quick pick.
- Highlight high usage at 75% and 90% thresholds.
- Support manual refresh, GitHub sign-in, diagnostics, and configurable refresh
  intervals.
