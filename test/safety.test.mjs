// Backups, rollback, dry run, atomic writes, limits, timeouts and symlink boundaries.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, readFile, readdir, symlink, stat, chmod, realpath } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startFtp, startSftp, createGate, OPENSSH_SFTP, USER, PASSWORD } from "./helpers/servers.mjs";
import { Operations } from "../build/operations.js";

const text = (result) => result.content.map((c) => c.text).join("\n");
const posix = process.platform !== "win32";

async function client(env) {
  const mcp = new Client({ name: "safety-test", version: "1.0.0" });
  await mcp.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["build/index.js"],
    env: { PATH: process.env.PATH, ...env },
    stderr: "ignore",
  }));
  await mcp.listTools(); // makes the SDK validate every result against its output schema
  const call = (name, args) => mcp.callTool({ name, arguments: args });
  const ok = async (name, args) => {
    const result = await call(name, args);
    assert.ok(!result.isError, `${name}: ${text(result)}`);
    return result;
  };
  const refused = async (name, args, pattern) => {
    const result = await call(name, args);
    assert.ok(result.isError, `${name} should fail: ${text(result)}`);
    if (pattern) assert.match(text(result), pattern);
    return result;
  };
  return { mcp, call, ok, refused };
}

async function withServer(protocol, fn, options) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "ftpguard-safety-")));
  const remote = join(base, "remote");
  const local = join(base, "local");
  const backups = join(base, "backups");
  await Promise.all([mkdir(remote), mkdir(local)]);
  const server = protocol === "ftp" ? await startFtp(remote, options) : await startSftp(remote, options);
  const opened = [];
  const connect = async (env = {}) => {
    const c = await client({
      FTP_PROTOCOL: protocol,
      FTP_HOST: "127.0.0.1",
      FTP_PORT: String(server.port),
      FTP_USER: USER,
      FTP_PASSWORD: PASSWORD,
      ...(server.fingerprint ? { FTP_HOST_KEY_SHA256: server.fingerprint } : {}),
      ...env,
    });
    opened.push(c);
    return c;
  };
  const read = (name) => readFile(join(remote, name), "utf8");
  try {
    await fn({ base, remote, local, backups, server, connect, read });
  } finally {
    options?.gate?.release();
    await Promise.all(opened.map((c) => c.mcp.close()));
    await server.close();
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

const temporaries = async (dir) => (await readdir(dir)).filter((name) => name.startsWith(".ftpguard-"));

for (const protocol of ["ftp", "sftp"]) {
  test(`${protocol}: every kind of change can be rolled back, and the rollback undone`, () =>
    withServer(protocol, async ({ remote, backups, connect, read }) => {
      const { ok } = await connect({ FTP_BACKUP_DIR: backups });
      await writeFile(join(remote, "a.txt"), "one");

      const edit = await ok("edit-file", { remotePath: "/a.txt", oldText: "one", newText: "two" });
      const undone = await ok("restore-backup", { backupId: edit.structuredContent.backupId });
      assert.equal(await read("a.txt"), "one");
      await ok("restore-backup", { backupId: undone.structuredContent.backupId });
      assert.equal(await read("a.txt"), "two");

      const appended = await ok("append-file", { remotePath: "/a.txt", content: "+more" });
      await ok("restore-backup", { backupId: appended.structuredContent.backupId });
      assert.equal(await read("a.txt"), "two");

      const deleted = await ok("delete-file", { remotePath: "/a.txt" });
      assert.ok(!existsSync(join(remote, "a.txt")));
      await ok("restore-backup", { backupId: deleted.structuredContent.backupId });
      assert.equal(await read("a.txt"), "two");

      const created = await ok("upload-file", { remotePath: "/new.txt", content: "new" });
      const removal = await ok("restore-backup", { backupId: created.structuredContent.backupId });
      assert.equal(removal.structuredContent.action, "removed");
      assert.ok(!existsSync(join(remote, "new.txt")));

      const listed = await ok("list-backups", { remotePath: "/a.txt" });
      assert.ok(listed.structuredContent.backups.length >= 4);
      assert.ok(listed.structuredContent.backups.every((b) => b.remotePath === "/a.txt"));
    }));

  test(`${protocol}: dry run changes nothing`, () =>
    withServer(protocol, async ({ remote, local, backups, connect, read }) => {
      await writeFile(join(remote, "a.txt"), "one");
      await mkdir(join(remote, "empty"));
      await writeFile(join(local, "up.txt"), "local");
      const calls = [
        ["upload-file", { remotePath: "/a.txt", content: "two" }],
        ["upload-file", { remotePath: "/b.txt", content: "two" }],
        ["upload-local-file", { localPath: join(local, "up.txt"), remotePath: "/a.txt" }],
        ["edit-file", { remotePath: "/a.txt", oldText: "one", newText: "two" }],
        ["append-file", { remotePath: "/a.txt", content: "two" }],
        ["delete-file", { remotePath: "/a.txt" }],
        ["delete-directory", { remotePath: "/empty" }],
        ["rename-file", { fromPath: "/a.txt", toPath: "/c.txt" }],
        ["create-directory", { remotePath: "/made" }],
      ];
      const check = async () => {
        assert.equal(await read("a.txt"), "one");
        assert.deepEqual((await readdir(remote)).sort(), ["a.txt", "empty"]);
      };
      const asked = await connect({ FTP_LOCAL_ROOTS: local, FTP_BACKUP_DIR: backups });
      for (const [name, args] of calls) {
        const result = await asked.ok(name, { ...args, dryRun: true });
        assert.equal(result.structuredContent.dryRun, true, name);
      }
      await check();
      assert.equal((await asked.ok("list-backups", {})).structuredContent.backups.length, 0);

      const forced = await connect({ FTP_LOCAL_ROOTS: local, FTP_DRY_RUN: "true" });
      for (const [name, args] of calls) await forced.ok(name, { ...args, dryRun: false });
      await check();
      await forced.refused("delete-file", { remotePath: "/missing.txt" }, /not found/);
    }));

  test(`${protocol}: size limits stop transfers and leave everything as it was`, () =>
    withServer(protocol, async ({ remote, local, backups, connect, read }) => {
      const big = "x".repeat(300_000);
      await writeFile(join(remote, "big.txt"), big);
      await writeFile(join(remote, "small.txt"), "ok");

      const inline = await connect({ FTP_MAX_INLINE_BYTES: "1000" });
      await inline.refused("download-file", { remotePath: "/big.txt" }, /FTP_MAX_INLINE_BYTES/);
      await inline.refused("edit-file", { remotePath: "/big.txt", oldText: "x", newText: "y", replaceAll: true }, /limit/);
      await inline.refused("upload-file", { remotePath: "/small.txt", content: big }, /limit/);
      await inline.refused("edit-file", { remotePath: "/small.txt", oldText: "ok", newText: big }, /limit/);
      await inline.ok("download-file", { remotePath: "/small.txt" });

      const transfer = await connect({ FTP_MAX_TRANSFER_BYTES: "1000", FTP_LOCAL_ROOTS: local, FTP_BACKUP_DIR: backups });
      await transfer.refused("download-to-local", { remotePath: "/big.txt", localPath: join(local, "out.txt") }, /FTP_MAX_TRANSFER_BYTES/);
      assert.deepEqual(await readdir(local), []);
      // The existing file is too large to back up, so it must not be overwritten.
      await transfer.refused("upload-file", { remotePath: "/big.txt", content: "tiny" }, /limit/);
      assert.equal((await transfer.ok("list-backups", {})).structuredContent.backups.length, 0);
      assert.equal(await read("big.txt"), big);
      assert.equal(await read("small.txt"), "ok");
    }));

  test(`${protocol}: a server that stops responding mid-transfer times out`, () => {
    const gate = createGate();
    return withServer(protocol, async ({ remote, connect }) => {
      await writeFile(join(remote, "a.txt"), "one");
      const { refused } = await connect({ FTP_TIMEOUT_MS: "1500" });
      const started = Date.now();
      await refused("download-file", { remotePath: "/a.txt" }, /timeout|did not respond/);
      assert.ok(Date.now() - started < 10_000);
    }, { gate });
  });

  test(`${protocol}: a server that never answers the connection times out`, async () => {
    const sockets = [];
    const silent = createServer((socket) => sockets.push(socket));
    await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const c = await client({
      FTP_PROTOCOL: protocol, FTP_HOST: "127.0.0.1", FTP_PORT: String(silent.address().port),
      FTP_USER: USER, FTP_PASSWORD: PASSWORD, FTP_TIMEOUT_MS: "1500", FTP_HOST_KEY_SHA256: "A".repeat(43),
    });
    try {
      const started = Date.now();
      await c.refused("list-directory", { remotePath: "/" });
      assert.ok(Date.now() - started < 10_000);
    } finally {
      await c.mcp.close();
      sockets.forEach((s) => s.destroy());
      silent.close();
    }
  });
}

test("backups are private, bound to their connection, and checked before use", () =>
  withServer("ftp", async ({ base, remote, local, backups, connect, read }) => {
    await writeFile(join(remote, "a.txt"), "one");
    await mkdir(join(remote, "dir"));
    const { ok, refused } = await connect({ FTP_BACKUP_DIR: backups, FTP_ALLOW_RECURSIVE_DELETE: "true" });
    const id = (await ok("upload-file", { remotePath: "/a.txt", content: "two" })).structuredContent.backupId;
    await refused("delete-directory", { remotePath: "/dir", recursive: true }, /cannot be backed up/);

    const [connection] = await readdir(backups);
    const data = join(backups, connection, `${id}.bin`);
    if (posix) {
      assert.equal((await stat(data)).mode & 0o777, 0o600);
      assert.equal((await stat(join(backups, connection))).mode & 0o777, 0o700);
    }
    await refused("restore-backup", { backupId: "../../etc/passwd" }, /not a backup id/);

    const other = await connect({ FTP_BACKUP_DIR: backups, FTP_HOST: "localhost" });
    await other.refused("restore-backup", { backupId: id }, /No backup with that id/);

    const confined = await connect({ FTP_BACKUP_DIR: backups, FTP_ROOT: "/dir" });
    assert.equal((await confined.ok("list-backups", {})).structuredContent.backups.length, 0);
    await confined.refused("restore-backup", { backupId: id }, /outside the allowed remote folder/);

    await writeFile(data, "tampered");
    await refused("restore-backup", { backupId: id }, /checksum/);
    assert.equal(await read("a.txt"), "two");

    const readOnly = await connect({ FTP_BACKUP_DIR: backups, FTP_READ_ONLY: "true" });
    const names = (await readOnly.mcp.listTools()).tools.map((t) => t.name);
    assert.ok(names.includes("list-backups") && !names.includes("restore-backup"));

    await assert.rejects(connect({ FTP_BACKUP_DIR: join(local, "b"), FTP_LOCAL_ROOTS: local }));
    await assert.rejects(connect({ FTP_MAX_INLINE_BYTES: "10MB" }));
    await assert.rejects(connect({ FTP_BACKUP_DIR: "relative/folder" }));
  }));

async function atomicRoundTrip({ remote, connect, read }) {
  const target = join(remote, "a.sh");
  await writeFile(target, "one");
  await chmod(target, 0o750);
  const { ok } = await connect({ FTP_ATOMIC_WRITES: "true" });
  // Relative paths: the OpenSSH test server starts in the served folder.
  await ok("upload-file", { remotePath: "a.sh", content: "two" });
  await ok("edit-file", { remotePath: "a.sh", oldText: "two", newText: "three" });
  await ok("upload-file", { remotePath: "fresh.txt", content: "new" });
  assert.equal(await read("a.sh"), "three");
  assert.equal(await read("fresh.txt"), "new");
  if (posix) assert.equal((await stat(target)).mode & 0o777, 0o750);
  assert.deepEqual(await temporaries(remote), []);
}

test("ftp: atomic writes replace the file and keep its permissions", () => withServer("ftp", atomicRoundTrip));

test("sftp: atomic writes work against OpenSSH", { skip: !OPENSSH_SFTP && "no OpenSSH sftp-server" }, () =>
  withServer("sftp", atomicRoundTrip, { openssh: true }));

test("sftp: without an atomic rename the original file is left untouched", () =>
  withServer("sftp", async ({ remote, connect, read }) => {
    await writeFile(join(remote, "a.txt"), "one");
    const { refused } = await connect({ FTP_ATOMIC_WRITES: "true" });
    await refused("upload-file", { remotePath: "/a.txt", content: "two" }, /left unchanged/);
    assert.equal(await read("a.txt"), "one");
    assert.deepEqual(await temporaries(remote), []);
  }));

test("sftp: symbolic links cannot lead out of FTP_ROOT", { skip: !posix }, () =>
  withServer("sftp", async ({ remote, connect, read }) => {
    await mkdir(join(remote, "site"));
    await mkdir(join(remote, "private"));
    await writeFile(join(remote, "private", "secret.txt"), "secret");
    await writeFile(join(remote, "site", "page.txt"), "page");
    await symlink(join(remote, "private"), join(remote, "site", "door"));
    await symlink(join(remote, "private", "secret.txt"), join(remote, "site", "peek"));
    const { ok, refused } = await connect({ FTP_ROOT: "/site" });
    const through = /symbolic link/;
    await refused("list-directory", { remotePath: "door" }, through);
    await refused("download-file", { remotePath: "door/secret.txt" }, through);
    await refused("download-file", { remotePath: "peek" }, through);
    await refused("upload-file", { remotePath: "peek", content: "x" }, through);
    await refused("edit-file", { remotePath: "peek", oldText: "secret", newText: "x" }, through);
    await refused("append-file", { remotePath: "door/secret.txt", content: "x" }, through);
    await refused("delete-file", { remotePath: "door/secret.txt" }, through);
    await refused("rename-file", { fromPath: "page.txt", toPath: "door/page.txt" }, through);
    await refused("create-directory", { remotePath: "door/made" }, through);
    assert.equal(await read("private/secret.txt"), "secret");
    await ok("delete-file", { remotePath: "peek" }); // removes the link itself
    assert.equal(await read("private/secret.txt"), "secret");
  }));

test("sftp: recursive delete removes links without following them", { skip: !posix }, () =>
  withServer("sftp", async ({ remote, connect, read }) => {
    await mkdir(join(remote, "tree", "sub"), { recursive: true });
    await mkdir(join(remote, "keep"));
    await writeFile(join(remote, "keep", "file.txt"), "kept");
    await writeFile(join(remote, "tree", "sub", "x.txt"), "x");
    await symlink(join(remote, "keep"), join(remote, "tree", "link"));
    const { ok } = await connect({ FTP_ALLOW_RECURSIVE_DELETE: "true" });
    await ok("delete-directory", { remotePath: "/tree", recursive: true });
    assert.ok(!existsSync(join(remote, "tree")));
    assert.equal(await read("keep/file.txt"), "kept");
  }));

// The FTP test server hides links, so the shared check is exercised with a listing that reports one.
test("a link reported by any listing is refused under FTP_ROOT", async () => {
  const entry = (name, type) => ({ name, type, size: 0, modifiedDate: "" });
  const listings = { "/site": [entry("door", "symlink")] };
  const session = { list: async (dir) => listings[dir] ?? [], download: async () => assert.fail("must not transfer") };
  const operations = new Operations(
    { run: (_action, fn) => fn(session) },
    { root: "/site", allowRecursiveDelete: false, atomicWrites: false, dryRun: false, maxInlineBytes: 0, maxTransferBytes: 0 },
  );
  await assert.rejects(operations.download("door/secret.txt"), /symbolic link/);
});

test("a failed Keychain write does not repeat the key", { skip: process.platform !== "darwin" }, async () => {
  const bin = await mkdtemp(join(tmpdir(), "ftpguard-bin-"));
  const path = process.env.PATH;
  try {
    // A stand-in that fails silently; the real Keychain is never touched.
    await writeFile(join(bin, "security"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    process.env.PATH = bin;
    const { storeEncryptionKey } = await import("../build/keychain.js");
    const key = "ab".repeat(32);
    await assert.rejects(storeEncryptionKey(key), (error) => !error.message.includes(key));
  } finally {
    process.env.PATH = path;
    await rm(bin, { recursive: true, force: true });
  }
});
