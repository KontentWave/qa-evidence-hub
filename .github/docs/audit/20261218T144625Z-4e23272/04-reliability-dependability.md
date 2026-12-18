# 04 — Reliability and Dependability (`P1-06` Finding-Creation Retry Safety)

- **Run ID:** `20261218T144625Z-4e23272`
- **Reviewed baseline:** `4e23272`
- **Scope and limits:** transactional atomicity, concurrent replay serialization in PostgreSQL 19, detail-read rollback, and browser retry behavior across lost/unreadable/error responses.

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| Concurrent replay serialization: `pg_advisory_xact_lock(hashtextextended(ownerId:submissionId, 0))` inside `$transaction` serializes simultaneous same-`(ownerId, submissionId)` attempts without locking unrelated owner uploads or other `submissionId`s; `8` simultaneous requests (including reordered `evidenceIds` and whitespace-padded title) all return `201` with the single winning `finding.id`, `1` finding, `2` links, and `1` `Created` event | PostgreSQL 19 integration | `PASS` | `apps/api/test/evidence-link.spec.ts` |
| Simultaneous conflicting payloads on the same `submissionId` produce exactly one `201` winner and one `409 FINDING_SUBMISSION_CONFLICT` loser with zero duplicate events or links | PostgreSQL 19 integration | `PASS` | `evidence-link.spec.ts` |
| Returned `FindingDetailDto` is built inside the creation transaction (`tx.finding.findFirst`); fault-injected `findFirst` failure rolls back the finding, links, and `Created` event (`{0, 0, 0}`), and a subsequent retry with the same `submissionId` commits cleanly (`{1, 2, 1}`) | PostgreSQL 19 integration + unit | `PASS` | `evidence-link.spec.ts`, `findings.spec.ts` |
| Deterministic `FOR SHARE` lock ordering on `sortedEvidenceIds` avoids multi-item lock-order inversions | Static review + PostgreSQL 19 integration | `PASS` | `apps/api/src/findings/findings.service.ts` |
| Browser retains one `submissionId` and exact submitted values across `503`, dropped TCP connections (`connectionreset`), and truncated `201` JSON, while blocking overlapping synchronous submits (`submittingRef`) and silent edits while unresolved | RTL (`findings.spec.tsx`) + Nginx Playwright (`e2e/finding-management.spec.ts`) | `PASS` | `findings.spec.tsx`, `e2e/finding-management.spec.ts` |
| Intentional separate findings with identical fields and screenshots receive distinct `submissionId`s and are never deduplicated by content alone | PostgreSQL 19 integration + RTL | `PASS` | `evidence-link.spec.ts`, `findings.spec.tsx` |

## Findings

None open.
