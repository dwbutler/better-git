/**
 * `scripts/release.sh` — the tag, the assets, the account assertion, and the
 * one-repository guarantee. The release itself is published by
 * `.github/workflows/release.yml` (tests/scripts/release-workflow.test.ts);
 * the script's real-run half, which waits for that release and checks it,
 * needs GitHub and is exercised by releasing.
 *
 * EVERY CASE IS A DRY RUN AGAINST A SCRATCH GIT REPO, except the ones that
 * pin that a real run cannot get past the account assertion. The scratch
 * repo carries a byte-for-byte copy of the script under `scripts/`, so the
 * script releases the scratch repo (it always releases the repository it
 * lives in). Remotes added below name repositories that do not exist and are
 * never contacted: a dry run makes no network call beyond the account check,
 * and the account check is answered by the script's guarded seam.
 *
 * The `--dry-run` assertions are about ABSENCE: after each run the scratch
 * repo must have no tags and no build output. A dry run that printed the
 * right plan and also created a tag would pass a shallower test.
 *
 * HERMETIC GIT. The machine's global git config may sign tags and commits
 * (`tag.gpgsign`), which turns `git tag <name>` into a signed annotated tag
 * that needs a message and fails. Every git call here, and every run of the
 * script, uses GIT_CONFIG_GLOBAL=/dev/null and GIT_CONFIG_NOSYSTEM=1 with an
 * explicit identity, so the suite behaves the same on every machine.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/** Each case spawns a real shell script; vitest's 5s default is too tight
 *  under load. */
const SCRIPT_TIMEOUT_MS = 30_000;

const SOURCE = join(__dirname, "..", "..", "scripts", "release.sh");
const REQUIRED_ACCOUNT = "dwbutler";
const BOGUS_GH_TOKEN = { GH_TOKEN: "gho_0000000000000000000000000000000000000" };

const HERMETIC_GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@test",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@test"
};

/** A scratch repo: committed, tagless, with NO remote unless a case adds one. */
let repo: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.email=t@test", "-c", "user.name=t", ...args],
    { cwd, encoding: "utf8", env: { ...process.env, ...HERMETIC_GIT_ENV } }
  );
}

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface ReleaseOptions {
  /** Defaults to `--dry-run`; a case that wants the real path passes []. */
  args?: string[];
  /** The account the seam reports. null: read the machine's real `gh`. */
  account?: string | null;
  /** false: withhold the seam opt-in while still setting the account. */
  seams?: boolean;
  env?: Record<string, string>;
  /** Which copy of the script to run. Defaults to the scratch repo's. */
  script?: string;
}

function release(options: ReleaseOptions = {}): Run {
  const {
    args = ["--dry-run"],
    account = REQUIRED_ACCOUNT,
    seams = true,
    env: extraEnv = {},
    script = join(repo, "scripts", "release.sh")
  } = options;
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    ...HERMETIC_GIT_ENV
  };
  delete env.BETTER_GIT_RELEASE_FAKE_ACCOUNT;
  delete env.BETTER_GIT_RELEASE_TEST_SEAMS;
  if (account !== null) env.BETTER_GIT_RELEASE_FAKE_ACCOUNT = account;
  if (seams) env.BETTER_GIT_RELEASE_TEST_SEAMS = "yes";
  Object.assign(env, extraEnv);
  const result = spawnSync("bash", [script, ...args], { encoding: "utf8", env });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? ""
  };
}

function tags(): string[] {
  return git(repo, "tag", "-l").split("\n").filter(Boolean);
}

function writeJson(name: string, value: unknown): void {
  writeFileSync(join(repo, name), JSON.stringify(value, null, 2) + "\n");
}

function writeManifest(fields: Record<string, unknown>): void {
  writeJson("manifest.json", {
    id: "sample-plugin",
    name: "Sample Plugin",
    version: "1.2.3",
    minAppVersion: "1.12.7",
    description: "A sample plugin.",
    author: "Someone",
    isDesktopOnly: true,
    ...fields
  });
}

function writePackage(fields: Record<string, unknown>): void {
  writeJson("package.json", { name: "sample-plugin", version: "1.2.3", ...fields });
}

function commitAll(): void {
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "release state");
}

function addRemote(name: string, url: string): void {
  git(repo, "remote", "add", name, url);
}

beforeEach(() => {
  repo = realpathSync(mkdtempSync(join(tmpdir(), "better-git-release-")));
  git(repo, "init", "-q", "-b", "main");
  mkdirSync(join(repo, "scripts"));
  copyFileSync(SOURCE, join(repo, "scripts", "release.sh"));
  writeManifest({});
  writePackage({});
  writeJson("versions.json", { "1.2.3": "1.12.7" });
  writeFileSync(join(repo, "styles.css"), "/* styles */\n");
  // main.js is a build output, gitignored as in the real repo — and absent,
  // because a dry run must not need it.
  writeFileSync(join(repo, ".gitignore"), "main.js\nnode_modules/\n");
  commitAll();
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe("the dry run", { timeout: SCRIPT_TIMEOUT_MS }, () => {
  it("tags exactly the manifest version, with no `v` prefix", () => {
    const run = release();

    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toMatch(/tag\s+1\.2\.3\b/);
    expect(run.stdout).not.toContain("v1.2.3");
    expect(run.stdout).toContain("tag -a 1.2.3");
  });

  it("names all three release assets", () => {
    const run = release();

    expect(run.status, run.stderr).toBe(0);
    for (const asset of ["main.js", "manifest.json", "styles.css"]) {
      expect(run.stdout, `${asset} is what Obsidian installs`).toContain(asset);
    }
    expect(run.stdout).toContain("gh release download 1.2.3");
  });

  it("verifies the workflow's draft, bytes and attestations, before publishing it", () => {
    addRemote("origin", "git@github.com:some-owner/some-plugin.git");

    const run = release();

    expect(run.status, run.stderr).toBe(0);
    const out = run.stdout;
    expect(out).toContain(".github/workflows/release.yml");
    expect(out).not.toContain("gh release create");
    expect(out).toContain("DRAFT");
    const steps = [
      "gh run watch",
      "gh release download 1.2.3",
      "byte for byte",
      "gh attestation verify <each asset> --repo some-owner/some-plugin --hostname github.com",
      "--source-ref refs/tags/1.2.3 --source-digest ",
      "--signer-workflow github.com/some-owner/some-plugin/.github/workflows/release.yml --deny-self-hosted-runners",
      "gh release edit 1.2.3 --repo github.com/some-owner/some-plugin --draft=false"
    ].map((step) => out.indexOf(step));
    for (const at of steps) expect(at).toBeGreaterThan(-1);
    expect([...steps].sort((a, b) => a - b)).toEqual(steps);
  });

  it("creates NOTHING — no tag, no build output — and says so", () => {
    const run = release();

    expect(run.status, run.stderr).toBe(0);
    expect(tags()).toEqual([]);
    expect(existsSync(join(repo, "main.js"))).toBe(false);
    expect(existsSync(join(repo, "node_modules"))).toBe(false);
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(run.stdout).toContain("DRY RUN");
    expect(run.stdout).toContain("No build, no tag, no push, and no release exist");
  });

  it("names the build it would run and says it skipped it", () => {
    const run = release();

    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("npm ci && npm test && npm run build");
    expect(run.stdout).toContain("WOULD RUN");
    expect(run.stdout).toMatch(/skipped in --dry-run/);
  });

  it("tracks the manifest version rather than a hard-coded one", () => {
    writeManifest({ version: "2.0.0" });
    writePackage({ version: "2.0.0" });
    writeJson("versions.json", { "2.0.0": "1.12.7" });
    commitAll();

    const run = release();

    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toMatch(/tag\s+2\.0\.0\b/);
    expect(run.stdout).not.toContain("1.2.3");
  });

  it("names the absent remote rather than printing a blank", () => {
    expect(release().stdout).toContain("no remote");
  });

  it("refuses an unexpected argument", () => {
    const run = release({ args: ["--dry-run", "/some/dir"] });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("Usage:");
    expect(run.stderr).toContain("unexpected argument");
  });
});

describe("the account assertion", { timeout: SCRIPT_TIMEOUT_MS }, () => {
  it("refuses before doing anything when the active account is wrong", () => {
    const run = release({ account: "someone-else" });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("someone-else");
    expect(run.stderr).toContain(REQUIRED_ACCOUNT);
    expect(run.stderr).toContain("gh auth switch");
    expect(tags()).toEqual([]);
  });

  it("refuses before reading the manifest at all", () => {
    rmSync(join(repo, "manifest.json"));

    const run = release({ account: "someone-else" });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("someone-else");
    expect(run.stderr).not.toContain("manifest.json");
  });

  it("cannot be driven past the account assertion without --dry-run", () => {
    // The seam is honoured only under --dry-run, so a real run reads the
    // real `gh`. A bogus GH_TOKEN makes `gh auth status --active` fail on
    // any machine, whatever account it is logged in as, so this refusal is
    // the account guard's — deterministically, and with nothing published
    // even on the machine that IS logged in as the publishing account.
    const run = release({
      args: [],
      account: REQUIRED_ACCOUNT,
      seams: true,
      env: BOGUS_GH_TOKEN
    });

    expect(run.status).not.toBe(0);
    expect(run.stdout).not.toContain("DRY RUN");
    expect(run.stderr.trim(), "a silent refusal reads as a crash").not.toBe("");
    expect(run.stderr).toContain("release:");
    expect(run.stderr).toMatch(/gh auth (login|switch)|`gh` CLI is not installed/);
    expect(tags()).toEqual([]);
    expect(existsSync(join(repo, "node_modules"))).toBe(false);
  });

  it("ignores the account seam unless the opt-in variable is also set", () => {
    const run = release({ account: REQUIRED_ACCOUNT, seams: false, env: BOGUS_GH_TOKEN });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("release:");
    expect(run.stderr).toMatch(/gh auth (login|switch)|`gh` CLI is not installed/);
    expect(tags()).toEqual([]);
  });
});

describe("a failing `gh auth` probe", { timeout: SCRIPT_TIMEOUT_MS }, () => {
  it("refuses with an actionable message rather than exiting silently", () => {
    const run = release({ args: [], account: null, seams: false, env: BOGUS_GH_TOKEN });

    expect(run.status).not.toBe(0);
    expect(run.stderr.trim()).not.toBe("");
    expect(run.stderr).toContain("release:");
    // Either gh is absent, or its probe failed and the message names it.
    if (!run.stderr.includes("not installed")) {
      expect(run.stderr).toContain("gh auth status --active");
      expect(run.stderr).toContain("gh auth login");
    }
    expect(tags()).toEqual([]);
  });

  it("refuses on a DRY RUN too, rather than dying at the probe", () => {
    const run = release({ account: null, seams: false, env: BOGUS_GH_TOKEN });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/gh auth login/);
    expect(run.stdout).not.toContain("DRY RUN");
    expect(tags()).toEqual([]);
  });
});

describe("the tag and the release target ONE repository", { timeout: SCRIPT_TIMEOUT_MS }, () => {
  it("prefers `origin` over an alphabetically-earlier remote, for both", () => {
    addRemote("aaa", "git@github.com:wrong-owner/wrong-repo.git");
    addRemote("origin", "https://github.com/right-owner/right-repo.git");

    const run = release();

    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("push origin refs/tags/1.2.3");
    expect(run.stdout).not.toContain("push aaa");
    expect(run.stdout).toContain("--repo github.com/right-owner/right-repo");
    expect(run.stdout).not.toContain("wrong-owner/wrong-repo");
    expect(tags()).toEqual([]);
  });

  it("passes `gh` the repository derived from the very remote it pushes to", () => {
    addRemote("origin", "git@github.com:dwbutler/better-git.git");

    const run = release();

    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout.match(/push (\S+) refs\/tags\//)?.[1]).toBe("origin");
    expect(run.stdout.match(/--repo (\S+)/)?.[1]).toBe("github.com/dwbutler/better-git");
    expect(tags()).toEqual([]);
  });

  it("uses a lone remote whatever it is named", () => {
    addRemote("upstream", "https://github.com/solo-owner/solo-repo.git");

    const run = release();

    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("push upstream refs/tags/1.2.3");
    expect(run.stdout).toContain("--repo github.com/solo-owner/solo-repo");
  });

  it("refuses several remotes with no `origin` rather than guessing", () => {
    addRemote("aaa", "git@github.com:one/one.git");
    addRemote("bbb", "https://github.com/two/two.git");

    const run = release();

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("none of them is `origin`");
    expect(run.stderr).toContain("aaa");
    expect(run.stderr).toContain("bbb");
    expect(tags()).toEqual([]);
  });

  it("verifies attestations against the very repository it pushes to", () => {
    addRemote("aaa", "git@github.com:wrong-owner/wrong-repo.git");
    addRemote("origin", "https://ghe.example.com/right-owner/right-repo.git");

    const run = release();

    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain(
      "--repo right-owner/right-repo --hostname ghe.example.com"
    );
  });

  it("refuses a remote it cannot read an owner/name out of", () => {
    addRemote("origin", "/some/local/path.git");

    const run = release();

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("owner/name");
    expect(tags()).toEqual([]);
  });

  it("targets the push url when a remote's fetch and push urls diverge", () => {
    addRemote("origin", "https://github.com/upstream-owner/proj.git");
    git(repo, "remote", "set-url", "--push", "origin", "https://github.com/fork-owner/proj.git");

    const run = release();

    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("--repo github.com/fork-owner/proj");
    expect(run.stdout).not.toContain("upstream-owner");
  });

  it("REFUSES a remote with more than one push url", () => {
    addRemote("origin", "https://github.com/a/a.git");
    git(repo, "config", "--add", "remote.origin.pushurl", "https://github.com/b/b.git");
    git(repo, "config", "--add", "remote.origin.pushurl", "https://github.com/c/c.git");

    const run = release();

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("push urls");
    expect(run.stderr).toContain("b/b");
    expect(run.stderr).toContain("c/c");
    expect(tags()).toEqual([]);
  });

  it("qualifies the repo with the host for a non-github.com remote", () => {
    addRemote("origin", "https://someone@ghe.example.com:8443/some-owner/proj.git");

    const run = release();

    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout.match(/--repo (\S+)/)?.[1]).toBe("ghe.example.com/some-owner/proj");
  });

  it("qualifies github.com too, so GH_HOST cannot redirect the release", () => {
    // `gh --repo owner/name` resolves against GH_HOST when it is set, while
    // `git push` still sends the tag to github.com. Only an explicit host
    // keeps the two on the same repository.
    addRemote("origin", "git@github.com:some-owner/some-plugin.git");

    const run = release({ env: { GH_HOST: "ghe.example.com" } });

    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout.match(/--repo (\S+)/)?.[1]).toBe("github.com/some-owner/some-plugin");
    expect(run.stdout).not.toContain("ghe.example.com");
  });

  it("names an ssh.github.com remote as github.com", () => {
    addRemote("origin", "ssh://git@ssh.github.com:443/some-owner/some-plugin.git");

    const run = release({ env: { GH_HOST: "ghe.example.com" } });

    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout.match(/--repo (\S+)/)?.[1]).toBe("github.com/some-owner/some-plugin");
  });
});

describe("refusals that precede any mutation", { timeout: SCRIPT_TIMEOUT_MS }, () => {
  it("refuses a manifest version that is not a plain semantic version", () => {
    writeManifest({ version: "v1.2.3" });
    writePackage({ version: "v1.2.3" });
    commitAll();

    const run = release();

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("not a plain semantic version");
    expect(tags()).toEqual([]);
  });

  it("refuses when package.json's version disagrees with the manifest's", () => {
    writePackage({ version: "1.2.2" });
    commitAll();

    const run = release();

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("package.json version `1.2.2`");
    expect(run.stderr).toContain("1.2.3");
    expect(tags()).toEqual([]);
  });

  it("refuses when styles.css is missing", () => {
    rmSync(join(repo, "styles.css"));
    commitAll();

    const run = release();

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("styles.css");
    expect(tags()).toEqual([]);
  });

  it("refuses when versions.json is missing", () => {
    rmSync(join(repo, "versions.json"));
    commitAll();

    const run = release();

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("versions.json");
    expect(tags()).toEqual([]);
  });

  it("refuses when versions.json has no entry for the version", () => {
    writeJson("versions.json", { "0.9.0": "1.12.7" });
    commitAll();

    const run = release();

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("no entry for 1.2.3");
    expect(run.stderr).not.toContain("disagrees");
    expect(tags()).toEqual([]);
  });

  it("refuses an entry whose minAppVersion disagrees with the manifest", () => {
    writeJson("versions.json", { "1.2.3": "1.4.0" });
    commitAll();

    const run = release();

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("minAppVersion");
    expect(run.stderr).toContain("1.12.7");
    expect(tags()).toEqual([]);
  });

  it("refuses a manifest with no minAppVersion rather than skipping the check", () => {
    writeManifest({ minAppVersion: undefined });
    commitAll();

    const run = release();

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("minAppVersion");
    expect(tags()).toEqual([]);
  });

  it("refuses a dirty working tree", () => {
    writeFileSync(join(repo, "styles.css"), "/* uncommitted change */\n");

    const run = release();

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("uncommitted changes");
    expect(tags()).toEqual([]);
  });

  it("refuses an untracked file too", () => {
    writeFileSync(join(repo, "stray.txt"), "x\n");

    const run = release();

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("uncommitted changes");
  });

  it("refuses when the tag already exists, and leaves it alone", () => {
    git(repo, "tag", "1.2.3");

    const run = release();

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("already exists");
    expect(tags()).toEqual(["1.2.3"]);
  });

  it("refuses to run from a directory that is not a git repository", () => {
    const notARepo = realpathSync(mkdtempSync(join(tmpdir(), "better-git-notrepo-")));
    try {
      mkdirSync(join(notARepo, "scripts"));
      copyFileSync(SOURCE, join(notARepo, "scripts", "release.sh"));
      for (const file of ["manifest.json", "package.json", "versions.json", "styles.css"]) {
        copyFileSync(join(repo, file), join(notARepo, file));
      }

      const run = release({ script: join(notARepo, "scripts", "release.sh") });

      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("not a git repository");
    } finally {
      rmSync(notARepo, { recursive: true, force: true });
    }
  });
});

describe("a release cannot drop an already-released version's entry", { timeout: SCRIPT_TIMEOUT_MS }, () => {
  it("refuses when versions.json has no entry for a version already tagged here", () => {
    git(repo, "tag", "1.0.0");

    const run = release();

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("1.0.0");
    expect(run.stderr).toContain("LOST");
    expect(tags()).toEqual(["1.0.0"]);
  });

  it("accepts a versions.json that carries the whole history", () => {
    git(repo, "tag", "1.0.0");
    writeJson("versions.json", { "1.0.0": "1.4.0", "1.2.3": "1.12.7" });
    commitAll();

    const run = release();

    expect(run.status, run.stderr).toBe(0);
    expect(tags()).toEqual(["1.0.0"]);
  });

  it("ignores tags that are not shaped like a release version", () => {
    git(repo, "tag", "nightly");
    git(repo, "tag", "some-marker");

    expect(release().status, "a non-version tag must not block a release").toBe(0);
  });

  it("reports every lost version, not just the first", () => {
    git(repo, "tag", "1.0.0");
    git(repo, "tag", "1.1.0");

    const run = release();

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("1.0.0");
    expect(run.stderr).toContain("1.1.0");
  });
});
