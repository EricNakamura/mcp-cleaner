#!/usr/bin/env node
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { collectorStats, revokeAllTokens } from "./collector.ts";

function usage(): never {
  process.stderr.write(
    "usage: node src/collector/admin.ts <stats|revoke-all> [--db=<path>]\n" +
      "  (default DB: COLLECTOR_DB_PATH or ./data/collector.sqlite)\n",
  );
  process.exit(1);
}

const [command, ...rest] = process.argv.slice(2);
if (!command) usage();
let dbPath = process.env.COLLECTOR_DB_PATH?.trim() || "./data/collector.sqlite";
for (const arg of rest) {
  if (arg.startsWith("--db=")) dbPath = arg.slice("--db=".length);
  else usage();
}
if (!existsSync(dbPath)) {
  process.stderr.write(`admin: banco não encontrado em ${dbPath}\n`);
  process.exit(1);
}

const db = new DatabaseSync(dbPath);
try {
  if (command === "stats") {
    process.stdout.write(`${JSON.stringify(collectorStats(db), null, 2)}\n`);
  } else if (command === "revoke-all") {
    const revoked = revokeAllTokens(db);
    process.stdout.write(`tokens revogados: ${revoked}\n`);
  } else {
    usage();
  }
} finally {
  db.close();
}
