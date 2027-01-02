// Minimal FTP and explicit-FTPS server over a local directory, for the tests only.
// Passive mode only, one data connection at a time, listening on the loopback address.
import * as net from "node:net";
import * as tls from "node:tls";
import * as path from "node:path";
import { createReadStream, createWriteStream } from "node:fs";
import * as fs from "node:fs/promises";
import { pipeline } from "node:stream/promises";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const two = (n) => String(n).padStart(2, "0");

// One line of a Unix "ls -l" listing, the format FTP clients parse.
function listLine(name, st) {
  const bits = [..."rwxrwxrwx"].map((c, i) => (st.mode & (0o400 >> i) ? c : "-")).join("");
  const m = st.mtime;
  const when = Date.now() - m.getTime() < 180 * 86400000 ? `${two(m.getHours())}:${two(m.getMinutes())}` : ` ${m.getFullYear()}`;
  return `${st.isDirectory() ? "d" : "-"}${bits} 1 ftp ftp ${st.size} ${MONTHS[m.getMonth()]} ${two(m.getDate())} ${when} ${name}\r\n`;
}

const timestamp = (d) =>
  `${d.getUTCFullYear()}${two(d.getUTCMonth() + 1)}${two(d.getUTCDate())}${two(d.getUTCHours())}${two(d.getUTCMinutes())}${two(d.getUTCSeconds())}`;

/**
 * Starts a server and resolves to { port, close }.
 * `tls` ({ key, cert }) offers AUTH TLS; `pasvHost` is the address advertised by PASV;
 * `epsv: false` refuses EPSV; `beforeRead` is awaited before a download is served.
 */
export async function startFtpServer({ root, username, password, tls: pems, pasvHost = "127.0.0.1", epsv = true, beforeRead }) {
  const secureContext = pems && tls.createSecureContext(pems);
  const secure = (socket) => new tls.TLSSocket(socket, { isServer: true, secureContext });
  const sockets = new Set();
  const listeners = new Set();
  const track = (socket) => {
    sockets.add(socket);
    socket.on("error", () => {}); // a client dropping a connection is part of several tests
    socket.on("close", () => sockets.delete(socket));
    return socket;
  };

  const control = net.createServer((raw) => {
    let socket = track(raw);
    let cwd = "/";
    let user, loggedIn = false, renameFrom, protect = false, passive, buffered = "", queue = Promise.resolve();

    const reply = (code, text) => { if (socket.writable) socket.write(`${code} ${text}\r\n`); };
    const resolve = (arg) => {
      const virtual = path.posix.resolve(cwd, arg || ".");
      return { virtual, local: path.join(root, virtual) };
    };

    const closePassive = () => {
      if (!passive) return;
      passive.listener.close();
      listeners.delete(passive.listener);
      passive = undefined;
    };
    const openPassive = async () => {
      closePassive();
      let connected;
      const connection = new Promise((r) => (connected = r));
      const listener = net.createServer((data) => {
        listener.close();
        listeners.delete(listener);
        track(data);
        connected(protect ? track(secure(data)) : data);
      });
      listeners.add(listener);
      await new Promise((r) => listener.listen(0, "127.0.0.1", r));
      passive = { listener, connection };
      return listener.address().port;
    };
    const transfer = async (move) => {
      if (!passive) return reply(425, "No connection established");
      const data = await passive.connection;
      passive = undefined;
      reply(150, "Opening data connection");
      try {
        await move(data);
        reply(226, "Transfer complete");
      } catch {
        data.destroy();
        reply(451, "Transfer failed");
      }
    };
    const send = (data, text) => new Promise((done, failed) => {
      data.once("error", failed);
      data.end(text, done);
    });

    const commands = {
      async AUTH() {
        if (!secureContext) return reply(502, "TLS is not configured");
        raw.removeAllListeners("data");
        reply(234, "Starting TLS");
        socket = track(secure(raw));
        socket.on("data", receive);
      },
      USER(arg) { user = arg; loggedIn = false; reply(331, "Password required"); },
      PASS(arg) {
        loggedIn = user === username && arg === password;
        reply(loggedIn ? 230 : 530, loggedIn ? "Logged in" : "Invalid test credentials");
      },
      QUIT() { reply(221, "Goodbye"); socket.end(); },
      FEAT() { socket.write("211-Features\r\n SIZE\r\n MDTM\r\n UTF8\r\n AUTH TLS\r\n211 End\r\n"); },
      SYST() { reply(215, "UNIX Type: L8"); },
      NOOP() { reply(200, "OK"); },
      TYPE() { reply(200, "OK"); },
      STRU() { reply(200, "OK"); },
      OPTS() { reply(200, "OK"); },
      PBSZ() { reply(200, "OK"); },
      PROT(arg) { protect = arg.toUpperCase() === "P" && Boolean(secureContext); reply(200, "OK"); },
      PWD() { reply(257, `"${cwd.replaceAll('"', '""')}"`); },
      async CWD(arg) {
        const { virtual, local } = resolve(arg);
        if (!(await fs.stat(local)).isDirectory()) return reply(550, "Not a directory");
        cwd = virtual;
        reply(250, "OK");
      },
      async CDUP() { await commands.CWD(".."); },
      async PASV() {
        const port = await openPassive();
        reply(227, `Entering Passive Mode (${pasvHost.split(".").join(",")},${port >> 8},${port & 255})`);
      },
      async EPSV() {
        if (!epsv) return reply(502, "Command not implemented");
        reply(229, `Entering Extended Passive Mode (|||${await openPassive()}|)`);
      },
      async LIST(arg) {
        const { local } = resolve(arg.replace(/^-\S+\s*/, ""));
        const st = await fs.stat(local);
        const names = st.isDirectory() ? await fs.readdir(local) : [""];
        const lines = await Promise.all(names.map(async (name) => {
          const entry = await fs.stat(path.join(local, name)).catch(() => null);
          return entry ? listLine(name || path.basename(local), entry) : "";
        }));
        await transfer((data) => send(data, lines.join("")));
      },
      async RETR(arg) {
        const { local } = resolve(arg);
        await beforeRead?.();
        if (!(await fs.stat(local)).isFile()) return reply(550, "Not a file");
        await transfer((data) => pipeline(createReadStream(local), data));
      },
      async STOR(arg) { await store(arg, "w"); },
      async APPE(arg) { await store(arg, "a"); },
      async SIZE(arg) { reply(213, (await fs.stat(resolve(arg).local)).size); },
      async MDTM(arg) { reply(213, timestamp((await fs.stat(resolve(arg).local)).mtime)); },
      async DELE(arg) {
        const { local } = resolve(arg);
        await ((await fs.stat(local)).isDirectory() ? fs.rmdir(local) : fs.unlink(local));
        reply(250, "Deleted");
      },
      async RMD(arg) { await commands.DELE(arg); },
      async MKD(arg) {
        const { virtual, local } = resolve(arg);
        await fs.mkdir(local);
        reply(257, `"${virtual}"`);
      },
      async RNFR(arg) {
        const { local } = resolve(arg);
        await fs.stat(local);
        renameFrom = local;
        reply(350, "Ready for RNTO");
      },
      async RNTO(arg) {
        if (!renameFrom) return reply(503, "Send RNFR first");
        await fs.rename(renameFrom, resolve(arg).local);
        renameFrom = undefined;
        reply(250, "Renamed");
      },
      async SITE(arg) {
        const [, mode, target] = /^CHMOD ([0-7]{3,4}) (.+)$/i.exec(arg) ?? [];
        if (!mode) return reply(502, "Command not implemented");
        await fs.chmod(resolve(target).local, parseInt(mode, 8));
        reply(200, "OK");
      },
    };

    const store = async (arg, flags) => {
      const { local } = resolve(arg);
      // Open first, so a missing folder is refused before the transfer starts.
      const handle = await fs.open(local, flags);
      await transfer((data) => pipeline(data, createWriteStream(local, { fd: handle })));
      await handle.close().catch(() => {});
    };

    const handle = async (line) => {
      const space = line.indexOf(" ");
      const name = (space < 0 ? line : line.slice(0, space)).toUpperCase();
      const arg = space < 0 ? "" : line.slice(space + 1);
      if (!Object.hasOwn(commands, name)) return reply(502, "Command not implemented");
      if (!loggedIn && !["AUTH", "USER", "PASS", "QUIT", "FEAT", "PBSZ", "PROT"].includes(name)) return reply(530, "Log in first");
      try {
        await commands[name](arg);
      } catch (error) {
        reply(550, error.code ?? "Failed");
      }
    };

    function receive(chunk) {
      buffered += chunk;
      const lines = buffered.split("\r\n");
      buffered = lines.pop();
      for (const line of lines) queue = queue.then(() => handle(line));
    }

    socket.on("data", receive);
    raw.on("close", closePassive);
    reply(220, "Test FTP server ready");
  });

  await new Promise((r) => control.listen(0, "127.0.0.1", r));
  return {
    port: control.address().port,
    close: () => new Promise((done) => {
      for (const listener of listeners) listener.close();
      for (const socket of sockets) socket.destroy();
      control.close(() => done());
    }),
  };
}
