# Incident response

How we run an incident, from the first alert to the review. Tools: super admin → **Integration health → Incidents**
(record and timeline), [ALERTS.md](ALERTS.md) (what to check per alert), [ROLLBACK.md](ROLLBACK.md) and
[BACKUP-RESTORE.md](BACKUP-RESTORE.md) (what to do). Security incidents (suspected breach, leaked secret, abuse)
follow the same steps plus the security playbook that Phase 9d adds (`docs/deployment/SECURITY-INCIDENT.md`, later);
until then: rotate the exposed secret first, then page the platform lead.

## 1. Severities

| Severity | Super admin label | Means | Examples | Response |
|---|---|---|---|---|
| **sev1** | SEV-1 Major | Many merchants or shoppers cannot sell/buy, or data is lost or exposed | API 5xx > 1 % (`api_5xx_rate`); database down; checkout broken for every store; data deleted by a migration; cross-tenant data visible | Now, day or night. Incident lead + second person. Updates every 30 min |
| **sev2** | SEV-2 Partial | A part is broken or at risk; most merchants can still sell | a payment gateway or courier down (`provider_down`); one queue stuck (`queue_wait`); scheduler down; **WAL archiving failing** or **no base backup for 26 h**; Redis near full | Within 30 min during the day, 1 h at night. Updates every hour |
| **sev3** | SEV-3 Minor | Degraded, no merchant impact yet | p95 slow (`api_p95_latency`); restore drill overdue; backup reports missing; one store's custom domain stuck | Next working day. Updates when something changes |

When unsure, pick the higher severity; lowering it later is free.

## 2. Roles
- **Incident lead** (the on-call engineer who picked it up, or whoever the platform lead names): owns the incident in
  super admin (*Owner*), decides (roll back, restore, wait), keeps the timeline, calls for help. Does not have to be the
  person typing commands.
- **Comms = support** (staff with `manage_incidents`, role Support): answer merchants (tickets, inbox, phone) with the
  agreed wording; tell the incident lead what merchants report. There is no public status page (Q387).
- **Second person** for anything destructive (restore, tenant row recovery, `rls-emergency-off.sql`): reads the runbook
  step aloud and checks before each command.
- **Platform lead**: escalation point; must agree before a production restore ([BACKUP-RESTORE.md §4](BACKUP-RESTORE.md#4-full-pitr-restore-of-production)).
  Contacts: [README.md §6](README.md#6-escalation-contacts).

## 3. Opening
- **Alert-opened**: a firing in-app rule opens an incident automatically (opened by *System*, status *Investigating*,
  no owner) and mails on-call. Open it, set yourself as **Owner**, check severity and components.
- **By hand** (a merchant report, something you saw): Integration health → Incidents → **Open incident**: a title a
  merchant would understand ("Checkout fails for bKash payments"), severity, affected components, first update.
- Requires `manage_incidents` (super admin, support). Everyone with `view_system_health` can read.

## 4. Running an incident
1. **Investigating** — first update within 15 min (sev1) / 30 min (sev2): what is affected, since when, what you are
   checking. Follow the alert's playbook in [ALERTS.md](ALERTS.md).
2. **Identified** — the cause is known; say what you will do and the expected time.
3. **Monitoring** — the fix is in; watch for 15–30 min (5xx, p95, queues, the alert cleared).
4. **Resolved** — set **Cause** (`provider`, `code_or_deploy`, `infrastructure`, `unknown`) and a one-paragraph summary.
   Resolve is final; if it comes back, the evaluator (or you) opens a new incident.

Rules:
- Statuses may go back (monitoring → investigating) if the fix did not hold.
- **Updates** are for the timeline (what happened, what we did, in plain words); **notes** are internal (commands run,
  links, request ids) and can be added after resolve.
- The evaluator posts "Alert cleared" / "Alert firing again" on its own; it never resolves. A cleared alert is not a
  resolved incident: confirm with merchants/support first.
- Two people editing at once get "changed by someone else" (409): reload and redo the edit.

## 5. Roll back or fix forward?

| Situation | Choose |
|---|---|
| Started with a deploy, merchants affected now | **Roll back** ([ROLLBACK.md §2](ROLLBACK.md#2-bad-release-previous-image)), then debug |
| Bad migration, data intact | Old release if it works, then **fix forward** ([ROLLBACK.md §3](ROLLBACK.md#3-bad-migration)) |
| Data deleted/corrupted for many merchants | **PITR restore** ([BACKUP-RESTORE.md §4](BACKUP-RESTORE.md#4-full-pitr-restore-of-production)), two people + platform lead |
| One merchant's data | **Tenant row recovery** ([BACKUP-RESTORE.md §6](BACKUP-RESTORE.md#6-one-merchants-rows-two-people)) |
| Provider outage | **Wait** and communicate; nothing to roll back |
| Config/env mistake | Put the old value back (fastest) |
| Not related to a deploy, cause unknown after 30 min (sev1) | Escalate; consider the last deploy anyway |

## 6. Post-incident review
For every sev1 and sev2, within 2 working days; 30 minutes; blameless (systems, not people). Write it as a note on the
incident (or a doc linked from it):

```
INC-____  <title>                                  Severity: sev_   Duration: <started_at> → <resolved_at> (UTC)
Impact:      who was affected, how many merchants/orders, money at risk, data lost (yes/no, window)
Detection:   how we found out (alert key / merchant / staff), minutes from start to detection
Timeline:    UTC times of: start, detection, first update, decision, fix, resolved
Cause:       what actually broke and why (5 whys if useful)
What helped: …
What hurt:   …            (missing alert? runbook step wrong? slow restore?)
Actions:     owner + due date for each (alert/threshold change, runbook fix, code fix, test)
```
Runbook steps that were wrong or missing are fixed in the same week (PR to `docs/deployment/`).

## 7. After a restore
A PITR restore or tenant row recovery always gets a review, and the restore's measured times are added to
[BACKUP-RESTORE.md §12](BACKUP-RESTORE.md#12-timings-from-the-last-drill).
