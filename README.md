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

The yellow threshold must be lower than the red one. If it is not, or a value is
not a whole number from 1 to 100, both thresholds use their defaults.

To open these settings, run **Copilot Status Bar: Open Settings**. Once a quota
is showing, you can also click the status bar item and choose **Change highlight
thresholds and other settings…**.

<!-- context-usage:start -->
## Context usage (experimental)

Context usage is not in the Marketplace release yet; it is available in a
development build (see [CONTRIBUTING.md](CONTRIBUTING.md)). Turn on
`copilotStatusBar.showContextUsage` (off by default) to add the size of the
latest chat context to the status bar:

`Premium 42% used · ctx 21.4k · resets 3d`

`ctx 21.4k` means the most recent model call had about 21,400 tokens in context.
Hover for the exact count. There is no percentage, because the logs do not
reliably record the model's limit.

It is the current context size, not a running total. It grows as a conversation
gets longer, and falls after a clear or compaction, or when a newer reply comes
from a smaller chat. It does not reach zero, because instructions and tool
definitions are part of every call.

**Which reply is shown.** The latest model call among this window's chats,
whichever chat you are looking at. For each kind of chat, the extension checks
the most recently written sessions until it finds three that report usage, and
shows the reply whose call finished last. The extension checks every 5 seconds, so the
figure changes after a reply is logged, not when you switch chats. A new chat
keeps showing the previous figure until its first reply, however old it is.

**What is counted**

| Chat | Tokens counted | Which sessions |
| --- | --- | --- |
| Copilot agent | input and output | started in a folder open in the window, including by Copilot CLI |
| Claude agent | input, including cached input, and output | VS Code's agent, for a folder open in the window |
| Codex agent | the call's total | VS Code's agent, for a folder open in the window |
| Other VS Code chat | prompt and output | the window's sessions; the reply whose call finished last |

The figure can differ from the context widget in the chat view. Widgets round
differently, and the Claude agent's widget appears to leave out cached tokens.

**When `ctx` is missing or looks wrong**

- It also appears when you are not signed in to GitHub or the quota is
  unavailable, next to `Sign in` or `Copilot —`.
- Agent sessions require a local folder open in the current window. VS Code chat
  sessions for the current window can still be read in an empty or remote window.
- Codex sessions are searched only in the 30 most recent day folders, counting
  days with no session.
- When you go back to an older session, its figure can take up to a minute to
  appear. Only the most recent sessions are checked every 5 seconds.
- Tool data moved with a custom home directory is not found. A tool directory
  that is a symlink, such as a `~/.claude` managed by stow or chezmoi, is
  followed, but a session log or folder inside it that links somewhere else is
  ignored, as is anything that is not a regular file.
- An agent session started through a symlinked path, such as `~/dev/app` where
  `~/dev` links to `/Volumes/x/dev`, matches a window opened on that same
  symlinked path, but not one opened on the real path. A session started on the
  real path matches a window opened on either. The session's folder is
  compared as case-sensitive text and is never looked up on disk. A session
  recorded with a different spelling can be skipped on a case-insensitive volume.
- The reader skips agent logs larger than 512 MiB and VS Code chat session logs larger
  than 32 MiB. In an agent log, a single line longer than 8 MiB, such as a large
  tool result, is skipped and the rest of the log is still read.

**Support.** Context usage is available on macOS 11 and later, and on Linux with
access to `/proc/self/fd`. Quota and reset countdown remain available on Windows
and other platforms. Context usage relies on internal log formats that VS Code,
Copilot, Claude, and Codex can change without notice. See
[Privacy and security](#privacy-and-security) for what is read.
<!-- context-usage:end -->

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
<!-- context-usage:start -->
- Only if you turn on `showContextUsage`, the extension reads VS Code's local
  chat session logs for the current window, and Copilot agent session logs in
  `~/.copilot/session-state` (shared with Copilot CLI) to find those started in
  an open folder, and Claude session logs for open folders under
  `~/.claude/projects` (shared with Claude Code) and Codex session logs under
  `~/.codex/sessions` (shared with Codex). Those files contain your conversations; the extension takes token counts from them and
  does not log, store, or send their contents. To tell sessions apart it also
  opens the start of session logs that may belong to other folders: every
  Copilot and Codex session, and Claude sessions in a project directory whose
  name another folder shares. Between checks it keeps token counts, times, session log paths and
  folder paths in memory, never conversation text.
<!-- context-usage:end -->
- Dependabot groups version updates for the Stryker mutation-testing packages, including major versions.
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
