# ADR 0033 — Explicit replica reads, partitioned audit log, shared Redis ISR cache and load tests

Status: Proposed (Phase 9c; defaults Q418–Q427 in effect, product-owner review pending) · Date: 2026-11-29
Binding detail: PHASE-9C-CONTRACT §1 (P9C-1 – P9C-11), §7.1 (S378–S387)
Builds on: ADR 0002 (central storefront), 0010 (scaling), 0012 (RLS), 0031 (metrics), 0032 (Redis `noeviction`, PITR).
Amends ADR 0010: how the read replica and the shared ISR cache work.

## Context
Roadmap 9.3 sets a load target (200 rps storefront, 50 checkouts/min, API p95 < 500 ms, no errors). Roadmap 9.5 adds a
read replica, audit-log partitions and a shared ISR cache. Tenant isolation relies on a Postgres session setting (ADR 0012),
the main Redis is `noeviction` and holds the queues (ADR 0032), and each storefront process has its own Next cache.

## Decision
1. **Replica reads are explicit and allowlisted**, through one helper and two read-only connections that carry the
   tenant settings. Laravel's `read`/`write` split is not used. The replica is optional: when it is missing, lagging or
   unreachable, or the request has already written, reads use the primary.
2. **`audit_logs` is range-partitioned by month (UTC)** on Postgres. Existing rows are attached, not copied. A default
   partition means an insert never fails, and a bounded SECURITY DEFINER function creates future months. Nothing is
   dropped. Roles have no direct privileges on partitions, where RLS is forced with no policy.
3. **The storefront cache handler uses its own Redis** with `volatile-lru`. Entries always have a TTL and tag markers
   never do, so eviction can't undo an invalidation. Reads fail open; a failed invalidation returns an error.
   Rolling deploys are covered by a build registry (`spsf:builds`, no TTL): an invalidation marks every build seen in
   the last 8 days, so the old and new build both drop the content (detail: STOREFRONT-ENGINE §5.1).
4. **k6 load tests** use arrival rates over 20 seeded shops with production rate limits on. They refuse production and
   any target that isn't allowlisted. Only a staging run like production can close 9.3.

## Consequences
+ Reporting load can move off the primary without weakening tenant isolation or read-your-writes.
+ Every storefront process sees a publish at once; audit growth stays manageable.
− Each new replica read needs a review and an allowlist entry.
− The audit primary key becomes `(id, created_at)`, so the database no longer enforces `id` uniqueness across months
  (IDs are ULIDs made by the app). The first migration needs a maintenance window.
− There is one more Redis to run. While it is down, pages are slower and a publish may not show until it recovers.

## Alternatives
- **Laravel `read`/`write` connections:** hidden routing loses the tenant setting and can return stale reads. Rejected.
- **Copying audit rows into new partitions:** long rewrite and double storage. Rejected.
- **Caching in the main Redis:** a full cache would block the queues. Rejected.
- **`allkeys-lru`:** could evict tag markers and bring stale pages back. Rejected.
- **Turning rate limits off for load tests:** would measure a different system. Rejected.
