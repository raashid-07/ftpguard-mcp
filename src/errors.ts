// Error and log redaction. Server replies, usernames, remote paths and file names can identify a
// hosting account, so only the failing stage, a reply or system code, or a fixed phrase leaves this module.

/** An error whose message is written by this server and is safe to show as it is. */
export class SafeError extends Error {}

const FTP_HINTS: Record<number, string> = {
  421: "server closed the connection or has too many connections",
  425: "data connection could not be opened",
  530: "login rejected",
  550: "not found or not permitted",
  553: "file name not allowed",
};

const SFTP_HINTS: Record<string, string> = {
  "2": "not found",
  "3": "permission denied",
  "4": "server refused the operation",
  ENOENT: "not found",
  ERR_GENERIC_CLIENT: "server refused the operation",
};

// Node's own messages for these can name the host, so use fixed wording.
const TLS_HINTS: Record<string, string> = {
  DEPTH_ZERO_SELF_SIGNED_CERT: "self-signed certificate",
  SELF_SIGNED_CERT_IN_CHAIN: "self-signed certificate in chain",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "certificate chain could not be verified",
  CERT_HAS_EXPIRED: "certificate has expired",
  ERR_TLS_CERT_ALTNAME_INVALID: "certificate does not match the host name",
};

export function safeErrorSummary(error: unknown): string {
  if (error instanceof SafeError) return error.message;
  const e = error as { name?: string; code?: unknown; message?: string } | undefined;
  const message = e?.message ?? String(error);
  const code = e?.code;

  if (/Timeout when trying to open data connection/.test(message)) return "data connection timeout";
  if (/Timeout \(control socket\)/.test(message)) return "control connection timeout";
  if (/None of the available transfer strategies work|passive mode|open data connection/.test(message)) {
    return "passive-mode data connection failed";
  }
  if (/authentication methods failed/i.test(message)) return "authentication failed";
  if (e?.name === "FTPError" && typeof code === "number") {
    return FTP_HINTS[code] ? `FTP reply ${code} (${FTP_HINTS[code]})` : `FTP reply ${code}`;
  }
  if (typeof code === "number" || typeof code === "string") {
    const key = String(code);
    if (TLS_HINTS[key]) return `server certificate rejected: ${TLS_HINTS[key]} (${key})`;
    if (SFTP_HINTS[key]) return SFTP_HINTS[key];
    if (/^[A-Z][A-Z0-9_]+$/.test(key)) return `error ${key}`;
  }
  return "unspecified error (set FTP_DEBUG=1 for a redacted protocol trace)";
}

/** Log and build the error returned to the MCP caller. */
export function failure(action: string, error: unknown): SafeError {
  const summary = safeErrorSummary(error);
  console.error(`Failed to ${action}: ${summary}`);
  return new SafeError(`Failed to ${action}: ${summary}`);
}

// FTP_DEBUG=1 protocol trace: keep verbs and reply codes, drop everything that can carry
// the username, paths or server-provided text.
const SAFE_COMMANDS = new Set(["OPTS", "TYPE", "STRU", "EPSV", "PASV", "FEAT", "QUIT", "AUTH", "PBSZ", "PROT", "NOOP"]);

export function sanitizeTrace(text: string): string {
  return String(text)
    .split(/\r?\n/)
    .filter((line) => line !== "")
    .map((line) => {
      const sent = /^> ([A-Za-z]+)(?: .*)?$/.exec(line);
      if (sent) {
        const verb = sent[1].toUpperCase();
        return SAFE_COMMANDS.has(verb) ? line : `> ${verb} ###`;
      }
      const reply = /^< (\d{3})([ -])/.exec(line);
      if (reply) return `< ${reply[1]}${reply[2]}###`;
      if (line.startsWith("< ") || line.startsWith(" ")) return "< ###";
      // Anything else, including continuation lines of multi-line replies, can hold names or paths.
      return "###";
    })
    .join(" | ");
}
