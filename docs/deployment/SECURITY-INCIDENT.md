# Security incident playbook

**Status: skeleton written by ARCH with the Phase 9d contract (PHASE-9D-CONTRACT, ADR 0034). INFRA completes the
commands marked `TODO(INFRA)` in 9d-A; QA dry-runs it in the 9d-A gate.**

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
   - compromised staff account → revoke sessions and tokens, disable the account (`TODO(INFRA)`: exact artisan command);
   - cross-tenant exposure through one endpoint → disable the route by feature flag or deploy the revert (ROLLBACK.md);
   - malicious store content → suspend the store (super admin, reason "security") — never edit merchant data in place.
2. **Preserve evidence.** Do not restart or wipe hosts first. Snapshot: Loki query links for the window, Sentry issue
   links, `audit_logs` rows (export CSV from the audit log with filters; super admin), the latest verification
   (`VER-n`), Postgres logs, nginx access logs (`TODO(INFRA)`: retention and where to copy them).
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
`TODO(INFRA)`: one row per secret — where it lives, how to rotate without downtime, what breaks while rotating, how to
verify. Start from RUNBOOK §secrets (Phase 5b) and include: `APP_KEY` (sessions and encrypted columns — use the
`*_PREVIOUS_KEYS` path), DB role passwords (three roles, update secret manager, rolling restart), `INTEGRATION_CREDENTIALS_KEY`
(re-encrypt command), `STOREFRONT_API_KEY` + `REVALIDATE_SECRET` (API + storefront together), provider keys (provider
console first), `BACKUP_REPORT_TOKEN`, `METRICS_TOKEN`, `GITHUB_AUDIT_TOKEN`, backup repository passphrase (escrow, Q413).
A secret found by `secrets-scan` in git: rotate first, then remove from history only if the PO agrees (rewriting history
is disruptive and does not un-leak).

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

## Change log
Record here every security-relevant production configuration change made outside a PR, e.g. switching
`CSP_MODE_STOREFRONT` to `enforce` (P9D-4), HSTS preload (Q434), adding a dependency-audit exception.

| Date | Change | Who | Approved by |
|---|---|---|---|
