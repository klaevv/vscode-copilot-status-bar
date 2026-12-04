import * as vscode from "vscode";
import { formatContextUsage, formatResetDate, formatQuotaUsage, highlightFor, resetText } from "./quotaFormatting";
import { ContextDisplay, ContextStatus, DisplayMode, QuotaSnapshot, QuotaViewState } from "./types";
import type { Thresholds } from "./quotaFormatting";

declare const CONTEXT_USAGE_BUILD: boolean | undefined;

const STATUS_BAR_PRIORITY = 100;
const HIGHLIGHT_COLORS = {
  red: "statusBarItem.errorBackground",
  yellow: "statusBarItem.warningBackground",
  none: undefined,
} as const;

export class StatusBar {
  private item: vscode.StatusBarItem;

  constructor() {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, STATUS_BAR_PRIORITY);
  }

  dispose() {
    this.item.dispose();
  }

  update(state: QuotaViewState, displayMode: DisplayMode, context: ContextDisplay | null, thresholds: Thresholds, contextStatus?: ContextStatus) {
    switch (state.kind) {
      case "signedOut":
        this.item.text = `$(github) Sign in${contextSegment(context)}`;
        this.item.tooltip = `Sign in to GitHub to show Copilot premium request quota.${contextLine(context, contextStatus)}`;
        this.item.command = "copilotStatusBar.signIn";
        this.item.backgroundColor = undefined;
        break;
      case "unavailable":
        this.item.text = `$(github) Copilot —${contextSegment(context)}`;
        this.item.tooltip = `Copilot quota unavailable. Run 'Copilot Status Bar: Show Log' for details, or click to retry.${contextLine(context, contextStatus)}`;
        this.item.command = "copilotStatusBar.refresh";
        this.item.backgroundColor = undefined;
        break;
      case "ok":
        this.renderSnapshot(state.snapshot, state.stale, displayMode, context, thresholds, contextStatus);
        break;
    }
    this.item.show();
  }

  private renderSnapshot(
    snapshot: QuotaSnapshot,
    stale: boolean,
    displayMode: DisplayMode,
    context: ContextDisplay | null,
    thresholds: Thresholds,
    contextStatus?: ContextStatus,
  ) {
    const label = formatQuotaUsage(snapshot, displayMode);
    const staleSuffix = stale ? " (stale)" : "";
    this.item.text = `$(github) Premium ${label}${staleSuffix}${contextSegment(context)} · resets ${resetText(snapshot.resetDate, snapshot.resetDateHasTime)}`;
    this.item.tooltip = renderTooltip(snapshot, stale, label, context, contextStatus);
    this.item.command = "copilotStatusBar.showUsage";

    const highlight = snapshot.unlimited ? "none" : highlightFor(snapshot.percentUsed, thresholds);
    const colorId = HIGHLIGHT_COLORS[highlight];
    this.item.backgroundColor = colorId ? new vscode.ThemeColor(colorId) : undefined;
  }
}

function contextSegment(context: ContextDisplay | null): string {
  if (typeof CONTEXT_USAGE_BUILD !== "undefined" && !CONTEXT_USAGE_BUILD) return "";
  return context ? ` · ${formatContextUsage(context)}${context.stale ? " (stale)" : ""}` : "";
}

function contextLine(context: ContextDisplay | null, status?: ContextStatus): string {
  if (typeof CONTEXT_USAGE_BUILD !== "undefined" && !CONTEXT_USAGE_BUILD) return "";
  if (context) {
    const label = context.stale ? "Last known reply context (stale)" : "Latest reply context";
    const source = context.source ? ` · ${context.source}` : "";
    const time = context.at === undefined ? "" : ` · ${new Date(context.at).toLocaleString()}`;
    return `\n\n${label}: ${context.usedTokens.toLocaleString()} tokens${source}${time}`;
  }
  const statusText: Record<ContextStatus, string> = {
    waiting: "Waiting for a supported reply with context usage.",
    unavailable: "Context usage is temporarily unavailable.",
    unsupported: "Context usage requires a supported platform and a local workspace.",
  };
  return status ? `\n\n${statusText[status]}` : "";
}

function renderTooltip(
  snapshot: QuotaSnapshot,
  stale: boolean,
  usage: string,
  context: ContextDisplay | null,
  contextStatus?: ContextStatus,
): vscode.MarkdownString {
  const md = new vscode.MarkdownString(undefined, true);
  md.appendMarkdown("**Copilot premium request quota**\n\n");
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
  const contextText = contextLine(context, contextStatus);
  if (contextText) md.appendMarkdown(`${contextText.trim()}\n\n`);
  if (stale) {
    md.appendMarkdown("_Last refresh failed — showing most recently known values._\n\n");
  }
  md.appendMarkdown(`*Updated: ${snapshot.capturedAt.toLocaleString()}*`);
  return md;
}

export interface UsageQuickPickItem extends vscode.QuickPickItem {
  action?: "setRefreshInterval" | "openSettings";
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
    {
      label: "$(settings-gear) Change highlight thresholds and other settings…",
      action: "openSettings",
    },
  ];
}
