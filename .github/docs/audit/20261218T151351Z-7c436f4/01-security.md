# 01 — Security (`P1-06` `P106-RV-03` Nginx BusyBox Exceptions)

- **Run ID:** `20261218T151351Z-7c436f4`
- **Reviewed baseline:** `7c436f4`

## Assessment

- **`CVE-2026-124747` (BusyBox `wget` FTP resume heap overflow, fixed in Alpine `1.37.0-r35`):** Triggered only when BusyBox `wget` resumes an FTP download (`-c`) against a malicious FTP server reporting a file size smaller than the local resume offset. Our `nginx` container runs static reverse-proxy configuration (`infra/nginx/default.conf`) and an HTTP healthcheck (`wget -q -O /dev/null http://127.0.0.1:80/api/v1/health` without `-c` or `ftp://`).
- **`CVE-2026-38754` (BusyBox `ash` `ifsbreakup()` heap overflow DoS, fixed in Alpine `1.37.0-r33`):** Requires crafted shell input evaluated by `ash`. No request header, URL, or user input is ever passed to a shell inside `nginx`.
- **Bounding:** Exceptions match only `imageRole: "nginx"`, `target: "/scan/nginx.tar (alpine 3.24.4)"`, `pkgName` in `{"busybox", "busybox-binsh", "ssl_client"}`, `installedVersion: "1.37.0-r31"`, and `vulnerabilityIds: ["CVE-2026-124747", "CVE-2026-38754"]`, expiring `2027-01-17` (30 days; bounded earlier by `2026-12-27` `postgres` and `2027-01-02` `nginx` expiries). Phase 1 runs on synthetic data only with no live VPS deployment.
