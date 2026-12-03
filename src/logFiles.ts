import { BigIntStats, constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ChangedLog, LogStat, ReadBytes } from "./sessionLog";

// The context feature's only disk access. Everything above it goes through a
// `SessionRoot`, which lists, stats, and reads only regular files that resolve
// inside one session root, without following a link out of it or blocking on a
// special file. Keep every filesystem safeguard here.
//
// No link is followed below a session root: each path must already be
// canonical, and the open itself refuses links (O_NOFOLLOW_ANY on macOS; on
// Linux the descriptor's path is checked through /proc/self/fd). Hardlinks are
// not detected; planting one needs write access to the user's own tool
// directories.

interface OpenLog {
  stat(): Promise<LogStat>;
  read(start: number, length: number): Promise<Buffer>;
  close(): Promise<void>;
}

// The few file operations the reader needs; tests pass their own.
export interface LogFiles {
  available(): boolean;
  list(directory: string): Promise<string[]>;
  stat(file: string): Promise<LogStat>;
  // Both paths are canonical. Return undefined when containment cannot be verified.
  open(root: string, file: string): Promise<OpenLog | undefined>;
  realpath(file: string): Promise<string>;
}

// The log could not be resolved, opened, or verified to be inside its root.
export class UnverifiedLog extends Error {}

function logStat(stat: BigIntStats): LogStat {
  if (!stat.isFile()) throw new Error("Not a regular session log");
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

// Platforms where an opened file can be verified not to have been reached
// through a link: macOS 11+ rejects one in any path component, and Linux
// reports the descriptor's real path.
export function supportsContextUsage(): boolean {
  return process.platform === "linux" ||
    (process.platform === "darwin" && Number.parseInt(os.release(), 10) >= 20);
}

export const nodeFiles: LogFiles = {
  available: supportsContextUsage,
  list: (directory) => fs.readdir(directory),
  stat: async (file) => logStat(await fs.stat(file, { bigint: true })),
  open: async (root, file) => {
    if (!isWithinRoot(root, file)) return undefined;
    const noFollow = process.platform === "darwin" ? DARWIN_NOFOLLOW_ANY : constants.O_NOFOLLOW;
    // Non-blocking, so a FIFO planted in a session root cannot hang a poll.
    const flags = constants.O_RDONLY | constants.O_NONBLOCK | noFollow;
    const handle = await fs.open(file, flags).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ELOOP") throw error;
    });
    if (!handle) return undefined;
    if (process.platform === "linux") {
      const actual = await fs.readlink(`/proc/self/fd/${handle.fd}`, { encoding: "buffer" }).catch(() => undefined);
      if (!actual?.equals(Buffer.from(file))) {
        await handle.close();
        return undefined;
      }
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

// File access confined to one session root.
export interface SessionRoot {
  // The directory's canonical path; listed paths are built from it.
  readonly path: string;
  // Entries of a directory inside the root; empty if it cannot be listed.
  // A function property, so callers may pass it on without its object.
  readonly list: (directory: string) => Promise<string[]>;
  stat(file: string): Promise<LogStat>;
  // Opens the version of `file` described by `expected` and passes `consume` a
  // reader bounded to it. Logs are appended to while they are read, so the same
  // file at least that long is accepted. Throws UnverifiedLog if the file cannot
  // be opened safely, and ChangedLog if it was replaced or shrank.
  readVersion<T>(file: string, expected: LogStat, consume: (read: ReadBytes) => Promise<T>): Promise<T>;
}

// Resolves `directory` through symlinks once, so a tool directory managed by a
// dotfile tool is followed; nothing below it may resolve outside. `guard` runs
// before each file operation and throws to stop the poll.
export async function openSessionRoot(
  files: LogFiles,
  directory: string,
  guard: () => void,
): Promise<SessionRoot | undefined> {
  const root = await files.realpath(directory).catch(() => undefined);
  if (!root) return undefined;

  // Reject links below the canonical root. The adapter verifies the original
  // path at open time too, in case a component changes after this check.
  const checkPath = async (file: string): Promise<void> => {
    if (!isWithinRoot(root, file)) throw new UnverifiedLog();
    const resolved = await files.realpath(file).catch(() => undefined);
    if (resolved !== file) throw new UnverifiedLog();
  };

  return {
    path: root,
    list: async (directory) => {
      try {
        await checkPath(directory);
        return await files.list(directory);
      } catch {
        return [];
      }
    },
    stat: async (file) => {
      await checkPath(file);
      return files.stat(file);
    },
    readVersion: async (file, expected, consume) => {
      const unchanged = (stat: LogStat) => stat.identity === expected.identity && stat.size >= expected.size;
      guard();
      await checkPath(file);
      guard();
      // An open can fail transiently (EMFILE, EAGAIN); retry with backoff rather
      // than remembering this version as unreadable.
      const handle = await files.open(root, file).catch(() => undefined);
      if (!handle) throw new UnverifiedLog();
      try {
        if (!unchanged(await handle.stat())) throw new ChangedLog();
        const result = await consume((start, length) => {
          guard();
          return handle.read(start, length);
        });
        if (!unchanged(await handle.stat())) throw new ChangedLog();
        return result;
      } finally {
        await handle.close();
      }
    },
  };
}
