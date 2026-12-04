# Knowledge base

Durable engineering notes for Better Git. Plain Markdown; read it in any
editor or on GitHub.

| Folder | What lives there |
|---|---|
| `system/` | **Current shipped behavior** and the reasoning that keeps it safe to change. Nothing proposed, nothing historical. If the code and a `system/` doc disagree, the code wins and the doc is a bug. |
| `decisions/` | **Why**: one note per decision that shaped the project and that a reader would otherwise have to reconstruct. Dated `YYYY-MM-DD-<slug>.md`. A decision is superseded by a newer note, not edited away. |
| `changes/` | **One note per non-trivial change**, `YYYY-MM-DD-<slug>.md`: what was asked, the plan, decisions the owner made, how it was tested, and the independent review's findings with what was done about each. |

Start with `system/better-git.md`.

A change that alters behavior updates `system/` in the same branch, so the
review reads the docs alongside the code.
