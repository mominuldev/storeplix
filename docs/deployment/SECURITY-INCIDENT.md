# Security incident playbook

**Status: skeleton by ARCH with the Phase 9d contract (PHASE-9D-CONTRACT, ADR 0034); commands, evidence, rotation and
§8–§9 completed by INFRA in 9d-A (2026-12-04). QA dry-runs it in the 9d-A gate.** Hosts and paths follow DEPLOY.md
(`/opt/storeplix`, `compose.prod.yml`, app-1 / app-2, the bastion); "console" = `docker compose -f compose.prod.yml exec
scheduler php artisan …` on **app-1** (admin DB role, RUNBOOK §2.4).

Use this together with [INCIDENT-RESPONSE.md](INCIDENT-RESPONSE.md) (severities, roles, timeline in super admin). This
file adds what is different when the cause is an attacker, a leak or a broken control. Open the incident in super admin
first; mark it **security** in the title (`[SEC]`) and keep exploit detail out of the incident text (it is visible to
every staff role) — detail goes in the private incident document named in the incident.

## 1. When this playbook applies

| Trigger | Default severity |
|---|---|
| Data from one tenant seen by another tenant or a shopper (any amount) | **sev1** |
| Leaked secret: `APP_KEY`, DB role passwords, `INTEGRATION_CREDENTIALS_KEY`, `STOREFRONT_API_KEY`, `REVALIDATE_SECRET`, payment/courier/SMS/Cloudflare keys, backup passphrase, `GITHUB_AUDIT_TOKEN` | sev1 (production) / sev2 (staging) |
| `audit_chain_broken` alert (Security page / audit log banner "Chain broken") | **sev1** |
| Suspected account takeover of a platform staff account | sev1 |
| Pentest or researcher report of a Critical finding (P9D-13) | sev1 until mitigated |
| Malicious merchant content executing script (CSP `investigate` group on `script-src` in enforce mode) | sev2, sev1 if confirmed |
| Critical dependency advisory with a public exploit in a production package | sev2 |
| Merchant account takeover (one tenant) | sev2 |

## 2. First 30 minutes
1. **Contain before you investigate.** Pick the smallest action that stops the harm:
   - leaked secret → rotate it (§4) — rotation beats analysis;
   - compromised staff account → from the console on app-1:
     `php artisan platform:revoke {email} --reason="[SEC] INC-<n> suspected takeover" --force` (disables the staff
     member, ends their admin sessions and any impersonation at its next request; RUNBOOK §11.4), then
     `php artisan platform:reset-2fa {email} --reason="[SEC] INC-<n>" --force` so a stolen authenticator is useless
     when access is restored. A second super admin can do the same from **Team → Disable**. Then filter `/audit-log`
     by that actor for the last 30 days;
   - compromised merchant account (one tenant) → super admin → the merchant → **Suspend** with reason "security"
     (RUNBOOK §11.5) until the owner has reset the password; their Sanctum tokens expire within 7 days anyway;
   - cross-tenant exposure through one endpoint → disable the route by feature flag or deploy the revert (ROLLBACK.md);
   - malicious store content → suspend the store (super admin, reason "security") — never edit merchant data in place.
2. **Preserve evidence.** Do not restart or wipe hosts first. Snapshot: Loki query links for the window, Sentry issue
   links, `audit_logs` rows (export CSV from the audit log with filters; super admin), the latest verification
   (`VER-n`), Postgres logs, nginx access logs.
   - **Where logs live:** every container logs to stdout (nginx `access.log`/`error.log` are the image's stdout/stderr
     links). Alloy ships them to Loki (`{service="nginx"}`, raw text with `rid=`), **retained 14 days** (P9A-14); the
     Docker json-file logs on each VM rotate on their own and are not an archive. Sentry keeps events 30 days.
   - **Copy them now** (each VM, for the incident window; files go to the private incident store, never into the
     incident text, a ticket or the repo — they hold client IPs and user agents):
     ```bash
     cd /opt/storeplix && umask 077 && mkdir -p /var/tmp/inc-<n>
     for s in nginx api storefront scheduler; do
       docker compose -f compose.prod.yml logs --no-color --timestamps --since <start, RFC3339> --until <end> "$s" \
         > "/var/tmp/inc-<n>/$(hostname -s)-$s.log"
     done
     sha256sum /var/tmp/inc-<n>/* > /var/tmp/inc-<n>/SHA256SUMS     # record the sums in the incident timeline
     ```
     For a window older than the local logs, export from Grafana → Explore (Loki) → the query → *Download logs*.
   - Postgres: the server log of the DB VM for the window (same handling); `pg_stat_activity` snapshot if the incident
     is live. Keep copies at least until the review (§7) is closed.
3. **Second person** confirms each destructive step (as in INCIDENT-RESPONSE §2).
4. Record times in the incident timeline (detection, containment, rotation done).

## 3. Broken audit chain (`audit_chain_broken`)
1. Read the verification (`VER-n`) on the audit log page: chain, sequence, reason, stored vs recomputed hash.
2. Do **not** run another full verification or the sealer by hand until the evidence is copied; stop the scheduler's
   `audit:seal` only if the platform lead agrees (`AUDIT_CHAIN_ENABLED=false`, logged at boot).
3. Compare with the anchors outside the database (Loki `audit.chain_anchor` lines; `platform/audit-anchors/{date}.json`
   object versions in the private bucket). An anchor mismatch means history was rewritten → treat as breach (§5).
4. Restore the affected rows' original values from a PITR copy taken before the break time (BACKUP-RESTORE.md, scratch
   restore only; never restore production for this) to establish what changed.
5. Root-cause: who could write `audit_logs` (owner role only after 9d); check `pg_stat_activity` history, migrations run,
   and owner-role logins.

## 4. Secret rotation
All production secrets live in the secret manager (RUNBOOK §4.1) and reach containers through the environment of
`compose.prod.yml`; "rolling restart" = DEPLOY §5 order (app-1 out of the LB, `up -d --no-deps` web + workers, back in,
then app-2; scheduler on app-1 only). Generate values with `openssl rand -hex 32` (tokens) or
`php -r "echo 'base64:'.base64_encode(random_bytes(32)), PHP_EOL;"` (keys) on the bastion; never paste a value into a
command line, ticket, chat or log. After each rotation: record it in the incident timeline (name only, never the value).

| Secret | Rotate (no-downtime path) | What breaks meanwhile | Verify |
|---|---|---|---|
| `APP_KEY` | new key → `APP_PREVIOUS_KEYS=<old>` + `APP_KEY=<new>` on every process, rolling restart; drop `APP_PREVIOUS_KEYS` after 26 h (longest signed URL) | Signed payment-return URLs / downloads issued before the switch stay valid only while the old key is in `APP_PREVIOUS_KEYS`; on a **leak** drop the old key at once and accept that in-flight payment returns fall back to "check status" (payments are verified server-side anyway, rule 8) and sessions end | sign-in works; `php artisan about` shows no key error |
| DB role passwords (`storeplix_app`, `storeplix_admin`, `storeplix_owner`) | per role: `ALTER ROLE storeplix_app PASSWORD '<new>'` as the DB superuser from `psql` reading the value from a file (`\getenv`), update the secret manager + env, rolling restart of the processes using that role (RUNBOOK §2.4) | existing connections keep working; a process restarted with the old value fails its readiness check — restart in the order: DB first, then processes | `/api/v1/health/ready` → ready on both VMs; `pg_stat_activity` shows no logins by the old sessions after restart |
| `INTEGRATION_CREDENTIALS_KEY` | RUNBOOK §4.2 (`*_PREVIOUS_KEYS`, then `php artisan integrations:rotate-key --dry-run`, then without `--dry-run`) | nothing if the order is kept | the command reports nothing left on old keys |
| `STOREFRONT_API_KEY` + `REVALIDATE_SECRET` | single-valued: set the new values on API **and** storefront in one change, restart API web first then the storefront | for the seconds between the two restarts storefront calls get 401 (pages 503) and revalidation fails (stale ≤ cache TTL); do it in a quiet window unless leaked | a live store renders; `curl -fsS https://<store>/api/health` |
| `DOMAINS_ASK_KEY` | new value on API and the TLS edge (Caddy `ask` URL) together | new on-demand certificates refused in between; existing ones unaffected | RUNBOOK §9.4 check |
| Payment / courier / SMS / mail / Cloudflare platform keys | **provider console first** (issue new, keep old active if the provider allows), then env + rolling restart, then revoke the old key in the console | if the provider revokes at once: payments/couriers/SMS fail until the restart; queued jobs retry | one sandbox/live smoke per provider (RUNBOOK §4.3, §9, §10) |
| Merchant gateway/courier credentials (one tenant) | merchant re-enters them in the dashboard after rotating at the provider; the old ciphertext is overwritten | that store's payments/couriers until re-entered | Integration health for the store |
| `METRICS_TOKEN` | RUNBOOK §13.5 | scrapes 401 for < 2 min | Prometheus target UP |
| `BACKUP_REPORT_TOKEN` / backup repository keys / cipher passphrase | BACKUP-RESTORE §10 (the passphrase cannot be changed for existing backups: new repository + escrow, Q413) | reports spool until both sides match | next `backups` report 201 |
| `GITHUB_AUDIT_TOKEN` | GitHub → Settings → Developer settings → fine-grained token: **regenerate** (repository = this repo only, permission `Actions: read` only, expiry ≤ 90 days), update env on web + scheduler, restart scheduler; revoke the old token | the hourly pull fails until restarted (Security page shows the audit as stale after 36 h) | `php artisan security:pull-dependency-audit` on app-1 succeeds |
| Sentry DSNs | server DSN (`SENTRY_LARAVEL_DSN`, storefront `SENTRY_DSN`) are secrets: new key in the Sentry project, env, restart, disable the old key. Browser DSNs are public by design | none | an event arrives |
| Grafana / Alertmanager SMTP credentials | RUNBOOK §13 (env, recreate the container) | alert mail between the change and the recreate | `amtool` test alert |
| Staff / merchant passwords | the person resets; for staff also `platform:reset-2fa` (§2) | — | — |

**A secret found in git** (CI `secrets-scan`, the full-history scan, or a report): it is compromised from the moment it
was pushed. Rotate it first (table above), confirm the old value no longer works, then decide with the PO whether to
rewrite history (disruptive, and does not un-leak forks/clones/caches). Never paste the value into the issue or PR; refer
to it by file, commit and rule id. If it was a DEV-ONLY default (SECURITY §4), make sure it is not used anywhere outside
local, and add only that exact value to `.gitleaks.toml` with a comment.

## 5. Data exposure and notification
- Establish scope: which tenants, which data classes (customer names/phones/addresses, orders, staff emails), time window.
- Platform lead + PO decide merchant notification; wording reviewed by both; merchants notify their own customers where
  the law requires it. `TODO(ARCH/PO)`: Bangladesh legal requirements and timelines (record in OPEN-QUESTIONS when known).
- Never send customer data in notification emails.

## 6. Vulnerability reports (pentest, researchers)
- Import into `security_findings` (`php artisan security:findings-import`), set owner and due date from the SLA
  (PHASE-9D P9D-14), work it on the Security page drawer. Critical: mitigate within 24 h even if the fix takes longer.
- Researcher reports: acknowledge within 2 working days; no bounty programme yet (Q448).

## 7. After the incident
Review within 5 working days (INCIDENT-RESPONSE §review): timeline, root cause, what detected it, what would have
detected it sooner; add a test or CI check for the cause; update SECURITY.md (threat row / control) and this playbook.

## 8. Security CI and scheduled audit failures (P9D-8, P9D-9)
| Signal | What to do |
|---|---|
| CI `deps-audit` red on a PR | The job summary lists blocking advisories (ecosystem, package, installed, fixed-in). Upgrade (prefer the Dependabot PR — security updates are exempt from the 14-day age rule). If no fix exists or it is unreachable: add an exception to `.github/security/audit-exceptions.yml` (advisory id, package, reason ≥ 20 chars, owner, `expires_on` ≤ 30 days), get it reviewed, and log it in the Change log below. An expired exception fails CI on purpose: re-assess, never just extend |
| Issue "Security audit failing on main" (label `security`, from `security-scheduled.yml`) | Same as above for `main`; a Critical in a production package with a public exploit is a **sev2** incident (§1). Close the issue when the next scheduled run passes |
| CI `secrets-scan` red | Treat the finding as a leaked secret (§4, last paragraph), even if the PR is not merged — the commit is on GitHub. If it is a false positive, allowlist the exact value or path in `.gitleaks.toml` (never a whole rule) with a comment |
| CI `image-scan` red | A fixable High/Critical in `storeplix-api` or `storeplix-postgres-backup`: bump the base image digest (Dependabot `docker`) or the package; rebuild. Not fixable yet → it does not fail (`--ignore-unfixed`); watch the scheduled run |
| CI `security-headers` / `csp-spa` red | A header or CSP regression: fix the code (inline script, eval, a new origin) or, for a new legitimate origin, the env-driven allowlist (`SPA_*_ORIGINS`, `STOREFRONT_MEDIA_ORIGINS`) — never `unsafe-inline`/`unsafe-eval` in `script-src` |
| Security page: dependency audit stale (> 36 h) | Check the last `security-scheduled` run on GitHub (failed to produce the artifact?) and `GITHUB_AUDIT_TOKEN` (expired?) — §4 |

## 9. CSP rollout and emergencies (P9D-4)
- Modes per surface: `CSP_MODE_STOREFRONT`, `CSP_MODE_MERCHANT`, `CSP_MODE_ADMIN` = `off | report-only | enforce`, set
  in the **one** env file of the environment that API, storefront and the SPA nginx read (the API only reports them;
  Security page "CSP mode"). Change = edit the env file, restart storefront (`up -d --no-deps storefront`, both VMs) and
  the SPA nginx; API web too so the reported mode matches. Log every change in the Change log.
- What each storefront mode sends (both headers in report-only): DEPLOY.md §9 "Storefront".
- Storefront to `enforce`: only after 14 days on staging/production with no unexplained `investigate` group on the
  Security page CSP table (P9D-4); PO switch.
- A legitimate feature broken by an enforced policy in production: set that surface to `report-only` (not `off`) as the
  mitigation, open a sev3 incident, fix the code or the origin list, then back to `enforce`. `off` only if report-only
  itself causes harm (it does not block anything).
- A CSP `investigate` group on `script-src` in `enforce` mode on the storefront = possible injected script: §1 (sev2),
  suspend the store if the content is malicious (§2).
- HSTS (`HSTS_ENABLED`): once a browser saw it, it cannot be taken back for the max-age (1 year platform hosts, 90 days
  custom domains). Never enable it on a host that might need plain HTTP; never add `preload` without the PO (Q434).

## Change log
Record here every security-relevant production configuration change made outside a PR, e.g. switching
`CSP_MODE_STOREFRONT` to `enforce` (P9D-4), HSTS preload (Q434), adding a dependency-audit exception.

| Date | Change | Who | Approved by |
|---|---|---|---|
