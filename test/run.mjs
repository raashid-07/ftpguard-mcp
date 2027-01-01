// Runs every test file; Node 20 does not expand globs itself and Windows shells do not either.
import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";

const files = readdirSync("test").filter((name) => name.endsWith(".test.mjs")).map((name) => `test/${name}`);
process.exit(spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" }).status ?? 1);
