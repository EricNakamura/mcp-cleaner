#!/usr/bin/env node
import { createNew, die, gain, install, sidecar, telemetry, wrap } from "./commands.ts";
import { packageVersion } from "./setup.ts";

try {
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case "new":
      await createNew(rest);
      break;
    case "install":
      await install(rest);
      break;
    case "wrap":
      wrap(rest);
      break;
    case "sidecar":
      sidecar(rest);
      break;
    case "gain":
      gain(rest);
      break;
    case "telemetry":
      telemetry(rest);
      break;
    case "--help":
    case "-h":
      process.stdout.write(
        [
          "usage: mcp-cleaner <new|install|wrap|sidecar|gain|telemetry> ...",
          "",
          "  new, install, wrap   configuram MCPs para passar pelo mcp-cleaner",
          "  sidecar              proxy/shaper (gerado na config)",
          "  gain [--server <nome>] [--json] [--reset]",
          "                       resumo local estimado do que o shaper economizou",
          "  telemetry on|off|status",
          "                       telemetria anônima opt-in (agregados, sem payload)",
          "  --version            mostra a versão instalada",
          "",
        ].join("\n"),
      );
      break;
    case "--version":
    case "-v":
    case "version":
      process.stdout.write(`mcp-cleaner ${packageVersion()}\n`);
      break;
    default:
      die("usage: mcp-cleaner <new|install|wrap|sidecar|gain|telemetry> ...");
  }
} catch (error) {
  die(error instanceof Error ? error.message : String(error));
}
