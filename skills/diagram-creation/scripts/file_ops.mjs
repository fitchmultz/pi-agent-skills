#!/usr/bin/env node

import { linkSync, renameSync } from "node:fs";

const [command, source, target, ...extra] = process.argv.slice(2);
if (
  extra.length > 0 ||
  source === undefined ||
  source.length === 0 ||
  target === undefined ||
  target.length === 0 ||
  (command !== "rename" && command !== "link")
) {
  process.stderr.write("Usage: node file_ops.mjs <rename|link> SOURCE TARGET\n");
  process.exit(2);
}

if (command === "rename") {
  renameSync(source, target);
} else {
  linkSync(source, target);
}
