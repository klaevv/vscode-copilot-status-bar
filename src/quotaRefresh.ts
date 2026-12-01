import { QuotaSnapshot, QuotaViewState } from "./types";

type QuotaRefreshResult =
  | { kind: "ok"; snapshot: QuotaSnapshot }
  | { kind: "signedOut" }
  | { kind: "error" };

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
