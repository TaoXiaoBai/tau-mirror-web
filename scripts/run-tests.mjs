#!/usr/bin/env node
// Runs every tests/*.test.mjs with the built-in test runner. Listing the
// files here keeps `npm test` identical on Node 20/22 and on Windows, where
// neither the shell nor older runners expand globs.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const testsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "tests");
const files = fs.readdirSync(testsDir).filter((name) => name.endsWith(".test.mjs")).sort().map((name) => path.join(testsDir, name));
const result = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
process.exit(result.status ?? 1);
