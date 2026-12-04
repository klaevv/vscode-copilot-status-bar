import { BigIntStats, constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ChangedLog, LogStat, ReadBytes } from "./sessionLog";

interface OpenLog {
  stat(): Promise<LogStat>;
  read(start: number, length: number): Promise<Buffer>;
  close(): Promise<void>;
}

export interface LogFiles {
  available(): boolean;
  list(directory: string, limit: number, guard: () => void): Promise<string[]>;
  stat(file: string): Promise<LogStat>;
  openIfVerified(canonicalRoot: string, canonicalFile: string, guard?: () => void): Promise<OpenLog | undefined>;
  realpath(file: string): Promise<string>;
}

export class UnverifiedLog extends Error {}
export class DiscoveryLimit extends Error {}
export class SessionIOUnavailable extends Error {}

export function isMissingSessionPath(error: unknown): boolean {
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
}

const SESSION_IO_TIMEOUT_MS = 5000;
const MAX_PENDING_SESSION_IO = 3;
export const SESSION_STAT_CONCURRENCY = MAX_PENDING_SESSION_IO - 1;

export function createSessionIO(timeoutMs = SESSION_IO_TIMEOUT_MS) {
  const pending = new Set<string>();

  async function run<T>(
    file: string,
    throwIfInactive: () => void,
    operation: (guard: () => void) => Promise<T>,
  ): Promise<T> {
    throwIfInactive();
    if (pending.size >= MAX_PENDING_SESSION_IO || pending.has(file)) throw new SessionIOUnavailable();
    pending.add(file);

    let expired = false;
    let timer: NodeJS.Timeout | undefined;
    let renew!: () => void;
    const deadline = new Promise<never>((_, reject) => {
      const expire = () => {
        expired = true;
        reject(new SessionIOUnavailable());
      };
      renew = () => {
        clearTimeout(timer);
        timer = setTimeout(expire, timeoutMs);
      };
    });
    renew();
    const work = (async () => operation(() => {
      throwIfInactive();
      if (expired) throw new SessionIOUnavailable();
      renew();
    }))().finally(() => {
      pending.delete(file);
      clearTimeout(timer);
    });
    return Promise.race([work, deadline]);
  }
  return Object.assign(run, { availableSlots: () => MAX_PENDING_SESSION_IO - pending.size });
}

export type SessionIO = ReturnType<typeof createSessionIO>;
let sharedSessionIO: SessionIO | undefined;

export function sessionIO(): SessionIO {
  return sharedSessionIO ??= createSessionIO();
}

async function listDirectory(directory: string, limit: number, guard: () => void): Promise<string[]> {
  const dir = await fs.opendir(directory);
  const names: string[] = [];
  try {
    while (names.length <= limit) {
      guard();
      const entry = await dir.read();
      guard();
      if (!entry) return names;
      names.push(entry.name);
    }
    return names;
  } finally {
    await dir.close();
  }
}

function logStat(stat: BigIntStats): LogStat {
  if (!stat.isFile()) throw new UnverifiedLog("Not a regular session log");
  const identity = `${stat.dev}:${stat.ino}`;
  return {
    mtime: Number(stat.mtimeNs) / 1e6,
    size: Number(stat.size),
    identity,
    version: `${identity}:${stat.ctimeNs}:${stat.mtimeNs}:${stat.size}`,
  };
}

// macOS 11's XNU headers define this flag, which Node does not export.
const DARWIN_NOFOLLOW_ANY = 0x20000000;

function isWithinRoot(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

// macOS 11+ refuses a link in any path component; Linux reports a descriptor's real path.
export function supportsContextUsage(): boolean {
  return process.platform === "linux" ||
    (process.platform === "darwin" && Number.parseInt(os.release(), 10) >= 20);
}

export const nodeFiles: LogFiles = {
  available: supportsContextUsage,
  list: listDirectory,
  stat: async (file) => logStat(await fs.stat(file, { bigint: true })),
  openIfVerified: async (root, file, guard) => {
    if (!isWithinRoot(root, file)) return undefined;
    const noFollow = process.platform === "darwin" ? DARWIN_NOFOLLOW_ANY : constants.O_NOFOLLOW;
    const flags = constants.O_RDONLY | constants.O_NONBLOCK | noFollow;
    const handle = await fs.open(file, flags).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ELOOP") throw error;
    });
    if (!handle) return undefined;
    let verified = false;
    try {
      guard?.();
      if (process.platform === "linux") {
        const actual = await fs.readlink(`/proc/self/fd/${handle.fd}`, { encoding: "buffer" }).catch(() => undefined);
        guard?.();
        if (!actual?.equals(Buffer.from(file))) return undefined;
      }
      verified = true;
    } finally {
      if (!verified) await handle.close();
    }
    return {
      stat: async () => logStat(await handle.stat({ bigint: true })),
      read: async (start, length) => {
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, start);
        return buffer.subarray(0, bytesRead);
      },
      close: () => handle.close(),
    };
  },
  realpath: (file) => fs.realpath(file),
};

export interface SessionRoot {
  readonly path: string;
  readonly limited: boolean;
  readonly list: (directory: string) => Promise<string[]>;
  stat(file: string): Promise<LogStat>;
  readVersion<T>(file: string, expected: LogStat, consume: (read: ReadBytes) => Promise<T>): Promise<T>;
}

export async function openSessionRoot(
  files: LogFiles,
  directory: string,
  throwIfInactive: () => void,
  entryLimit = 4096,
  io = sessionIO(),
): Promise<SessionRoot | undefined> {
  const root = await io(directory, throwIfInactive, () => files.realpath(directory)).catch((error: unknown) => {
    if (!isMissingSessionPath(error)) throw error;
    return undefined;
  });
  if (!root) return undefined;
  let remainingEntries = entryLimit;
  let limited = false;

  const requireInsideRootWithoutLinks = async (file: string, guard: () => void): Promise<void> => {
    guard();
    if (!isWithinRoot(root, file)) throw new UnverifiedLog();
    const resolved = await files.realpath(file);
    guard();
    if (resolved !== file) throw new UnverifiedLog();
  };

  return {
    path: root,
    get limited() { return limited; },
    list: (directory) => io(`list:${directory}`, throwIfInactive, async (guard) => {
      if (limited) return [];
      try {
        await requireInsideRootWithoutLinks(directory, guard);
      } catch (error) {
        if (error instanceof UnverifiedLog || isMissingSessionPath(error)) return [];
        throw error;
      }
      guard();
      const names = await files.list(directory, remainingEntries, guard).catch((error: unknown) => {
        if (!isMissingSessionPath(error)) throw error;
        return [];
      });
      guard();
      const admitted = names.slice(0, remainingEntries);
      limited = names.length > remainingEntries;
      remainingEntries -= admitted.length;
      return admitted;
    }),
    stat: (file) => io(file, throwIfInactive, async (guard) => {
      await requireInsideRootWithoutLinks(file, guard);
      guard();
      return files.stat(file);
    }),
    readVersion: (file, expected, consume) => io(file, throwIfInactive, async (guard) => {
      const sameFileGrownOrEqual = (stat: LogStat) => stat.version === expected.version ||
        (stat.identity === expected.identity && stat.size > expected.size);
      await requireInsideRootWithoutLinks(file, guard);
      guard();
      const handle = await files.openIfVerified(root, file, guard).catch(() => {
        guard();
        throw new UnverifiedLog();
      });
      if (!handle) throw new UnverifiedLog();
      try {
        guard();
        if ((await handle.stat()).version !== expected.version) throw new ChangedLog();
        guard();
        const result = await consume(async (start, length) => {
          guard();
          const bytes = await handle.read(start, length);
          guard();
          return bytes;
        });
        guard();
        if (!sameFileGrownOrEqual(await handle.stat())) throw new ChangedLog();
        guard();
        return result;
      } finally {
        await handle.close();
      }
    }),
  };
}
