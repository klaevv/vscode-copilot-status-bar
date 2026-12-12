# Copilot Status Bar

**How much GitHub Copilot quota do you have left? When does it reset?**

See your premium request usage and reset countdown right in the VS Code
status bar. Lightweight inline plugin keeps the quota and context usage always visible.

`Premium 42% used · resets 3d`, or with context enabled, `Premium 42% used · ctx 21.4k · resets 3d`

- **See what’s left.** Show the percentage used or remaining, alongside the
  time until your quota resets.
- **Get a heads-up before you hit the limit.** The status bar turns yellow
  at 80% used and red at 90%. Both thresholds are configurable.
- **See how much context your last reply used.** On macOS and Linux, enable
  the optional `ctx 21.4k` indicator to see the approximate context token
  count for the latest supported reply in your workspace. Hover for details.

**Safe by design.** Quota is the only part that uses the network: the extension
calls `api.github.com` with the GitHub session you already have in VS Code.
Context usage is fully offline. It stays off until you enable it in settings,
then reads session logs on your machine and extracts token counts only. It does
not upload chat text, log content, or context numbers anywhere, and it sends no
telemetry. More detail is in [Privacy and security](#privacy-and-security).

Click the status bar to see your plan details, refresh your quota, or open
settings.

**[Install Copilot Status Bar](https://marketplace.visualstudio.com/items?itemName=Appforge.vscode-copilot-status-bar)**

## Features

- **Quota in the status bar** — Refreshes on a timer you set. The reset countdown
  updates without calling GitHub again between refreshes.
- **Optional context count** — Enable `copilotStatusBar.showContextUsage` to add
  `ctx 21.4k` beside the quota. The extension reads **local** chat and agent logs
  only; it does not send token counts to GitHub or anywhere else.
- **Same workspace you have open** — VS Code chat for that folder, plus Copilot,
  Claude, and Codex agent sessions linked to it. With no folder open, it uses
  VS Code’s empty-window chat logs.
- **Warnings** — Yellow and red when you cross your chosen usage percentages.
- **Stale label** — If some logs cannot be read, the last good count may stay
  visible with **(stale)**.

## Getting started

1. Install **Copilot Status Bar** from the VS Code Marketplace.
2. Sign in to GitHub with the account that has Copilot.
3. After startup, the quota shows on the **left** of the status bar.

If it says **Sign in**, click it or run **Copilot Status Bar: Sign In to GitHub**.

**Show context tokens (optional)**

4. In **User Settings**, set `copilotStatusBar.showContextUsage` to **true**, or
   run **Copilot Status Bar: Open Settings** and turn it on.
5. Send a chat reply (or use a supported agent) so the usage is saved on disk.
   The `ctx …` text usually appears within a few seconds.

## How quota works

The extension uses your VS Code GitHub login (`user:email`) and requests quota
from `https://api.github.com/copilot_internal/user`. GitHub does not document
this API; it may change or stop working.

Use **Copilot Status Bar: Sign In to GitHub** to sign in or pick another account.

## Settings

| Setting                                           | Default | Description                                                                         |
| ------------------------------------------------- | ------- | ----------------------------------------------------------------------------------- |
| `copilotStatusBar.refreshIntervalSeconds`         | `300`   | How often to refresh the Copilot quota from GitHub.                                 |
| `copilotStatusBar.countdownUpdateIntervalSeconds` | `60`    | How often the reset countdown ticks, without making a network request.              |
| `copilotStatusBar.displayMode`                    | `Used`  | Show the percentage of quota used (`Used`) or remaining (`Remaining`).              |
| `copilotStatusBar.yellowThresholdPercent`         | `80`    | Whole percent of quota used (1–100) at which the status bar turns yellow.           |
| `copilotStatusBar.redThresholdPercent`            | `90`    | Whole percent of quota used (1–100) at which the status bar turns red.              |
| `copilotStatusBar.showContextUsage`               | `false` | Show the latest reply’s context token count. Reads local session logs when enabled. |

Yellow must be below red. Values must be whole numbers from 1 to 100. Otherwise
both thresholds reset to 80 and 90.

Open **Copilot Status Bar: Open Settings**, or use the status bar menu:
**Change highlight thresholds and other settings…**.

## Context usage

`ctx 21.4k` means about **21,400 tokens** in context for the latest supported
reply in this workspace—not the whole chat history. Hover for the exact count,
the source (VS Code chat, Copilot agent, Claude, or Codex), and the saved time.

The chat UI may show a different number. The status bar count can go **down**
after compaction or when a newer reply used fewer tokens. Changing chat tabs does
not change the number. A new chat may show no `ctx` until the first reply is saved.

**Where it works** — Context needs **macOS 11+** or **Linux** (with
`/proc/self/fd`). On **Windows**, quota and reset still work; `ctx` is not shown.

**Privacy** — With `showContextUsage` turned on, the extension reads log files on
your machine. See [Privacy and security](#privacy-and-security). It does not log
or upload conversation text.

### More detail

- Checks for new data about every **five seconds**; looks back through older
  sessions about once a minute.
- Ignores chat logs over 32 MiB and agent logs over 512 MiB. Stops reading a file
  if it makes no progress for **five seconds**.
- May show **(stale)** when some sessions could not be checked (for example, more
  than 4,096 files in one search folder).
- Log layouts can change when VS Code or an agent updates.

For VS Code chat, the count comes from the context field in the log when
available. For the Copilot agent, it uses input and output tokens from the main
agent call in the log.

## Commands

| Command                                      | Description                                                         |
| -------------------------------------------- | ------------------------------------------------------------------- |
| **Copilot Status Bar: Refresh**              | Refresh the quota and update the status bar.                        |
| **Copilot Status Bar: Show Quota**           | Show the quota summary quick-pick.                                  |
| **Copilot Status Bar: Sign In to GitHub**    | Prompt a GitHub sign-in if needed.                                  |
| **Copilot Status Bar: Show Log**             | Open diagnostic output for the latest refresh failures.             |
| **Copilot Status Bar: Set Refresh Interval** | Choose how often the quota is refreshed.                            |
| **Copilot Status Bar: Open Settings**        | Open this extension's settings, including the highlight thresholds. |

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
- **Values are marked stale:** the last good quota value is still shown because
  the latest refresh failed. Check the log and your network.
- **No `ctx`:** enable `showContextUsage`, use macOS or Linux, and save at least
  one supported reply in this workspace.

For bugs and support requests, use the [GitHub issue tracker](https://github.com/klaevv/vscode-copilot-status-bar/issues).

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) to set up, check, and propose a change,
and the [architecture and code guidelines](ARCHITECTURE.md) for invariants,
module boundaries, and test expectations.

## Limitations

- Relies on an undocumented GitHub API; may break without notice.
- Requires a GitHub account signed in with Copilot access.
- Only shows the premium/chat request quota window (not completions quota).
- Context usage depends on local session log formats and is unavailable on Windows.
