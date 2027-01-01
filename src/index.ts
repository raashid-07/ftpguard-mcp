#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { FtpClient, FtpConfig } from "./ftp-client.js";
import { SftpClient, SftpConfig } from "./sftp-client.js";
import { decrypt } from "./crypto.js";
import { ConnectionType } from "./connection-type.js";
import { loadEncryptionKey } from "./keychain.js";
import { parseBoolean, parseBytes, parseRemoteRoot } from "./guard.js";
import { Operations } from "./operations.js";
import { BackupStore } from "./backups.js";
import * as fs from "fs";
import { parseLocalRoots, resolveReadable, resolveWritable, openReadable, createTempFile, commitTemp, sha256Fd } from "./local-files.js";
import * as path from "path";

function resolveProtocol(raw: string | undefined): ConnectionType {
  const v = raw?.trim().toLowerCase();
  if (v === undefined || v === "") return ConnectionType.FTP;
  if (v === ConnectionType.FTP) return ConnectionType.FTP;
  if (v === ConnectionType.SFTP) return ConnectionType.SFTP;
  throw new Error(
    `Invalid value for FTP_PROTOCOL: "${raw}". Expected one of: ${ConnectionType.FTP}, ${ConnectionType.SFTP}.`
  );
}

// Created in main(), so configuration errors are reported cleanly.
let operations: Operations;
// Local directories that upload-local-file / download-to-local may use (FTP_LOCAL_ROOTS); empty disables them.
let localRoots: string[] = [];

// Create server instance
const server = new McpServer({
  name: "ftpguard-mcp",
  version: "0.1.0",
});

// Tools that change the server. FTP_READ_ONLY removes them all.
const WRITE_TOOLS = [
  "upload-file", "upload-local-file", "create-directory", "delete-file",
  "delete-directory", "rename-file", "edit-file", "append-file", "restore-backup",
];
const registeredTools = new Map<string, { remove(): void }>();
const registerTool: McpServer["registerTool"] = ((name: string, config: never, handler: never) => {
  const tool = server.registerTool(name, config, handler);
  registeredTools.set(name, tool);
  return tool;
}) as McpServer["registerTool"];

// The MCP SDK dispatches tool calls concurrently, but concurrent FTP operations
// race each other (read-modify-write edits can silently lose updates, and many
// FTP servers cap simultaneous connections). Queue every tool call so each
// operation runs to completion before the next starts. Note this makes
// operations atomic but does not guarantee ordering between calls issued in
// parallel — clients needing ordering must await each result before the next call.
let operationQueue: Promise<unknown> = Promise.resolve();
function serialized<Args extends unknown[], R>(handler: (...args: Args) => Promise<R>): (...args: Args) => Promise<R> {
  return (...args: Args) => {
    const run = () => handler(...args);
    const result = operationQueue.then(run, run);
    operationQueue = result.catch(() => {});
    return result;
  };
}

function errorResult(prefix: string, error: unknown) {
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: `${prefix}: ${error instanceof Error ? error.message : String(error)}`
      }
    ]
  };
}

// Register list-directory tool
registerTool(
  "list-directory",
  {
    title: "List Directory",
    description: "List contents of a remote directory",
    inputSchema: {
      remotePath: z.string().describe("Path of the directory on the FTP or SFTP server"),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  serialized(async ({ remotePath }) => {
    try {
      const listing = await operations.list(remotePath);

      // Format the output
      const formatted = listing.map((item) =>
        `${item.type === "directory" ? "[DIR]" : "[FILE]"} ${item.name} ${item.type === "file" ? `(${formatSize(item.size)})` : ""} - ${item.modifiedDate}`
      ).join("\n");

      const directoryCount = listing.filter(i => i.type === "directory").length;
      const fileCount = listing.filter(i => i.type === "file").length;
      const summary = `Total: ${listing.length} items (${directoryCount} directories, ${fileCount} files)`;

      return {
        content: [
          {
            type: "text" as const,
            text: `Directory listing for: ${remotePath}\n\n${formatted}\n\n${summary}`
          }
        ],
        structuredContent: {
          path: remotePath,
          entries: listing.map(({ mode, ...entry }) => entry),
          totalCount: listing.length,
          directoryCount,
          fileCount,
        },
      };
    } catch (error) {
      return errorResult("Error listing directory", error);
    }
  })
);

// Register download-file tool
registerTool(
  "download-file",
  {
    title: "Download File",
    description: "Download a file from the FTP or SFTP server. Text files are returned as-is; binary files are returned base64-encoded.",
    inputSchema: {
      remotePath: z.string().describe("Path of the file on the FTP or SFTP server"),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  serialized(async ({ remotePath }) => {
    try {
      const { content, encoding } = await operations.download(remotePath);

      const header = encoding === "base64"
        ? `File content of ${remotePath} (binary, base64-encoded):`
        : `File content of ${remotePath}:`;

      return {
        content: [
          {
            type: "text" as const,
            text: `${header}\n\n${content}`
          }
        ],
        structuredContent: { remotePath, content, encoding },
      };
    } catch (error) {
      return errorResult("Error downloading file", error);
    }
  })
);

// Register upload-file tool
registerTool(
  "upload-file",
  {
    title: "Upload File",
    description: "Upload a file to the FTP or SFTP server. Pass encoding \"base64\" to upload binary content.",
    inputSchema: {
      remotePath: z.string().describe("Destination path on the FTP or SFTP server"),
      content: z.string().describe("Content to upload to the file"),
      encoding: z.enum(["utf8", "base64"]).optional().describe("Encoding of the provided content (default: utf8)"),
      dryRun: z.boolean().optional().describe("Check and report what would happen without changing anything"),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  serialized(async ({ remotePath, content, encoding, dryRun }) => {
    try {
      const data = Buffer.from(content, encoding ?? "utf8");
      const change = await operations.upload(remotePath, data, dryRun);
      return changed(
        change.dryRun ? `Dry run: would upload ${formatSize(data.length)} to ${remotePath}` : `File successfully uploaded to ${remotePath}`,
        change, { remotePath, bytesWritten: change.dryRun ? 0 : data.length });
    } catch (error) {
      return errorResult("Error uploading file", error);
    }
  })
);

// Register upload-local-file tool
registerTool(
  "upload-local-file",
  {
    title: "Upload Local File",
    description: "Upload a file from this computer to the FTP or SFTP server by path, streamed, so file size is not limited by the request. Only files inside the directories listed in FTP_LOCAL_ROOTS can be uploaded.",
    inputSchema: {
      localPath: z.string().describe("Path of the local file (inside an FTP_LOCAL_ROOTS directory)"),
      remotePath: z.string().describe("Destination path on the FTP or SFTP server"),
      dryRun: z.boolean().optional().describe("Check and report what would happen without changing anything"),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  serialized(async ({ localPath, remotePath, dryRun }) => {
    try {
      const source = resolveReadable(localPath, localRoots);
      // Read through one descriptor opened (without following links) after the check,
      // so the file can't be swapped between the check and the transfer.
      const { fd, size: bytes } = openReadable(source);
      let sha256: string;
      let change;
      try {
        sha256 = await sha256Fd(fd);
        change = await operations.uploadStream(
          remotePath, () => fs.createReadStream("", { fd, start: 0, autoClose: false }), bytes, dryRun);
      } finally {
        fs.closeSync(fd);
      }
      const { remoteSize } = change;
      if (remoteSize !== null && remoteSize !== bytes) {
        throw new Error(`size mismatch after upload: local ${bytes} bytes, remote ${remoteSize} bytes`);
      }
      return changed(
        change.dryRun
          ? `Dry run: would upload ${source} (${formatSize(bytes)}) to ${remotePath}`
          : `Uploaded ${source} (${formatSize(bytes)}) to ${remotePath}${remoteSize === null ? " (the server did not report the remote size)" : "; remote size matches"}. SHA-256 ${sha256}`,
        change, { localPath: source, remotePath, bytesWritten: change.dryRun ? 0 : bytes, remoteSize, sha256 });
    } catch (error) {
      return errorResult("Error uploading local file", error);
    }
  })
);

// Register download-to-local tool
registerTool(
  "download-to-local",
  {
    title: "Download To Local File",
    description: "Download a file from the FTP or SFTP server straight to a path on this computer, streamed, without returning its contents. Only paths inside the directories listed in FTP_LOCAL_ROOTS can be written.",
    inputSchema: {
      remotePath: z.string().describe("Path of the file on the FTP or SFTP server"),
      localPath: z.string().describe("Destination path on this computer (inside an FTP_LOCAL_ROOTS directory; the folder must exist)"),
      overwrite: z.boolean().optional().describe("Replace an existing local file (default: false)"),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  serialized(async ({ remotePath, localPath, overwrite }) => {
    let temp: string | undefined;
    try {
      const target = resolveWritable(localPath, localRoots, overwrite ?? false);
      // Exclusive, unpredictable temp file; the transfer writes through its descriptor only.
      const tmp = createTempFile(path.dirname(target), path.basename(target));
      temp = tmp.path;
      let bytes: number;
      let sha256: string;
      try {
        await operations.downloadInto(remotePath, tmp.fd);
        fs.fsyncSync(tmp.fd);
        bytes = fs.fstatSync(tmp.fd).size;
        sha256 = await sha256Fd(tmp.fd);
      } finally {
        fs.closeSync(tmp.fd);
      }
      // No-replace commit unless overwrite was asked for (see commitTemp).
      commitTemp(tmp.path, target, overwrite ?? false);
      return {
        content: [
          {
            type: "text" as const,
            text: `Downloaded ${remotePath} (${formatSize(bytes)}) to ${target}. SHA-256 ${sha256}`
          }
        ],
        structuredContent: { remotePath, localPath: target, bytes, sha256 },
      };
    } catch (error) {
      return errorResult("Error downloading to local file", error);
    } finally {
      // After a rename the temp name is gone; after a link or copy it is the leftover twin.
      if (temp) {
        try { fs.unlinkSync(temp); } catch { /* already moved or removed */ }
      }
    }
  })
);

// Register create-directory tool
registerTool(
  "create-directory",
  {
    title: "Create Directory",
    description: "Create a new directory on the FTP or SFTP server",
    inputSchema: {
      remotePath: z.string().describe("Path of the directory to create"),
      dryRun: z.boolean().optional().describe("Check and report what would happen without changing anything"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  serialized(async ({ remotePath, dryRun }) => {
    try {
      const change = await operations.createDirectory(remotePath, dryRun);
      return changed(
        change.dryRun ? `Dry run: would create ${remotePath}` : `Directory successfully created at ${remotePath}`,
        change, { remotePath, created: !change.dryRun });
    } catch (error) {
      return errorResult("Error creating directory", error);
    }
  })
);

// Register delete-file tool
registerTool(
  "delete-file",
  {
    title: "Delete File",
    description: "Delete a file from the FTP or SFTP server",
    inputSchema: {
      remotePath: z.string().describe("Path of the file to delete"),
      dryRun: z.boolean().optional().describe("Check and report what would happen without changing anything"),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  serialized(async ({ remotePath, dryRun }) => {
    try {
      const change = await operations.deleteFile(remotePath, dryRun);
      return changed(
        change.dryRun ? `Dry run: would delete ${remotePath}` : `File successfully deleted from ${remotePath}`,
        change, { remotePath, deleted: !change.dryRun });
    } catch (error) {
      return errorResult("Error deleting file", error);
    }
  })
);

// Register delete-directory tool
registerTool(
  "delete-directory",
  {
    title: "Delete Directory",
    description: "Delete an empty directory. Deleting a directory with contents needs recursive: true and the server setting FTP_ALLOW_RECURSIVE_DELETE=true.",
    inputSchema: {
      remotePath: z.string().describe("Path of the directory to delete"),
      recursive: z.boolean().optional().describe("Also delete everything inside (default: false; disabled unless the server allows it)"),
      dryRun: z.boolean().optional().describe("Check and report what would happen without changing anything"),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  serialized(async ({ remotePath, recursive, dryRun }) => {
    try {
      const change = await operations.deleteDirectory(remotePath, recursive ?? false, dryRun);
      return changed(
        change.dryRun ? `Dry run: would delete ${remotePath}` : `Directory successfully deleted from ${remotePath}`,
        change, { remotePath, deleted: !change.dryRun });
    } catch (error) {
      return errorResult("Error deleting directory", error);
    }
  })
);

// Register rename-file tool
registerTool(
  "rename-file",
  {
    title: "Rename / Move",
    description: "Rename or move a file or directory on the FTP or SFTP server",
    inputSchema: {
      fromPath: z.string().describe("Current path of the file or directory"),
      toPath: z.string().describe("New path for the file or directory"),
      dryRun: z.boolean().optional().describe("Check and report what would happen without changing anything"),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  serialized(async ({ fromPath, toPath, dryRun }) => {
    try {
      const change = await operations.rename(fromPath, toPath, dryRun);
      return changed(
        change.dryRun ? `Dry run: would rename ${fromPath} to ${toPath}` : `Successfully renamed ${fromPath} to ${toPath}`,
        change, { fromPath, toPath, renamed: !change.dryRun });
    } catch (error) {
      return errorResult("Error renaming", error);
    }
  })
);

// Register edit-file tool
registerTool(
  "edit-file",
  {
    title: "Edit File",
    description: "Edit a text file on the FTP or SFTP server by replacing an exact string, without re-uploading the whole file content. oldText must match exactly (including whitespace) and be unique in the file unless replaceAll is set.",
    inputSchema: {
      remotePath: z.string().describe("Path of the file on the FTP or SFTP server"),
      oldText: z.string().describe("Exact text to find in the file"),
      newText: z.string().describe("Text to replace it with"),
      replaceAll: z.boolean().optional().describe("Replace every occurrence instead of requiring oldText to be unique (default: false)"),
      dryRun: z.boolean().optional().describe("Check and report what would happen without changing anything"),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  serialized(async ({ remotePath, oldText, newText, replaceAll, dryRun }) => {
    try {
      const { replacements, fileSize, ...change } = await operations.edit(remotePath, oldText, newText, replaceAll, dryRun);
      const count = `${replacements} occurrence${replacements === 1 ? "" : "s"}`;
      return changed(
        change.dryRun
          ? `Dry run: would replace ${count} in ${remotePath} (file would be ${formatSize(fileSize)})`
          : `Successfully edited ${remotePath}: replaced ${count} (file is now ${formatSize(fileSize)})`,
        change, { remotePath, replacements, fileSize });
    } catch (error) {
      return errorResult("Error editing file", error);
    }
  })
);

// Register append-file tool
registerTool(
  "append-file",
  {
    title: "Append to File",
    description: "Append content to the end of a file on the FTP or SFTP server (creates the file if it does not exist). Pass encoding \"base64\" for binary content.",
    inputSchema: {
      remotePath: z.string().describe("Path of the file on the FTP or SFTP server"),
      content: z.string().describe("Content to append to the file"),
      encoding: z.enum(["utf8", "base64"]).optional().describe("Encoding of the provided content (default: utf8)"),
      dryRun: z.boolean().optional().describe("Check and report what would happen without changing anything"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  serialized(async ({ remotePath, content, encoding, dryRun }) => {
    try {
      const data = Buffer.from(content, encoding ?? "utf8");
      const change = await operations.append(remotePath, data, dryRun);
      return changed(
        change.dryRun ? `Dry run: would append ${formatSize(data.length)} to ${remotePath}` : `Successfully appended ${formatSize(data.length)} to ${remotePath}`,
        change, { remotePath, appendedBytes: change.dryRun ? 0 : data.length });
    } catch (error) {
      return errorResult("Error appending to file", error);
    }
  })
);

/** Only offered when FTP_BACKUP_DIR is set. */
function registerBackupTools() {
  registerTool(
    "list-backups",
    {
      title: "List Backups",
      description: "List the copies saved before files were changed, newest first.",
      inputSchema: {
        remotePath: z.string().optional().describe("Only backups of this remote file"),
        limit: z.number().int().min(1).max(200).optional().describe("Most records to return (default: 20)"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    serialized(async ({ remotePath, limit }) => {
      try {
        const backups = operations.listBackups(remotePath, limit);
        const lines = backups.map((b) =>
          `${b.id}  ${b.operation}  ${b.remotePath}  ${b.existed ? formatSize(b.size) : "(did not exist)"}`);
        return {
          content: [{ type: "text" as const, text: lines.join("\n") || "No backups." }],
          structuredContent: { backups },
        };
      } catch (error) {
        return errorResult("Error listing backups", error);
      }
    })
  );

  registerTool(
    "restore-backup",
    {
      title: "Restore Backup",
      description: "Put a file back as it was before a change, using a backup id from list-backups. The replaced version is backed up first.",
      inputSchema: {
        backupId: z.string().describe("Backup id"),
        dryRun: z.boolean().optional().describe("Report what would happen without changing anything"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    serialized(async ({ backupId, dryRun }) => {
      try {
        const { remotePath, action, ...change } = await operations.restore(backupId, dryRun);
        const text = action === "nothing"
          ? `${remotePath} does not exist, which is how it was before; nothing to do`
          : `${change.dryRun ? "Dry run: would have " : ""}${action} ${remotePath}`;
        return changed(text, change, { remotePath, action });
      } catch (error) {
        return errorResult("Error restoring backup", error);
      }
    })
  );
}

/** A write tool's reply, with the backup id and dry-run flag when they apply. */
function changed(text: string, change: { dryRun: boolean; backupId?: string }, data: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: change.backupId ? `${text}. Backup id: ${change.backupId}` : text }],
    structuredContent: {
      ...data,
      ...(change.dryRun ? { dryRun: true } : {}),
      ...(change.backupId ? { backupId: change.backupId } : {}),
    },
  };
}

// Helper function to format file sizes
function formatSize(bytes: number): string {
  if (bytes < 1024) return bytes + " B";
  else if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(2) + " KB";
  else if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(2) + " MB";
  else return (bytes / (1024 * 1024 * 1024)).toFixed(2) + " GB";
}

const overlaps = (a: string, b: string) => [path.relative(a, b), path.relative(b, a)]
  .some((rel) => rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)));

// Initialize and run the server
async function main() {
  // Load encryption key from OS keychain before decrypting any credentials
  await loadEncryptionKey();
  try {
    const protocol = resolveProtocol(process.env.FTP_PROTOCOL);
    const host = process.env.FTP_HOST || "localhost";
    const user = decrypt(process.env.FTP_USER || "anonymous");
    const password = decrypt(process.env.FTP_PASSWORD || "");
    const rejectUnauthorized = parseBoolean("FTP_TLS_REJECT_UNAUTHORIZED", process.env.FTP_TLS_REJECT_UNAUTHORIZED, true);
    if (!rejectUnauthorized && (protocol !== ConnectionType.FTP || !parseBoolean("FTP_SECURE", process.env.FTP_SECURE, false))) {
      throw new Error("FTP_TLS_REJECT_UNAUTHORIZED=false requires FTP_PROTOCOL=ftp and FTP_SECURE=true.");
    }

    localRoots = parseLocalRoots(process.env.FTP_LOCAL_ROOTS);
    const timeoutMs = parseBytes("FTP_TIMEOUT_MS", process.env.FTP_TIMEOUT_MS, 30_000);
    const port = parseInt(process.env.FTP_PORT || (protocol === ConnectionType.SFTP ? "22" : "21"), 10);

    const connector = protocol === ConnectionType.SFTP
      ? new SftpClient({
          host, port, user, password, timeoutMs,
          passphrase: decrypt(process.env.FTP_PASSPHRASE || ""),
          privateKeyPath: process.env.FTP_PRIVATE_KEY_PATH || "",
          hostKeySha256: (process.env.FTP_HOST_KEY_SHA256 || "").trim().replace(/^SHA256:/, "") || undefined,
          allowUnknownHostKey: parseBoolean("FTP_ALLOW_UNKNOWN_HOST_KEY", process.env.FTP_ALLOW_UNKNOWN_HOST_KEY, false),
        })
      : new FtpClient({
          host, port, user, password, timeoutMs, rejectUnauthorized,
          secure: parseBoolean("FTP_SECURE", process.env.FTP_SECURE, false),
        });

    const backupDir = process.env.FTP_BACKUP_DIR?.trim();
    const backups = backupDir ? new BackupStore(backupDir, `${protocol}://${user}@${host}:${port}`) : undefined;
    if (backups && localRoots.some((root) => overlaps(root, backups.directory))) {
      throw new Error("FTP_BACKUP_DIR must not be inside, or contain, an FTP_LOCAL_ROOTS folder.");
    }

    operations = new Operations(connector, {
      root: parseRemoteRoot(process.env.FTP_ROOT),
      allowRecursiveDelete: parseBoolean("FTP_ALLOW_RECURSIVE_DELETE", process.env.FTP_ALLOW_RECURSIVE_DELETE, false),
      atomicWrites: parseBoolean("FTP_ATOMIC_WRITES", process.env.FTP_ATOMIC_WRITES, false),
      dryRun: parseBoolean("FTP_DRY_RUN", process.env.FTP_DRY_RUN, false),
      maxInlineBytes: parseBytes("FTP_MAX_INLINE_BYTES", process.env.FTP_MAX_INLINE_BYTES, 10 * 1024 * 1024),
      maxTransferBytes: parseBytes("FTP_MAX_TRANSFER_BYTES", process.env.FTP_MAX_TRANSFER_BYTES, 0),
      backups,
    });
    if (backups) registerBackupTools();
    if (parseBoolean("FTP_READ_ONLY", process.env.FTP_READ_ONLY, false)) {
      for (const name of WRITE_TOOLS) registeredTools.get(name)?.remove();
    }
  } catch (error) {
    console.error(
      "Failed to initialize connection config:",
      error instanceof Error ? error.message : String(error)
    );
    process.exit(1);
  }
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("ftpguard-mcp running on stdio");
}

main().catch((error) => {
  console.error("Fatal error in main():", error);
  process.exit(1);
});
