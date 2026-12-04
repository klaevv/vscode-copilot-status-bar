import * as path from "node:path";
import { ContextUsage } from "./types";

// A folder key, true if stored for this window, false if not a session, null if unknown yet.
export type LogFolder = string | boolean | null;

export interface KnownLog {
  file: string;
  folder?: LogFolder;
  mtime?: number;
}

export function localFolderKey(folder: string, platform = process.platform): string | undefined {
  if (folder.includes("\0")) return undefined;
  if (platform === "win32") {
    if (!/^[a-z]:[\\/]/i.test(folder) || folder.split(/[\\/]/).includes("..")) return undefined;
    return folder[0].toLowerCase() + path.win32.resolve(folder).slice(1);
  }
  if (!path.posix.isAbsolute(folder) || folder.split("/").includes("..")) return undefined;
  return path.posix.resolve(folder);
}

function belongs(log: KnownLog, folders: ReadonlySet<string>): boolean {
  return log.folder === true || (typeof log.folder === "string" && folders.has(log.folder));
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
  for (const log of logs) {
    if (log.folder === undefined || log.folder === null || log.mtime === undefined) files.add(log.file);
    else if (belongs(log, folders)) mine.push(log);
  }
  for (const log of newestFirst(mine).slice(0, hot)) files.add(log.file);
  return files;
}

export function recentLogs(logs: KnownLog[], folders: ReadonlySet<string>): string[] {
  return newestFirst(logs.filter((log) => belongs(log, folders)))
    .map((log) => log.file);
}

export function latestUsage(results: { usage: ContextUsage | null; mtime: number }[]): ContextUsage | null {
  let latest: ContextUsage | null = null;
  let latestAt = -Infinity;
  for (const { usage, mtime } of results) {
    const at = usage?.at ?? mtime;
    if (usage && at > latestAt) {
      latest = usage;
      latestAt = at;
    }
  }
  return latest;
}
