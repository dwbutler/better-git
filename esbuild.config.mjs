import esbuild from "esbuild";
import process from "process";
import { readFileSync, writeFileSync } from "fs";
import builtins from "builtin-modules";

const production = process.argv[2] === "production";

// The build stamp is the only part of the bundle that differs between two
// builds of identical source. It is surfaced in the plugin's settings so a
// user reporting a bug can say which build they are running.
const buildStamp = new Date().toISOString().slice(0, 16).replace("T", " ");

// styles.css is the shared base partial followed by this plugin's own rules,
// concatenated at build time. Keeping the two files separate in source is
// what lets the sibling plugins share tokens without sharing a stylesheet at
// runtime; a published repo carries only its own pair.
writeFileSync(
  "styles.css",
  `${readFileSync("styles/base.css", "utf8")}\n` +
    `${readFileSync("styles/git.css", "utf8")}`
);

// These options are generated from, and must stay identical to, the upstream
// monorepo's bundler settings: the release process rebuilds this repo and
// compares its main.js byte-for-byte (build stamp normalized) against the
// monorepo's. A divergence here fails that comparison rather than shipping a
// bundle the published source does not produce.
await esbuild.build({
  bundle: true,
  external: [
    "obsidian",
    "electron",
    "bufferutil",
    "utf-8-validate",
    ...builtins,
    ...builtins.map((name) => `node:${name}`)
  ],
  define: { __DLOS_BUILD__: JSON.stringify(buildStamp) },
  format: "cjs",
  platform: "node",
  target: "es2018",
  logLevel: "info",
  sourcemap: production ? false : "inline",
  treeShaking: true,
  entryPoints: ["src/main.ts"],
  outfile: "main.js"
});
