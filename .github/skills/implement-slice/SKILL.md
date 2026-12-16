---
name: implement-slice
description: Preview or implement one named QA Evidence Hub slice from the current project sheet. Use when the owner asks for a slice scope check or requests implementation, verification, and handoff.
---

# Implement one slice

Use `/implement-slice <slice-id>` for implementation. Append `--preview` for a read-only rehearsal.

## Find the slice

Use the exact ID from the request. If it is missing, ambiguous, or absent from the sheet, ask for the intended ID and stop. In `.github/docs/project_sheet.md`, search for the ID in a slice heading or the first cell of the work table. Read that entry and any detailed brief the owner supplied. Use targeted line ranges for the applicable handoff rules, acceptance criteria, dependencies, scenarios, and ADRs.

Check the entry against the current checkout and cited evidence. Distinguish prerequisites from evidence this slice is meant to produce. If the sheet defers a brief that is still missing, name it as Astra’s next drafting task. Include that gap in a preview and pause implementation before editing. For a delivered slice, use existing evidence and address only the outstanding work requested.

## Preview

With `--preview`, use read-only inspection and return up to three bullets covering the scope and exclusions, the checks that would prove delivery, and readiness or the specific missing input. Cite the relevant paths or lines. End the preview before edits, test runs, service startup, or external changes.

## Implement and hand off

Capture the baseline with `git rev-parse HEAD` and `git status --short`. Implement the selected scope. Start with a failing behavior test or an executable infrastructure check, as applicable. Run the named checks. Review the diff separately against the relevant areas of `.github/docs/Audit.md`, then fix and reverify slice blockers.

Follow the sheet’s handoff rules. Record changed paths, behavior and deviations, the reviewed baseline, applicable image digests, and verification commands, tool versions, exit codes and results. Mark an unrun check `NOT VERIFIED` with its reason. Distinguish static inspection, local tests, CI on the reviewed commit, and production observations. Report implementation, owner acceptance, and release readiness separately.

Link the new audit record under `.github/docs/audit/` from its index and the concise sheet entry. Update affected ADRs or the runbook when their subject changes. Report any open findings and the owner’s recorded disposition. End after this slice. Sync to Drive only on an explicit request.
