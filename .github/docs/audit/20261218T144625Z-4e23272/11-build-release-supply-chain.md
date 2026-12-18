# 11 — Build, Release, Configuration, and Supply Chain (`P1-06` Finding-Creation Retry Safety)

- **Run ID:** `20261218T144625Z-4e23272`
- **Reviewed baseline:** `4e23272`
- **Scope and limits:** local static, build, license, dependency, secret, and fresh-DB container vulnerability gates. `release.yml` GHCR push and SPDX SBOM provenance run only post-merge.

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| `@sha256:` image pins, 40-char workflow SHAs, `.editorconfig` format (`214` files), ESLint, strict TypeScript, OpenAPI spec/client zero drift, `pnpm build` | Local WSL2 | `PASS` | `pnpm verify:digests`, `pnpm verify:workflows`, `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm openapi:check`, `pnpm build` |
| Gitleaks (`0` leaks), AST SAST (`151` files) + Trivy IaC (`0` HIGH/CRITICAL), `pnpm audit` (`0` unresolved HIGH/CRITICAL), SPDX licenses (`653` entries, `6` reviewed exceptions), `5/5` blocking fixtures | Local WSL2 + Docker | `PASS` | `pnpm verify:security:{secrets,static,deps}`, `pnpm verify:licenses`, `pnpm test:gates:blocking` |
| Fresh `--no-cache-filter runner` builds of `api` (`sha256:ef0f0a71...`, `login.defs`/`passwd` `1:4.17.5-0+deb13u1`, `libc6` `2.41-12+deb13u6`) and `web` (`sha256:2aecdd47...`) plus pinned `postgres:19-bookworm` against fresh Trivy `0.76.2` DB (`2026-12-18`) | Local Docker (`Trivy 0.76.2`) | `PASS` | `api` (`0` findings), `web` (`0` findings), `postgres` (`0` unreviewed findings) |
| Pinned `nginx:1.31-alpine-slim@sha256:c293b28729906d97fa5302fce3bd79bd27a3ea9a5d9604e21c6ff0ebf14549fc` against the same fresh Trivy DB | Local Docker (`Trivy 0.76.2`) | `FAIL` | `6` unreviewed HIGH OS findings across `busybox`, `busybox-binsh`, `ssl_client` `@ 1.37.0-r31` (`CVE-2026-124747`, `CVE-2026-38754`); see `P106-RV-03` |
| Post-merge `release.yml` private GHCR push and SPDX SBOM provenance | GitHub Actions `Release` | `NOT VERIFIED` | Executes on `refs/heads/main` and `refs/tags/v*` after merge |

## Findings

- **`P106-RV-03` (confirmed defect in third-party base image, Medium, `open`, `Pending owner decision`):** With a fresh Trivy vulnerability database (`2026-12-18`), `pnpm verify:security:containers` fails on the unmodified `nginx:1.31-alpine-slim` image (`/scan/nginx.tar (alpine 3.24.4)`) for `busybox`, `busybox-binsh`, and `ssl_client` `@ 1.37.0-r31`:
  1. `CVE-2026-124747` (fixed in Alpine `1.37.0-r35`): BusyBox `wget` FTP resume heap buffer overflow when resume offset exceeds reported file size.
  2. `CVE-2026-38754` (fixed in Alpine `1.37.0-r33`): BusyBox `ash` `ifsbreakup()` heap overflow DoS on crafted shell input.
  Upstream Docker Hub `nginx:1.31-alpine-slim` (`sha256:16e1ee2677b0d3bd86f318c5d92e53e77fd84ee60a51313f712b805367059865`, `1.31.11-alpine-slim`, checked `2026-12-18`) remediates the earlier OpenSSL `3.5.9-r1` advisories (`CVE-2026-107494`, `CVE-2026-124709`) but still ships `busybox@1.37.0-r31`, so an image digest bump alone does not clear `CVE-2026-124747` or `CVE-2026-38754` today. Nginx runs static reverse-proxy config without `wget` FTP or untrusted shell input, and Phase 1 holds synthetic data only. Consequence: CI's required `Container, Nginx & Playwright Smoke` check will fail on `nginx` until either upstream `nginx:1.31-alpine-slim` rebuilds with `busybox >= 1.37.0-r35` or the owner explicitly approves 30-day (`2026-12-18` -> `2027-01-17`) `nginx`-only exceptions in `scripts/container-scan-exceptions.json` and `runbook.md` §4 (precedent: `P105-RV-09` in `20261210T151759Z-92b3746` and PR `#58`). Neither exception nor owner approval is recorded in this commit.
- **Environment artifact, not a defect:** An initial cached-layer local `pnpm verify:security:containers` build flagged `api` for `login.defs`/`passwd` `1:4.17.4-2+deb13u1` (`CVE-2026-150246`) from an older cached Docker `apt-get upgrade` layer; rebuilding with `--no-cache-filter runner` (as CI does on fresh runners) upgraded `login.defs`/`passwd` to `1:4.17.5-0+deb13u1` and passed `api` and `web` with `0` findings.
