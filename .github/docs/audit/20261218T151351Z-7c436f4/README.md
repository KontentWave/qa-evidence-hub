# Audit Run `20261218T151351Z-7c436f4` — `P1-06` `P106-RV-03` Third-Party `nginx` BusyBox Advisories: Upstream Recheck and Owner-Approved Time-Boxed Container-Scan Exceptions

## 1. Context and Reviewed Baseline

- **Run ID:** `20261218T151351Z-7c436f4`
- **Observation window:** `2026-12-18T15:07Z` – `2026-12-18T15:14Z` (`2026-12-18T16:07+01:00` – `2026-12-18T16:14+01:00` local CET); exact-commit CI on the final PR head is observed on PR [#59](https://github.com/KontentWave/qa-evidence-hub/pull/59) afterward.
- **Scope:** closes open finding `P106-RV-03` from [20261218T144625Z-4e23272](../20261218T144625Z-4e23272/README.md) (preserved untouched). All code, database, BDD, Playwright, and unit/coverage evidence from `4e23272` is reused unchanged; zero application code, schema, Dockerfile, Compose, workflow, or test files changed.
- **Starting state:** PR `#59` head `428634b35372dcddf92038c3b7d60168b5a3584e` (`428634b`) atop `origin/main` `f007dec`. Exact-commit CI run [50320848441](https://github.com/KontentWave/qa-evidence-hub/actions/runs/50320848441) passed `Quality, Types, OpenAPI & Coverage`, `PostgreSQL Integration & Foundation BDD`, and `Secrets, Static, Dependency, License & Blocking Fixtures`, and passed `f01-containers` + `6/6` Nginx Playwright specs inside `F01 Containers, Nginx & Playwright Smoke` before failing solely on `pnpm verify:security:containers` (`6` findings on `nginx`: `CVE-2026-124747` and `CVE-2026-38754` across `busybox`, `busybox-binsh`, `ssl_client` `@ 1.37.0-r31`).
- **Tested change baseline:** `7c436f44d04fdf050385552edaf4bf944265a03f` (`7c436f4`, `chore(p1-06): record owner-approved 30-day nginx container-scan exceptions`), verified on a clean working tree.
- **Image identities (fresh `--no-cache-filter runner` local verification build):**
  - `api`: `sha256:439ed871f80f27bbd51fbb468c4bf6f5fe41da291744605841ef24083930b4aa`
  - `web`: `sha256:ca431bc3cc8cb856d5e0eaf8fc95042de8b4eff750d462f513b58902d3f1ff88`
  - Pinned third-party images (unchanged): `nginx:1.31-alpine-slim@sha256:c293b28729906d97fa5302fce3bd79bd27a3ea9a5d9604e21c6ff0ebf14549fc`, `postgres:19-bookworm@sha256:f8b826440669ad283328d2ac8326682539eddd91867904ad5abf4ec19269d241`.

## 2. Changed Repository Paths

- **Policy & runbook (`7c436f4`, `2` files `+44/-4`):** `scripts/container-scan-exceptions.json` (`+39`, `3` new `nginx` entries), `.github/docs/runbook.md` (`+5/-4`, §4 `nginx` item `3` and expiry note).
- **Documentation (post-`7c436f4`):** this run directory, `.github/docs/audit/README.md`, `.github/docs/project_sheet.md`, `.github/docs/CHANGELOG.md` (`0.6.1`).

## 3. Finding Reconciled and Verified

- **`P106-RV-03` — third-party `nginx:1.31-alpine-slim` BusyBox advisories (`accepted`, time-boxed `2026-12-18` -> `2027-01-17`, Medium; advisories remain in the image pending upstream Alpine rebuild):**
  - Upstream check (`2026-12-18`): `nginx:1.31-alpine-slim` and `nginx:alpine-slim` both resolve to `sha256:16e1ee2677b0d3bd86f318c5d92e53e77fd84ee60a51313f712b805367059865` (`2026-12-09` `1.31.11-alpine-slim` build), which still ships `busybox@1.37.0-r31` (`CVE-2026-124747` fixed in `1.37.0-r35`; `CVE-2026-38754` fixed in `1.37.0-r33`); `nginx:1.32-alpine-slim` does not exist.
  - Owner disposition: `@KontentWave` explicitly directed fixing job `155223013684` on `2026-12-18`. Added three `nginx`-only, target/package/version/CVE-pinned 30-day (`2026-12-18` -> `2027-01-17`) entries in `scripts/container-scan-exceptions.json` and `runbook.md` §4 without extending any earlier `postgres` (`2026-12-27`–`2026-12-29`, `2027-01-09`, `2027-01-15`) or `nginx` (`2027-01-02`) expiry.

## 4. Category Reports

- [01-security.md](./01-security.md) · [11-build-release-supply-chain.md](./11-build-release-supply-chain.md)
- Areas `02`–`10` and `12`: unchanged from [20261218T144625Z-4e23272](../20261218T144625Z-4e23272/README.md) (`VG-P106-01` and `P106-RV-02` remain open/pending owner).

## 5. Sanitized Validation Ledger (`7c436f4`, local WSL2, `2026-12-18`)

| Command | Exit | Result |
| :---- | :---- | :---- |
| `node --test scripts/container-scan-exceptions.test.mjs scripts/security-gates-blocking.test.mjs` | `0` | `PASS` (`6/6`) |
| `TRIVY_CACHE_DIR=<fresh> PREBUILT_API_IMAGE=... PREBUILT_WEB_IMAGE=... pnpm verify:security:containers` | `0` | `PASS` (`api`, `web`, `nginx`, `postgres` clean) |
| `pnpm format:check && pnpm verify:security:secrets` | `0` | `PASS` (`214` files, `0` leaks) |

## 6. Status Separation

- **Implementation & local verification:** `PASS` across all gates (`4e23272` + `7c436f4`).
- **Exact-commit CI:** observed on PR `#59` after push.
- **Owner acceptance:** `Pending owner sign-off` (`P1-05` and `P1-06`).
- **Production / real-data readiness:** `NOT READY` (`INSUFFICIENT EVIDENCE` until `F03`–`F04` and §8 Audit verdict).
