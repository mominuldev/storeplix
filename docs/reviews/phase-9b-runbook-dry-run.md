# Runbook dry run: Phase 9b (9.6, AC 6)

Date: 2026-11-29 · Runbooks: `docs/deployment/` after the QA re-gate fixes · Performed by: **QA-RUNBOOK (an AI
agent), not a person**. Contract PHASE-9B §14.1 asks for "a person who did not write them". This run proves the
commands work in a lab; it does **not** prove a human on call can follow them. **AC 6: OPEN.**

## Setup
macOS arm64 (OrbStack), 8 GB RAM. Compose project `storeplix-qa9b` (the developer's `storeplix` stack untouched),
image `storeplix-postgres-backup:dev` built from the repo. DEPLOY / ROLLBACK ran against a **stand-in**
`compose.prod.yml` written for the rehearsal, because the real one does not exist yet (go-live blocker R5).
Simulated: SSH between VMs, load balancer and maintenance page, registry pull, sudo, systemd, DNS, the SPAs.

## Steps

| Runbook step | Wall time | Real / simulated | Result |
|---|---|---|---|
| BACKUP-RESTORE §9 1–2: lab up, migrate + seed | 16 s | real | archiving on, PID 1 `tini`, seed media in lab storage |
| §9 3–4: stanza, full, differential, status | 5 s | real | 201 / 201 / 202, encrypted |
| §9 5: drill (checkout path) | 30 s | real | DRILL-0001 passed, 11 checks |
| DEPLOY §2.5–§6 (stand-in) | 64 s hands-on | real containers | prepare, migrate start/done logged, web → workers → scheduler, smoke clean |
| DEPLOY scheduler block | 3 s | real (hostname simulated) | refuses off app-1 without closing the shell (R22); R23 found and fixed after |
| ROLLBACK §2, missing env-history file | 1 s | real | `STOP …; nothing changed`; checksums and container ids identical (R21) |
| ROLLBACK §2 to the previous image | 13 s | real | old image ready on the new schema |
| Drill with the release image at the migration start | 77 s / 48 s | real | new image fails `migrations_current`, old image 10/10: choose the image first (R2) |
| BACKUP-RESTORE §4.1 2–6 and 9, §4.2, §4.3 | 6.5 min | real (volume switch via `docker run`) | writers gone, last WAL archived, right volume, restore with archiving off (no history pushed), retry with a later T, re-enable + history push + full backup, back to the old volume with `--target-timeline current` |

## Findings
- Confirmed fixed in the lab: R1–R4, R16 (audit rows come from services the seeders call), R17, R19–R22.
- Fixed on paper only: R6 (new host), R7 (Redis + provider reconciliation; Q417 open), R8–R15, R18.
- New and fixed after this run: **R23** (`schedule:list | head` under `pipefail` reported failure after a success),
  **R24** (`--target-timeline=1` to the end of WAL fails `[055]`; use `--set <timeline-1 backup>` + `current`).
- Go-live blockers (R5, PO decision): `compose.prod.yml`, image publishing, deploy workflow, storefront Dockerfile.

## What a person still has to do (AC 6)
An on-call engineer who did not write the runbooks follows DEPLOY, ROLLBACK (previous image) and the BACKUP-RESTORE
drill on the real topology once the R5 items exist, times each, and records where they got stuck. QA observes the
first production drill (Q411).
