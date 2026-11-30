# 11 — Build, Release, Configuration, and Supply Chain (`P1-05`)

- **Run ID:** `20261129T205456Z-ea265e7`
- **Reviewed baseline:** `ea265e7`

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| Exact-pinned dependencies (`sharp@0.35.5`, `busboy@1.6.0`, `@aws-sdk/client-s3@3.1152.0`, `@types/busboy@1.5.4`) pass `pnpm install --frozen-lockfile`, supply-chain age policy, `pnpm audit` (`0` advisories), and SPDX license policy (`651` entries, `0` new exceptions) | Local WSL2 & Docker | `PASS` | `apps/api/package.json`, `pnpm-lock.yaml`, `pnpm verify:security:deps`, `pnpm verify:licenses` |
| All Dockerfile/Compose `@sha256:` pins and 40-char lowercase GitHub Actions SHA pins verified; `ci.yml` keeps `contents: read` and zero `R2_*` secret references | Local runtime | `PASS` | `pnpm verify:digests`, `pnpm verify:workflows` |
| Full 4-image Trivy OCI `vuln,secret` (`library` + `os`) scan clean (`0` findings on `api`, `web`, `nginx`; `postgres` `CVE-2026-85091` `zlib1g 1:1.2.13.dfsg-1` covered by owner-approved 30-day `2026-11-29` -> `2026-12-29` entry `LIM-P105-01`) | Local Docker runtime | `PASS` | `pnpm verify:security:containers`, `scripts/container-scan-exceptions.json` |

## Findings

- `LIM-P105-01` (`explicitly accepted` by `@KontentWave` on `2026-11-29`): 30-day `postgres` `zlib1g` `CVE-2026-85091` exception until upstream Docker Hub `postgres:19-bookworm` rebuilds against `1:1.2.13.dfsg-1+deb12u1`.
