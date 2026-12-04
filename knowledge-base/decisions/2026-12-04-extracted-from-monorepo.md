# 2026-12-04: Extracted from a private monorepo

Author: David Butler

## Decision

Better Git was extracted on 2026-12-04 from a private monorepo, where it
was one plugin among several, into this standalone repository. It starts
with a **fresh history**: the monorepo's history is private and is not
carried over. The first commit here is the code as it stood at extraction.

## Consequences

- **No agent integration in v1.** The monorepo version had a "Catch up on
  review" button that drove a separate chat plugin. It was removed during
  extraction, together with its seam into that plugin. Better Git depends
  on no other plugin.
- **The public runtime API stays stable.** `setPendingCommitMessage`,
  `stagePaths`, `reviewNumstat`, the `better-git:open-git` command and the
  `better-git:commit` workspace event are kept, with the semantics
  documented in `system/better-git.md`, for external tools that call them
  through `obsidian eval`. They change only with a major version bump.
- **`CR-YYYY-MM-DD-…` ids in source comments** refer to the private
  monorepo's change records, which are not public. Each comment carries
  the reasoning that matters on its own; the id is provenance only. New
  work records its reasoning in `knowledge-base/changes/` instead.
