import { QuotaSnapshot, QuotaViewState } from "./types";

export type SignedOutOrSnapshot = { kind: "ok"; snapshot: QuotaSnapshot } | { kind: "signedOut" };

type QuotaRefreshResult = SignedOutOrSnapshot | { kind: "error" };

export function nextQuotaViewState(previous: QuotaViewState, result: QuotaRefreshResult): QuotaViewState {
  switch (result.kind) {
    case "ok":
      return { kind: "ok", snapshot: result.snapshot, stale: false };
    case "signedOut":
      return { kind: "signedOut" };
    case "error":
      return previous.kind === "ok" ? { ...previous, stale: true } : { kind: "unavailable" };
  }
}

const MAX_INTERVAL_SECONDS = 24 * 60 * 60;

export interface IntervalSetting {
  minSeconds: number;
  defaultSeconds: number;
}

export function intervalInputError(input: string, { minSeconds }: IntervalSetting): string | undefined {
  const seconds = Number(input);
  const inRange = Number.isFinite(seconds) && seconds >= minSeconds && seconds <= MAX_INTERVAL_SECONDS;
  return inRange ? undefined : `Enter a number of seconds from ${minSeconds} to ${MAX_INTERVAL_SECONDS}`;
}

export function intervalMs(seconds: unknown, { minSeconds, defaultSeconds }: IntervalSetting): number {
  const valid = typeof seconds === "number" && Number.isFinite(seconds) ? seconds : defaultSeconds;
  return Math.min(Math.max(minSeconds, valid), MAX_INTERVAL_SECONDS) * 1000;
}
