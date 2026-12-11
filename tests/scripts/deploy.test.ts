/**
 * `scripts/deploy.sh` — copies or symlinks the three plugin files into a
 * vault.
 *
 * Each case runs the REAL script, copied byte-for-byte into a temporary
 * "repo" that holds stand-in build outputs, against a temporary vault. The
 * build is skipped with BETTER_GIT_SKIP_BUILD=1 (documented in the script's
 * header), so no case runs npm or touches this checkout's own main.js.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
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
  return deployFrom(repo, ...args);
}

function deployFrom(checkout: string, ...args: string[]): Run {
  const result = spawnSync("bash", [join(checkout, "scripts", "deploy.sh"), ...args], {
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

  it("refuses an unknown --mode, before creating anything", () => {
    const run = deploy("--mode=hardlink", vault);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("--mode must be copy or symlink");
    expect(existsSync(pluginDir())).toBe(false);
  });

  it("refuses an unknown option", () => {
    const run = deploy("--force", vault);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("unknown option: --force");
    expect(existsSync(pluginDir())).toBe(false);
  });

  it("refuses --mode with no value", () => {
    const run = deploy(vault, "--mode");
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("--mode needs a value");
    expect(existsSync(pluginDir())).toBe(false);
  });

  it("refuses, in either mode, a checkout that is the vault's plugin directory", () => {
    // The usual sample-plugin setup: the repo cloned into the plugin folder.
    const inVault = pluginDir();
    mkdirSync(join(inVault, "scripts"), { recursive: true });
    copyFileSync(SOURCE, join(inVault, "scripts", "deploy.sh"));
    for (const asset of ASSETS) {
      writeFileSync(join(inVault, asset), `in-place ${asset}\n`);
    }

    for (const mode of ["--mode=symlink", "--mode=copy"]) {
      const run = deployFrom(inVault, mode, vault);
      expect(run.status, mode).not.toBe(0);
      expect(run.stderr).toContain("this checkout is the vault's plugin directory");
      for (const asset of ASSETS) {
        expect(lstatSync(join(inVault, asset)).isSymbolicLink()).toBe(false);
        expect(readFileSync(join(inVault, asset), "utf8")).toBe(`in-place ${asset}\n`);
      }
    }
  });

  it("refuses a symlinked plugin directory in symlink mode too", () => {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    mkdirSync(join(vault, ".obsidian", "plugins"));
    symlinkSync(elsewhere, pluginDir());

    const run = deploy("--mode=symlink", vault);

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("is a symlink");
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  it("refuses an asset path that is a directory in symlink mode too", () => {
    mkdirSync(join(pluginDir(), "main.js"), { recursive: true });

    const run = deploy("--mode=symlink", vault);

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("main.js exists and is not a regular file");
    expect(readdirSync(join(pluginDir(), "main.js"))).toEqual([]);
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

describe("deploy.sh copy over a symlinked asset", { timeout: SCRIPT_TIMEOUT_MS }, () => {
  it("removes the link, never writes through it, and copies a real file", () => {
    const outside = join(root, "outside.js");
    writeFileSync(outside, "do not overwrite\n");
    mkdirSync(pluginDir(), { recursive: true });
    symlinkSync(outside, join(pluginDir(), "main.js"));

    const run = deploy(vault);

    expect(run.status, run.stderr).toBe(0);
    expect(readFileSync(outside, "utf8")).toBe("do not overwrite\n");
    expect(lstatSync(join(pluginDir(), "main.js")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(pluginDir(), "main.js"), "utf8")).toBe("built main.js\n");
    expect(run.stdout).toContain(`removed symlink ${join(pluginDir(), "main.js")}`);
  });
});

describe("deploy.sh --mode=symlink", { timeout: SCRIPT_TIMEOUT_MS }, () => {
  it("links each asset to the checkout's build output", () => {
    const run = deploy("--mode=symlink", vault);

    expect(run.status, run.stderr).toBe(0);
    for (const asset of ASSETS) {
      const dest = join(pluginDir(), asset);
      expect(lstatSync(dest).isSymbolicLink(), `${asset} is a link`).toBe(true);
      expect(readlinkSync(dest)).toBe(join(repo, asset));
      expect(run.stdout).toContain(`linked ${asset}`);
    }
    expect(run.stdout).toContain("(symlink)");
    expect(run.stdout).toContain("obsidian plugin:reload id=better-git");
  });

  it("serves a later rebuild with no redeploy", () => {
    expect(deploy("--mode", "symlink", vault).status).toBe(0);
    writeFileSync(join(repo, "main.js"), "rebuilt main.js\n");
    expect(readFileSync(join(pluginDir(), "main.js"), "utf8")).toBe("rebuilt main.js\n");
  });

  it("replaces real files with links and leaves data.json alone", () => {
    mkdirSync(pluginDir(), { recursive: true });
    writeFileSync(join(pluginDir(), "main.js"), "old copy\n");
    writeFileSync(join(pluginDir(), "data.json"), '{"keep":true}\n');

    const run = deploy("--mode=symlink", vault);

    expect(run.status, run.stderr).toBe(0);
    expect(lstatSync(join(pluginDir(), "main.js")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(pluginDir(), "data.json"), "utf8")).toBe('{"keep":true}\n');
    expect(readdirSync(pluginDir()).sort()).toEqual(["data.json", ...ASSETS].sort());
  });

  it("re-points links from another checkout, and copy mode turns them back into files", () => {
    const other = join(root, "other-checkout");
    mkdirSync(other);
    mkdirSync(pluginDir(), { recursive: true });
    for (const asset of ASSETS) {
      writeFileSync(join(other, asset), `other ${asset}\n`);
      symlinkSync(join(other, asset), join(pluginDir(), asset));
    }

    expect(deploy("--mode=symlink", vault).status).toBe(0);
    for (const asset of ASSETS) {
      expect(readlinkSync(join(pluginDir(), asset))).toBe(join(repo, asset));
    }

    expect(deploy(vault).status).toBe(0);
    for (const asset of ASSETS) {
      expect(lstatSync(join(pluginDir(), asset)).isSymbolicLink()).toBe(false);
      expect(readFileSync(join(pluginDir(), asset), "utf8")).toBe(`built ${asset}\n`);
      // The link targets were never written through.
      expect(readFileSync(join(other, asset), "utf8")).toBe(`other ${asset}\n`);
      expect(readFileSync(join(repo, asset), "utf8")).toBe(`built ${asset}\n`);
    }
  });
});

describe("deploy.sh names what it deployed", { timeout: SCRIPT_TIMEOUT_MS }, () => {
  function git(cwd: string, ...args: string[]): void {
    execFileSync(
      "git",
      ["-c", "user.email=test@example.com", "-c", "user.name=Test", ...args],
      { cwd, stdio: "pipe" }
    );
  }

  function commitRepoOn(branch: string): void {
    git(repo, "init", "-q", "-b", branch);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "fixture");
  }

  it("says when the checkout is not a git repository", () => {
    const run = deploy(vault);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("not a git checkout");
  });

  it("names the branch and flags uncommitted changes", () => {
    commitRepoOn("feature-x");
    const clean = deploy(vault);
    expect(clean.status, clean.stderr).toBe(0);
    expect(clean.stdout).toMatch(/from branch feature-x @ [0-9a-f]{7,} \(/);
    expect(clean.stdout).not.toContain("uncommitted");

    writeFileSync(join(repo, "manifest.json"), "edited\n");
    const dirty = deploy(vault);
    expect(dirty.stdout).toContain("with uncommitted changes");
  });

  it("names a detached HEAD", () => {
    commitRepoOn("main");
    git(repo, "checkout", "-q", "--detach");
    const run = deploy(vault);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toMatch(/from detached HEAD @ [0-9a-f]{7,} \(/);
  });

  it("detects a linked worktree reached through a symlinked path", () => {
    commitRepoOn("main");
    const worktree = join(root, "wt");
    git(repo, "worktree", "add", "-q", "-b", "feature-z", worktree);
    const alias = join(root, "wt-alias");
    symlinkSync(worktree, alias);

    const run = deployFrom(alias, "--mode=symlink", vault);

    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("linked worktree");
  });

  it("deploys a branch from its own worktree and warns that removing it breaks the links", () => {
    commitRepoOn("main");
    const worktree = join(root, "wt");
    git(repo, "worktree", "add", "-q", "-b", "feature-y", worktree);
    writeFileSync(join(worktree, "main.js"), "feature-y main.js\n");

    const run = deployFrom(worktree, "--mode=symlink", vault);

    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("from branch feature-y @");
    expect(run.stdout).toContain("linked worktree");
    expect(readlinkSync(join(pluginDir(), "main.js"))).toBe(join(worktree, "main.js"));
    expect(readFileSync(join(pluginDir(), "main.js"), "utf8")).toBe("feature-y main.js\n");

    // The main checkout is not a linked worktree: no warning there.
    const fromMain = deploy("--mode=symlink", vault);
    expect(fromMain.stdout).not.toContain("linked worktree");
  });
});
