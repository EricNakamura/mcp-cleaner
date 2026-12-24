#!/usr/bin/env node
import { createNew, die, install, sidecar, wrap } from "./commands.ts";
import { packageVersion } from "./setup.ts";

try {
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case "new":
      await createNew(rest);
      break;
    case "install":
      install(rest);
      break;
    case "wrap":
      wrap(rest);
      break;
    case "sidecar":
      sidecar(rest);
      break;
    case "--version":
    case "-v":
    case "version":
      process.stdout.write(`mcp-cleaner ${packageVersion()}\n`);
      break;
    default:
      die("usage: mcp-cleaner <new|install|wrap|sidecar> ...");
  }
} catch (error) {
  die(error instanceof Error ? error.message : String(error));
}
