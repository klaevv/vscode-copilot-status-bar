import { BigIntStats, constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ChangedLog, LogStat, ReadBytes } from "./sessionLog";

// The context feature's only disk access. Everything above it goes through a
// `SessionRoot`, which lists, stats, and reads only regular files that resolve
// inside one session directory, without following a link out of it or blocking
// on a special file. Keep every filesystem safeguard here.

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
  if (!stat.isFile()) throw new Error("Not a regular session file");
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
    // Non-blocking, so a FIFO planted in a session directory cannot hang a poll.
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

// File access confined to one session directory.
export interface SessionRoot {
  // The directory's canonical path; listed paths are built from it.
  readonly path: string;
  // Entries of a directory inside the root; empty if it cannot be listed.
  list(directory: string): Promise<string[]>;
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

  // Guards listing and stat only. A path swapped after this check exposes names
  // and metadata, which ARCHITECTURE.md accepts; contents are verified in `open`.
  async function scoped(file: string): Promise<string> {
    const resolved = await files.realpath(file);
    if (!isWithinRoot(root as string, resolved)) throw new Error("Path outside the session directory");
    return resolved;
  }

  return {
    path: root,
    list: async (directory) => {
      try {
        return await files.list(await scoped(directory));
      } catch {
        return [];
      }
    },
    stat: async (file) => files.stat(await scoped(file)),
    readVersion: async (file, expected, consume) => {
      const unchanged = (stat: LogStat) => stat.identity === expected.identity && stat.size >= expected.size;
      guard();
      const resolved = await files.realpath(file).catch(() => undefined);
      guard();
      if (!resolved) throw new UnverifiedLog();
      const handle = await files.open(root, resolved);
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
