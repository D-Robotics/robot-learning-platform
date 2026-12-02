# Zero-Downtime Rolling Deploy (Primary + Read-Only Standby)

This directory contains the versioned HA templates for `sim2real-web`:

- `00-sim2real-upstream.conf`: Nginx upstream `sim2real_web_app` routing primary
  traffic to `127.0.0.1:18102` and seamlessly failing over to standby
  `127.0.0.1:18112` (`backup`) with `keepalive 64`.
- `sim2real-web-standby.service`: systemd read-only standby slot running the
  candidate/active release from `/opt/sim2real-web/standby-current` with:
  - `RDK_SIM2REAL_STANDBY_MODE=1` and `RDK_SIM2REAL_STORAGE_READ_ONLY=1`
  - `ReadOnlyPaths=/opt/sim2real-web/data` (kernel-enforced read-only mount)
  - No `writer-lease.json` acquisition, no background worker reconciliation, no
    DSH write side effects
  - `/healthz` and `/readyz` explicitly return `"role": "standby"` and
    `"storage": { "readOnly": true, "readable": true, "writable": false }`

## Rolling Switchover Contract (`scripts/deploy-sim2real-production.sh`)

1. Pre-warm `sim2real-web-standby.service` on the new release (`standby-current`)
   and require `GET 127.0.0.1:18112/healthz` + `/readyz` == `200` (`role=standby`)
   **before touching primary `18102`**. Any broken candidate aborts with zero
   disruption to live traffic.
2. Atomically switch `/opt/sim2real-web/current` and restart primary `18102` +
   workers while Nginx routes read/page requests to standby `18112` (0 HTTP 502;
   any write arriving during the ~2s primary restart receives a retryable
   `503 SIM2REAL_STORAGE_READ_ONLY` + `Retry-After: 2`).
3. Verify primary `18102` (`/healthz`, `/readyz`, `/metrics`) and all workers.
   If any probe fails, automatically roll back both `current` and
   `standby-current` to `PREV_RELEASE`.
