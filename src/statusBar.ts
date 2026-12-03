import * as vscode from "vscode";
import { formatContextUsage, formatResetDate, formatQuotaUsage, resetText } from "./quotaFormatting";
import { ContextUsage, DisplayMode, QuotaSnapshot, QuotaViewState } from "./types";

// Renders the view state into the status bar item, tooltip, and quick pick.
// Remote strings are appended as literal text.

const STATUS_BAR_PRIORITY = 100;
const WARNING_THRESHOLD = 75;
const ERROR_THRESHOLD = 90;

export class StatusBar {
  private item: vscode.StatusBarItem;

  constructor() {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, STATUS_BAR_PRIORITY);
  }

  dispose() {
    this.item.dispose();
  }

  update(state: QuotaViewState, displayMode: DisplayMode, context: ContextUsage | null) {
    switch (state.kind) {
      case "signedOut":
        this.item.text = `$(github) Sign in${contextSegment(context)}`;
        this.item.tooltip = `Sign in to GitHub to show Copilot premium request quota.${contextLine(context)}`;
        this.item.command = "copilotStatusBar.signIn";
        this.item.backgroundColor = undefined;
        break;
      case "unavailable":
        this.item.text = `$(github) Copilot —${contextSegment(context)}`;
        this.item.tooltip = `Copilot quota unavailable. Run 'Copilot Status Bar: Show Log' for details, or click to retry.${contextLine(context)}`;
        this.item.command = "copilotStatusBar.refresh";
        this.item.backgroundColor = undefined;
        break;
      case "ok":
        this.renderSnapshot(state.snapshot, state.stale, displayMode, context);
        break;
    }
    this.item.show();
  }

  private renderSnapshot(
    snapshot: QuotaSnapshot,
    stale: boolean,
    displayMode: DisplayMode,
    context: ContextUsage | null,
  ) {
    const label = formatQuotaUsage(snapshot, displayMode);
    const staleSuffix = stale ? " (stale)" : "";
    this.item.text = `$(github) Premium ${label}${staleSuffix}${contextSegment(context)} · resets ${resetText(snapshot.resetDate, snapshot.resetDateHasTime)}`;
    this.item.tooltip = renderTooltip(snapshot, stale, label, context);
    this.item.command = "copilotStatusBar.showUsage";

    if (!snapshot.unlimited) {
      const used = snapshot.percentUsed;
      if (used >= ERROR_THRESHOLD) {
        this.item.backgroundColor = new vscode.ThemeColor("statusBarItem.errorBackground");
      } else if (used >= WARNING_THRESHOLD) {
        this.item.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
      } else {
        this.item.backgroundColor = undefined;
      }
    } else {
      this.item.backgroundColor = undefined;
    }
  }
}

// The context figure does not depend on GitHub, so every state shows it.
function contextSegment(context: ContextUsage | null): string {
  return context ? ` · ${formatContextUsage(context)}` : "";
}

function contextLine(context: ContextUsage | null): string {
  return context ? `\n\nLatest reply context: ${context.usedTokens.toLocaleString()} tokens` : "";
}

function renderTooltip(
  snapshot: QuotaSnapshot,
  stale: boolean,
  usage: string,
  context: ContextUsage | null,
): vscode.MarkdownString {
  const md = new vscode.MarkdownString(undefined, true);
  md.appendMarkdown("**Copilot premium request quota**\n\n");
  // planName comes from GitHub: as text, a link or image in it stays inert.
  md.appendMarkdown("Plan: ").appendText(snapshot.planName).appendMarkdown("\n\n");
  if (snapshot.unlimited) {
    md.appendMarkdown("Unlimited quota\n\n");
  } else {
    md.appendMarkdown(`${usage} of ${snapshot.entitlement}\n\n`);
  }
  if (snapshot.overageUsed > 0) {
    md.appendMarkdown(`Overage used: ${snapshot.overageUsed} (${snapshot.overageEnabled ? "enabled" : "disabled"})\n\n`);
  }
  md.appendMarkdown(
    snapshot.resetDate ? `Resets: ${formatResetDate(snapshot.resetDate, snapshot.resetDateHasTime)}\n\n` : "Reset date unknown\n\n",
  );
  if (context) md.appendMarkdown(`${contextLine(context).trim()}\n\n`);
  if (stale) {
    md.appendMarkdown("_Last refresh failed — showing most recently known values._\n\n");
  }
  md.appendMarkdown(`*Updated: ${snapshot.capturedAt.toLocaleString()}*`);
  return md;
}

export interface UsageQuickPickItem extends vscode.QuickPickItem {
  action?: "setRefreshInterval";
}

export function createUsageQuickPickItems(
  snapshot: QuotaSnapshot,
  displayMode: DisplayMode,
): UsageQuickPickItem[] {
  const usage = formatQuotaUsage(snapshot, displayMode);
  const reset = snapshot.resetDate ? formatResetDate(snapshot.resetDate, snapshot.resetDateHasTime) : "unknown";
  return [
    {
      label: `$(github) Premium requests — ${usage}`,
      detail: `Plan: ${snapshot.planName} · Resets ${reset} · updated ${snapshot.capturedAt.toLocaleString()}`,
    },
    {
      label: "$(gear) Change refresh interval…",
      action: "setRefreshInterval",
    },
  ];
}
