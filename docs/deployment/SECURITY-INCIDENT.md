# Security incident playbook

**Status: skeleton by ARCH with the Phase 9d contract (PHASE-9D-CONTRACT, ADR 0034); commands, evidence, rotation and
§8–§9 completed by INFRA in 9d-A (2026-12-04); audit chain (§3, §3a), findings import (§6) and the dependency-audit token
(§10) completed by INFRA in 9d-B (2026-12-05). QA dry-runs it in each part's gate.** The super-admin Security page's
"Read the security runbook" action links here. Hosts and paths follow DEPLOY.md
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

## 3. Audit chain broken (`audit_chain_broken`)
**What it means.** `audit_logs` is append-only and hash-chained (PHASE-9D P9D-15 – P9D-20): one chain per tenant plus a
`platform` chain; every sealed row stores `row_hash = sha256(canonical_v1(row, prev_hash))`; a daily **anchor** (sha256
over all chain heads) is written to the database, to Loki (`audit.chain_anchor`) and to the private bucket
(`platform/audit-anchors/{date}.json`). The alert (**sev1**, component `postgres`; in-app evaluator + Prometheus
`StoreplixAuditChainBroken`) fires when the **newest finished verification failed**. Break reasons:
`hash_mismatch` (a sealed row's columns changed), `prev_mismatch` / `seq_gap` (a row deleted, inserted or reordered),
`head_mismatch`, `checkpoint_mismatch`, `anchor_mismatch` (the chain was recomputed — history rewritten),
`version_unknown`. A verification that **errored** (`error`, e.g. `timed_out`) is not a break: it does not fire this alert
(re-run it, §3 step 4).

Since 9d the guard trigger rejects every DELETE and every UPDATE of a sealed row for **every** login role, and
`storeplix_admin` has no UPDATE/DELETE/TRUNCATE on `audit_logs` (S399). A real break therefore needs the schema owner
(`storeplix_owner`), the DB superuser, or direct access to the data files / a restore — all of which are **sev1 access
questions in themselves**.

**Never "repair" the chain.** No re-sealing, no `UPDATE audit_logs`, no `ALTER TABLE … DISABLE TRIGGER`, no deleting the
verification, no restoring production from a backup to make the alert go away, no `AUDIT_CHAIN_ENABLED=false` to hide
it. The broken state is the evidence; the fix is finding out who changed what and closing that access. The chain keeps
working after a break (new rows keep sealing on top of the stored head), and the break stays visible on the audit log.

### First 15 minutes
1. **Open the incident** `[SEC] audit chain broken` (sev1), incident commander + a second person (INCIDENT-RESPONSE §2).
   Page the platform lead. Keep chain keys, hashes and row contents **out of the incident text** — they go in the private
   incident document.
2. **Read the verification**: super admin → Audit log → banner "Chain broken" → *Show entry*, or the verification
   `VER-n` (scope, finished at, `breaks[]`: chain key, seq, row id, action, created_at, **stored vs recomputed hash**,
   reason). Copy that into the private incident document.
3. **Freeze the evidence before anything else runs** (DB VM, as the DB superuser — the admin role cannot read the guard
   or disable anything, which is the point). Write to the private incident directory (`umask 077`, §2):
   ```bash
   cd /opt/storeplix && umask 077 && mkdir -p /var/tmp/inc-<n>
   P='docker compose -f compose.prod.yml exec -T postgres psql -U postgres -d storeplix -AtX -v ON_ERROR_STOP=1'
   # every sealed row of the affected chain around the break (replace the chain key and seq window; never paste them into chat)
   $P -c "\copy (select * from audit_logs where chain_key = '<chain_key>' and chain_seq between <seq-50> and <seq+50> order by chain_seq) to stdout csv header" > /var/tmp/inc-<n>/rows.csv
   $P -c "\copy (select * from audit_chain_heads) to stdout csv header"         > /var/tmp/inc-<n>/heads.csv
   $P -c "\copy (select * from audit_chain_checkpoints where chain_key = '<chain_key>') to stdout csv header" > /var/tmp/inc-<n>/checkpoints.csv
   $P -c "\copy (select * from audit_chain_anchors order by anchor_date) to stdout csv header" > /var/tmp/inc-<n>/anchors.csv
   $P -c "\copy (select * from audit_chain_verifications order by number desc limit 20) to stdout csv header" > /var/tmp/inc-<n>/verifications.csv
   # the guard is still in place on the parent and every partition (tgenabled O = enabled; D = someone disabled it)
   $P -c "select c.relname, t.tgname, t.tgenabled from pg_trigger t join pg_class c on c.oid = t.tgrelid where t.tgfoid = 'public.audit_logs_guard'::regproc order by 1" > /var/tmp/inc-<n>/guard.txt
   $P -c "select now(), pid, usename, application_name, client_addr, backend_start, state, left(query, 200) from pg_stat_activity" > /var/tmp/inc-<n>/activity.txt
   sha256sum /var/tmp/inc-<n>/* > /var/tmp/inc-<n>/SHA256SUMS     # record the sums in the incident timeline
   ```
   Then the logs of §2 step 2 (nginx, api, scheduler, and the **Postgres server log** of the DB VM) for the window from
   the last passed verification to now. If the database is managed, use the provider's console for the log export.
4. **Confirm the scope with a full verification** (reads only; it never changes an audit row). From the console on app-1:
   ```bash
   docker compose -f compose.prod.yml exec scheduler php artisan audit:verify-chain --scope=full
   # one tenant only:            … audit:verify-chain --scope=full --tenant=<tenant ULID>
   ```
   It is single-flight: if one is already queued or running (e.g. the nightly one, or a staff click on **Verify chain**),
   it refuses — wait for that one (audit log banner shows progress "n of N"). A full run starts at seq 1 of every chain
   and checks every checkpoint and anchor, so it shows whether more than one chain or day is affected. Record the new
   `VER-n` in the timeline.
5. **Sealing**: leave `audit:seal` running unless the platform lead decides otherwise — it only fills chain columns of
   **unsealed** rows and never touches the broken ones. Stopping it (`AUDIT_CHAIN_ENABLED=false` in the env file,
   restart scheduler; logged at boot) leaves new rows unchained and fires `audit_seal_stale` after 15 min; note the
   decision and time in the timeline, and turn it back on as soon as the evidence is copied.

### Compare the anchors (was history rewritten?)
The daily anchor exists in three places that an attacker would all have to change. For the anchor date(s) at or after
the break (`anchor_date` is the UTC day `audit:anchor` ran, 00:15 UTC):
1. **Database**: `anchors.csv` from step 3 (`anchor_date`, `heads_count`, `anchor_hash`, `object_path`).
2. **Loki** (14-day retention, P9A-14): Grafana → Explore → Loki:
   `{service="scheduler"} |= "audit.chain_anchor" | json` — one line per day with the anchor date, heads count and
   anchor hash. Older than 14 days: only the copies saved in earlier incidents or reviews.
3. **Bucket**: the private disk object `platform/audit-anchors/<date>.json` **and its earlier versions** (the bucket
   is versioned, DEPLOY.md §10). List versions with the provider's console or CLI (e.g. `aws s3api list-object-versions
   --bucket <private bucket> --prefix platform/audit-anchors/<date>.json`); download every version into the incident
   directory and add them to `SHA256SUMS`. More than one version of a past day's object = someone rewrote it.

Reading: all three agree and the verification reports `anchor_mismatch` → the **database** chain was recomputed after
the anchor (history rewritten in the DB). DB anchor row differs from Loki and the bucket → the anchor table itself was
changed. Only `hash_mismatch` on single rows with matching anchors → those rows' columns were edited after sealing. Any
of these → treat as a breach: §5 (scope), §2 containment (rotate `storeplix_owner` and the DB superuser password, §4;
review who holds them).

### Find out what changed (never in production)
Restore a **scratch** copy to a point before the break time (BACKUP-RESTORE.md PITR to a lab/scratch host, never over
production) and diff the affected rows against `rows.csv`. The stored hash in the break record belongs to the original
row: recompute canonical v1 over the scratch row to prove which values were the originals.

### Root cause and close
- Who could write `audit_logs`: only the schema owner and the superuser after 9d. Check owner-role logins
  (Postgres log `connection authorized: user=storeplix_owner`), migrations run in the window (`migrations` table, deploy
  log), `pg_stat_activity` history in the Postgres log, bastion SSH logs, and `guard.txt` (a disabled trigger is itself
  the finding).
- Closing: the incident is resolved by the platform lead after root cause and containment; the broken verification stays
  in the history (it is evidence). The next scheduled verification starts from the last passed checkpoint and will keep
  reporting the same break in a full run — that is expected and documented in the incident review (§7).

### Escalation
sev1 from the start: platform lead immediately, PO within 1 hour. Confirmed rewrite or unknown writer → breach handling
(§5) and rotation of every database credential (§4). No one closes the incident or edits audit data on their own.

## 3a. Audit sealing stale (`audit_seal_stale`)
**What it means.** `audit:seal` (every minute, `onOneServer`, scheduler on app-1) chains new rows asynchronously
(P9D-16). The alert (**sev2**, component `scheduler`; Prometheus `StoreplixAuditSealStale`, gauge
`storeplix_audit_oldest_unsealed_seconds > 900`) fires when the oldest **unsealed** row is older than 15 minutes.
Nothing is lost — rows are still inserted — but unsealed rows are not tamper-evident until sealed.

### First 15 minutes
1. Is the scheduler alive? `scheduler_heartbeat` firing too → fix that first (ALERTS.md `scheduler_heartbeat`).
   `docker compose -f compose.prod.yml ps scheduler` on app-1 (exactly one in the fleet).
2. Is sealing switched off? `docker compose -f compose.prod.yml exec scheduler php artisan about | grep -i audit` and the
   boot log line for `AUDIT_CHAIN_ENABLED=false`. If someone left it off after an incident and the platform lead agrees,
   set it back to `true` in the env file and restart the scheduler.
3. Run the sealer once by hand and read its output (rows sealed, or the error):
   ```bash
   docker compose -f compose.prod.yml exec scheduler php artisan audit:seal
   docker compose -f compose.prod.yml exec scheduler php artisan schedule:list | grep -E 'audit:(seal|anchor|verify-chain)'
   ```
   Loki: `{service="scheduler"} |= "audit"` for errors. Typical causes: the database is read-only or failing over
   (READ-REPLICA.md), the `onOneServer` lock in Redis is stuck after a crash (it expires on its own), a lock wait on the
   chain head (`pg_stat_activity` with `wait_event_type = 'Lock'`), or a huge backlog after an outage (the sealer works
   through it at ≤ 5,000 rows per call; the gauge falls steadily — just watch).
4. **Never** seal by hand with SQL, never call `audit_logs_seal()` from `psql` with a large limit during business hours,
   and never mark rows as sealed — the function is the only writer of chain columns.

### Escalation
Not sealing again within 1 hour, or `audit:seal` fails with a database error (SQLSTATE `SP902` from the guard means
something tried to change a sealed row → treat as §3) → platform lead.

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
- Researcher reports: acknowledge within 2 working days; no bounty programme yet (Q448). Critical (P9D-13 override):
  mitigate within 24 h even if the fix takes longer, and open a sev1 incident (§1).
- Process, SLA and go-live gate: `docs/security/PENTEST-FINDINGS.md`. Titles, descriptions and exploit detail never go
  into git, a ticket or the incident text (P9D-12).

### Importing findings (`security:findings-import`, P9D-25)
Findings are **imported, then only updated** from the Security page drawer; the web can't create or delete them.
1. **Get the annex**: the vendor's JSON annex (shape in PENTEST-SCOPE "report format": `ref`, `title`, `area`,
   `severity`, `cvss`, `found_at`, `report_ref`, `description`). It contains exploit detail: keep it in the private
   document store, never in the repo, a chat or an email thread. Self-check findings (QA's ZAP baseline) use the same shape.
2. **Copy it to app-1** into the scheduler container's private storage with `umask 077`, e.g.
   `scp annex.json app-1:/var/tmp/` then
   `docker compose -f compose.prod.yml cp /var/tmp/annex.json scheduler:/var/www/html/storage/app/private/pentest-import.json`.
3. **Import** (console on app-1; idempotent by `ref`, a re-import never overwrites what a person changed):
   ```bash
   docker compose -f compose.prod.yml exec scheduler php artisan security:findings-import storage/app/private/pentest-import.json --pentest=2027-1
   # QA's pre-pentest self-check:  … --pentest=self-check
   ```
   It prints counts (imported / unchanged / rejected with the reason per `ref`), never the finding text. Due dates come
   from the SLA by severity (Critical 3 days, High 7, Medium 30, Low 90).
4. **Remove the file** from the container and the host (`docker compose -f compose.prod.yml exec scheduler rm
   storage/app/private/pentest-import.json`; `shred -u /var/tmp/annex.json`).
5. **Triage on the Security page** (`manage_incidents`): owner, status `fixing`, note ≥ 10 characters on every save;
   `fixed` only with a passed retest (date + who); `accepted_risk` only by a super admin, with reason and expiry ≤ 90
   days. Every save writes `security_finding_events` and an `audit_logs` row (`security_finding.updated`).
6. After the retest, fill in the per-pentest **counts** row in `docs/security/PENTEST-FINDINGS.md` §5 (counts only).

## 7. After the incident
Review within 5 working days (INCIDENT-RESPONSE §review): timeline, root cause, what detected it, what would have
detected it sooner; add a test or CI check for the cause; update SECURITY.md (threat row / control) and this playbook.

## 8. Security CI and scheduled audit failures (P9D-8, P9D-9)
| Signal | What to do |
|---|---|
| CI `deps-audit` red on a PR | The job summary lists blocking advisories (ecosystem, package, installed, fixed-in). Upgrade (prefer the Dependabot PR — security updates are exempt from the 14-day age rule). If no fix exists or it is unreachable: add an exception to `.github/security/audit-exceptions.yml` (advisory id, package, reason ≥ 20 chars, owner, `expires_on` ≤ 30 days), get it reviewed, and log it in the Change log below. An expired exception fails CI on purpose: re-assess, never just extend |
| Issue "Security audit failing on main" (label `security`, from `security-scheduled.yml`) | Same as above for `main`; a Critical in a production package with a public exploit is a **sev2** incident (§1). Close the issue when the next scheduled run passes |
| CI `secrets-scan` red | Treat the finding as a leaked secret (§4, last paragraph), even if the PR is not merged — the commit is on GitHub. If it is a false positive, allowlist the exact value or path in `.gitleaks.toml` (never a whole rule) with a comment |
| CI `image-scan` red | A fixable High/Critical in `storeplix-api` or `storeplix-postgres-backup`: bump the base image digest (Dependabot `docker`) or the package; rebuild. Not fixable yet → it does not fail (`--ignore-unfixed`); watch the scheduled run. In `security-scheduled.yml` a failing image scan opens/updates the `security` issue but does **not** fail the run (so the dependency-audit pull keeps working, §10) |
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

## 10. Dependency audit pull: token setup (P9D-24, S406)
The Security page's dependency audit comes from the daily `security-scheduled.yml` workflow on `main`. Its `audit` job
uploads **`dependency-audit.json`** as the artifact named **`dependency-audit`** (retention 14 days). The API's
`security:pull-dependency-audit` (hourly, scheduler, `onOneServer`) downloads the newest artifact of a **successful**
run from `api.github.com` (outbound only, 5 MB cap, schema-validated, raw file never stored). The run is "successful"
whenever the report was produced: blocking advisories and image-scan findings are reported through the `security`
issue (§8), not by failing the run, so the pull never stalls on them.

**Create the token** (a GitHub org/repo admin, once per environment that pulls — production and staging get separate
tokens):
1. GitHub → Settings → Developer settings → **Fine-grained personal access tokens** → *Generate new token*. If the repo
   belongs to an organisation, the resource owner is the organisation (it may require admin approval of the token).
2. Name `storeplix-<env>-dependency-audit`; expiry **≤ 90 days** (put the renewal in the on-call calendar).
3. Repository access: **Only select repositories → this repository only**.
4. Permissions: Repository → **Actions: Read-only**. Nothing else (Metadata: read is added automatically). No
   Contents, no write permission of any kind.
5. Put it in the secret manager as `GITHUB_AUDIT_TOKEN` and set `GITHUB_AUDIT_REPOSITORY=<owner>/<repo>` in the
   environment's one env file (`/opt/storeplix/.env`, DEPLOY.md §9); restart the scheduler (and API web, so the Security
   page reports the configured state). Never paste the token into a command line, ticket or chat.
6. Check on app-1: `docker compose -f compose.prod.yml exec scheduler php artisan security:pull-dependency-audit` →
   it reports the run id it stored (or "no new run"); the Security page shows "Last run …" within the hour.

Empty token = no pull and the page shows "No dependency audit yet" (intended for local and CI). The page shows the audit
as **stale after 36 h**: check the last `security-scheduled` run (did the `audit` job upload the artifact?), the token
expiry, and egress from app-1 to `api.github.com` and GitHub's artifact download host. Rotation and leaks: §4
(`GITHUB_AUDIT_TOKEN` row) — a leaked token can only read this repository's Actions data, but it is still rotated at once.

## Change log
Record here every security-relevant production configuration change made outside a PR, e.g. switching
`CSP_MODE_STOREFRONT` to `enforce` (P9D-4), HSTS preload (Q434), adding a dependency-audit exception.

| Date | Change | Who | Approved by |
|---|---|---|---|
