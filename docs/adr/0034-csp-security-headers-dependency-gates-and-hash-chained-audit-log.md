# ADR 0034 — Nonce CSP and security headers, dependency gates, pentest process, hash-chained audit log

Status: Proposed (Phase 9d; defaults Q430–Q452 in effect, product-owner review pending) · Date: 2026-12-04
Binding detail: PHASE-9D-CONTRACT §1 (P9D-1 – P9D-29), §11.1 (S388–S407)
Builds on: ADR 0002 (central storefront), 0004 (no merchant JavaScript), 0012 (RLS), 0015 (platform staff),
0030 (tracking base tags), 0031 (metrics, alerts, incidents), 0033 (audit partitions, replica allowlist, shared cache).

## Context
Roadmap 9.4 asks for an external pentest with no High findings open, a dependency audit and CSP hardening. SECURITY §4
promised a nonce CSP for the storefront, a strict CSP for the SPAs and `composer audit` / `pnpm audit` failing on High,
but only `frame-ancestors` (storefront) and a Vite-dev CSP (SPAs) exist, and CI runs no audit. Q100 deferred a
hash-chained audit log with "Verify chain" and diffs to 9.4. Since 9c, `audit_logs` is partitioned by month with forced
RLS on every partition, and the admin role still holds UPDATE/DELETE on the parent. 255 call sites write audit rows,
most with changed key names only.

## Decision
1. **Storefront: per-request nonce CSP from `proxy.ts`**, `script-src 'self' 'nonce-…'` plus the tracking hosts of that
   store only, no `strict-dynamic`, no `unsafe-inline`/`unsafe-eval` in production. Pages already render per request
   (the host comes from `headers()`), so the nonce costs nothing; the shared cache stores API data, not HTML.
   **SPAs: `script-src 'self'`** from one nginx snippet. **API: restrictive default CSP** on JSON responses.
2. **Report-only first, enforce by environment per surface** (`CSP_MODE_*`): SPAs enforce at once (CI proves zero
   violations), the storefront after 14 clean days. Reports are **counted** per hour and directive, never stored raw.
3. **Header baseline** everywhere (nosniff, Referrer-Policy, Permissions-Policy, COOP, XFO, no-store on authenticated
   API JSON) and **HSTS** for platform hosts (1 year, includeSubDomains, no preload yet) and custom domains (90 days,
   never includeSubDomains).
4. **CI gates**: `composer audit` and `pnpm audit` fail on High/Critical production advisories (Critical for dev),
   time-boxed exceptions only; gitleaks on every PR; Trivy on built images; actions pinned by SHA; Dependabot, with
   security updates exempt from the 14-day package-age rule.
5. **Pentest by an external vendor on staging** against seeded, marked tenants; findings tracked in a register without
   exploit detail, with an SLA by severity; any cross-tenant access, auth bypass, payment forgery or merchant script
   execution is Critical. 9.4 closes on a retest with zero open Critical/High. Findings are imported by console into a
   platform table and only their status, owner, due date and retest change from the super admin (note required,
   history kept, audited). The API **pulls** the daily dependency-audit artifact from GitHub (read-only token) instead
   of opening an inbound endpoint for CI.
6. **Audit log: one SHA-256 chain per tenant plus a platform chain, sealed asynchronously** by a bounded SECURITY
   DEFINER function every minute (rows are inserted as today), with a length-prefixed canonical form that excludes
   `tenant_id` (so tenant deletion's SET NULL keeps hashes valid). A guard trigger allows no DELETE and no UPDATE except
   the sealer's and the FK's; the admin role loses UPDATE/DELETE/TRUNCATE. Daily checkpoints and an anchor leave the
   database (log line + versioned private bucket). A PHP verifier, independent of the SQL sealer and pinned to the same
   golden vectors, runs nightly (incremental) and weekly (full) and on demand from the super admin; a failure fires a sev1
   alert. Pre-9d rows stay unchained.
7. **Diffs are opt-in and allowlisted** (`meta.diff` through `AuditDiff`), adopted on security-relevant actions only; the
   admin API derives `changes[]` from the new and legacy meta shapes. Audit rows gain `request_id`; the platform log
   gains a capped, audited CSV export.

## Consequences
+ XSS through a merchant field or a compromised dependency can't run script on the storefront or the SPAs once enforced.
+ Known-vulnerable dependencies and leaked secrets stop at CI; pentest results have a defined path to closure.
+ Tampering with or deleting audit rows becomes detectable, and impossible for the app and admin roles.
− Every storefront response carries a per-store policy (one cached lookup, already made for suspension).
− SPAs keep `style-src 'unsafe-inline'` and Google Fonts (Q437); the storefront keeps `style-src-attr 'unsafe-inline'`.
− Audit rows are unsealed for up to ~1 minute; pre-9d rows are not covered; an attacker who controls the DB, the logs and
  the bucket together can still rewrite history (external notarisation is Q442).
− Two more alert rules and a scheduled job to keep healthy.

## Alternatives
- **`strict-dynamic`**: trusts anything a pixel loads, defeating the per-store host list. Rejected.
- **Hash/SRI-based storefront CSP (`experimental.sri`)**: experimental, and pages are dynamic anyway. Rejected.
- **Hashing in `AuditLogger` or a BEFORE INSERT trigger**: serialises every audited write per tenant inside business
  transactions (lock waits, deadlocks). Rejected for asynchronous sealing.
- **One global chain**: one hot lock and no per-tenant verification. Rejected.
- **HMAC chain with an app key**: the app host is the likelier compromise, and key rotation complicates verification;
  anchors outside the DB give the same protection against a DB-only attacker. Rejected.
- **Full before/after values on every call site**: stores customer PII in an append-only table forever. Rejected.
- **Storing raw CSP reports**: URLs and samples carry tokens and personal data. Rejected (page *templates* are kept).
- **CI pushing audit results to an internal endpoint (9b pattern)**: GitHub runners have no route to the internal
  listener; a public ingest endpoint would be new attack surface. Rejected for an outbound pull.
- **Findings register in git**: titles and detail of unfixed vulnerabilities would spread with every clone. Rejected.
