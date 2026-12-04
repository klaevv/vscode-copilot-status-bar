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
  at?: number;
}

export type ContextSource = "VS Code chat" | "Copilot agent" | "Claude agent" | "Codex agent";

export interface ContextDisplay extends ContextUsage {
  source?: ContextSource;
  stale?: boolean;
}

export type ContextStatus = "waiting" | "unavailable" | "unsupported";

export type ContextPoll =
  | { kind: "usage"; usage: ContextDisplay | null }
  | { kind: "incomplete"; usage?: ContextDisplay }
  | { kind: "unsupported" };

export type DisplayMode = "Used" | "Remaining";

export type QuotaViewState =
  | { kind: "signedOut" }
  | { kind: "unavailable" }
  | { kind: "ok"; snapshot: QuotaSnapshot; stale: boolean };
