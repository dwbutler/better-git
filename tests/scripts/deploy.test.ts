/**
 * `scripts/deploy.sh` — copies the three plugin files into a vault.
 *
 * Each case runs the REAL script, copied byte-for-byte into a temporary
 * "repo" that holds stand-in build outputs, against a temporary vault. The
 * build is skipped with BETTER_GIT_SKIP_BUILD=1 (documented in the script's
 * header), so no case runs npm or touches this checkout's own main.js.
 */
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT_TIMEOUT_MS = 30_000;
const SOURCE = join(__dirname, "..", "..", "scripts", "deploy.sh");
const ASSETS = ["main.js", "manifest.json", "styles.css"];

let root: string;
let repo: string;
let vault: string;

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

function deploy(...args: string[]): Run {
  const result = spawnSync("bash", [join(repo, "scripts", "deploy.sh"), ...args], {
    encoding: "utf8",
    env: { ...process.env, BETTER_GIT_SKIP_BUILD: "1" }
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? ""
  };
}

function pluginDir(): string {
  return join(vault, ".obsidian", "plugins", "better-git");
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "better-git-deploy-")));
  repo = join(root, "repo");
  vault = join(root, "vault");
  mkdirSync(join(repo, "scripts"), { recursive: true });
  copyFileSync(SOURCE, join(repo, "scripts", "deploy.sh"));
  for (const asset of ASSETS) {
    writeFileSync(join(repo, asset), `built ${asset}\n`);
  }
  mkdirSync(join(vault, ".obsidian"), { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("deploy.sh refusals", { timeout: SCRIPT_TIMEOUT_MS }, () => {
  it("refuses with no argument", () => {
    const run = deploy();
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("Usage:");
    expect(run.stderr).toContain("need a vault path");
  });

  it("refuses more than one argument", () => {
    const run = deploy(vault, vault);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("exactly one");
    expect(existsSync(pluginDir())).toBe(false);
  });

  it("refuses a relative path", () => {
    const run = deploy("some/vault");
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("must be absolute");
  });

  it("refuses a directory with no .obsidian", () => {
    const notVault = join(root, "not-a-vault");
    mkdirSync(notVault);
    const run = deploy(notVault);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("not an Obsidian vault");
    expect(readdirSync(notVault)).toEqual([]);
  });

  it("refuses when .obsidian is a file, not a directory", () => {
    const odd = join(root, "odd");
    mkdirSync(odd);
    writeFileSync(join(odd, ".obsidian"), "");
    const run = deploy(odd);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("not an Obsidian vault");
  });

  it("refuses when the plugin directory is a symlink, and writes nothing through it", () => {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    mkdirSync(join(vault, ".obsidian", "plugins"));
    symlinkSync(elsewhere, pluginDir());

    const run = deploy(vault);

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("is a symlink");
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(lstatSync(pluginDir()).isSymbolicLink()).toBe(true);
  });

  it("refuses when an asset in the plugin directory is a symlink", () => {
    const outside = join(root, "outside.js");
    writeFileSync(outside, "do not overwrite\n");
    mkdirSync(pluginDir(), { recursive: true });
    symlinkSync(outside, join(pluginDir(), "main.js"));

    const run = deploy(vault);

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("main.js is a symlink");
    expect(readFileSync(outside, "utf8")).toBe("do not overwrite\n");
  });

  it("refuses when an asset path is a directory, before copying any asset", () => {
    // `cp` into an existing directory succeeds by creating main.js/main.js;
    // a nested symlink there would redirect the write outside the plugin.
    mkdirSync(join(pluginDir(), "styles.css"), { recursive: true });
    writeFileSync(join(pluginDir(), "main.js"), "old\n");

    const run = deploy(vault);

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("styles.css exists and is not a regular file");
    expect(run.stdout).not.toContain("copied");
    expect(readFileSync(join(pluginDir(), "main.js"), "utf8")).toBe("old\n");
    expect(readdirSync(join(pluginDir(), "styles.css"))).toEqual([]);
  });

  it("refuses when a build output is missing, before creating anything", () => {
    rmSync(join(repo, "main.js"));
    const run = deploy(vault);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("main.js");
    expect(existsSync(pluginDir())).toBe(false);
  });
});

describe("deploy.sh copy", { timeout: SCRIPT_TIMEOUT_MS }, () => {
  it("creates the plugin directory and copies the three files", () => {
    const run = deploy(vault);

    expect(run.status, run.stderr).toBe(0);
    for (const asset of ASSETS) {
      const dest = join(pluginDir(), asset);
      expect(lstatSync(dest).isSymbolicLink(), `${asset} is a real file`).toBe(false);
      expect(readFileSync(dest, "utf8")).toBe(`built ${asset}\n`);
      expect(run.stdout).toContain(`copied ${asset}`);
    }
    expect(readdirSync(pluginDir()).sort()).toEqual([...ASSETS].sort());
    expect(run.stdout).toContain("obsidian plugin:reload id=better-git");
  });

  it("overwrites old files and leaves data.json and the rest of the vault alone", () => {
    mkdirSync(pluginDir(), { recursive: true });
    writeFileSync(join(pluginDir(), "main.js"), "old\n");
    writeFileSync(join(pluginDir(), "data.json"), '{"keep":true}\n');
    writeFileSync(join(vault, ".obsidian", "community-plugins.json"), '["better-git"]\n');
    writeFileSync(join(vault, "Note.md"), "# note\n");

    const run = deploy(vault + "/");

    expect(run.status, run.stderr).toBe(0);
    expect(readFileSync(join(pluginDir(), "main.js"), "utf8")).toBe("built main.js\n");
    expect(readFileSync(join(pluginDir(), "data.json"), "utf8")).toBe('{"keep":true}\n');
    expect(readFileSync(join(vault, ".obsidian", "community-plugins.json"), "utf8"))
      .toBe('["better-git"]\n');
    expect(readFileSync(join(vault, "Note.md"), "utf8")).toBe("# note\n");
    expect(readdirSync(pluginDir()).sort()).toEqual(
      ["data.json", ...ASSETS].sort()
    );
  });
});
