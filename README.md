# Copilot Status Bar

A focused VS Code extension that keeps your GitHub Copilot premium-request
quota and reset countdown visible in the status bar.

## Features

- See the percentage of premium requests used or remaining and the time until reset,
  shown as days alone from a day out and as hours and minutes inside the last day.
- Click the status bar item for plan, quota, reset, and last-updated details.
- Get a yellow status bar at 80% used and a red one at 90% used in either display
  mode, or move those thresholds with the settings below.
- Keep the countdown current without making extra network requests.
- Optionally show the latest reply’s context token count beside the quota.
- Reuse your existing VS Code GitHub sign-in, with an explicit sign-in command
  available when needed.

## Getting started

1. Install **Copilot Status Bar** from the VS Code Marketplace.
2. Make sure the GitHub account with your Copilot subscription is signed in to
   VS Code.
3. The quota appears in the left side of the status bar after startup.

If the status bar says **Sign in**, click it or run **Copilot Status Bar: Sign
In to GitHub** from the Command Palette.

## How it works

The extension silently reuses your VS Code GitHub session with the `user:email`
scope. It uses that session’s access token to request quota directly from
`https://api.github.com/copilot_internal/user`. To open a sign-in prompt, run
**Copilot Status Bar: Sign In to GitHub**.

The quota endpoint is an undocumented GitHub API and can change or stop working
without notice.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `copilotStatusBar.refreshIntervalSeconds` | `300` | How often to refresh the Copilot quota from GitHub. |
| `copilotStatusBar.countdownUpdateIntervalSeconds` | `60` | How often the reset countdown ticks, without making a network request. |
| `copilotStatusBar.displayMode` | `Used` | Show the percentage of quota used (`Used`) or remaining (`Remaining`). |
| `copilotStatusBar.yellowThresholdPercent` | `80` | Whole percent of quota used (1–100) at which the status bar turns yellow. |
| `copilotStatusBar.redThresholdPercent` | `90` | Whole percent of quota used (1–100) at which the status bar turns red. |
| `copilotStatusBar.showContextUsage` | `false` | Show the latest reply’s context token count. Reads local session logs when enabled. |

The yellow threshold must be lower than the red one. If it is not, or a value is
not a whole number from 1 to 100, both thresholds use their defaults.

To open these settings, run **Copilot Status Bar: Open Settings**. Once a quota
is showing, you can also click the status bar item and choose **Change highlight
thresholds and other settings…**.

## Context usage

Turn on `copilotStatusBar.showContextUsage` in User Settings. It is off by default.

`Premium 42% used · ctx 21.4k · resets 3d`

`ctx 21.4k` means the latest supported reply in the workspace used about
21,400 context tokens. Hover for the exact count, source, and recorded reply
time. The count describes one model call and can fall after compaction or
when a newer reply comes from a smaller chat. The chat widget may show a
different figure when it uses a different token breakdown or rounding.

The feature checks every five seconds for saved usage from VS Code chat,
Copilot, Claude, and Codex. It matches agent sessions to open local folders.
In a desktop window without a folder, it checks VS Code’s shared empty-window
chat logs.
It checks older sessions again during a full scan about once a minute.
A full scan drops sessions that have left the scanned folders or days.
Switching chats does not move the figure. A new chat can have no saved usage
until its first reply. A stale label means some sessions could not be checked.
The best verified count can still update as readable sessions record newer replies,
or as a recorded reply without a time is recounted in the same session file.

Context usage requires macOS 11 or later or Linux with
access to `/proc/self/fd`. Quota and reset countdown remain available on other
platforms. Context usage reads internal log formats that can change with editor
or agent updates. Moved tool homes are unavailable. The reader skips chat
logs over 32 MiB and agent logs over 512 MiB.
Discovery checks up to 4,096 directory entries per source. When it reaches
that limit, it can show an observed count marked stale.
Filesystem operations are set aside after five seconds without progress. The reader
continues checking accessible sessions while it has a free I/O slot.
The chat count prefers the producer's context field. The Copilot agent count
uses input and output tokens from its recorded main-agent model call.

## Commands

| Command | Description |
| --- | --- |
| **Copilot Status Bar: Refresh** | Refresh the quota and update the status bar. |
| **Copilot Status Bar: Show Quota** | Show the quota summary quick-pick. |
| **Copilot Status Bar: Sign In to GitHub** | Prompt a GitHub sign-in if needed. |
| **Copilot Status Bar: Show Log** | Open diagnostic output for the latest refresh failures. |
| **Copilot Status Bar: Set Refresh Interval** | Choose how often the quota is refreshed. |
| **Copilot Status Bar: Open Settings** | Open this extension's settings, including the highlight thresholds. |

## Privacy and security

- Authentication is handled by VS Code's built-in GitHub authentication
  provider with the `user:email` scope.
- Access tokens are held in memory only and are never written to disk.
- Requests are sent only to `https://api.github.com`.
- The extension collects no analytics or telemetry.
- The log records a failed quota request as its status and a category, or a
  fixed message such as "could not be read as JSON", never response text.
- With `showContextUsage` turned on, the extension reads local VS Code chat
  session logs and agent logs under `~/.copilot/session-state`,
  `~/.claude/projects`, and `~/.codex/sessions`. These files contain
  conversations. To match agent sessions to open folders, the extension reads
  bounded prefixes of some logs from other folders to inspect their headers.
  Those prefixes can contain conversation content. Between checks it retains validated
  token counts, times, paths, and file metadata in memory. Conversation
  content is never logged, saved by the extension, or sent over the network.
- The repository's release preparation workflow uses a repository-scoped GitHub App to merge verified version-bump PRs and create release tags. Publishing requires maintainer approval. See [Releasing](RELEASING.md).
- Report a vulnerability privately; see [SECURITY.md](SECURITY.md).

## Troubleshooting

- **Sign in is shown:** run **Copilot Status Bar: Sign In to GitHub** and choose
  the GitHub account that has Copilot access.
- **Copilot — is shown:** run **Copilot Status Bar: Show Log** for the failure
  status or reason, then try **Copilot Status Bar: Refresh**.
- **Values are marked stale:** the last successful value is being kept visible
  because a refresh failed. Check the log and your network connection.

For bugs and support requests, use the [GitHub issue tracker](https://github.com/klaevv/vscode-copilot-status-bar/issues).

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) to set up, check, and propose a change,
and the [architecture and code guidelines](ARCHITECTURE.md) for invariants,
module boundaries, and test expectations.

## Limitations

- Relies on an undocumented GitHub API; may break without notice.
- Requires a GitHub account signed in with Copilot access.
- Only shows the premium/chat request quota window (not completions quota).
