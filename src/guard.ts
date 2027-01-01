// Guardrails applied to every remote path before it reaches a server.
import * as path from "path";
import { SafeError } from "./errors.js";

export function parseBoolean(name: string, raw: string | undefined, fallback: boolean): boolean {
  const v = raw?.trim().toLowerCase();
  if (v === undefined || v === "") return fallback;
  if (v === "true" || v === "1" || v === "yes") return true;
  if (v === "false" || v === "0" || v === "no") return false;
  // A typo must not silently switch a safety setting off.
  throw new Error(`Invalid value for ${name}: "${raw}". Expected one of: true/false, 1/0, yes/no.`);
}

/** A whole number of bytes or milliseconds; 0 switches the limit off. */
export function parseBytes(name: string, raw: string | undefined, fallback: number): number {
  const v = raw?.trim();
  if (!v) return fallback;
  if (!/^\d{1,15}$/.test(v)) throw new Error(`Invalid value for ${name}: "${raw}". Expected a whole number (0 = no limit).`);
  return Number(v);
}

/** Normalise FTP_ROOT. It must be absolute, so it means the same thing on every connection. */
export function parseRemoteRoot(raw: string | undefined): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  const value = raw.trim();
  if (!value.startsWith("/") || value.includes("\\")) {
    throw new Error("FTP_ROOT must be an absolute remote path using forward slashes, for example /public_html.");
  }
  const normalised = path.posix.normalize(value).replace(/\/+$/, "");
  return normalised === "" ? undefined : normalised; // "/" confines nothing
}

/**
 * Return the path to send to the server. With FTP_ROOT set, relative paths are resolved inside it
 * and anything that ends up outside is refused. This is a path check: symbolic links on the server
 * are resolved by the server, so use a restricted (chrooted) account where that matters.
 */
export function resolveRemote(remotePath: string, root: string | undefined): string {
  if (!remotePath) throw new SafeError("The remote path must not be empty.");
  if (/[\x00-\x1f\x7f]/.test(remotePath)) throw new SafeError("The remote path contains control characters.");
  if (!root) return remotePath;
  if (remotePath.includes("\\")) throw new SafeError("Backslashes are not allowed in remote paths when FTP_ROOT is set.");
  const resolved = path.posix.resolve(root, remotePath);
  if (resolved !== root && !resolved.startsWith(root + "/")) {
    throw new SafeError("That path is outside the allowed remote folder (FTP_ROOT).");
  }
  return resolved;
}

/** Refuse to delete or move the account root, the login folder, a parent of it, or FTP_ROOT itself. */
export function assertNotProtected(resolved: string, root: string | undefined): void {
  const normalised = path.posix.normalize(resolved).replace(/(.)\/+$/, "$1");
  if (
    normalised === "/" ||
    normalised === "//" ||
    normalised === "." ||
    normalised === ".." ||
    normalised === "~" ||
    normalised.startsWith("../") ||
    normalised === root
  ) {
    throw new SafeError("Refusing to delete or move a root or login folder.");
  }
}
