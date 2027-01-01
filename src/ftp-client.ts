import { Client, enterPassiveModeIPv6 } from "basic-ftp";
import type { FTPContext, FTPResponse } from "basic-ftp";
// basic-ftp exports these two only from its transfer module, not from the package root.
import { connectForPassiveTransfer, parsePasvResponse } from "basic-ftp/dist/transfer.js";
import { isUtf8 } from "buffer";
import { posix } from "path";
import type { Readable, Writable } from "stream";
import { failure, safeErrorSummary, sanitizeTrace, SafeError } from "./errors.js";
import { Connector, Entry, FileEncoding, Session, bufferStream } from "./session.js";

// Define FTP config interface
export interface FtpConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  secure: boolean;
  rejectUnauthorized?: boolean;
  timeoutMs?: number; // longest silence on the control or data connection
}

export type { FileEncoding };

// PASV fallback for servers without EPSV: use only the port from the reply and open the
// data connection to the host the control connection already uses. Servers behind NAT
// often advertise a private address in PASV, which basic-ftp 6 rejects by default, and
// ignoring the advertised host also keeps a server from directing the data connection
// to another machine.
async function enterPassiveModeControlHost(ftp: FTPContext): Promise<FTPResponse> {
  const res = await ftp.request("PASV");
  const { port } = parsePasvResponse(res.message);
  const controlHost = ftp.socket.remoteAddress;
  if (controlHost === undefined) {
    throw new Error("Control socket is disconnected, can't get remote address.");
  }
  await connectForPassiveTransfer(controlHost, port, ftp);
  return res;
}

class ControlHostClient extends Client {
  constructor(timeoutMs?: number) {
    super(timeoutMs);
    this.prepareTransfer = this._enterFirstCompatibleMode([enterPassiveModeIPv6, enterPassiveModeControlHost]);
  }
}

const TYPES = { 1: "file", 2: "directory", 3: "symlink" } as const;

function ftpSession(client: Client): Session {
  const inside = async <T>(operation: () => Promise<T>): Promise<T> => {
    // basic-ftp's recursive helpers change directory; come back so relative paths keep their meaning.
    const start = await client.pwd();
    try {
      return await operation();
    } finally {
      await client.cd(start);
    }
  };
  return {
    async list(dir) {
      const list = await client.list(dir);
      return list
        .filter((item) => item.name !== "." && item.name !== "..")
        .map((item): Entry => {
          const p = item.permissions;
          return {
            name: item.name,
            type: TYPES[item.type as 1 | 2 | 3] ?? "other",
            size: item.size,
            modifiedDate: item.modifiedAt ? item.modifiedAt.toISOString() : "",
            ...(p ? { mode: p.user * 64 + p.group * 8 + p.world } : {}),
          };
        });
    },
    async size(path) {
      try {
        return await client.size(path);
      } catch (error) {
        if ((error as { code?: number }).code === 550) return null;
        throw error;
      }
    },
    async download(path, to: Writable) { await client.downloadTo(to, path); },
    async upload(from: Readable, path) { await client.uploadFrom(from, path); },
    async append(data, path) { await client.appendFrom(bufferStream(data), path); },
    async makeDirectory(path) { await inside(() => client.ensureDir(path)); },
    async remove(path) { await client.remove(path); },
    async removeEmptyDirectory(path) { await client.removeEmptyDir(path); },
    async removeTree(path) { await client.removeDir(path); },
    async rename(from, to) { await client.rename(from, to); },
    // RNFR/RNTO overwrites on most Unix servers and is refused by others.
    async replace(from, to) { await client.rename(from, to); },
    async chmod(path, mode) {
      if (/[\r\n]/.test(path)) throw new SafeError("invalid path");
      await client.send(`SITE CHMOD ${mode.toString(8)} ${posix.normalize(path)}`);
    },
  };
}

// Create FTP client wrapper
export class FtpClient implements Connector {
  private config: FtpConfig;

  constructor(config: FtpConfig) {
    this.config = config;
  }

  async run<T>(action: string, operation: (session: Session) => Promise<T>): Promise<T> {
    try {
      return await this.withConnection((client) => operation(ftpSession(client)));
    } catch (error) {
      throw failure(action, error);
    }
  }

  // Shorthands used by the connection-level tests.
  listDirectory(remotePath: string): Promise<Entry[]> {
    return this.run("list directory", (session) => session.list(remotePath));
  }

  async downloadFile(remotePath: string): Promise<{ content: string; encoding: FileEncoding }> {
    const chunks: Buffer[] = [];
    const { Writable } = await import("stream");
    await this.run("download file", (session) => session.download(remotePath, new Writable({
      write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); },
    })));
    const buffer = Buffer.concat(chunks);
    return isUtf8(buffer)
      ? { content: buffer.toString("utf8"), encoding: "utf8" }
      : { content: buffer.toString("base64"), encoding: "base64" };
  }

  uploadFile(remotePath: string, content: string, encoding: FileEncoding = "utf8"): Promise<void> {
    return this.run("upload file", (session) => session.upload(bufferStream(Buffer.from(content, encoding)), remotePath));
  }

  // Runs an operation on a fresh connection, guaranteeing disconnect even on error
  private async withConnection<T>(operation: (client: Client) => Promise<T>): Promise<T> {
    const client = new ControlHostClient(this.config.timeoutMs);
    const started = Date.now();
    const debug = process.env.FTP_DEBUG === "1";
    // stderr only: stdout carries the MCP protocol.
    const trace = (message: string) => {
      if (debug) console.error(`[ftp-debug +${Date.now() - started}ms] ${message}`);
    };
    client.ftp.verbose = debug;
    if (debug) client.ftp.log = (message: string) => trace(sanitizeTrace(message));
    let loggedIn = false;
    try {
      await client.access({
        host: this.config.host,
        port: this.config.port,
        user: this.config.user,
        password: this.config.password,
        secure: this.config.secure,
        ...(this.config.secure ? { secureOptions: { rejectUnauthorized: this.config.rejectUnauthorized !== false } } : {})
      });
      loggedIn = true;
      return await operation(client);
    } catch (error) {
      trace(`failed: ${safeErrorSummary(error)}`);
      throw error;
    } finally {
      // Without a login there is no session to end, and QUIT could stall on a broken TLS socket.
      if (loggedIn) {
        await FtpClient.quit(client);
        // Give the server a moment to release its per-IP connection slot.
        await new Promise((resolve) => setTimeout(resolve, 300));
      } else {
        client.close();
      }
    }
  }

  // Say goodbye before dropping the socket, waiting at most 3 s. Servers that limit connections
  // per address keep an abandoned session counted, which makes later calls fail with 421.
  private static async quit(client: Client): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      if (!client.closed) {
        await Promise.race([
          client.send("QUIT"),
          new Promise((resolve) => { timer = setTimeout(resolve, 3000); }),
        ]);
      }
    } catch {
      // The connection is being discarded anyway; a failed QUIT must not hide the real result.
    } finally {
      clearTimeout(timer);
      client.close();
    }
  }
}
