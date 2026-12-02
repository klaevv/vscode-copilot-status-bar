import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { contextSources, Source } from "./contextSources";
import { KnownLog, latestUsage, localFolderKey, logsToStat, recentLogs } from "./contextSelection";
import { LogFiles, nodeFiles, openSessionRoot, SessionRoot, UnverifiedLog } from "./logFiles";
import {
  ChangedLog,
  classifyPrefix,
  feedLog,
  LogStat,
  needsClassifying,
  OverBudget,
  ReadBytes,
  readResumeEdge,
  Resume,
} from "./sessionLog";
import { ContextUsage } from "./types";

// Polls the session logs of this window and reports the latest model call's
// context size. Disk access goes through `logFiles`, byte handling through
// `sessionLog`, and which logs to look at through `contextSelection`; this
// module only keeps what each poll learned for the next one.

// A session can be written again without a new model call (e.g. on shutdown),
// so a few recent ones are compared by when their latest call happened.
const SESSIONS_PER_SOURCE = 3;
// Between full scans, only this many of a window's most recent logs are checked.
const HOT_LOGS = 2 * SESSIONS_PER_SOURCE;
// Every this many polls, every log of this window is checked and Codex's older
// days are listed again.
const FULL_SCAN_POLLS = 12;
// Logs stat'ed at once, so a full scan over many sessions does not burst.
const STAT_CONCURRENCY = 8;
// Bytes read per poll across all logs; a larger backlog is caught up over the
// next polls. It exceeds the longest line any source accepts (a 32 MiB VS Code
// chat line), so every line can be read within one poll.
const READ_BUDGET_BYTES = 64 * 1024 * 1024;

// Thrown to stop a poll as soon as the feature is turned off.
class Inactive extends Error {}

interface Entry extends KnownLog {
  stat?: LogStat;
  // Failed stats or containment checks, and when to try the log again.
  failures?: number;
  retryAt?: number;
  // The file the classification was made from. Logs are appended to, so it
  // holds until the file is replaced or shrinks.
  classifiedAt?: LogStat;
}

// Where reading a log's usage left off.
interface Tail {
  stat: LogStat;
  usage: ContextUsage | null;
  resume?: Resume;
  // The read budget ran out before `stat.size`; `resume` continues it.
  partial?: boolean;
}

interface SourceState {
  source: Source;
  entries: Map<string, Entry>;
}

function workspacePaths(): string[] {
  return (vscode.workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === "file")
    .map((folder) => folder.uri.fsPath);
}

async function forEachLimited<T>(items: T[], limit: number, action: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await action(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export function createContextReader(
  context: vscode.ExtensionContext,
  files: LogFiles = nodeFiles,
  readBudgetBytes = READ_BUDGET_BYTES,
) {
  async function localWorkspaceFolders(guard: () => void): Promise<{ paths: Set<string>; keys: Set<string> }> {
    const paths = new Set<string>();
    const keys = new Set<string>();
    for (const folder of workspacePaths()) {
      const key = localFolderKey(folder);
      if (key === undefined) continue;
      guard();
      paths.add(folder);
      keys.add(key);
      const canonical = await files.realpath(folder).catch(() => undefined);
      if (canonical) {
        const canonicalKey = localFolderKey(canonical);
        if (canonicalKey !== undefined) {
          paths.add(canonical);
          keys.add(canonicalKey);
        }
      }
    }
    return { paths, keys };
  }

  // Chat session logs sit beside this extension's storage directory.
  const storage = context.storageUri ?? context.globalStorageUri;
  // The desktop extension host also exposes local profile storage as vscode-userdata.
  const isLocalStorage = storage.scheme === "file" ||
    (storage.scheme === "vscode-userdata" && storage.authority === "" && path.isAbsolute(storage.fsPath));
  const chatSessions = isLocalStorage
    ? path.join(path.dirname(storage.fsPath), context.storageUri ? "chatSessions" : "emptyWindowChatSessions")
    : undefined;
  const sources: SourceState[] = contextSources(os.homedir(), chatSessions)
    .map((source) => ({ source, entries: new Map<string, Entry>() }));
  let tails = new Map<string, Tail>();
  let polls = 0;
  let lastFolders = "";
  let budget = readBudgetBytes;

  // Counts the bytes a poll reads and stops it at the budget. A read may start
  // with budget left and overshoot it by at most one chunk.
  function metered(read: ReadBytes): ReadBytes {
    return async (start, length) => {
      if (budget <= 0) throw new OverBudget();
      const bytes = await read(start, length);
      budget -= bytes.length;
      return bytes;
    };
  }

  function invalidate(entry: Entry, source: Source): void {
    tails.delete(entry.file);
    delete entry.stat;
    delete entry.mtime;
    delete entry.classifiedAt;
    if (source.classify) delete entry.folder;
  }

  // The wait doubles with each failure, up to the interval between full scans.
  function deferLog(entry: Entry, source: Source, poll: number): void {
    invalidate(entry, source);
    const failures = (entry.failures ?? 0) + 1;
    entry.failures = failures;
    entry.retryAt = poll + Math.min(2 ** (failures - 1), FULL_SCAN_POLLS);
  }

  // Brings a source's known file sizes, times, and folders up to date. Reports
  // whether a log changed under a read, so the poll may have missed a session.
  async function refresh(
    { source, entries }: SourceState,
    root: SessionRoot,
    folders: ReadonlySet<string>,
    workspaceFolders: ReadonlySet<string>,
    fullScan: boolean,
    poll: number,
    guard: () => void,
  ): Promise<{ candidates: string[]; changed: boolean }> {
    const listed = await source.list(root.path, root.list, fullScan, workspaceFolders);
    if (fullScan) {
      const present = new Set(listed);
      for (const file of entries.keys()) {
        if (present.has(file)) continue;
        entries.delete(file);
        tails.delete(file);
      }
    }
    for (const file of listed) {
      if (!entries.has(file)) entries.set(file, { file, folder: source.classify ? undefined : true });
    }

    // A log that could not be stat'ed is skipped for a while, so the same
    // failure is not repeated every poll.
    const due = [...entries.values()].filter((entry) => (entry.retryAt ?? 0) <= poll);
    const toStat = [...logsToStat(due, folders, fullScan, HOT_LOGS)];
    await forEachLimited(toStat, STAT_CONCURRENCY, async (file) => {
      guard();
      const entry = entries.get(file) as Entry;
      try {
        entry.stat = await root.stat(file);
        entry.mtime = entry.stat.mtime;
        delete entry.retryAt;
      } catch {
        // Removed, a session without a log yet, or not an allowed file.
        deferLog(entry, source, poll);
      }
    });

    let changed = false;
    const classifier = source.classify;
    if (classifier) {
      for (const file of toStat) {
        const entry = entries.get(file);
        if (!entry?.stat || !needsClassifying(entry.folder, entry.classifiedAt, entry.stat)) continue;
        const stat = entry.stat;
        const previousFolder = entry.folder;
        try {
          if (stat.size > source.maxBytes) {
            entry.folder = false;
          } else {
            entry.folder = await root.readVersion(file, stat, (read) => classifyPrefix(metered(read), stat.size, classifier));
          }
        } catch (error) {
          if (error instanceof Inactive) throw error;
          if (error instanceof UnverifiedLog) {
            deferLog(entry, source, poll);
            continue;
          }
          // Out of budget: the log is classified again next poll.
          if (error instanceof ChangedLog || error instanceof OverBudget) {
            invalidate(entry, source);
            changed = true;
            continue;
          }
          entry.folder = null;
        }
        if (entry.folder !== previousFolder) tails.delete(file);
        entry.classifiedAt = stat;
      }
    }
    return { candidates: recentLogs([...entries.values()], folders), changed };
  }

  // Resume a growing version of the same file with a matching read boundary, or
  // the same file a poll stopped partway through. Throws ChangedLog for a log
  // that changed under the read.
  async function readUsage(
    root: SessionRoot,
    entry: Entry,
    source: Source,
    guard: () => void,
  ): Promise<Tail | undefined> {
    const { file, stat } = entry;
    if (!stat) return undefined;
    const previous = tails.get(file);
    if (previous?.stat.version === stat.version && !previous.partial) return previous;
    if (stat.size > source.maxBytes) return { stat, usage: null };

    let resume: Resume = { parser: source.createParser(), offset: 0, usage: null };
    try {
      return await root.readVersion(file, stat, async (unmetered) => {
        const read = metered(unmetered);
        let edge: Buffer | undefined;
        const grown = previous && (previous.partial ? stat.size >= previous.stat.size : stat.size > previous.stat.size);
        if (previous?.resume?.offset && grown && stat.identity === previous.stat.identity) {
          edge = await readResumeEdge(read, previous.resume);
          if (edge) {
            resume = previous.resume;
            // A failed or cancelled feed can leave the parser partially updated.
            tails.delete(file);
          }
        }
        return { stat, usage: await feedLog(read, stat.size, resume, source.maxLineBytes, guard, edge), resume };
      });
    } catch (error) {
      if (error instanceof OverBudget) {
        // Keep what was read; with no progress, keep what the last poll knew.
        if (resume.offset > 0) return { stat, usage: resume.usage, resume, partial: true };
        return previous ? { ...previous, partial: true } : { stat, usage: null, resume, partial: true };
      }
      if (error instanceof Inactive || error instanceof UnverifiedLog) throw error;
      if (error instanceof ChangedLog) {
        invalidate(entry, source);
        throw error;
      }
      // Remembered for this version so a bad log is not read again until it changes.
      return { stat, usage: null };
    }
  }

  // Reads the latest model call among this window's recent chat and agent
  // sessions. Log contents are never logged, stored, or sent anywhere.
  // `isActive` turns false once the user disables the feature; no log is opened after that.
  // Resolves to null when no session reports usage, and to undefined when the
  // poll failed, was stopped, or saw a log change under it; the caller then
  // keeps what it last showed.
  return async function readContextUsage(isActive: () => boolean): Promise<ContextUsage | null | undefined> {
    const guard = () => {
      if (!isActive()) throw new Inactive();
    };
    try {
      guard();
      if (!files.available()) return null;
      const { paths: workspaceFolders, keys: folders } = await localWorkspaceFolders(guard);
      const folderList = [...folders].sort().join("\n");
      const poll = polls++;
      budget = readBudgetBytes;
      const fullScan = poll % FULL_SCAN_POLLS === 0 || folderList !== lastFolders;
      lastFolders = folderList;

      const results: { usage: ContextUsage | null; mtime: number }[] = [];
      const nextTails = new Map<string, Tail>();
      let incomplete = false;
      for (const state of sources) {
        guard();
        if (!state.source.root || (state.source.classify && folders.size === 0)) continue;
        const root = await openSessionRoot(files, state.source.root, guard);
        if (!root) continue;
        const { candidates, changed } = await refresh(state, root, folders, workspaceFolders, fullScan, poll, guard);
        if (changed) incomplete = true;
        let withUsage = 0;
        for (const [index, file] of candidates.entries()) {
          const entry = state.entries.get(file);
          if (!entry) continue;
          let tail: Tail | undefined;
          try {
            tail = await readUsage(root, entry, state.source, guard);
          } catch (error) {
            if (error instanceof UnverifiedLog) {
              deferLog(entry, state.source, poll);
              continue;
            }
            if (!(error instanceof ChangedLog)) throw error;
            incomplete = true;
            continue;
          }
          if (!tail) continue;
          delete entry.failures;
          if (tail.partial) {
            // Later logs are still visited, so their cached results carry over.
            incomplete = true;
            nextTails.set(file, tail);
            continue;
          }
          // Older candidates only need their usage and file version between scans.
          const { usage, stat } = tail;
          nextTails.set(file, index < SESSIONS_PER_SOURCE ? tail : { stat, usage });
          if (!usage) continue;
          results.push({ usage, mtime: stat.mtime });
          if (++withUsage === SESSIONS_PER_SOURCE) break;
        }
      }
      tails = nextTails;
      return isActive() && !incomplete ? latestUsage(results) : undefined;
    } catch {
      return undefined;
    }
  };
}
