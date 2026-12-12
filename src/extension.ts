import * as vscode from "vscode";
import { createContextReader } from "./contextReader";
import { supportsContextUsage } from "./logFiles";
import { readLatestQuota, signIn } from "./quotaClient";
import { DEFAULT_THRESHOLDS, resolveThresholds, Thresholds } from "./quotaFormatting";
import { intervalInputError, intervalMs, nextQuotaViewState } from "./quotaRefresh";
import { createUsageQuickPickItems, StatusBar } from "./statusBar";
import { ContextDisplay, ContextPoll, ContextStatus, DisplayMode, QuotaViewState } from "./types";

let timer: NodeJS.Timeout | undefined;
let countdownTimer: NodeJS.Timeout | undefined;
let active: { statusBar: StatusBar; output: vscode.OutputChannel } | undefined;
let quotaViewState: QuotaViewState = { kind: "unavailable" };
let displayMode: DisplayMode = "Used";
let thresholds: Thresholds = DEFAULT_THRESHOLDS;
let contextTimer: NodeJS.Timeout | undefined;
let lastContext: ContextDisplay | null = null;
let lastUndatedFile: string | undefined;
let contextStatus: ContextStatus | undefined;
let contextReading = false;
let activeContextPoll: (() => Promise<void>) | undefined;
let statusBarShown = false;
const CONTEXT_POLL_MS = 5000;

const REFRESH_INTERVAL = { minSeconds: 60, defaultSeconds: 300 };
const COUNTDOWN_INTERVAL = { minSeconds: 15, defaultSeconds: 60 };

function getConfig() {
  const c = vscode.workspace.getConfiguration("copilotStatusBar");
  return {
    refreshIntervalSeconds: c.get<unknown>("refreshIntervalSeconds", 300),
    countdownUpdateIntervalSeconds: c.get<unknown>("countdownUpdateIntervalSeconds", 60),
  };
}

function readDisplayMode(): DisplayMode {
  const mode = vscode.workspace.getConfiguration("copilotStatusBar").get<string>("displayMode");
  return mode === "Remaining" ? "Remaining" : "Used";
}

function readThresholds(): Thresholds {
  const c = vscode.workspace.getConfiguration("copilotStatusBar");
  return resolveThresholds(
    c.get<unknown>("yellowThresholdPercent", DEFAULT_THRESHOLDS.yellow),
    c.get<unknown>("redThresholdPercent", DEFAULT_THRESHOLDS.red),
  );
}

function restartContextPolling(context: vscode.ExtensionContext) {
  if (contextTimer) clearInterval(contextTimer);
  contextTimer = undefined;
  activeContextPoll = undefined;
  lastContext = null;
  lastUndatedFile = undefined;
  const enabled = vscode.workspace.getConfiguration("copilotStatusBar").get("showContextUsage") === true;
  const supported = enabled && supportsContextUsage();
  contextStatus = supported ? "waiting" : enabled ? "unsupported" : undefined;
  renderContext();
  if (!supported) return;

  const readContextUsage = createContextReader(context);
  contextTimer = setInterval(() => {
    if (contextReading) markContextIncomplete();
    else void poll();
  }, CONTEXT_POLL_MS);
  activeContextPoll = poll;
  if (!contextReading) void poll();

  async function poll() {
    contextReading = true;
    const result = await readContextUsage(() => activeContextPoll === poll).catch((): ContextPoll => ({ kind: "incomplete" }));
    contextReading = false;
    if (activeContextPoll !== poll) {
      void activeContextPoll?.();
      return;
    }
    if (result.kind === "incomplete") {
      markContextIncomplete(result.usage, result.undatedFile);
      return;
    }
    if (result.kind === "unsupported") {
      clearInterval(contextTimer);
      contextTimer = undefined;
      activeContextPoll = undefined;
      contextStatus = "unsupported";
      renderContext();
      return;
    }
    const usage = result.usage;
    const status = usage ? undefined : "waiting";
    if (status === contextStatus && !lastContext?.stale &&
        usage?.usedTokens === lastContext?.usedTokens &&
        usage?.at === lastContext?.at && usage?.source === lastContext?.source &&
        result.undatedFile === lastUndatedFile) return;
    lastContext = usage;
    lastUndatedFile = result.undatedFile;
    contextStatus = status;
    renderContext();
  }
}

function isSameSessionRecount(fallback: ContextDisplay | undefined, undatedFile: string | undefined): boolean {
  return fallback !== undefined && lastContext !== null && undatedFile !== undefined &&
    fallback.at === undefined && lastContext.at === undefined &&
    fallback.source === lastContext.source && undatedFile === lastUndatedFile &&
    fallback.usedTokens !== lastContext.usedTokens;
}

function markContextIncomplete(fallback?: ContextDisplay, undatedFile?: string) {
  const hasNewerReply = fallback?.at !== undefined && fallback.at > (lastContext?.at ?? -Infinity);
  const recounted = isSameSessionRecount(fallback, undatedFile);
  if (!hasNewerReply && !recounted && (lastContext?.stale || (contextStatus === "unavailable" && !fallback))) return;
  const usage = hasNewerReply || recounted ? fallback : lastContext ?? fallback;
  if (usage) lastContext = { ...usage, stale: true };
  if (usage === fallback) lastUndatedFile = undatedFile;
  contextStatus = "unavailable";
  renderContext();
}

async function refresh() {
  const activation = active;
  if (!activation) return;
  try {
    const result = await readLatestQuota();
    if (active !== activation) return;
    quotaViewState = nextQuotaViewState(quotaViewState, result);
    renderQuota();
  } catch (err) {
    if (active !== activation) return;
    activation.output.appendLine(`[${new Date().toLocaleTimeString()}] refresh failed: ${err instanceof Error ? err.message : String(err)}`);
    quotaViewState = nextQuotaViewState(quotaViewState, { kind: "error" });
    renderQuota();
  }
}

function renderQuota() {
  if (!active) return;
  active.statusBar.update(quotaViewState, displayMode, lastContext, thresholds, contextStatus);
  statusBarShown = true;
}

function renderContext() {
  if (statusBarShown || lastContext) renderQuota();
}

function tickCountdown() {
  if (quotaViewState.kind === "ok") renderQuota();
}

function restartTimer() {
  if (timer) clearInterval(timer);
  const cfg = getConfig();
  timer = setInterval(() => void refresh(), intervalMs(cfg.refreshIntervalSeconds, REFRESH_INTERVAL));
}

function restartCountdownTimer() {
  if (countdownTimer) clearInterval(countdownTimer);
  const cfg = getConfig();
  countdownTimer = setInterval(tickCountdown, intervalMs(cfg.countdownUpdateIntervalSeconds, COUNTDOWN_INTERVAL));
}

async function showUsage() {
  if (quotaViewState.kind !== "ok") {
    await vscode.window.showInformationMessage(
      "No Copilot quota yet. Sign in to GitHub and refresh.",
    );
    return;
  }
  const picked = await vscode.window.showQuickPick(createUsageQuickPickItems(quotaViewState.snapshot, displayMode), {
    title: "Copilot Quota",
    placeHolder: "Premium request quota",
  });
  if (picked?.action === "setRefreshInterval") {
    await setRefreshInterval();
  }
  if (picked?.action === "openSettings") {
    await openSettings();
  }
}

async function openSettings() {
  await vscode.commands.executeCommand("workbench.action.openSettings", "@ext:Appforge.vscode-copilot-status-bar");
}

async function handleSignIn() {
  const activation = active;
  if (!activation) return;
  try {
    await signIn();
  } catch {
    if (active === activation) {
      activation.output.appendLine(`[${new Date().toLocaleTimeString()}] GitHub sign-in did not complete.`);
    }
    return;
  }
  if (active === activation) await refresh();
}

const REFRESH_INTERVAL_PRESETS_SECONDS = [60, 300, 600, 900, 1800, 3600];

function formatIntervalLabel(seconds: number): string {
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

async function setRefreshInterval() {
  const cfg = getConfig();
  const picked = await vscode.window.showQuickPick(
    [
      ...REFRESH_INTERVAL_PRESETS_SECONDS.map((seconds) => ({
        label: formatIntervalLabel(seconds),
        description: seconds === cfg.refreshIntervalSeconds ? "current" : undefined,
        seconds,
      })),
      { label: "Custom…", description: undefined, seconds: undefined },
    ],
    { title: "Copilot Status Bar: Refresh Interval", placeHolder: "How often to refresh the Copilot quota from GitHub" },
  );
  if (!picked) return;

  let seconds = picked.seconds;
  if (seconds === undefined) {
    const input = await vscode.window.showInputBox({
      title: "Refresh interval in seconds",
      value: String(cfg.refreshIntervalSeconds),
      validateInput: (v) => intervalInputError(v, REFRESH_INTERVAL),
    });
    if (!input) return;
    seconds = Number(input);
  }

  await vscode.workspace.getConfiguration("copilotStatusBar").update("refreshIntervalSeconds", seconds, vscode.ConfigurationTarget.Global);
}

export function activate(context: vscode.ExtensionContext) {
  displayMode = readDisplayMode();
  thresholds = readThresholds();
  const statusBar = new StatusBar();
  const output = vscode.window.createOutputChannel("Copilot Status Bar");
  active = { statusBar, output };
  context.subscriptions.push(statusBar, output);

  context.subscriptions.push(
    vscode.commands.registerCommand("copilotStatusBar.refresh", refresh),
    vscode.commands.registerCommand("copilotStatusBar.showUsage", showUsage),
    vscode.commands.registerCommand("copilotStatusBar.signIn", handleSignIn),
    vscode.commands.registerCommand("copilotStatusBar.showLog", () => output.show()),
    vscode.commands.registerCommand("copilotStatusBar.setRefreshInterval", setRefreshInterval),
    vscode.commands.registerCommand("copilotStatusBar.openSettings", openSettings),
  );

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("copilotStatusBar.showContextUsage")) {
        restartContextPolling(context);
      }
      if (e.affectsConfiguration("copilotStatusBar.displayMode")) {
        displayMode = readDisplayMode();
        tickCountdown();
      }
      if (
        e.affectsConfiguration("copilotStatusBar.yellowThresholdPercent") ||
        e.affectsConfiguration("copilotStatusBar.redThresholdPercent")
      ) {
        thresholds = readThresholds();
        tickCountdown();
      }
      if (
        !e.affectsConfiguration("copilotStatusBar.refreshIntervalSeconds") &&
        !e.affectsConfiguration("copilotStatusBar.countdownUpdateIntervalSeconds")
      ) return;
      restartTimer();
      restartCountdownTimer();
      void refresh();
    }),
  );

  context.subscriptions.push(
    vscode.authentication.onDidChangeSessions((e) => {
      if (e.provider.id === "github") void refresh();
    }),
  );

  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => restartContextPolling(context)));

  restartTimer();
  restartCountdownTimer();
  restartContextPolling(context);
  void refresh();
}

export function deactivate() {
  const activation = active;
  active = undefined;
  clearInterval(timer);
  clearInterval(countdownTimer);
  clearInterval(contextTimer);
  timer = undefined;
  countdownTimer = undefined;
  contextTimer = undefined;
  activeContextPoll = undefined;
  quotaViewState = { kind: "unavailable" };
  lastContext = null;
  contextStatus = undefined;
  statusBarShown = false;
  activation?.statusBar.dispose();
}
