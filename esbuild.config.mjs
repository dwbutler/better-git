import esbuild from "esbuild";
import process from "process";
import { readFileSync, writeFileSync } from "fs";
import { builtinModules } from "node:module";

const production = process.argv[2] === "production";

// A build stamp, exposed to the source as the compile-time constant
// __BETTER_GIT_BUILD__. Nothing in src/ reads it today, so esbuild drops it
// and two builds of identical source produce identical bundles.
const buildStamp = new Date().toISOString().slice(0, 16).replace("T", " ");

// styles.css is styles/base.css followed by styles/git.css, concatenated at
// build time. It is committed (Obsidian loads it from the release), so edit
// the files under styles/ and rebuild; never edit styles.css by hand.
writeFileSync(
  "styles.css",
  `${readFileSync("styles/base.css", "utf8")}\n` +
    `${readFileSync("styles/git.css", "utf8")}`
);

// The released main.js is produced by exactly this configuration, twice:
// scripts/release.sh runs `npm run build` (production) from a clean tree at
// the commit it tags, and .github/workflows/release.yml runs it again on
// GitHub for the release. The two must match byte for byte (release.sh
// refuses to publish otherwise), so nothing machine- or time-specific may
// reach the bundle.
await esbuild.build({
  bundle: true,
  external: [
    "obsidian",
    "electron",
    "bufferutil",
    "utf-8-validate",
    ...builtinModules,
    ...builtinModules.map((name) => `node:${name}`)
  ],
  define: { __BETTER_GIT_BUILD__: JSON.stringify(buildStamp) },
  format: "cjs",
  platform: "node",
  target: "es2018",
  logLevel: "info",
  sourcemap: production ? false : "inline",
  treeShaking: true,
  entryPoints: ["src/main.ts"],
  outfile: "main.js"
});
