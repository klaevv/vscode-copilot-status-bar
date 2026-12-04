import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { OversizedChatState } from "./contextParser";
import { contextSources, Source } from "./contextSources";
import {
  KnownLog,
  latestUsage,
  localFolderKey,
  logsToStat,
  NOT_A_SESSION,
  recentLogs,
  sameFolder,
  THIS_WINDOW,
} from "./contextSelection";
import {
  DiscoveryLimit, isMissingSessionPath, LogFiles, nodeFiles, openSessionRoot, SESSION_STAT_CONCURRENCY,
  sessionIO, SessionIOUnavailable, SessionRoot, UnverifiedLog,
} from "./logFiles";
import {
  ChangedLog,
  classifyPrefix,
  feedLog,
  LogStat,
  needsClassifying,
  OverBudget,
  ReadBytes,
  readRewriteCheck,
  Resume,
} from "./sessionLog";
import { ContextDisplay, ContextPoll, ContextUsage } from "./types";

const SESSIONS_PER_SOURCE = 3;
const MAX_SOURCE_ENTRIES = 4096;
const MAX_WORKSPACE_FOLDERS = 128;
const HOT_LOGS_PER_SOURCE = 24;
const STAT_LIMIT_BETWEEN_FULL_SCANS = 128;
const POLLS_PER_FULL_SCAN = 12;
const MAX_RETRY_BACKOFF_POLLS = POLLS_PER_FULL_SCAN;
// Above the longest line any source accepts (a 32 MiB chat line), so every line fits in one poll.
const READ_BUDGET_BYTES_PER_POLL = 64 * 1024 * 1024;

function withoutIdentity({ identity: _identity, ...display }: ContextDisplay & { identity: string }): ContextDisplay {
  return display;
}

class PollSuperseded extends Error {}

interface Entry extends KnownLog {
  stat?: LogStat;
  failures?: number;
  retryAt?: number;
  classifiedAt?: LogStat;
  retryIncomplete?: boolean;
}

interface Tail {
  stat: LogStat;
  usage: ContextUsage | null;
  resume?: Resume;
  stoppedAtBudget?: boolean;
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

async function forEachLimited<T>(
  items: T[],
  limit: number,
  canStart: () => boolean,
  action: (item: T) => Promise<void>,
): Promise<boolean> {
  let next = 0;
  const worker = async () => {
    while (next < items.length && canStart()) await action(items[next++]);
  };
  const results = await Promise.allSettled(Array.from({ length: Math.min(limit, items.length) }, worker));
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
  return next === items.length;
}

export function createContextReader(
  context: vscode.ExtensionContext,
  files: LogFiles = nodeFiles,
  readBudgetBytes = READ_BUDGET_BYTES_PER_POLL,
  io = sessionIO(),
) {
  async function localWorkspaceFolders(guard: () => void) {
    const paths = new Set<string>();
    const keys = new Set<string>();
    let incomplete = false;
    const workspace = workspacePaths();
    if (workspace.length > MAX_WORKSPACE_FOLDERS) throw new DiscoveryLimit();
    for (const folder of workspace) {
      const key = localFolderKey(folder);
      if (key === undefined) continue;
      guard();
      paths.add(folder);
      keys.add(key);
      const canonical = await io(folder, guard, () => files.realpath(folder)).catch((error: unknown) => {
        incomplete ||= error instanceof SessionIOUnavailable;
        return undefined;
      });
      if (canonical) {
        const canonicalKey = localFolderKey(canonical);
        if (canonicalKey !== undefined) {
          paths.add(canonical);
          keys.add(canonicalKey);
        }
      }
    }
    return { paths, keys, incomplete };
  }

  const storage = context.storageUri ?? context.globalStorageUri;
  // The desktop extension host also exposes local profile storage as vscode-userdata.
  const isLocalStorage = storage.scheme === "file" ||
    (storage.scheme === "vscode-userdata" && storage.authority === "" && path.isAbsolute(storage.fsPath));
  const sessionDirectory = context.storageUri ? "chatSessions" : "emptyWindowChatSessions";
  const windowSessionRoot = isLocalStorage ? path.join(path.dirname(storage.fsPath), sessionDirectory) : undefined;
  const sources: SourceState[] = contextSources(os.homedir(), windowSessionRoot)
    .map((source) => ({ source, entries: new Map<string, Entry>() }));
  let tails = new Map<string, Tail>();
  let polls = 0;
  let lastFolders = "";
  let budget = readBudgetBytes;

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

  function deferLog(entry: Entry, source: Source, poll: number, incomplete: boolean): void {
    invalidate(entry, source);
    const failures = (entry.failures ?? 0) + 1;
    entry.failures = failures;
    entry.retryAt = poll + Math.min(2 ** (failures - 1), MAX_RETRY_BACKOFF_POLLS);
    entry.retryIncomplete = incomplete;
  }

  // Brings a source's known file sizes, times, and folders up to date. Reports
  // whether a log changed under a read, so the poll may have missed a session.
  async function updateKnownLogs(
    { source, entries }: SourceState,
    root: SessionRoot,
    folders: ReadonlySet<string>,
    workspaceFolders: ReadonlySet<string>,
    fullScan: boolean,
    poll: number,
    guard: () => void,
  ): Promise<{ candidates: string[]; changed: boolean }> {
    let listingFailed = false;
    const listed = await source.list(root.path, root.list, fullScan, workspaceFolders).catch(() => {
      listingFailed = true;
      return [];
    });
    guard();
    const alreadyStatted = new Set<string>();
    let omittedCheckFailed = false;
    const cachePressure = entries.size >= MAX_SOURCE_ENTRIES;
    if ((fullScan || cachePressure) && !listingFailed) {
      const present = new Set(listed);
      const omittedFiles = [...entries.keys()].filter((file) => !present.has(file));
      const omitted = fullScan ? omittedFiles : omittedFiles.slice(0, STAT_LIMIT_BETWEEN_FULL_SCANS);
      await forEachLimited(omitted, SESSION_STAT_CONCURRENCY, () => io.availableSlots() > 0, async (file) => {
        guard();
        const entry = entries.get(file) as Entry;
        try {
          entry.stat = await root.stat(file);
          entry.mtime = entry.stat.mtime;
          delete entry.retryAt;
          alreadyStatted.add(file);
        } catch (error) {
          if (error instanceof PollSuperseded) throw error;
          if (error instanceof UnverifiedLog) return;
          if (!isMissingSessionPath(error)) {
            omittedCheckFailed = true;
            return;
          }
          entries.delete(file);
        }
      });
    }
    let cacheFull = false;
    const listedFiles = new Set(listed);
    const unlistedOldestFirst = !fullScan || listingFailed || root.limited ? [] :
      [...entries.values()].filter((entry) => !listedFiles.has(entry.file)).sort((a, b) => (a.mtime ?? 0) - (b.mtime ?? 0));
    for (const file of listed) {
      if (entries.has(file)) continue;
      if (entries.size >= MAX_SOURCE_ENTRIES) {
        const evicted = unlistedOldestFirst.shift();
        if (!evicted) {
          cacheFull = true;
          continue;
        }
        entries.delete(evicted.file);
      }
      entries.set(file, { file, folder: source.classify ? undefined : THIS_WINDOW });
    }

    const due = [...entries.values()].filter((entry) => (entry.retryAt ?? 0) <= poll);
    const firstLook = new Set(due.filter((entry) => !entry.stat && entry.failures === undefined).map((entry) => entry.file));
    const plannedStats = [...new Set([...firstLook, ...logsToStat(due, folders, fullScan, HOT_LOGS_PER_SOURCE)])];
    const pendingStats = plannedStats.filter((file) => !alreadyStatted.has(file));
    const toStat = fullScan ? pendingStats : pendingStats.slice(0, STAT_LIMIT_BETWEEN_FULL_SCANS);
    let changed = listingFailed || cacheFull || omittedCheckFailed || pendingStats.length > toStat.length;
    const allScheduled = await forEachLimited(toStat, SESSION_STAT_CONCURRENCY, () => io.availableSlots() > 0, async (file) => {
      guard();
      const entry = entries.get(file) as Entry;
      try {
        entry.stat = await root.stat(file);
        entry.mtime = entry.stat.mtime;
        delete entry.retryAt;
      } catch (error) {
        if (error instanceof PollSuperseded) throw error;
        const incomplete = !isMissingSessionPath(error) && !(error instanceof UnverifiedLog);
        deferLog(entry, source, poll, incomplete);
        changed ||= incomplete;
      }
    });
    changed ||= !allScheduled;

    const classifier = source.classify;
    if (classifier) {
      for (const file of [...alreadyStatted, ...toStat]) {
        const entry = entries.get(file);
        if (!entry?.stat || !needsClassifying(entry.folder, entry.classifiedAt, entry.stat)) continue;
        const stat = entry.stat;
        const previousFolder = entry.folder;
        try {
          if (stat.size > source.maxBytes) {
            entry.folder = NOT_A_SESSION;
          } else {
            if (budget <= 0) throw new OverBudget();
            entry.folder = await root.readVersion(file, stat, (read) => classifyPrefix(metered(read), stat.size, classifier));
          }
        } catch (error) {
          if (error instanceof PollSuperseded) throw error;
          if (error instanceof ChangedLog || error instanceof OverBudget) {
            invalidate(entry, source);
            changed = true;
            continue;
          }
          deferLog(entry, source, poll, true);
          changed = true;
          continue;
        }
        if (!sameFolder(entry.folder, previousFolder)) tails.delete(file);
        entry.classifiedAt = stat;
      }
    }
    changed ||= [...entries.values()].some((entry) => entry.retryAt !== undefined && entry.retryIncomplete);
    return { candidates: recentLogs([...entries.values()], folders), changed };
  }

  async function readUsage(
    root: SessionRoot,
    entry: Entry,
    source: Source,
    guard: () => void,
  ): Promise<Tail | undefined> {
    const { file, stat } = entry;
    if (!stat) return undefined;
    const previous = tails.get(file);
    if (previous?.stat.version === stat.version && !previous.stoppedAtBudget) return previous;
    if (stat.size > source.maxBytes) return { stat, usage: null };
    if (budget <= 0) {
      return previous?.stoppedAtBudget ? previous : { stat, usage: null, stoppedAtBudget: true };
    }

    let resume: Resume = { parser: source.createParser(), offset: 0, usage: null };
    try {
      return await root.readVersion(file, stat, async (unmetered) => {
        const read = metered(unmetered);
        let rewriteCheck: Buffer | undefined;
        const grown = previous && (previous.stoppedAtBudget ? stat.size >= previous.stat.size : stat.size > previous.stat.size);
        if (previous?.resume?.offset && grown && stat.identity === previous.stat.identity) {
          rewriteCheck = await readRewriteCheck(read, previous.resume);
          if (rewriteCheck) {
            resume = previous.resume;
            // A failed feed can leave the parser half-updated.
            tails.delete(file);
          }
        }
        return { stat, usage: await feedLog(read, stat.size, resume, source.maxLineBytes, guard, rewriteCheck), resume };
      });
    } catch (error) {
      if (error instanceof OverBudget) {
        if (resume.offset > 0) return { stat, usage: resume.usage, resume, stoppedAtBudget: true };
        return previous ? { ...previous, stoppedAtBudget: true } : { stat, usage: null, resume, stoppedAtBudget: true };
      }
      if (error instanceof PollSuperseded || error instanceof UnverifiedLog || error instanceof SessionIOUnavailable) throw error;
      if (error instanceof ChangedLog) {
        invalidate(entry, source);
        throw error;
      }
      if (error instanceof OversizedChatState) return { stat, usage: null };
      throw new SessionIOUnavailable();
    }
  }

  return async function readContextUsage(isActive: () => boolean): Promise<ContextPoll> {
    const guard = () => {
      if (!isActive()) throw new PollSuperseded();
    };
    try {
      guard();
      if (!files.available()) return { kind: "unsupported" };
      const { paths: workspaceFolders, keys: folders, incomplete: workspaceIncomplete } = await localWorkspaceFolders(guard);
      const folderList = JSON.stringify([...folders].sort());
      const poll = polls++;
      budget = readBudgetBytes;
      const fullScan = poll % POLLS_PER_FULL_SCAN === 0 || folderList !== lastFolders;
      lastFolders = folderList;

      const results: (ContextDisplay & { identity: string })[][] = sources.map(() => []);
      const nextTails = new Map<string, Tail>();
      let incomplete = workspaceIncomplete;
      let limited = false;
      for (let index = 0; index < sources.length; index++) {
        const sourceIndex = (index + poll) % sources.length;
        const state = sources[sourceIndex];
        guard();
        if (!state.source.root || (state.source.classify && folders.size === 0)) continue;
        let root: SessionRoot;
        let candidates: string[];
        try {
          const opened = await openSessionRoot(files, state.source.root, guard, MAX_SOURCE_ENTRIES, io);
          if (!opened) continue;
          root = opened;
          const discovery = await updateKnownLogs(state, root, folders, workspaceFolders, fullScan, poll, guard);
          candidates = discovery.candidates;
          incomplete ||= discovery.changed;
          limited ||= root.limited;
        } catch (error) {
          if (error instanceof PollSuperseded) throw error;
          incomplete = true;
          continue;
        }
        let keptPausedParser = false;
        for (const [index, file] of candidates.entries()) {
          const entry = state.entries.get(file);
          if (!entry) continue;
          let tail: Tail | undefined;
          try {
            tail = await readUsage(root, entry, state.source, guard);
          } catch (error) {
            if (error instanceof UnverifiedLog || error instanceof SessionIOUnavailable) {
              const retryIncomplete = error instanceof SessionIOUnavailable;
              deferLog(entry, state.source, poll, retryIncomplete);
              incomplete ||= retryIncomplete;
              continue;
            }
            if (!(error instanceof ChangedLog)) throw error;
            incomplete = true;
            continue;
          }
          if (!tail) continue;
          delete entry.failures;
          if (tail.stoppedAtBudget) {
            incomplete = true;
            if (tail.resume?.offset && !keptPausedParser) {
              nextTails.set(file, tail);
              keptPausedParser = true;
            }
            continue;
          }
          const { usage, stat } = tail;
          nextTails.set(file, index < SESSIONS_PER_SOURCE ? tail : { stat, usage });
          if (!usage) continue;
          results[sourceIndex].push({ ...usage, source: state.source.name, identity: stat.identity });
        }
      }
      tails = nextTails;
      if (!isActive()) return { kind: "incomplete" };
      const readings = results.flat();
      const latest = latestUsage(readings);
      const usage = latest ? withoutIdentity(latest) : null;
      const undated = latest && latest.at === undefined ? { undatedFile: latest.identity } : {};
      if (limited || incomplete) return usage ? { kind: "incomplete", usage, ...undated } : { kind: "incomplete" };
      return { kind: "usage", usage, ...undated };
    } catch {
      return { kind: "incomplete" };
    }
  };
}
