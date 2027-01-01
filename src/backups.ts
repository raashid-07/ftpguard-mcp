// Copies taken before a file is changed, kept on this computer so rollback works for every protocol.
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createHash, randomBytes } from "crypto";
import { SafeError } from "./errors.js";

export interface BackupRecord {
  id: string;
  createdAt: string;
  operation: string;
  remotePath: string;
  existed: boolean; // false: the operation created the file, so rolling back removes it
  size: number;
  sha256: string;
  mode?: number;
}

const ID = /^\d{8}T\d{9}Z-[0-9a-f]{12}$/;
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

export class BackupStore {
  readonly directory: string;

  /** `connection` keeps one server's backups from being restored onto another. */
  constructor(root: string, connection: string) {
    const expanded = root === "~" || root.startsWith("~/") ? path.join(os.homedir(), root.slice(1)) : root;
    if (!path.isAbsolute(expanded)) throw new Error("FTP_BACKUP_DIR must be an absolute path.");
    fs.mkdirSync(expanded, { recursive: true, mode: 0o700 });
    const id = digest(Buffer.from(connection)).slice(0, 16);
    this.directory = path.join(fs.realpathSync(expanded), id);
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") fs.chmodSync(this.directory, 0o700);
  }

  /**
   * Save a backup. `fill` writes the current content to the descriptor. The record is written last,
   * so a failed or partial copy is never listed or restored.
   */
  async save(
    details: { operation: string; remotePath: string; existed: boolean; mode?: number },
    fill: (fd: number) => Promise<void> | void,
  ): Promise<BackupRecord> {
    const now = new Date();
    const id = `${now.toISOString().replace(/[-:.]/g, "")}-${randomBytes(6).toString("hex")}`;
    const data = path.join(this.directory, `${id}.bin`);
    const fd = fs.openSync(data, "wx+", 0o600);
    try {
      await fill(fd);
      fs.fsyncSync(fd);
      const content = fs.readFileSync(data);
      const record: BackupRecord = { id, createdAt: now.toISOString(), ...details, size: content.length, sha256: digest(content) };
      fs.writeFileSync(path.join(this.directory, `${id}.json`), JSON.stringify(record), { flag: "wx", mode: 0o600 });
      return record;
    } catch (error) {
      fs.rmSync(data, { force: true });
      throw error;
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Newest first. */
  list(): BackupRecord[] {
    return fs.readdirSync(this.directory)
      .filter((name) => name.endsWith(".json") && ID.test(name.slice(0, -5)))
      .sort()
      .reverse()
      .map((name) => JSON.parse(fs.readFileSync(path.join(this.directory, name), "utf8")) as BackupRecord);
  }

  load(id: string): { record: BackupRecord; content: Buffer } {
    if (!ID.test(id)) throw new SafeError("That is not a backup id.");
    let record: BackupRecord;
    let content: Buffer;
    try {
      record = JSON.parse(fs.readFileSync(path.join(this.directory, `${id}.json`), "utf8"));
      content = fs.readFileSync(path.join(this.directory, `${id}.bin`));
    } catch {
      throw new SafeError("No backup with that id exists for this connection.");
    }
    if (digest(content) !== record.sha256) throw new SafeError("That backup is damaged (checksum mismatch); nothing was changed.");
    return { record, content };
  }
}
