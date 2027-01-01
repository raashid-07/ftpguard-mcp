import Ssh2SftpClient from "ssh2-sftp-client";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { createHash } from "crypto";
import { PassThrough, Readable, Writable } from "stream";
import { failure, SafeError } from "./errors.js";
import { Connector, Entry, Session } from "./session.js";
import { isOnePasswordRef, readOnePasswordSecret } from "./onepassword.js";

export interface SftpConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  passphrase: string;     // decrypted passphrase for SSH private key; ignored when no key is found
  privateKeyPath: string; // path to SSH private key, or a 1Password reference (op://vault/item/field)
  hostKeySha256?: string; // base64 SHA-256 of the SSH host key
  allowUnknownHostKey?: boolean; // connect without checking the host key
  timeoutMs?: number;             // longest wait without progress
}

function resolvePrivateKey(keyPath: string): Buffer | undefined {
  const expanded =
    keyPath === "~"
      ? os.homedir()
      : keyPath.startsWith("~/")
        ? path.join(os.homedir(), keyPath.slice(2))
        : keyPath;
  if (fs.existsSync(expanded)) return fs.readFileSync(expanded);
  return undefined;
}

const DEFAULT_KEY_PATHS = ["~/.ssh/id_ed25519", "~/.ssh/id_rsa", "~/.ssh/id_ecdsa"];

const fingerprintOf = (key: Buffer) => createHash("sha256").update(key).digest("base64").replace(/=+$/, "");

async function safeDisconnect(client: Ssh2SftpClient): Promise<void> {
  try { await client.end(); } catch { /* ignore disconnect errors */ }
}

const bits = (rights: string) => (rights.includes("r") ? 4 : 0) + (rights.includes("w") ? 2 : 0) + (rights.includes("x") ? 1 : 0);
const missing = (error: unknown) => {
  const code = (error as { code?: unknown }).code;
  return code === 2 || code === "ENOENT";
};

/** Rejects `expired` after `ms` without a call to `touch`. */
function idleTimer(ms: number) {
  let timer: NodeJS.Timeout | undefined;
  let reject: (error: Error) => void = () => {};
  const expired = new Promise<never>((_resolve, r) => (reject = r));
  expired.catch(() => {});
  const touch = () => {
    clearTimeout(timer);
    if (ms) timer = setTimeout(() => reject(new SafeError(`the server did not respond within ${ms / 1000} s (FTP_TIMEOUT_MS)`)), ms);
  };
  return { expired, touch, stop: () => clearTimeout(timer) };
}

function sftpSession(client: Ssh2SftpClient, touch: () => void): Session {
  const step = async <T>(promise: Promise<T>): Promise<T> => {
    touch();
    const result = await promise;
    touch();
    return result;
  };
  /** Pass data through while counting it as progress. */
  const progress = () => new PassThrough().on("data", touch);

  const session: Session = {
    async list(dir) {
      const list = await step(client.list(dir));
      return list.map((item): Entry => ({
        name: item.name,
        type: item.type === "d" ? "directory" : item.type === "-" ? "file" : item.type === "l" ? "symlink" : "other",
        size: item.size,
        modifiedDate: new Date(item.modifyTime).toISOString(),
        mode: bits(item.rights.user) * 64 + bits(item.rights.group) * 8 + bits(item.rights.other),
      }));
    },
    async size(remotePath) {
      try {
        return (await step(client.stat(remotePath))).size;
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
    async download(remotePath, to: Writable) {
      const through = progress();
      const done = new Promise<void>((resolve, reject) => {
        to.once("finish", resolve).once("error", reject);
        through.once("error", reject);
      });
      through.pipe(to);
      await step(Promise.all([client.get(remotePath, through), done]));
    },
    async upload(from: Readable, remotePath) {
      const through = progress();
      from.once("error", (error) => through.destroy(error));
      await step(client.put(from.pipe(through), remotePath));
    },
    async append(data, remotePath) { await step(client.append(data, remotePath)); },
    async makeDirectory(remotePath) { await step(client.mkdir(remotePath, true)); },
    async remove(remotePath) { await step(client.delete(remotePath)); },
    async removeEmptyDirectory(remotePath) { await step(client.rmdir(remotePath, false)); },
    // Walked here, not by the library, so a symbolic link is removed and never followed.
    async removeTree(remotePath) {
      for (const entry of await session.list(remotePath)) {
        const child = path.posix.join(remotePath, entry.name);
        if (entry.type === "directory") await session.removeTree(child);
        else await session.remove(child);
      }
      await session.removeEmptyDirectory(remotePath);
    },
    async rename(from, to) { await step(client.rename(from, to)); },
    // The OpenSSH extension is atomic; plain SFTP rename refuses to overwrite.
    async replace(from, to) { await step(client.posixRename(from, to)); },
    async chmod(remotePath, mode) { await step(client.chmod(remotePath, mode)); },
  };
  return session;
}

export class SftpClient implements Connector {
  private config: SftpConfig;
  private privateKeyPromise: Promise<Buffer | undefined> | undefined;

  constructor(config: SftpConfig) {
    this.config = config;
  }

  // Resolve key from explicit path or 1Password reference first, then fall
  // back to ~/.ssh defaults. The in-flight promise is memoized so concurrent
  // first-time connections share one resolution — 1Password is consulted at
  // most once per process (each read may trigger an authorization prompt).
  // Failures are not cached, so a transient error stays retryable.
  private resolvePrivateKeyMaterial(): Promise<Buffer | undefined> {
    this.privateKeyPromise ??= this.loadPrivateKey().catch((error) => {
      this.privateKeyPromise = undefined;
      throw error;
    });
    return this.privateKeyPromise;
  }

  private async loadPrivateKey(): Promise<Buffer | undefined> {
    let privateKey: Buffer | undefined;
    if (this.config.privateKeyPath) {
      if (isOnePasswordRef(this.config.privateKeyPath)) {
        privateKey = Buffer.from(await readOnePasswordSecret(this.config.privateKeyPath));
      } else {
        privateKey = resolvePrivateKey(this.config.privateKeyPath);
        if (!privateKey) {
          throw new Error(
            `FTP_PRIVATE_KEY_PATH is set to "${this.config.privateKeyPath}" but no key could be read from that path.`
          );
        }
      }
    } else if (!this.config.password) {
      // Only auto-detect a default SSH key when no password was configured
      // either — otherwise an unrelated local key (e.g. a personal GitHub
      // key at ~/.ssh/id_rsa) silently shadows an explicitly configured
      // FTP_PASSWORD and gets tried against a host it has nothing to do with.
      for (const p of DEFAULT_KEY_PATHS) {
        privateKey = resolvePrivateKey(p);
        if (privateKey) break;
      }
    }

    return privateKey;
  }

  private async buildClientOptions() {
    const privateKey = await this.resolvePrivateKeyMaterial();

    const clientOptions: Record<string, unknown> = {
      host: this.config.host,
      port: this.config.port,
      username: this.config.user,
    };

    if (privateKey) {
      clientOptions.privateKey = privateKey;
      if (this.config.passphrase) clientOptions.passphrase = this.config.passphrase;
    } else {
      clientOptions.password = this.config.password;
    }

    return clientOptions;
  }

  // Connect, run one operation, disconnect. The host key is checked before any credential is sent.
  async run<T>(action: string, operation: (session: Session) => Promise<T>): Promise<T> {
    let options: Record<string, unknown>;
    try {
      options = await this.buildClientOptions();
    } catch (error) {
      // Key and 1Password problems are local configuration errors; their message is the fix.
      throw new SafeError(`Failed to ${action}: ${error instanceof Error ? error.message : String(error)}`);
    }

    const expected = this.config.hostKeySha256?.replace(/=+$/, "");
    let rejected: string | undefined;
    options.hostVerifier = (key: Buffer) => {
      const actual = fingerprintOf(key);
      if (expected ? actual === expected : this.config.allowUnknownHostKey) return true;
      rejected = actual;
      return false;
    };

    const timeout = this.config.timeoutMs ?? 0;
    if (timeout) options.readyTimeout = timeout;

    const client = new Ssh2SftpClient();
    const idle = idleTimer(timeout);
    let timedOut = false;
    try {
      await client.connect(options);
      idle.touch();
      return await Promise.race([
        operation(sftpSession(client, idle.touch)),
        idle.expired.catch((error) => { timedOut = true; throw error; }),
      ]);
    } catch (error) {
      if (rejected) {
        throw failure(action, new SafeError(
          expected
            ? `the server's host key does not match FTP_HOST_KEY_SHA256 (it presented SHA256:${rejected}). Nothing was sent.`
            : `FTP_HOST_KEY_SHA256 is not set. The server presented SHA256:${rejected}. Confirm it with your host, then set it. Nothing was sent.`,
        ));
      }
      throw failure(action, error);
    } finally {
      idle.stop();
      // A silent server would also stall a polite goodbye.
      if (timedOut) (client as unknown as { client: { destroy(): void } }).client.destroy();
      else await safeDisconnect(client);
    }
  }
}
