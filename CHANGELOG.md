# Changelog

## Unreleased

## 1.3.0

- The threshold settings are renamed after the colors they set:
  `copilotStatusBar.warningThresholdPercent` is now
  `copilotStatusBar.yellowThresholdPercent` and
  `copilotStatusBar.errorThresholdPercent` is now
  `copilotStatusBar.redThresholdPercent`. A value set under an old name is
  ignored, so set it again under the new one.
- Reach the settings from the status bar: the quota picker has a **Change
  highlight thresholds and other settings…** entry, and there is a new
  **Copilot Status Bar: Open Settings** command.

## 1.2.0

- Choose the percentage of quota used at which the status bar turns yellow and
  red with `copilotStatusBar.warningThresholdPercent` and
  `copilotStatusBar.errorThresholdPercent`. They default to 80 and 90, so the
  yellow warning now starts at 80% used instead of 75%.
- The reset countdown shows days alone (`3d`) when a day or more remains, and
  hours and minutes (`5h 12m`) only inside the last day, so the status bar is
  more compact.
- A refresh or countdown interval setting that is not a number, or is larger
  than a day, no longer makes the timer fire about every millisecond.
- The **Show Usage** command is now **Show Quota**, and settings and tooltips
  use the same words for the quota throughout.

<!-- context-usage:start -->
- Experimental, off by default, and left out of the Marketplace package until
  it is ready: show how many tokens the latest Copilot, Claude, or Codex chat
  reply had in context. Available in a development build with
  `copilotStatusBar.showContextUsage` turned on. It reads local session logs,
  which contain your conversations; see the README.
<!-- context-usage:end -->

## 1.1.0

- Choose whether the status bar shows the percentage of premium requests used
  or remaining with `copilotStatusBar.displayMode`. The 75% and 90% warnings
  follow usage in either mode (#3).
- Log a failed quota request as its status and a category, such as
  `429 rate limited`, instead of the start of the response body, and log a
  response that is not JSON without quoting it (#6).
- Show the plan name in the tooltip as plain text, so a link or image in it
  does not render (#7).
- Ship the extension as one bundled file, and shrink the package from 1.1 MB
  to under 50 KB with a smaller icon.
- Releases are now built and published by GitHub Actions, with a build
  provenance attestation and a checksum on each GitHub release; see
  [Checking a release](https://github.com/klaevv/vscode-copilot-status-bar/blob/main/RELEASING.md#checking-a-release).
  Report vulnerabilities privately; see
  [SECURITY.md](https://github.com/klaevv/vscode-copilot-status-bar/blob/main/SECURITY.md).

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
