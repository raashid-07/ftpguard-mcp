import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startFtp, startSftp, USER, PASSWORD } from "./helpers/servers.mjs";
import { parseBoolean, parseRemoteRoot, resolveRemote, assertNotProtected } from "../build/guard.js";
import { safeErrorSummary, sanitizeTrace } from "../build/errors.js";

const text = (result) => result.content.map((c) => c.text).join("\n");

async function withServer(protocol, fn) {
  const remote = await mkdtemp(join(tmpdir(), "ftpguard-remote-"));
  const server = protocol === "sftp" ? await startSftp(remote) : await startFtp(remote);
  const clients = [];
  async function connect(env = {}) {
    const client = new Client({ name: "guard-test", version: "1.0.0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["build/index.js"],
      env: {
        PATH: process.env.PATH,
        FTP_PROTOCOL: protocol,
        FTP_HOST: "127.0.0.1",
        FTP_PORT: String(server.port),
        FTP_USER: USER,
        FTP_PASSWORD: PASSWORD,
        ...(server.fingerprint ? { FTP_HOST_KEY_SHA256: server.fingerprint } : {}),
        ...env,
      },
      stderr: "pipe",
    });
    let log = "";
    transport.stderr?.on("data", (chunk) => (log += chunk));
    await client.connect(transport);
    clients.push(client);
    const call = (name, args) => client.callTool({ name, arguments: args });
    return { client, call, log: () => log };
  }
  try {
    await fn({ remote, server, connect });
  } finally {
    await Promise.all(clients.map((c) => c.close()));
    await server.close();
    await rm(remote, { recursive: true, force: true });
  }
}

test("path rules", () => {
  const root = parseRemoteRoot("/site/");
  assert.equal(root, "/site");
  assert.equal(resolveRemote("a/b.txt", root), "/site/a/b.txt");
  assert.equal(resolveRemote("/site/a", root), "/site/a");
  for (const bad of ["../x", "/etc/passwd", "/site/../x", "/sitemap", "a\\..\\..\\x", "a\r\nDELE b", ""]) {
    assert.throws(() => resolveRemote(bad, root), bad);
  }
  for (const bad of ["/", "//", ".", "./", "a/..", "..", "../x", "~", "/site"]) {
    assert.throws(() => assertNotProtected(bad, root), bad);
  }
  assert.throws(() => parseRemoteRoot("public_html"));
  assert.throws(() => parseBoolean("FTP_READ_ONLY", "ture", false));
});

test("redaction keeps codes and drops names, paths and server text", () => {
  const trace = sanitizeTrace("> USER alice\r\n< 331 Password required for alice\r\n> CWD /home/alice\r\n< 550 /home/alice: nope");
  assert.doesNotMatch(trace, /alice|home/);
  assert.match(trace, /< 331/);
  assert.doesNotMatch(sanitizeTrace("< 230-Welcome\nalice has 3 files\n230 done"), /alice/);
  const error = Object.assign(new Error("550 /home/alice/secret.txt: No such file"), { name: "FTPError", code: 550 });
  assert.equal(safeErrorSummary(error), "FTP reply 550 (not found or not permitted)");
});

for (const protocol of ["ftp", "sftp"]) {
  test(`${protocol}: edit-file inserts replacement text literally`, () =>
    withServer(protocol, async ({ remote, connect }) => {
      const { call } = await connect();
      await writeFile(join(remote, "a.php"), "before MARK after");
      const newText = "$$x = '$&' . \"$`\" . '$\\'' . $1;";
      const result = await call("edit-file", { remotePath: "/a.php", oldText: "MARK", newText });
      assert.ok(!result.isError, text(result));
      assert.equal(await readFile(join(remote, "a.php"), "utf8"), `before ${newText} after`);
    }));

  test(`${protocol}: delete-directory keeps contents unless recursion is enabled`, () =>
    withServer(protocol, async ({ remote, connect }) => {
      await mkdir(join(remote, "full"));
      await writeFile(join(remote, "full", "keep.txt"), "keep");
      await mkdir(join(remote, "empty"));
      const { call } = await connect();

      assert.ok((await call("delete-directory", { remotePath: "/full" })).isError);
      assert.ok((await call("delete-directory", { remotePath: "/full", recursive: true })).isError);
      for (const remotePath of ["/", ".", "x/.."]) {
        assert.match(text(await call("delete-directory", { remotePath })), /root or login folder/);
      }
      assert.ok(existsSync(join(remote, "full", "keep.txt")));

      const empty = await call("delete-directory", { remotePath: "/empty" });
      assert.ok(!empty.isError, text(empty));
      assert.ok(!existsSync(join(remote, "empty")));

      const allowed = await connect({ FTP_ALLOW_RECURSIVE_DELETE: "true" });
      const gone = await allowed.call("delete-directory", { remotePath: "/full", recursive: true });
      assert.ok(!gone.isError, text(gone));
      assert.ok(!existsSync(join(remote, "full")));
    }));

  test(`${protocol}: FTP_READ_ONLY removes every tool that changes the server`, () =>
    withServer(protocol, async ({ remote, connect }) => {
      const { client, call } = await connect({ FTP_READ_ONLY: "true" });
      const names = (await client.listTools()).tools.map((t) => t.name).sort();
      assert.deepEqual(names, ["download-file", "download-to-local", "list-directory"]);
      const result = await call("upload-file", { remotePath: "/x.txt", content: "x" }).catch((e) => ({ isError: true, content: [{ text: e.message }] }));
      assert.ok(result.isError);
      assert.ok(!existsSync(join(remote, "x.txt")));
    }));

  test(`${protocol}: FTP_ROOT confines every remote path`, () =>
    withServer(protocol, async ({ remote, connect }) => {
      await mkdir(join(remote, "site"));
      await writeFile(join(remote, "secret.txt"), "outside");
      await writeFile(join(remote, "site", "page.txt"), "inside");
      const { call } = await connect({ FTP_ROOT: "/site" });

      assert.match(text(await call("download-file", { remotePath: "page.txt" })), /inside/);
      const attempts = [
        ["download-file", { remotePath: "../secret.txt" }],
        ["list-directory", { remotePath: "/" }],
        ["upload-file", { remotePath: "/secret.txt", content: "x" }],
        ["append-file", { remotePath: "../secret.txt", content: "x" }],
        ["edit-file", { remotePath: "/secret.txt", oldText: "outside", newText: "x" }],
        ["delete-file", { remotePath: "../secret.txt" }],
        ["rename-file", { fromPath: "page.txt", toPath: "../moved.txt" }],
        ["rename-file", { fromPath: "/secret.txt", toPath: "page2.txt" }],
        ["create-directory", { remotePath: "../newdir" }],
      ];
      for (const [name, args] of attempts) {
        const result = await call(name, args);
        assert.ok(result.isError, `${name} ${JSON.stringify(args)}`);
        assert.match(text(result), /outside the allowed remote folder/);
      }
      assert.equal(await readFile(join(remote, "secret.txt"), "utf8"), "outside");
      assert.ok(!existsSync(join(remote, "newdir")));
    }));

  test(`${protocol}: errors and debug output do not leak the password or paths`, () =>
    withServer(protocol, async ({ connect }) => {
      const { call, log } = await connect({ FTP_DEBUG: "1" });
      const result = await call("download-file", { remotePath: "/private-folder/client-name.txt" });
      assert.ok(result.isError);
      await new Promise((r) => setTimeout(r, 200));
      for (const output of [text(result), log()]) {
        assert.doesNotMatch(output, /private-folder|client-name/);
        assert.ok(!output.includes(PASSWORD));
      }
    }));
}

test("sftp: nothing is sent to a server whose host key is unknown or wrong", () =>
  withServer("sftp", async ({ server, connect }) => {
    const unset = await connect({ FTP_HOST_KEY_SHA256: "" });
    const first = await unset.call("list-directory", { remotePath: "/" });
    assert.ok(first.isError);
    assert.ok(text(first).includes(server.fingerprint), text(first));

    const wrong = await connect({ FTP_HOST_KEY_SHA256: "SHA256:" + "A".repeat(43) });
    assert.match(text(await wrong.call("list-directory", { remotePath: "/" })), /does not match/);

    const override = await connect({ FTP_HOST_KEY_SHA256: "", FTP_ALLOW_UNKNOWN_HOST_KEY: "true" });
    assert.ok(!(await override.call("list-directory", { remotePath: "/" })).isError);
  }));
