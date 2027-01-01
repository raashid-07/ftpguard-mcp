// Runs every test file; Windows shells do not expand globs.
import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";

const files = readdirSync("test").filter((name) => name.endsWith(".test.mjs")).map((name) => `test/${name}`);
process.exit(spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" }).status ?? 1);
