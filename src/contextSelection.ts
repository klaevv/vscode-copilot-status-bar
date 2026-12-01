import * as path from "node:path";
import { ContextUsage } from "./types";

// Decides which session logs to look at and which reply to show. The reader
// supplies what it has learned about each log; nothing here touches the disk.

// Which window a log belongs to: the folder key of its working directory, true
// for a log that belongs to this window by where it is stored, false if it is not
// an eligible session, or null if its log does not say yet.
export type LogFolder = string | boolean | null;

export interface KnownLog {
  file: string;
  // Undefined until the log has been classified.
  folder?: LogFolder;
  // Undefined until the log has been stat'ed.
  mtime?: number;
}

// The form in which folders are compared. Callers resolve symlinks first; macOS
// and Windows file systems ignore case by default.
export function folderKey(folder: string, ignoreCase: boolean): string {
  const resolved = path.resolve(folder);
  return ignoreCase ? resolved.toLowerCase() : resolved;
}

function belongs(log: KnownLog, folders: ReadonlySet<string>): boolean {
  return log.folder === true || (typeof log.folder === "string" && folders.has(log.folder));
}

function newestFirst(logs: KnownLog[]): KnownLog[] {
  return logs
    .filter((log) => log.mtime !== undefined)
    .sort((a, b) => (b.mtime as number) - (a.mtime as number));
}

// Logs whose size and time are worth checking this poll. A log known to belong
// elsewhere is skipped; among this window's logs, only the `hot` most recently
// written are checked between full scans, so an older session that is resumed
// is noticed at the next full scan.
export function logsToStat(
  logs: KnownLog[],
  folders: ReadonlySet<string>,
  fullScan: boolean,
  hot: number,
): Set<string> {
  const files = new Set<string>();
  const mine: KnownLog[] = [];
  for (const log of logs) {
    if (log.folder === undefined || log.folder === null || log.mtime === undefined) files.add(log.file);
    else if (belongs(log, folders)) mine.push(log);
  }
  for (const log of fullScan ? mine : newestFirst(mine).slice(0, hot)) files.add(log.file);
  return files;
}

// The `limit` most recently written logs that belong to this window.
export function recentLogs(logs: KnownLog[], folders: ReadonlySet<string>, limit: number): string[] {
  return newestFirst(logs.filter((log) => belongs(log, folders)))
    .slice(0, limit)
    .map((log) => log.file);
}

// A session can be written again without a new model call (e.g. on shutdown),
// so the reply shown is the one whose call happened last.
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
