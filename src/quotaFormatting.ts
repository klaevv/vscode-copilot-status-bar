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
  yellow: number;
  red: number;
}

export type Highlight = "red" | "yellow" | "none";

export const DEFAULT_THRESHOLDS: Thresholds = { yellow: 80, red: 90 };

function isPercent(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100;
}

export function resolveThresholds(yellow: unknown, red: unknown): Thresholds {
  if (!isPercent(yellow) || !isPercent(red) || yellow >= red) return DEFAULT_THRESHOLDS;
  return { yellow, red };
}

export function highlightFor(percentUsed: number, { yellow, red }: Thresholds): Highlight {
  if (percentUsed >= red) return "red";
  if (percentUsed >= yellow) return "yellow";
  return "none";
}
