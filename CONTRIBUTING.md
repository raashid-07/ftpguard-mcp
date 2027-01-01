# Contributing

```bash
npm ci
npm test
```

Tests start throwaway FTP and SFTP servers on 127.0.0.1; they never need a real server. Add a test for every change in
behaviour. Keep host names, credentials and client data out of code, tests, issues and commits.

Fixes that also apply to [mcp-server-ftp](https://github.com/alxspiker/mcp-server-ftp) should be offered there too.
