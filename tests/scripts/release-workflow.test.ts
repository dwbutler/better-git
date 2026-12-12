/**
 * `.github/workflows/release.yml` — read as text, because what matters is
 * ordering and permissions that a YAML parser would not judge anyway: the
 * attestation must exist before the release is created, the release must
 * stay a draft (release.sh verifies it, then publishes; the community
 * directory scans a release the moment it is published), the job that can write
 * must run only for version tags, and every action must be pinned to a
 * commit, not a movable tag.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const workflow = readFileSync(
  join(__dirname, "..", "..", ".github", "workflows", "release.yml"),
  "utf8"
);

/** The text of one job: from its key to the next top-level job key. */
function job(name: string): string {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  expect(start, `job ${name}`).toBeGreaterThan(-1);
  const rest = workflow.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[a-z-]+:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

describe("the release workflow", () => {
  it("runs on version tags with no `v` prefix, and on branches", () => {
    expect(workflow).toContain('tags: ["[0-9]+.[0-9]+.[0-9]+*"]');
    expect(workflow).toContain('branches: ["**"]');
  });

  it("grants nothing by default", () => {
    expect(workflow).toMatch(/^permissions: \{\}$/m);
  });

  it("publishes only from the tag job, and checks the tag is the manifest version", () => {
    const release = job("release");
    expect(release).toContain("if: github.ref_type == 'tag'");
    expect(release).toContain("contents: write");
    expect(release).toContain("id-token: write");
    expect(release).toContain("attestations: write");
    expect(release).toContain('require("./manifest.json").version');
    expect(job("check")).toContain("if: github.ref_type == 'branch'");
    expect(job("check")).not.toContain("write");
    expect(job("check")).not.toContain("gh release");
  });

  it("tests, builds, checks the tree, attests, and only then publishes", () => {
    const release = job("release");
    const order = [
      "run: npm ci",
      "run: npm test",
      "run: npm run build",
      "git diff --exit-code",
      "actions/attest-build-provenance@",
      "gh release create",
      "--draft"
    ].map((step) => release.indexOf(step));
    for (const at of order) expect(at).toBeGreaterThan(-1);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("attests and attaches all three assets", () => {
    const release = job("release");
    for (const asset of ["main.js", "manifest.json", "styles.css"]) {
      expect(release.split(asset).length - 1, asset).toBeGreaterThanOrEqual(2);
    }
    expect(release).toContain("--verify-tag");
  });

  it("only drafts the release, leaving publishing to release.sh", () => {
    expect(job("release")).toContain("--draft");
    expect(workflow).not.toContain("--draft=false");
  });

  it("restores no npm cache into the job that can write", () => {
    expect(job("release")).not.toContain("cache:");
  });

  it("pins every action to a full commit SHA", () => {
    const uses = [...workflow.matchAll(/uses: (\S+)/g)].map((m) => m[1]);
    expect(uses.length).toBeGreaterThan(0);
    for (const ref of uses) expect(ref, ref).toMatch(/@[0-9a-f]{40}$/);
  });
});
