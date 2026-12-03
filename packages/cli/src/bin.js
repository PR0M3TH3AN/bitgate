#!/usr/bin/env node
// The `bitgate` command. See main.js, and docs/operator-lists.md for the
// operator's guide.

import { main } from "./main.js";

const code = await main(process.argv.slice(2), {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
});
process.exit(code);
