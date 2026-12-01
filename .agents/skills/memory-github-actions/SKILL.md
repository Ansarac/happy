---
name: memory-github-actions
description: Read before adding `concurrency` to a workflow in .github/workflows, or when a run fails before any job starts with "This run likely failed because of a workflow file issue" / "Internal server error".
---

# GitHub Actions: runs that fail before any job

Since 2026-11-29 (~03:00 UTC) GitHub fails every run of a workflow in
Ansarac/happy that declares workflow-level `concurrency`, with a static group
as much as with an expression: the run page shows only "Internal server
error. Correlation ID: …", no job starts, `gh run view --log-failed` is empty,
and a rerun or a `workflow_dispatch` fails the same way. actionlint finds
nothing, and githubstatus.com shows no incident.

So the workflows carry no `concurrency` (see the comment where it was). To
check whether this still holds, push the commit to a throwaway branch with
the block restored and dispatch CLI Package or pi-happy Package there (on a
non-main ref they skip their publish jobs; Android Release has no such guard
and would publish); delete the branch afterwards.
