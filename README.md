# ftpguard-mcp

Let an AI assistant work on FTP, FTPS and SFTP hosting, with guardrails.

For developers and agencies who maintain sites on hosting where FTP or SFTP is the only way in. A local
[Model Context Protocol](https://modelcontextprotocol.io) server over stdio.

> ftpguard-mcp is a fork of [mcp-server-ftp](https://github.com/alxspiker/mcp-server-ftp) by
> [alxspiker](https://github.com/alxspiker) and its contributors, who wrote most of this code. See
> [What the fork changes](#what-the-fork-changes).

## Install

Needs Node.js 22 or newer. CI tests Node 22 and 24 on macOS, Windows and Linux.

With npm, no clone needed: use `"command": "npx"` with `"args": ["-y", "ftpguard-mcp"]` in the configuration below.

From source:

```bash
git clone https://github.com/raashid-07/ftpguard-mcp.git
cd ftpguard-mcp
npm ci
npm run build
```

Then point your MCP client at `build/index.js`.

## Configure

One server entry per site. SFTP example:

```json
{
  "mcpServers": {
    "my-site": {
      "command": "npx",
      "args": ["-y", "ftpguard-mcp"],
      "env": {
        "FTP_PROTOCOL": "sftp",
        "FTP_HOST": "sftp.example.com",
        "FTP_USER": "deploy",
        "FTP_PRIVATE_KEY_PATH": "~/.ssh/id_ed25519",
        "FTP_HOST_KEY_SHA256": "SHA256:replace-with-your-server-fingerprint",
        "FTP_ROOT": "/public_html",
        "FTP_BACKUP_DIR": "/absolute/path/to/private/backups",
        "FTP_READ_ONLY": "true"
      }
    }
  }
}
```

Start read-only, and remove `FTP_READ_ONLY` once you want changes.

For FTPS use `"FTP_PROTOCOL": "ftp"` with `"FTP_SECURE": "true"`. Plain FTP sends the password and every file
unencrypted; use it only when the host offers nothing else.

### SFTP host key

SFTP connections are refused until the server's key is pinned, and nothing is sent to an unknown server. Get the
fingerprint from your host, or read it and confirm it with them:

```bash
ssh-keyscan sftp.example.com | ssh-keygen -lf -
```

If you leave the setting out, the error shows the fingerprint the server presented. Confirm it before using it.

## Settings

| Variable | Meaning | Default |
|---|---|---|
| `FTP_PROTOCOL` | `ftp` or `sftp` | `ftp` |
| `FTP_HOST`, `FTP_PORT` | Server | `localhost`, 21 or 22 |
| `FTP_USER`, `FTP_PASSWORD` | Login; may be [encrypted](#encrypted-credentials) | `anonymous`, empty |
| `FTP_PRIVATE_KEY_PATH` | SSH key file or 1Password `op://` reference | none |
| `FTP_PASSPHRASE` | Passphrase for that key | empty |
| `FTP_HOST_KEY_SHA256` | Pinned SFTP host key | required for SFTP |
| `FTP_ALLOW_UNKNOWN_HOST_KEY` | Skip the host key check (unsafe) | `false` |
| `FTP_SECURE` | Use FTPS | `false` |
| `FTP_TLS_REJECT_UNAUTHORIZED` | Set `false` to accept a self-signed FTPS certificate (unsafe) | `true` |
| `FTP_READ_ONLY` | Offer only listing and downloading | `false` |
| `FTP_ROOT` | Absolute remote folder every path must stay inside | none |
| `FTP_ALLOW_RECURSIVE_DELETE` | Allow `delete-directory` with `recursive: true` | `false` |
| `FTP_BACKUP_DIR` | Absolute local folder for copies taken before changes | off |
| `FTP_DRY_RUN` | Every change is only checked and reported | `false` |
| `FTP_ATOMIC_WRITES` | Write a temporary file, then rename it over the target | `false` |
| `FTP_MAX_INLINE_BYTES` | Largest file passed through the assistant (0 = no limit) | 10485760 |
| `FTP_MAX_TRANSFER_BYTES` | Largest file for any transfer or backup (0 = no limit) | 0 |
| `FTP_TIMEOUT_MS` | Longest wait without a response or progress (0 = no limit on SFTP) | 30000 |
| `FTP_LOCAL_ROOTS` | Local folders for the two local-file tools (`:` separated, `;` on Windows) | disabled |
| `FTP_DEBUG` | `1` writes a redacted FTP protocol trace to stderr | off |

## Tools

Always available: `list-directory`, `download-file`, `download-to-local`. With `FTP_BACKUP_DIR`: `list-backups`.

Removed by `FTP_READ_ONLY`: `upload-file`, `upload-local-file`, `edit-file`, `append-file`, `create-directory`,
`rename-file`, `delete-file`, `delete-directory`, and `restore-backup` (with `FTP_BACKUP_DIR`).

Every tool that changes the server accepts `dryRun: true`.

## Backups and rollback

With `FTP_BACKUP_DIR` set, the current file is copied to your computer before it is overwritten, edited, appended to,
deleted or replaced by a rename. If the copy fails, nothing is changed. `restore-backup` puts a file back, or removes
one that the change created, and backs up what it replaces.

- Backups are **unencrypted** copies of your server files, readable by your user account. Keep the folder out of
  repositories and cloud sync. Nothing is deleted automatically.
- Recursive delete is refused while backups are on. A rename is not undone by a restore; rename it back.
- Restoring rewrites content. It does not restore ownership or timestamps.

## Atomic writes

Off by default, because the replacement is a new file: its owner and group can differ from the original, and hard links
are broken. Unix permissions are copied where the server allows it.

- **SFTP:** overwriting needs the OpenSSH `posix-rename` extension. Without it the write is refused and the original is kept.
- **FTP/FTPS:** relies on the server letting a rename replace a file. Servers differ in whether that is atomic.
- Appends and symbolic links are written in place. A lost connection can leave a `.ftpguard-*.tmp` file behind.

## Limits of the guardrails

- They restrict what this server does, not what the account can do. Use a restricted (chrooted) account on the server
  for a hard boundary.
- With `FTP_ROOT`, paths through a symbolic link below that folder are refused. Over FTP this depends on the server
  reporting links in its listings; some show them as ordinary files or folders.
- Checks run just before each operation. Someone else changing the server in between can defeat them.
- A dry run checks paths and reads what it needs; it does not prove the server will allow the write.
- Without `FTP_BACKUP_DIR` there is no undo.
- `download-file` returns the whole file to the assistant. Use `download-to-local` for large files.
- File names and file contents from a server go to your AI model. Treat them as untrusted.

## Known issue: FTPS hang under load

In parallel stress runs against the local test server, an FTPS connection that accepted a self-signed certificate
sometimes got no reply and failed after the timeout. Upstream 1.4.1 showed it too (13 of 120 runs; this fork 6 of 48).
Certificate rejection behaved correctly in the failures inspected. The cause is unknown and no real server was tested,
so treat FTPS as less proven than SFTP. An upload that times out may be incomplete: check the file.

## Testing status

- Automated tests use throwaway FTP, FTPS and SFTP servers on the local machine.
- One real hosting server has been tried, over SFTP and read-only. FTP and FTPS have not been tried on a real server.
- One CI job on Windows with Node 20 (now unsupported) stalled once before the FTP size-limit test. The cause is unknown.

## Encrypted credentials

`FTP_USER`, `FTP_PASSWORD` and `FTP_PASSPHRASE` accept `enc:` values (AES-256-GCM). The key comes from the OS keychain
or `FTP_ENCRYPTION_KEY`; do not put the key in the same file as the values.

The two helper commands below run from a source checkout.

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
npm run store-key -- <that-key>
npm run encrypt-env -- <value-to-encrypt>
```

Values typed on a command line can stay in your shell history. The keychain service name is `mcp-server-ftp`, as
upstream, so an existing stored key keeps working. Windows and Linux need the optional `keytar` module.

## What the fork changes

Safer defaults (pinned SFTP host keys, empty-only directory delete, protected root folders), read-only mode, remote
folder confinement, redacted errors and traces, a clean FTP disconnect, and a fix for `edit-file` corrupting text that
contains `$`. Details in the [changelog](CHANGELOG.md).

## Licence

MIT. Copyright the original author and the fork's contributors; see [LICENSE](LICENSE).
