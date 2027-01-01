// Every tool goes through here: folder limit, symlink check, backup, dry run, atomic write, size limits.
import * as fs from "fs";
import * as path from "path";
import { randomBytes } from "crypto";
import { isUtf8 } from "buffer";
import { finished } from "stream/promises";
import type { Readable } from "stream";
import { SafeError } from "./errors.js";
import { assertNotProtected, resolveRemote } from "./guard.js";
import { BackupRecord, BackupStore } from "./backups.js";
import {
  Connector, Entry, FileEncoding, Session, boundedSink, bufferStream, fetchBounded, tooLarge,
} from "./session.js";

export interface Settings {
  root?: string;
  allowRecursiveDelete: boolean;
  atomicWrites: boolean;
  dryRun: boolean;
  maxInlineBytes: number;   // content that passes through the assistant
  maxTransferBytes: number; // any single file
  backups?: BackupStore;
}

const INLINE = "FTP_MAX_INLINE_BYTES";
const TRANSFER = "FTP_MAX_TRANSFER_BYTES";

export interface Change {
  dryRun: boolean;
  backupId?: string;
}

export class Operations {
  constructor(private connector: Connector, readonly settings: Settings) {}

  /** The smaller of the two limits, for content that passes through the assistant. */
  private get inlineLimit(): [number, string] {
    const { maxInlineBytes: inline, maxTransferBytes: transfer } = this.settings;
    return inline && (!transfer || inline <= transfer) ? [inline, INLINE] : [transfer, TRANSFER];
  }

  private checkSize(bytes: number, [limit, setting]: [number, string]): void {
    if (limit && bytes > limit) throw tooLarge(limit, setting);
  }

  private resolve(remotePath: string): string {
    return resolveRemote(remotePath, this.settings.root);
  }

  private disposable(remotePath: string): string {
    const resolved = this.resolve(remotePath);
    assertNotProtected(resolved, this.settings.root);
    return resolved;
  }

  private dry(requested?: boolean): boolean {
    return this.settings.dryRun || requested === true;
  }

  /**
   * With FTP_ROOT set, refuse a path that goes through a symbolic link below it. `linkItself` allows
   * the last part to be a link, for operations that act on the link and not on its target.
   */
  private async noLinks(session: Session, resolved: string, linkItself = false): Promise<void> {
    const { root } = this.settings;
    if (!root || resolved === root) return;
    const parts = resolved.slice(root.length + 1).split("/");
    let dir = root;
    for (let i = 0; i < parts.length; i++) {
      const entry = (await session.list(dir)).find((item) => item.name === parts[i]);
      if (!entry) return;
      if (entry.type === "symlink" && !(linkItself && i === parts.length - 1)) {
        throw new SafeError("That path goes through a symbolic link, which is not allowed when FTP_ROOT is set.");
      }
      dir = `${dir}/${parts[i]}`;
    }
  }

  /** What is at this path now, or null. */
  private async find(session: Session, resolved: string): Promise<Entry | null> {
    const clean = resolved.replace(/(.)\/+$/, "$1");
    const name = path.posix.basename(clean);
    const entry = (await session.list(path.posix.dirname(clean))).find((item) => item.name === name);
    if (entry) return entry;
    // A server may leave a file out of its listing; ask for it directly before calling it absent.
    const size = await session.size(clean);
    return size === null ? null : { name, type: "file", size, modifiedDate: "" };
  }

  /** Copy what is there before changing it. A failed copy stops the change. */
  private async backup(
    session: Session, operation: string, resolved: string, entry: Entry | null, current?: Buffer,
  ): Promise<string | undefined> {
    const store = this.settings.backups;
    if (!store) return undefined;
    if (entry?.type === "directory") throw new SafeError("That path is a directory.");
    const record = await store.save(
      { operation, remotePath: resolved, existed: entry !== null, mode: entry?.mode },
      async (fd) => {
        if (!entry) return;
        if (current) return fs.writeFileSync(fd, current);
        await fetchBounded(session, resolved, this.settings.maxTransferBytes, TRANSFER, (chunk) => fs.writeFileSync(fd, chunk));
      },
    );
    return record.id;
  }

  /** Write a file, either in place or as a temporary file renamed over the target. */
  private async write(
    session: Session, resolved: string, source: () => Readable, bytes: number, entry: Entry | null,
  ): Promise<void> {
    // Renaming over a link would replace the link with a file, so links are written through.
    if (!this.settings.atomicWrites || entry?.type === "symlink") return session.upload(source(), resolved);
    const temporary = path.posix.join(path.posix.dirname(resolved), `.ftpguard-${randomBytes(9).toString("hex")}.tmp`);
    try {
      await session.upload(source(), temporary);
      const written = await session.size(temporary);
      if (written !== null && written !== bytes) throw new SafeError("the uploaded copy has the wrong size");
      if (entry?.mode !== undefined) await session.chmod(temporary, entry.mode).catch(() => {});
      if (entry) await session.replace(temporary, resolved);
      else await session.rename(temporary, resolved);
    } catch (error) {
      await session.remove(temporary).catch(() => {});
      if (error instanceof SafeError) throw error;
      throw new SafeError(
        "atomic replacement failed and the existing file was left unchanged. " +
        "The server may not support it; set FTP_ATOMIC_WRITES=false to write in place.",
      );
    }
  }

  /** Look up the current file only when a setting needs to know about it. */
  private async current(session: Session, resolved: string, dryRun: boolean): Promise<Entry | null> {
    const { atomicWrites, backups } = this.settings;
    return dryRun || atomicWrites || backups ? this.find(session, resolved) : null;
  }

  list(remotePath: string): Promise<Entry[]> {
    const resolved = this.resolve(remotePath);
    return this.connector.run("list directory", async (session) => {
      await this.noLinks(session, resolved);
      return session.list(resolved);
    });
  }

  download(remotePath: string): Promise<{ content: string; encoding: FileEncoding }> {
    const resolved = this.resolve(remotePath);
    return this.connector.run("download file", async (session) => {
      await this.noLinks(session, resolved);
      const chunks: Buffer[] = [];
      await fetchBounded(session, resolved, ...this.inlineLimit, (chunk) => chunks.push(Buffer.from(chunk)));
      const buffer = Buffer.concat(chunks);
      return isUtf8(buffer)
        ? { content: buffer.toString("utf8"), encoding: "utf8" as const }
        : { content: buffer.toString("base64"), encoding: "base64" as const };
    });
  }

  upload(remotePath: string, data: Buffer, dryRun?: boolean): Promise<Change> {
    const resolved = this.resolve(remotePath);
    this.checkSize(data.length, this.inlineLimit);
    return this.put("upload file", resolved, () => bufferStream(data), data.length, dryRun);
  }

  /** Upload from a local stream that can be opened once. */
  put(action: string, resolved: string, source: () => Readable, bytes: number, dryRun?: boolean): Promise<Change> {
    const dry = this.dry(dryRun);
    return this.connector.run(action, async (session) => {
      await this.noLinks(session, resolved);
      const entry = await this.current(session, resolved, dry);
      if (entry?.type === "directory") throw new SafeError("That path is a directory.");
      if (dry) return { dryRun: true };
      const backupId = await this.backup(session, "upload", resolved, entry);
      await this.write(session, resolved, source, bytes, entry);
      return { dryRun: false, backupId };
    });
  }

  async uploadStream(
    remotePath: string, source: () => Readable, bytes: number, dryRun?: boolean,
  ): Promise<Change & { remoteSize: number | null }> {
    const resolved = this.resolve(remotePath);
    this.checkSize(bytes, [this.settings.maxTransferBytes, TRANSFER]);
    const change = await this.put("upload file", resolved, source, bytes, dryRun);
    const remoteSize = change.dryRun
      ? null
      : await this.connector.run("check the upload", (session) => session.size(resolved)).catch(() => null);
    return { ...change, remoteSize };
  }

  downloadInto(remotePath: string, fd: number): Promise<void> {
    const resolved = this.resolve(remotePath);
    return this.connector.run("download file", async (session) => {
      await this.noLinks(session, resolved);
      const target = boundedSink(this.settings.maxTransferBytes, TRANSFER, (chunk) => fs.writeFileSync(fd, chunk));
      try {
        await session.download(resolved, target.stream);
        if (!target.stream.writableFinished) await finished(target.stream);
      } catch (error) {
        throw target.exceeded() ?? error;
      }
    });
  }

  edit(
    remotePath: string, oldText: string, newText: string, replaceAll?: boolean, dryRun?: boolean,
  ): Promise<Change & { replacements: number; fileSize: number }> {
    const resolved = this.resolve(remotePath);
    const dry = this.dry(dryRun);
    if (oldText === "") throw new SafeError("oldText must not be empty");
    if (oldText === newText) throw new SafeError("oldText and newText are identical; nothing to change");
    return this.connector.run("edit file", async (session) => {
      await this.noLinks(session, resolved);
      const chunks: Buffer[] = [];
      await fetchBounded(session, resolved, ...this.inlineLimit, (chunk) => chunks.push(Buffer.from(chunk)));
      const before = Buffer.concat(chunks);
      if (!isUtf8(before)) {
        throw new SafeError("It is a binary file and cannot be text-edited. Use download-file/upload-file with base64 encoding instead.");
      }
      const content = before.toString("utf8");
      const replacements = content.split(oldText).length - 1;
      if (replacements === 0) {
        throw new SafeError("oldText was not found. It must match the file content exactly, including whitespace and line breaks.");
      }
      if (replacements > 1 && !replaceAll) {
        throw new SafeError(`oldText matches ${replacements} places. Include more surrounding context, or set replaceAll to true.`);
      }
      // A replacer function, so "$&" and friends in newText are inserted literally.
      const after = Buffer.from(
        replaceAll ? content.split(oldText).join(newText) : content.replace(oldText, () => newText), "utf8");
      this.checkSize(after.length, this.inlineLimit);
      const result = { replacements, fileSize: after.length };
      if (dry) return { ...result, dryRun: true };
      const entry = await this.current(session, resolved, false);
      const backupId = await this.backup(session, "edit", resolved, entry, before);
      await this.write(session, resolved, () => bufferStream(after), after.length, entry);
      return { ...result, dryRun: false, backupId };
    });
  }

  append(remotePath: string, data: Buffer, dryRun?: boolean): Promise<Change> {
    const resolved = this.resolve(remotePath);
    const dry = this.dry(dryRun);
    this.checkSize(data.length, this.inlineLimit);
    return this.connector.run("append to file", async (session) => {
      await this.noLinks(session, resolved);
      if (dry) return { dryRun: true };
      const entry = this.settings.backups ? await this.find(session, resolved) : null;
      const backupId = await this.backup(session, "append", resolved, entry);
      await session.append(data, resolved);
      return { dryRun: false, backupId };
    });
  }

  createDirectory(remotePath: string, dryRun?: boolean): Promise<Change> {
    const resolved = this.resolve(remotePath);
    const dry = this.dry(dryRun);
    return this.connector.run("create directory", async (session) => {
      await this.noLinks(session, resolved);
      if (!dry) await session.makeDirectory(resolved);
      return { dryRun: dry };
    });
  }

  deleteFile(remotePath: string, dryRun?: boolean): Promise<Change> {
    const resolved = this.disposable(remotePath);
    const dry = this.dry(dryRun);
    return this.connector.run("delete file", async (session) => {
      await this.noLinks(session, resolved, true);
      let backupId: string | undefined;
      if (dry || this.settings.backups) {
        const entry = await this.find(session, resolved);
        if (!entry) throw new SafeError("not found; nothing was deleted");
        if (entry.type === "directory") throw new SafeError("That path is a directory.");
        // Deleting a link leaves its target alone, so there is nothing to copy.
        if (!dry && entry.type !== "symlink") backupId = await this.backup(session, "delete", resolved, entry);
      }
      if (!dry) await session.remove(resolved);
      return { dryRun: dry, backupId };
    });
  }

  deleteDirectory(remotePath: string, recursive = false, dryRun?: boolean): Promise<Change> {
    const dry = this.dry(dryRun);
    if (recursive && !this.settings.allowRecursiveDelete) {
      throw new SafeError("Recursive delete is disabled. Set FTP_ALLOW_RECURSIVE_DELETE=true to allow it.");
    }
    if (recursive && this.settings.backups) {
      throw new SafeError("Recursive delete cannot be backed up, so it is refused while FTP_BACKUP_DIR is set.");
    }
    const resolved = this.disposable(remotePath);
    return this.connector.run("delete directory", async (session) => {
      await this.noLinks(session, resolved);
      if (!recursive) {
        // Check first: some servers remove a folder's contents on RMD.
        if ((await session.list(resolved)).some((item) => item.name !== "." && item.name !== "..")) {
          throw new SafeError("the directory is not empty");
        }
        if (!dry) await session.removeEmptyDirectory(resolved);
      } else if (dry) {
        await session.list(resolved);
      } else {
        await session.removeTree(resolved);
      }
      return { dryRun: dry };
    });
  }

  rename(fromPath: string, toPath: string, dryRun?: boolean): Promise<Change> {
    const from = this.disposable(fromPath);
    const to = this.resolve(toPath);
    const dry = this.dry(dryRun);
    return this.connector.run("rename", async (session) => {
      await this.noLinks(session, from, true);
      await this.noLinks(session, to);
      let backupId: string | undefined;
      if (dry || this.settings.backups) {
        if (!(await this.find(session, from))) throw new SafeError("the source was not found");
        const existing = await this.find(session, to);
        if (!dry && existing && existing.type === "file") backupId = await this.backup(session, "rename", to, existing);
      }
      if (!dry) await session.rename(from, to);
      return { dryRun: dry, backupId };
    });
  }

  listBackups(remotePath?: string, limit = 20): BackupRecord[] {
    const wanted = remotePath === undefined ? undefined : this.resolve(remotePath);
    return (this.settings.backups?.list() ?? [])
      .filter((record) => wanted === undefined || record.remotePath === wanted)
      // Backups of paths outside the current folder limit are not shown.
      .filter((record) => { try { this.resolve(record.remotePath); return true; } catch { return false; } })
      .slice(0, limit);
  }

  /** Put a file back as it was. The state being replaced is backed up too, so this can be undone. */
  restore(id: string, dryRun?: boolean): Promise<Change & { remotePath: string; action: "restored" | "removed" | "nothing" }> {
    if (!this.settings.backups) throw new SafeError("Backups are not enabled (FTP_BACKUP_DIR).");
    const { record, content } = this.settings.backups.load(id);
    const resolved = this.disposable(record.remotePath);
    const dry = this.dry(dryRun);
    return this.connector.run("restore backup", async (session) => {
      await this.noLinks(session, resolved);
      const entry = await this.find(session, resolved);
      if (entry?.type === "directory") throw new SafeError("A directory is now at that path.");
      const action = record.existed ? "restored" as const : entry ? "removed" as const : "nothing" as const;
      if (dry || action === "nothing") return { remotePath: resolved, action, dryRun: dry };
      const backupId = await this.backup(session, "restore", resolved, entry);
      if (action === "removed") await session.remove(resolved);
      else await this.write(session, resolved, () => bufferStream(content), content.length, entry);
      return { remotePath: resolved, action, dryRun: false, backupId };
    });
  }
}
