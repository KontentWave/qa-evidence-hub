# 11 — Build, Release, Configuration, and Supply Chain (`P1-06` `P106-RV-03` Closeout)

- **Run ID:** `20261218T151351Z-7c436f4`
- **Reviewed baseline:** `7c436f4` (prior baseline `428634b` on PR `#59`)

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| Upstream Docker Hub `nginx:1.31-alpine-slim` and `nginx:alpine-slim` rechecked (`sha256:16e1ee26...`, `2026-12-09` build): still ship `busybox@1.37.0-r31`; `nginx:1.32-alpine-slim` absent | Docker Hub `imagetools` + Trivy `0.76.2` | `PASS` (confirmed upstream pending) | local run |
| Exception policy & negative blocking fixtures (`container-scan-exceptions.test.mjs`, `security-gates-blocking.test.mjs`) | `node:test` | `PASS` (`6/6`) | local run |
| Fresh `--no-cache-filter runner` builds (`api` `sha256:439ed871...`, `web` `sha256:ca431bc3...`) + pinned `nginx` and `postgres` with empty `TRIVY_CACHE_DIR` | Local Docker (`Trivy 0.76.2`) | `PASS` (`exit 0` across all 4 roles) | `pnpm verify:security:containers` |
| Earlier exception expiry dates (`postgres` `2026-12-27`..`2027-01-15`, `nginx` `2027-01-02`) verified untouched | `git diff 428634b..7c436f4` | `PASS` | `scripts/container-scan-exceptions.json` |
