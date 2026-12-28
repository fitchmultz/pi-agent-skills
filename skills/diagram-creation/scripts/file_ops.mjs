#!/usr/bin/env node

import { linkSync, renameSync } from "node:fs";

const usage = `Usage: node file_ops.mjs <rename|link> SOURCE TARGET

  -h, --help  Show this help`;

const args = process.argv.slice(2);
if (args[0] === "-h" || args[0] === "--help") {
  process.stdout.write(`${usage}\n`);
  process.exit(0);
}

const [command, source, target, ...extra] = args;
if (
  extra.length > 0 ||
  source === undefined ||
  source.length === 0 ||
  target === undefined ||
  target.length === 0 ||
  (command !== "rename" && command !== "link")
) {
  process.stderr.write(`${usage}\n`);
  process.exit(2);
}

if (command === "rename") {
  renameSync(source, target);
} else {
  linkSync(source, target);
}
