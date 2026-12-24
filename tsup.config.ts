import { defineConfig } from "tsup";

export default defineConfig({
  entry: { "mcp-cleaner": "src/bin.ts" },
  format: ["esm"],
  target: "node22",
  platform: "node",
  noExternal: ["jsonpath-plus"],
  clean: true,
  dts: false,
  sourcemap: false,
});
