# 01 — Security (`P105-RV-09` Owner-Approved Time-Boxed `postgres` Exceptions)

- **Run ID:** `20261210T151759Z-92b3746`
- **Reviewed baseline:** `92b3746244fbfa6979df5ff2d4c263a4aac8c9cc` (prior PR head `a33223f`)
- **Scope and limits:** static review and local runtime on synthetic data. No first-party application code changed, so authentication, CSRF, session, upload and download controls were not re-reviewed here. The two advisories were not exploited and no exploit was attempted; any statement about reachability below is static reasoning plus read-only inspection of the pinned image (run with `--network none --read-only --cap-drop ALL` and an overridden entrypoint).

## Checks Executed

| Check | Evidence Type | Result | Evidence |
| :---- | :---- | :---- | :---- |
| Owner approval for the exceptions exists and is not inferred: the request left both variants (approve / refuse) in place, so the owner was asked and chose `A` on `2026-12-10` | Session record | `PASS` | Decision recorded in [11-build-release-supply-chain.md](./11-build-release-supply-chain.md); no approval is claimed for anything else |
| Scope of the exceptions is exactly the two approved CVEs, `postgres` only, per package and `installedVersion`, `30`-day window | Static (`git diff`, script) | `PASS` | `13` new entries (`bsdutils`, `libblkid1`, `libfdisk1`, `libmount1`, `libsmartcols1`, `libuuid1`, `mount`, `util-linux`, `util-linux-extra` for `CVE-2026-53613`; `libc-bin`, `libc-l10n`, `libc6`, `locales` for `CVE-2026-136270`); `reviewedAt 2026-12-10`, `expiresOn 2027-01-09`; `0` other exceptions added or extended |
| The fresh scan shows nothing beyond the approved set (no new CVE, other image role or embedded secret), so the owner's stop condition did not trigger | Local Docker (`Trivy 0.76.2`, fresh database) | `PASS` | `postgres` OS report `20` HIGH findings (`7` already excepted + `13` approved); `api`, `web` and `nginx` clean; secrets only the already-excepted snakeoil key |
| `postgres` is not reachable from outside the data network: the service is attached only to `data_net` (`internal: true`) and publishes no port | Static | `PASS` | `compose.yaml` (`postgres` service `networks: [data_net]`, no `ports:`; `networks.data_net.internal: true`) |
| `CVE-2026-53613` precondition (a local user authorized by an `/etc/fstab` `user`/`users` entry): the pinned image's `/etc/fstab` has no non-comment entries | Read-only inspection of the pinned image | `PASS` (precondition absent by default; this is not a fix) | `docker run --rm --network none --read-only --cap-drop ALL --entrypoint sh postgres:19-bookworm@sha256:f8b82644... -c '...'` (`exit 0`) |
| `CVE-2026-136270` precondition (control of a setuid program's environment): the image ships `8` setuid files (`chfn`, `chsh`, `gpasswd`, `mount`, `newgrp`, `passwd`, `su`, `umount`) | Read-only inspection of the pinned image | `NOT VERIFIED` (reachability) | The presence of setuid programs is confirmed; whether an attacker could reach them depends on first obtaining code execution inside the container, which was not assessed dynamically |
| Gitleaks (history and tree) `0` leaks; AST SAST (`135` files) and Trivy IaC clean; `pnpm audit` `0` unresolved HIGH/CRITICAL; SPDX license gate `653` entries; `5/5` negative blocking fixtures | Local WSL2 + Docker | `PASS` | `pnpm verify:security:{secrets,static,deps}`, `pnpm verify:licenses`, `pnpm test:gates:blocking` (`exit 0`) |

## Findings

- **`P105-RV-09` — risk accepted by the owner, time-boxed (primary category: build and supply chain, see [11-build-release-supply-chain.md](./11-build-release-supply-chain.md)):**
  - What is accepted: two local-privilege-escalation advisories in OS packages of an unmodified third-party database image, until `2027-01-09` or until upstream ships the fixed packages, whichever is first. `CVE-2026-53613` needs a local, low-privileged user authorized by an `fstab` `user`/`users` entry (CVSS 3.1 vector `AV:L/AC:H/PR:L/UI:N`, base `7.0` as given by Red Hat in the Trivy data). `CVE-2026-136270` needs control of the environment of a setuid program and the ability to run one (published `2026-12-08`; no CVSS in the scanner data).
  - Why the residual risk is bounded (static): no network exposure beyond `internal: true` `data_net`; synthetic data only in Phase 1; both attacks need prior code execution inside the container; the `/etc/fstab` precondition is absent in the image. What is **not** bounded by file inspection: the setuid binaries exist, so the glibc precondition cannot be excluded; the mitigation is the network boundary and the synthetic-data scope stated by the owner.
  - Not covered: any other advisory, image role, package, version or CVE. A new finding fails the gate by design (verified with in-memory mutations of the fresh reports).
  - Blocks intended use? Not for the synthetic Phase 1 scope. Real client data stays unauthorized until `F03`–`F04` and the §8 verdict; these exceptions must not be carried into a real-data release without a fresh decision (the `30`-day horizon enforces that).
- No new first-party security defect.
