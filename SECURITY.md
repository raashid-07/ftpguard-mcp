# Security Policy

Report vulnerabilities privately: open the repository's **Security** tab and choose **Report a vulnerability**.
Do not include real host names, credentials or client file names in any report.

Only the latest release receives fixes.

Backups (`FTP_BACKUP_DIR`) are unencrypted local copies of server files; protect that folder.

In scope: credentials or remote paths appearing in logs or errors; getting past `FTP_READ_ONLY`, `FTP_ROOT`,
`FTP_LOCAL_ROOTS`, dry run, size limits, backups, the recursive-delete setting or the SFTP host key check; command injection.

Expected behaviour: plain FTP is unencrypted; an FTP server that hides symbolic links can lead outside `FTP_ROOT`; an assistant can
change any file that the settings and the account allow.
