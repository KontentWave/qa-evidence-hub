# 11 — Build, Release, Configuration, and Supply Chain (`P1-05` Upload-Recovery Review Hardening)

- **Run ID:** `20261203T195834Z-ae6d020`
- **Reviewed baseline:** `ae6d020deac110fc5ef548bec91eab410a6305ab`

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| `@sha256:` image digests, 40-char workflow action SHAs, locked `pnpm-lock.yaml` (`overrides.cross-spawn: 7.1.0`), `.editorconfig` format, ESLint, strict TS, `651` SPDX licenses, `0` Gitleaks/AST-SAST/Trivy-IaC/`pnpm audit` findings, and `5/5` blocking fixtures | Local WSL2 & Docker | `PASS` | `pnpm verify:digests`, `pnpm verify:workflows`, `pnpm verify:licenses`, `pnpm verify:security:{secrets,static,deps}`, `pnpm test:gates:blocking` |
| Production `runner` images (`api` `sha256:da02000a...` `672.8 MiB`, `web` `sha256:e15aa065...` `263.3 MiB`) carry `0` Trivy findings and pass the 4-image Trivy scan alongside owner-approved 30-day `nginx` (`CVE-2026-140044`, `CVE-2026-107494`, `CVE-2026-124709`) and `postgres` OS package exceptions | Local Docker (`Trivy 0.76.2`) | `PASS` | `pnpm verify:security:containers`, `scripts/container-scan-exceptions.json`, `.github/docs/runbook.md` |
| Trusted-ref `release.yml` private GHCR push & SPDX SBOM retention | GitHub Actions `Release` | `NOT VERIFIED` | Executes only on `refs/heads/main` and `refs/tags/v*` post-merge by `F02` design |

## Findings

None.
