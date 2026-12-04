export interface QuotaSnapshot {
  planName: string;
  entitlement: number;
  unlimited: boolean;
  percentRemaining: number;
  percentUsed: number;
  overageEnabled: boolean;
  overageUsed: number;
  resetDate: Date | null;
  resetDateHasTime: boolean;
  capturedAt: Date;
}

export interface ContextUsage {
  usedTokens: number;
  // When the usage was recorded, in ms since the epoch; selection falls back to the file's mtime.
  at?: number;
}

export type ContextPoll =
  | { kind: "usage"; usage: ContextUsage | null }
  | { kind: "incomplete" };

export type DisplayMode = "Used" | "Remaining";

export type QuotaViewState =
  | { kind: "signedOut" }
  | { kind: "unavailable" }
  | { kind: "ok"; snapshot: QuotaSnapshot; stale: boolean };
