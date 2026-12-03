// Shared data shapes of the pure core.

export interface QuotaSnapshot {
  planName: string;
  entitlement: number;
  unlimited: boolean;
  percentRemaining: number;
  percentUsed: number;
  overageEnabled: boolean;
  overageUsed: number;
  resetDate: Date | null;
  // False when resetDate was derived from a date-only field (no time-of-day is meaningful).
  resetDateHasTime: boolean;
  capturedAt: Date;
}

export interface ContextUsage {
  usedTokens: number;
  // When the model call happened, in ms since the epoch, if the log says.
  at?: number;
}

export type DisplayMode = "Used" | "Remaining";

export type QuotaViewState =
  | { kind: "signedOut" }
  | { kind: "unavailable" }
  | { kind: "ok"; snapshot: QuotaSnapshot; stale: boolean };
