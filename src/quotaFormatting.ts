import { ContextUsage, DisplayMode, QuotaSnapshot } from "./types";

export function percentUsed(percentRemaining: number): number {
  if (!Number.isFinite(percentRemaining)) return 0;
  return Math.round(Math.min(100, Math.max(0, 100 - percentRemaining)));
}

export function formatQuotaUsage(snapshot: QuotaSnapshot, displayMode: DisplayMode): string {
  if (snapshot.unlimited) return "Unlimited";
  if (displayMode === "Remaining") {
    return `${100 - snapshot.percentUsed}% remaining`;
  }
  return `${snapshot.percentUsed}% used`;
}

export function formatTokenCount(tokens: number): string {
  if (tokens < 1000) return `${Math.round(tokens)}`;
  const thousands = Math.round(tokens / 100) / 10;
  if (thousands < 1000) return `${thousands}k`;
  return `${Math.round(tokens / 100_000) / 10}M`;
}

export function formatContextUsage({ usedTokens }: ContextUsage): string {
  return `ctx ${formatTokenCount(usedTokens)}`;
}

export function formatDuration(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return "0m";
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  if (days > 0) return `${days}d`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

export function resetText(
  resetDate: Date | null,
  resetDateHasTime: boolean,
  nowMs = Date.now(),
): string {
  if (!resetDate || !Number.isFinite(resetDate.getTime())) return "unknown";
  if (!resetDateHasTime) {
    const endOfDayUtc = Date.UTC(
      resetDate.getUTCFullYear(),
      resetDate.getUTCMonth(),
      resetDate.getUTCDate() + 1,
    );
    return formatDuration(Math.max(0, Math.floor((endOfDayUtc - nowMs) / 1000)));
  }
  const seconds = Math.max(0, Math.floor((resetDate.getTime() - nowMs) / 1000));
  return formatDuration(seconds);
}

export function formatResetDate(resetDate: Date, resetDateHasTime: boolean): string {
  return resetDateHasTime
    ? resetDate.toLocaleString()
    : resetDate.toLocaleDateString(undefined, { timeZone: "UTC" });
}

export interface Thresholds {
  warning: number;
  error: number;
}

export type Highlight = "error" | "warning" | "none";

export const DEFAULT_THRESHOLDS: Thresholds = { warning: 80, error: 90 };

function isPercent(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100;
}

export function resolveThresholds(warning: unknown, error: unknown): Thresholds {
  if (!isPercent(warning) || !isPercent(error) || warning >= error) return DEFAULT_THRESHOLDS;
  return { warning, error };
}

export function highlightFor(percentUsed: number, { warning, error }: Thresholds): Highlight {
  if (percentUsed >= error) return "error";
  if (percentUsed >= warning) return "warning";
  return "none";
}
