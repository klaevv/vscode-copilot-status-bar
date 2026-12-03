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
  // Milliseconds since the epoch.
  at?: number;
}

export type DisplayMode = "Used" | "Remaining";

export type QuotaViewState =
  | { kind: "signedOut" }
  | { kind: "unavailable" }
  | { kind: "ok"; snapshot: QuotaSnapshot; stale: boolean };
