// What a single connection can do. FTP and SFTP implement it; operations.ts holds the rules.
import { Readable, Writable } from "stream";
import { SafeError } from "./errors.js";

export type FileEncoding = "utf8" | "base64";

export interface Entry {
  name: string;
  type: "file" | "directory" | "symlink" | "other";
  size: number;
  modifiedDate: string;
  /** Unix permission bits, when the server reports them. */
  mode?: number;
}

export interface Session {
  list(dir: string): Promise<Entry[]>;
  /** Size of a file, or null when there is no file at that path. */
  size(path: string): Promise<number | null>;
  download(path: string, to: Writable): Promise<void>;
  upload(from: Readable, path: string): Promise<void>;
  append(data: Buffer, path: string): Promise<void>;
  makeDirectory(path: string): Promise<void>;
  remove(path: string): Promise<void>;
  removeEmptyDirectory(path: string): Promise<void>;
  removeTree(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** Rename over an existing file in one step, or fail without touching it. */
  replace(from: string, to: string): Promise<void>;
  chmod(path: string, mode: number): Promise<void>;
}

export interface Connector {
  /** Connect, run, disconnect. Errors come back redacted. */
  run<T>(action: string, operation: (session: Session) => Promise<T>): Promise<T>;
}

export const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;

export const tooLarge = (limit: number, setting: string) =>
  new SafeError(`the file is larger than the ${megabytes(limit)} limit (${setting})`);

/** A destination that passes data to `sink` and fails once more than `limit` bytes arrive (0 = no limit). */
export function boundedSink(limit: number, setting: string, sink: (chunk: Buffer) => void) {
  let bytes = 0;
  let exceeded: SafeError | undefined;
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (limit && bytes > limit) return done((exceeded = tooLarge(limit, setting)));
      try {
        sink(chunk);
        done();
      } catch (error) {
        done(error as Error);
      }
    },
  });
  // The transfer reports the failure; this only keeps the stream's own event from being unhandled.
  stream.on("error", () => {});
  return { stream, bytes: () => bytes, exceeded: () => exceeded };
}

/** Download at most `limit` bytes. The library may replace our error with its own, so restore it. */
export async function fetchBounded(
  session: Session, path: string, limit: number, setting: string, sink: (chunk: Buffer) => void,
): Promise<number> {
  const target = boundedSink(limit, setting, sink);
  try {
    await session.download(path, target.stream);
  } catch (error) {
    throw target.exceeded() ?? error;
  }
  const failed = target.exceeded();
  if (failed) throw failed;
  return target.bytes();
}

export function bufferStream(data: Buffer): Readable {
  function* chunks() {
    for (let i = 0; i < data.length; i += 65536) yield data.subarray(i, i + 65536);
  }
  return Readable.from(chunks(), { objectMode: false });
}
