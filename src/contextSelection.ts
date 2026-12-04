import * as path from "node:path";
import { ContextUsage } from "./types";

export type LogFolder =
  | { kind: "thisWindow" }
  | { kind: "notASession" }
  | { kind: "notClassifiedYet" }
  | { kind: "startedIn"; key: string };

export const THIS_WINDOW: LogFolder = { kind: "thisWindow" };
export const NOT_A_SESSION: LogFolder = { kind: "notASession" };
export const NOT_CLASSIFIED_YET: LogFolder = { kind: "notClassifiedYet" };

export function sameFolder(a: LogFolder | undefined, b: LogFolder | undefined): boolean {
  if (!a || !b) return a === b;
  if (a.kind === "startedIn" && b.kind === "startedIn") return a.key === b.key;
  return a.kind === b.kind;
}

export interface KnownLog {
  file: string;
  folder?: LogFolder;
  mtime?: number;
}

export function localFolderKey(folder: string, platform = process.platform): string | undefined {
  if (folder.length > 4096 || Buffer.byteLength(folder) > 4096 || folder.includes("\0")) return undefined;
  if (platform === "win32") {
    if (!/^[a-z]:[\\/]/i.test(folder) || folder.split(/[\\/]/).includes("..")) return undefined;
    return folder[0].toLowerCase() + path.win32.resolve(folder).slice(1);
  }
  if (!path.posix.isAbsolute(folder) || folder.split("/").includes("..")) return undefined;
  return path.posix.resolve(folder);
}

function belongs(log: KnownLog, folders: ReadonlySet<string>): boolean {
  return log.folder?.kind === "thisWindow" || (log.folder?.kind === "startedIn" && folders.has(log.folder.key));
}

function newestFirst(logs: KnownLog[]): KnownLog[] {
  return logs
    .filter((log) => log.mtime !== undefined)
    .sort((a, b) => (b.mtime as number) - (a.mtime as number));
}

export function logsToStat(
  logs: KnownLog[],
  folders: ReadonlySet<string>,
  fullScan: boolean,
  hot: number,
): Set<string> {
  if (fullScan) return new Set(logs.map((log) => log.file));
  const files = new Set<string>();
  const mine: KnownLog[] = [];
  const ambiguous: KnownLog[] = [];
  for (const log of logs) {
    if (log.folder === undefined || log.mtime === undefined) files.add(log.file);
    else if (belongs(log, folders)) mine.push(log);
    else if (log.folder.kind === "notClassifiedYet") ambiguous.push(log);
  }
  for (const log of newestFirst(mine).slice(0, hot)) files.add(log.file);
  for (const log of newestFirst(ambiguous).slice(0, hot)) files.add(log.file);
  return files;
}

export function recentLogs(logs: KnownLog[], folders: ReadonlySet<string>): string[] {
  return newestFirst(logs.filter((log) => belongs(log, folders)))
    .map((log) => log.file);
}

export function latestUsage<T extends ContextUsage>(results: readonly T[]): T | null {
  let latest: T | null = null;
  for (const usage of results) {
    if (!latest || (usage.at ?? -Infinity) > (latest.at ?? -Infinity)) latest = usage;
  }
  return latest;
}
