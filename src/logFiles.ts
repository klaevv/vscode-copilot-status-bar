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
  list(directory: string): Promise<string[]>;
  stat(file: string): Promise<LogStat>;
  openIfVerified(canonicalRoot: string, canonicalFile: string): Promise<OpenLog | undefined>;
  realpath(file: string): Promise<string>;
}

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

// macOS 11+ refuses a link in any path component; Linux reports a descriptor's real path.
export function supportsContextUsage(): boolean {
  return process.platform === "linux" ||
    (process.platform === "darwin" && Number.parseInt(os.release(), 10) >= 20);
}

export const nodeFiles: LogFiles = {
  available: supportsContextUsage,
  list: (directory) => fs.readdir(directory),
  stat: async (file) => logStat(await fs.stat(file, { bigint: true })),
  openIfVerified: async (root, file) => {
    if (!isWithinRoot(root, file)) return undefined;
    const noFollow = process.platform === "darwin" ? DARWIN_NOFOLLOW_ANY : constants.O_NOFOLLOW;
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

export interface SessionRoot {
  readonly path: string;
  readonly list: (directory: string) => Promise<string[]>;
  stat(file: string): Promise<LogStat>;
  readVersion<T>(file: string, expected: LogStat, consume: (read: ReadBytes) => Promise<T>): Promise<T>;
}

export async function openSessionRoot(
  files: LogFiles,
  directory: string,
  throwIfInactive: () => void,
): Promise<SessionRoot | undefined> {
  const root = await files.realpath(directory).catch(() => undefined);
  if (!root) return undefined;

  const requireInsideRootWithoutLinks = async (file: string): Promise<void> => {
    if (!isWithinRoot(root, file)) throw new UnverifiedLog();
    const resolved = await files.realpath(file).catch(() => undefined);
    if (resolved !== file) throw new UnverifiedLog();
  };

  return {
    path: root,
    list: async (directory) => {
      try {
        await requireInsideRootWithoutLinks(directory);
        return await files.list(directory);
      } catch {
        return [];
      }
    },
    stat: async (file) => {
      await requireInsideRootWithoutLinks(file);
      return files.stat(file);
    },
    readVersion: async (file, expected, consume) => {
      const sameFileGrownOrEqual = (stat: LogStat) => stat.identity === expected.identity && stat.size >= expected.size;
      throwIfInactive();
      await requireInsideRootWithoutLinks(file);
      throwIfInactive();
      const handle = await files.openIfVerified(root, file).catch(() => undefined);
      if (!handle) throw new UnverifiedLog();
      try {
        if (!sameFileGrownOrEqual(await handle.stat())) throw new ChangedLog();
        const result = await consume((start, length) => {
          throwIfInactive();
          return handle.read(start, length);
        });
        if (!sameFileGrownOrEqual(await handle.stat())) throw new ChangedLog();
        return result;
      } finally {
        await handle.close();
      }
    },
  };
}
