# Deployment runbook (API, Phase 5b)

Status: first version, 2026-11-22, written against the Phase 5b build (`phase-5b-online-money`: 5b-1 RLS, 5b-2
payments, 5b-3 couriers, 5b-4 documents, 5b-5 order changes). Hosting model: ADR 0010 (containers on VMs, one image
for web, workers and scheduler). Sources: PHASE-5B-CONTRACT §2, §15, §17; ADR 0012 (RLS), 0007 (payments),
0013 (couriers), 0014 (documents); MULTI-TENANCY §9; SECURITY.md; `docker-compose.yml` (the local reference stack).

**On call? Start at [README.md](README.md)** (quick start, topology, secrets) and the task runbooks: [DEPLOY.md](DEPLOY.md),
[ROLLBACK.md](ROLLBACK.md), [BACKUP-RESTORE.md](BACKUP-RESTORE.md), [INCIDENT-RESPONSE.md](INCIDENT-RESPONSE.md),
[ALERTS.md](ALERTS.md) (Phase 9b, 9.6). This file stays the per-phase reference they point into.

No real secret belongs in this file or in the repo. Every value shown as `<…>` comes from the secret manager.
Every default in `docker-compose.yml` and `infrastructure/docker/.env.example` is DEV-ONLY and public, including the
committed `INTEGRATION_CREDENTIALS_KEY` and the role passwords equal to the role names.

---

## 1. Processes

One API image, several process types. Every process gets the same app env (§4) except for the DB credentials (§2.4).

| Process | Command | Replicas | Notes |
|---|---|---|---|
| `api` (web) | php-fpm behind Nginx | 2+ | DB role `storeplix_app` |
| `queue` | `php artisan queue:work redis --queue=default,media --tries=3 --timeout=90 --sleep=1` | 1+ | Short jobs: media, storefront revalidation, payment sweeps (`payments:*` per-tenant jobs), courier sync per account, booking reconcile, "Sync now" |
| `queue-bulk` | `php artisan queue:work redis --queue=bulk --tries=1 --timeout=310 --sleep=1 --memory=512` | 1 | CSV import/export (300 s jobs) and shipment batches (`RunBulkBooking`, up to 500 parcels) |
| `queue-notifications` | `php artisan queue:work redis --queue=notifications --tries=3 --backoff=10,60 --timeout=60 --sleep=1` | 1 | Shopper SMS/email, merchant email incl. `payment.mismatch`, late-payment refund and refund-failed alerts. Without it no order SMS or email is ever sent |
| `queue-documents` | `php artisan queue:work redis --queue=documents --tries=2 --timeout=150 --sleep=1 --memory=512` | 1 per Gotenberg | Invoice/label rendering (`RenderDocument`: `$timeout` 120 s, `$tries` 2). Needs Gotenberg (§5) |
| `queue-domains` | `php artisan queue:work redis --queue=domains --tries=3 --timeout=90 --sleep=1` | 1 | Custom-domain DNS checks and Cloudflare custom-hostname calls (`CheckDomainJob`, `DeleteProviderHostnameJob`; §9). Without it a domain only moves on "Check now" |
| `queue-webhooks` | `php artisan queue:work redis --queue=webhooks --tries=5 --backoff=10,60,300 --timeout=60 --sleep=1` | 1+ | SSLCommerz IPN verification, bKash notifications, courier webhook events (each re-queried with the provider before any effect) |
| `queue-webhooks-out` | `php artisan queue:work redis --queue=webhooks-out --tries=1 --timeout=40 --sleep=1` | 1+ | Phase 8.4 outbound merchant webhooks (`DeliverWebhook`, one attempt each; retries are scheduled on the row by `webhooks:dispatch-due`). Without it deliveries stay `pending` forever |
| `queue-campaigns` | `php artisan queue:work redis --queue=campaigns --tries=1 --timeout=250 --sleep=1` (needs `REDIS_QUEUE_RETRY_AFTER` > 250; the `config/queue.php` default is 90, so set 360) | 1+ | Phase 8.5 marketing campaigns (`StartCampaign` snapshot, `SendCampaignBatch` ≤ 100 recipients; provider calls never retried, P85-11). Throughput is capped by Redis limiters (10 SMS/s per store, 50/s platform, 20 emails/s per store), not by worker count. Without it campaigns stay `sending` with `queued` recipients |
| `queue-automations` | `php artisan queue:work redis --queue=automations --tries=1 --timeout=250 --sleep=1` (same `REDIS_QUEUE_RETRY_AFTER` 360 rule) | 1+ | Phase 8.6 automations (`EvaluateAutomation` and its steps, `$timeout` ≤ 240 s; message steps never retried, P86-5). Messages share the 8.5 send path, allowances and limiters. Without it no run is evaluated: trigger occurrences queue up, recovery messages are never sent and `waiting` runs resumed by the scheduler are never executed |
| `scheduler` | `php artisan schedule:work` (or cron `* * * * * php artisan schedule:run`) | **exactly 1** | §6. DB role `storeplix_admin` for discovery |
| `gotenberg` | `gotenberg --api-enable-basic-auth --api-timeout=120s` | 1 per API node pool | Internal only (§5) |
| migrate job | `php artisan migrate --force --database=pgsql_owner` | one-off per deploy | DB role `storeplix_owner` (§3) |

- `REDIS_QUEUE_RETRY_AFTER` must stay above the longest worker timeout: **360** (bulk is 310 s). Otherwise Redis hands a
  running bulk job to a second worker.
- ADR 0010 mentions Horizon. If Horizon replaces plain `queue:work`, keep one supervisor per row above with the same
  queues, tries, backoff, timeout and memory.
- `composer dev` mirrors these workers locally but has no `webhooks` worker (it does run `webhooks-out`); the compose stack has all of them.
- Phase 8.4: `WEBHOOKS_OUT_FAKE` and `WEBHOOKS_OUT_ALLOW_HTTP` must be `false`/unset outside local and CI (the API refuses to boot with either in production).
- Phase 8.5: `CAMPAIGNS_DEV_SINK` must be `false`/unset in production, and `CAMPAIGN_MAILER` must be a real transport (not `log`/`array`) when `SMS_DRIVER=revesms` — the API refuses to boot otherwise (S125). Set `CAMPAIGN_MAIL_FROM` to an address on the platform sending domain (SPF/DKIM/DMARC aligned, Q146).
- Phase 8.6: no new fake flag. The 8.5 boot guards cover automation messages too (`CAMPAIGNS_DEV_SINK` off and a real `CAMPAIGN_MAILER` in production, S140); `REDIS_QUEUE_RETRY_AFTER` must stay 360 for `queue-automations`. Team notifications (low stock) use the normal transactional mailer on `queue-notifications`.
- Phase 8.7: no new process, queue or env var. Expense receipts use the existing private disk (`storeplix.private_disk`, same as exports/documents) — in production it must be a private bucket (never the public media/CDN bucket); image receipts are re-encoded by the existing media worker (`ProcessMedia`, queue `media`). Store currency is locked once a store has an order or expense (409 `currency_locked`); a merchant who genuinely needs a change is a support case (no ops command).
- Phase 8.8a: no new process or queue. `CheckOrderRisk` runs on queue `default`; the checkout OTP SMS uses the existing SMS driver and counts against `sms_per_month` (on SMS failure checkout fails open into a held order, so an SMS outage shows up as `call_first` holds with reason `otp_unavailable`). `FRAUD_GUARD_DEFAULT_ENABLED` (default `true`) is the guard's on/off default for stores without a settings row — leave it unset in production (the test suite sets it to `false`). No courier or third-party call is made by the guard. Phones are masked in logs.
- Phase 8.8b: no new process, queue, scheduled command or env var. Supplier invoices use the existing private disk (media purpose `purchase_invoice`, same rules as expense receipts); the PO PDF uses the existing document driver (Gotenberg in production, §5). Migrations `2026_12_06_*` create six RLS tables (82 in `RlsTables::TENANT`) and a data migration adds the `purchasing` plan feature to Starter and Growth — check `SELECT code, features FROM plans` after deploy; a store on a plan without it can read but not write purchasing (402 `feature_not_in_plan`). **Cost rule:** every purchase-order receipt rewrites `product_variants.cost_amount` to the weighted-average landed cost (ADR 0023), so a merchant asking "why did my cost change" is answered by the receipt line (`purchase_receipt_items.cost_before_amount` → `cost_after_amount`) and the `purchasing.receipt_recorded` audit row. **Wrong receipt:** receipts are never deleted or edited; correct with an inventory adjustment (reason `correction`, note naming the PO) for the stock and a manual cost edit on the variant for the cost; record any money difference as a supplier payment or delete the wrong payment (audited)
- Phase 8.8c part A (locations): no new process, queue, scheduled command, env var or plan data migration (`multi_warehouse` is already seeded on Growth). **Deploy:** migrations `2026_12_07_*` create `locations` (RLS; 83 in `RlsTables::TENANT`), backfill one default "Main warehouse" per store (address linked from the store's default pickup address when it has one), then add `location_id` to `inventories`, `inventory_movements`, `order_items`, `purchase_orders` and `purchase_receipts` in per-store batches before making it NOT NULL. The `inventories` step first checks for negative `on_hand` and **aborts with a clear message** if it finds any — fix those rows with an inventory correction (never by hand in SQL) and re-run; the migration is forward-only. Run during low traffic: the unique index swap on `inventories` briefly locks the table. After deploy check `SELECT count(*) FROM stores s WHERE NOT EXISTS (SELECT 1 FROM locations l WHERE l.store_id = s.id AND l.is_default)` = 0 and that `inventories`/`inventory_movements` have no null `location_id`. **Choosing the online location:** the default location is the one storefront, carts, checkout and every new order sell from ("Online orders ship from here"). A merchant switches it in Inventory → Warehouses → Make default (`settings.manage`, audited `location.made_default`); storefront availability changes at once, while orders already placed keep releasing, shipping and restocking at the location they committed from. Support answer to "the shop shows out of stock but I have stock": the stock is at a non-online location — move it (part B transfer) or make that location the default. **Archiving a location:** allowed only when it is not the default and holds nothing (`on_hand` and `committed` 0 for every row, no open PO receiving there; part B adds open transfers/counts) — otherwise 409 `location_in_use` lists the reasons; make another location the default, move or adjust the stock out, finish or re-point the POs, then archive. Locations are never hard-deleted (ledger rows keep them). After a downgrade from Growth extra locations stay readable, adjustable and archivable; only new or unarchived extra locations need `multi_warehouse` (402).
- Phase 8.8c part B (transfers + stock counts): no new process, queue, scheduled command, env var or plan data migration. **Deploy:** migrations `2026_12_08_*` create `stock_transfers`, `stock_transfer_items`, `stock_counts`, `stock_count_items` (RLS; 87 in `RlsTables::TENANT`) — new empty tables, no backfill, safe at any time. New limiter `stock-write` (120/min per user) on transfer and count writes; a merchant scanning very fast with a USB scanner can hit it (429 + `Retry-After`, the count screen retries). Every fix below goes through the dashboard or the inventory API (ledger + audit); **never** edit `inventories`, `stock_transfers` or `stock_counts` rows in SQL. **Wrong transfer:** while it is a *draft* edit or delete it (nothing moved). Once *in transit* (sent, not received) use **Cancel transfer**: the sent units go back to the source exactly once (`transfer_in`, note "Cancelled", audited `stock_transfer.cancelled`). Once *received* it cannot be cancelled or edited — create a **reverse transfer** (from the old destination back to the source, same lines) and send + receive it; if the wrong quantity was received (e.g. units marked short that actually arrived) use an inventory adjustment at the destination (reason `correction`, note naming the `TR-` number). Short units are written off by design (no ledger row, never returned); "I sent 10, 8 arrived, where are the 2?" is answered by the transfer's `units_short` and the `stock_transfer.received` audit row. A transfer stuck in transit after a downgrade from Growth can still be received or cancelled (no plan check). **Wrong count:** a finished count is never reopened or undone. Look at the count's lines (`applied_delta` per line, `stock_count.finished` audit with the deltas) and correct the affected variants with an inventory adjustment at that location (reason `correction`, note naming the count), or start a new count for that location (optionally one category) and finish it — the new count only changes lines that are counted. Remember the rule: finish applied `counted − expected`, where `expected` was the on-hand **when the line was counted**, so a sale made after counting is not a count error. **Stuck in-progress count:** only one count can be open per location (409 `count_in_progress` on Start); counts never expire. The merchant (`inventory.adjust`) opens it and uses **Cancel count** — no stock changes, audited `stock_count.cancelled` — then starts a new one. Support cannot cancel it in an impersonation session (read-only); ask the merchant, or an owner/admin of the shop, to cancel. **Archiving** a location also needs no open transfer (draft or in transit, either side) and no in-progress count there (`location_in_use` reasons `open_transfers`, `open_counts`).
- Phase 8.8d part A (POS): no new process, queue or scheduled command; no plan data migration (`pos` is already seeded on Growth). **Deploy:** migrations `2026_12_10_*` create `pos_registers`, `pos_sessions`, `pos_sales` (RLS) and widen `orders` / `payments` / `inventory_movements` CHECKs (`orders_pos_sentinels_check`: `created_via = 'pos' OR (customer_phone <> '' AND district_code <> '')`). One optional env var: `POS_VARIANCE_TOLERANCE_AMOUNT` (minor units, default `5000` = ৳ 50; a close whose |counted − expected| is above it needs a note). SMS receipts (`pos_receipt`) use the existing SMS driver and count against `sms_per_month`. Receipts print from the browser; no printer, drawer or Gotenberg dependency on the till path.

---

## 2. Database roles and the RLS switch

Background: MULTI-TENANCY §9, ADR 0012. Three roles, created **outside** migrations:

| Role | Attributes | Who uses it |
|---|---|---|
| `storeplix_owner` | `LOGIN NOSUPERUSER BYPASSRLS`; owns the database, schema `public`, every table and function | the migrate job only |
| `storeplix_app` | `LOGIN NOSUPERUSER NOBYPASSRLS`; owns nothing; DML only | web and every queue worker |
| `storeplix_admin` | `LOGIN NOSUPERUSER BYPASSRLS`; DML only | scheduler, console commands (`withoutTenancy()` → `pgsql_admin`) |

### 2.1 Prerequisites
- Postgres **16** (CI and compose; the roles script relies on PG 15+ where `public` is owned by `pg_database_owner`).
- A superuser, or a role that may create roles with `BYPASSRLS` and change the database owner. On a managed service,
  check before the change window that its admin role can (a) `CREATE ROLE … BYPASSRLS`, (b) `ALTER DATABASE … OWNER TO
  storeplix_owner`. If it can't, stop and decide with ARCH; don't give the app role extra rights to work around it.
- **Connection pooling: PgBouncer off, or in session mode.** The tenant is held in session settings (`app.tenant_id`,
  `app.user_id`); transaction pooling would hand one request's settings to another client. No persistent PDO, no
  Octane (not tested with RLS).
- A fresh backup / a PITR marker taken right before the change.

### 2.2 Create the roles
Run `infrastructure/docker/postgres/initdb/01-roles.sql` with `psql` (it uses psql meta-commands) against the
production database. Passwords come from the secret manager through env vars, so they never appear on the command line
or in shell history:

```bash
export STOREPLIX_OWNER_PASSWORD='<from secret manager>'
export STOREPLIX_APP_PASSWORD='<from secret manager>'
export STOREPLIX_ADMIN_PASSWORD='<from secret manager>'
psql -v ON_ERROR_STOP=1 -h <db-host> -U <superuser> -d <database> \
  -f infrastructure/docker/postgres/initdb/01-roles.sql
unset STOREPLIX_OWNER_PASSWORD STOREPLIX_APP_PASSWORD STOREPLIX_ADMIN_PASSWORD
```

The script is idempotent (re-running re-applies attributes and passwords: this is also how passwords are rotated) and
works on the database it is connected to: run it once per database. It aborts if `storeplix_app` could bypass RLS or
is a member of the owner/admin role. If the variables are missing it falls back to DEV-ONLY passwords equal to the role
names: never let that happen in production (check that all three exports are set first).

**Existing database created by another user** (anything migrated before 5b-1): the tables belong to that user, so the
owner role can't alter them for the policy migration. As a superuser, in that database:

```sql
REASSIGN OWNED BY <previous_app_user> TO storeplix_owner;   -- tables, sequences, functions, extensions' objects
```
Then re-run `01-roles.sql` (default privileges) and continue with §2.3. Check afterwards that no table is owned by
anyone else (§2.5, query 2).

### 2.3 The switch (order matters, P5B-6)
Each step is reversible on its own.

1. **Code first, RLS off.** Deploy the 5b build with `TENANCY_RLS=false` and the app still on its previous DB user.
   With RLS off all three connections may point at one user; nothing changes in behaviour.
2. **Migrate as the owner** (§3): `php artisan migrate --force --database=pgsql_owner`. This creates the GUC helpers,
   the definer functions and the policies (`TO storeplix_app`) and re-grants DML. The running app connects as a user
   the policies don't target (or one that bypasses them), so there is still no effect.
3. **Switch the app user** on every process at once, with a rolling restart of web, all workers and the scheduler:

   ```
   DB_USERNAME=storeplix_app          DB_PASSWORD=<app password>
   DB_OWNER_USERNAME=storeplix_owner  (password only on the migrate job)
   DB_ADMIN_USERNAME=storeplix_admin  (password only on scheduler/console)
   TENANCY_RLS=true
   ```
   The API refuses to boot (`RlsMisconfiguredException`) when `TENANCY_RLS=true` and the app user equals the owner
   user, the admin user equals the app user (e.g. `DB_ADMIN_USERNAME` left unset), or the app role turns out to be a
   superuser/`BYPASSRLS` on connect. A refused boot is the safe failure: fix the env, don't turn RLS off.
4. **Verify** (§2.5) and run the smoke tests (§8).

### 2.4 Which process gets which credentials
The boot checks compare **user names** only, so every process needs `DB_USERNAME`, `DB_OWNER_USERNAME` and
`DB_ADMIN_USERNAME` set. Give passwords only where a connection is opened (QA 5b-1 I-2; compose gives all of them to
every container, which is acceptable only locally):

| Process | `DB_PASSWORD` (app) | `DB_ADMIN_PASSWORD` | `DB_OWNER_PASSWORD` |
|---|---|---|---|
| web, queue workers | yes | no | no |
| scheduler, ops console (`php artisan …`) | yes | yes | no |
| migrate job, seeders | yes | no | yes |

No request path or tenant job opens `pgsql_admin` (enforced by `RlsBypassArchTest`); console commands and the
scheduler's discovery queries do. Ops work that needs cross-tenant reads runs as a console command, not through tinker
as the app role (the app role sees nothing without a tenant).

### 2.5 Verification queries (as a superuser or `storeplix_owner`)
```sql
-- 1. Roles: app must be f/f; owner and admin must have rolbypassrls = t and rolsuper = f.
SELECT rolname, rolsuper, rolbypassrls, rolcanlogin FROM pg_roles WHERE rolname LIKE 'storeplix\_%' ORDER BY 1;

-- 2. Every table owned by storeplix_owner (expect no rows).
SELECT tablename, tableowner FROM pg_tables WHERE schemaname = 'public' AND tableowner <> 'storeplix_owner';

-- 3. Every table with tenant_id has RLS enabled AND forced with a policy (expect no rows; 52 tenant tables today).
SELECT DISTINCT c.relname
  FROM information_schema.columns col
  JOIN pg_class c ON c.relname = col.table_name AND c.relkind IN ('r','p')
  JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = col.table_schema
 WHERE col.table_schema = 'public' AND col.column_name = 'tenant_id'
   AND NOT (c.relrowsecurity AND c.relforcerowsecurity AND EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid));

-- 4. Definer functions exist.
SELECT proname, prosecdef FROM pg_proc
 WHERE proname IN ('sp_resolve_host','sp_invitation_by_token','sp_store_slug_taken','sp_payment_owner','sp_route_key_owner');
```
And as `storeplix_app` without a tenant: `SELECT count(*) FROM orders;` must return **0**.

---

## 3. Migrations

- Always as the owner: `php artisan migrate --force --database=pgsql_owner`. The app role can't create or alter
  tables (it owns nothing and has no `CREATE` on `public`); `migrate` as the app user fails.
- Seeders (staging/demo only): `php artisan db:seed --force --database=pgsql_owner`.
- Every 5b migration that creates a tenant table enables forced RLS for it in the same migration
  (`RlsPolicies::enable`). Migrations are forward-only once merged (CLAUDE.md) and must stay backward compatible with
  the running release (ADR 0010 deploy order: migrate, then rolling restart).
- Phase 5b migrations live from `2026_06_01_000100_enable_row_level_security` on (payment gateway accounts 000200,
  courier accounts 000700, shipments columns 000800, …).

---

## 4. Environment and secrets

### 4.1 Must be set for production

| Key | Value | Notes |
|---|---|---|
| `APP_ENV` | `production` | Turns on the production refusals below; `/api/v1/dev/*` routes are not registered |
| `TRUSTED_PROXIES` | the load balancer / nginx networks | **Phase 9d (P9D-10, closes the code half of Q428):** read through `config/trustedproxy.php`; `bootstrap/app.php` reads config only, so `php artisan config:cache` / `optimize` keeps it (it is baked into the cached config: change it → re-cache). Comma-separated IPs/CIDRs; empty = none |
| `APP_KEY` | secret manager | Also signs payment return URLs (26 h) and document downloads: rotating it invalidates the ones in flight |
| `DB_CONNECTION`, `DB_HOST`, `DB_PORT`, `DB_DATABASE` | `pgsql`, … | `DB_SSLMODE` as the provider requires |
| `DB_USERNAME` / `DB_PASSWORD` | `storeplix_app` / secret | §2.4 |
| `DB_OWNER_USERNAME` / `DB_OWNER_PASSWORD` | `storeplix_owner` / secret (migrate job only) | |
| `DB_ADMIN_USERNAME` / `DB_ADMIN_PASSWORD` | `storeplix_admin` / secret (scheduler/console only) | |
| `TENANCY_RLS` | `true` | Default in code is `false`; boot checks in §2.3 |
| `INTEGRATION_CREDENTIALS_KEY` | 32 random bytes, base64, from the secret manager | Encrypts merchant gateway/courier credentials and courier webhook secrets (AES-256-GCM), separate from `APP_KEY`. Unset in production → the first use throws. Never the dev key from compose. Generate: `php -r "echo 'base64:'.base64_encode(random_bytes(32)), PHP_EOL;"` (or `openssl rand -base64 32`) |
| `INTEGRATION_CREDENTIALS_PREVIOUS_KEYS` | empty | Only during a rotation (§4.2) |
| `PAYMENTS_FAKE` | **`false`** | `true` with `APP_ENV=production` → the API refuses to boot |
| `COURIERS_FAKE` | **`false`** | same |
| `PUBLIC_API_URL` | `https://api.<platform domain>` | Base of the signed payment return URLs, the SSLCommerz IPN URL and the courier webhook URLs shown to merchants (`{PUBLIC_API_URL}/api/v1/webhooks/{provider}/{route_key}`). Falls back to `APP_URL`. Changing it later breaks every webhook URL merchants pasted into Steadfast/Pathao panels |
| `BKASH_LIVE_BASE_URL` | from bKash (not public) | No default: bKash live mode stays unavailable until it is set. Sandbox default `https://tokenized.sandbox.bka.sh/v2/tokenized-checkout` |
| `SSLCOMMERZ_LIVE_BASE_URL` | default `https://securepay.sslcommerz.com` | Sandbox `https://sandbox.sslcommerz.com` |
| `STEADFAST_BASE_URL`, `PATHAO_LIVE_BASE_URL`, `REDX_LIVE_BASE_URL` | defaults in `config/couriers.php` | Merchant input never sets a host |
| `DOCUMENTS_DRIVER` | **`gotenberg`** | The code default is `html` (stores HTML, no PDF): production must set it |
| `GOTENBERG_URL` | internal URL, e.g. `http://gotenberg:3000` | Never a public URL |
| `GOTENBERG_USERNAME` / `GOTENBERG_PASSWORD` | secret, equal to the Gotenberg service's basic auth | If unset the client sends no auth |
| `GOTENBERG_TIMEOUT` | `30` | Client timeout per render request |
| `PRIVATE_DISK` | shared object storage (S3-compatible), not `local` | Documents are written by `queue-documents` and served by web; exports likewise |
| `QUEUE_CONNECTION` / `REDIS_QUEUE_RETRY_AFTER` | `redis` / `360` | §1 |
| `TRUSTED_PROXIES` | the exact load-balancer / Nginx ranges | The `webhooks` (300/min per IP), `payment-returns` (60/min per IP) and other per-IP limiters key on the client IP; wrong proxies put every visitor in one bucket |
| `THROTTLE_STOREFRONT_PER_IP` / `_PER_HOST` | `300` / `3000` (defaults) | Per-shopper storefront limit (S37) |
| `PAYMENT_HOLD_MINUTES`, `PAYMENT_LINK_DEFAULT_MINUTES`, `COURIER_SYNC_MINUTES`, `COURIER_SYNC_BATCH` | 30, 120, 15, 100 (defaults) | |
| `POS_VARIANCE_TOLERANCE_AMOUNT` | 5000 (default, minor units = ৳ 50) | Optional. POS close: a drawer difference above this needs a note (422 `close_note_required`), PHASE-8-8D P88D-15 |

Storefront (Next.js): `TRUSTED_PROXY=true` behind Nginx (Nginx overwrites `X-Forwarded-For`), otherwise it never sends
`X-Storefront-Client-Ip`, the per-shopper limit is off and the API logs `storefront.client_ip_missing` (once per host
per 5 min). `STOREFRONT_API_KEY` is shared by API and storefront only.

Per-store merchant secrets (gateway and courier credentials, webhook secrets) are **never** in env: they are entered
in the dashboard and stored encrypted in `payment_gateway_accounts` / `courier_accounts`.

### 4.2 Rotating `INTEGRATION_CREDENTIALS_KEY`
1. Generate a new key in the secret manager.
2. Set `INTEGRATION_CREDENTIALS_PREVIOUS_KEYS=<old key>` (comma-separated if several) and
   `INTEGRATION_CREDENTIALS_KEY=<new key>` on **every** process; rolling restart. Values encrypted with the old key
   still decrypt; new writes use the new key.
3. On the scheduler/console host (needs the admin connection):
   `php artisan integrations:rotate-key --dry-run` (counts only), then `php artisan integrations:rotate-key`. It
   re-encrypts `payment_gateway_accounts.credentials`, `courier_accounts.credentials` and
   `courier_accounts.webhook_secret_encrypted`, skips values already on the new key, prints counts and ids only, and
   reports rows no configured key can decrypt.
4. When it reports nothing left on old keys, remove `INTEGRATION_CREDENTIALS_PREVIOUS_KEYS` and restart.

Never drop the old key before step 3 finishes: rows still on it become unreadable and those merchants must reconnect.

### 4.3 Provider-side registrations
- **SSLCommerz live refunds** need the platform's public **egress IP** registered with SSLCommerz (per merchant
  account, through SSLCommerz merchant support). Keep outbound traffic on a stable egress IP (NAT gateway / fixed
  address); a changed IP breaks live refunds until re-registered. A provider refusal surfaces as 422
  `gateway_refund_rejected` and the merchant records a manual refund.
- **bKash** live credentials and the live base URL come from the bKash PGW integration team. The bKash notification
  (`/webhooks/bkash/{route_key}`) is optional; `payments:reconcile` covers it.
- **Couriers:** merchants paste the webhook URL and secret shown in the dashboard into the Steadfast or Pathao panel.
  RedX runs on polling only (its webhook route answers 404 until verified).

---

## 5. Gotenberg (documents)

- Image pinned by tag **and** digest, at least 14 days old when pinned. Current pin (compose):
  `gotenberg/gotenberg:9.1.0@sha256:150c1dec38ccb51905f6bd29442706668f2442fb5d290d9eb234708dc054dd1a`.
- Command: `gotenberg --api-enable-basic-auth --api-timeout=120s`; env `GOTENBERG_API_BASIC_AUTH_USERNAME` /
  `GOTENBERG_API_BASIC_AUTH_PASSWORD` (same values as the API's `GOTENBERG_USERNAME` / `GOTENBERG_PASSWORD`).
- **Internal network only, no published port.** Only `queue-documents` talks to it. Memory limit 1 GB; healthcheck
  `GET /health`. One Gotenberg per API node pool; the API sends fonts and inlined images with each request, so Chromium
  needs no network.
- Check after deploy: `/health` is healthy; a convert request without credentials → 401 (CI `api-documents` asserts the
  same); generate one label in the dashboard and download it.
- Not configured (QA 5b-4/5 L-3): Gotenberg's Chromium JavaScript switch and URL deny-list. The HTML carries no script
  or URL (tested), so this is optional hardening.
- If Gotenberg is down, `RenderDocument` retries once and the document ends `failed`; the rest of the API is
  unaffected. Emergency fallback: `DOCUMENTS_DRIVER=html` stores printable HTML instead of PDF.

---

## 6. Scheduler and scheduled commands

Exactly one scheduler process (`schedule:work`). Commands find work on `pgsql_admin` and dispatch one tenant-aware job
per tenant/account (on `default`), so the `queue` worker must be running too. `withoutOverlapping()` needs the shared
Redis cache.

| Command | Schedule | Purpose |
|---|---|---|
| `payments:expire` | every minute, no overlap | Pending online payments past the 30-min hold: query the provider; paid → apply, else cancel charge and order (`payment_timeout`), release stock |
| `payment-links:expire` | every minute, no overlap | Expire payment links; cancel the order when `cancel_if_unpaid` |
| `payments:reconcile` | every 5 min, no overlap | Query pending online payments older than 2 min (covers lost IPNs and bKash without IPN) |
| `payments:refund-status` | every 10 min, no overlap | Poll SSLCommerz refunds still `processing` |
| `couriers:sync` | every 15 min, no overlap | One job per courier account with non-final shipments (batch ≤ 100) |
| `couriers:reconcile-bookings` | every 2 min, no overlap | Bookings with an unknown outcome (timeout) looked up by our invoice; `booking_failed` after 10 min |
| `domains:check` | every minute, no overlap | Dispatch DNS / SSL checks for domains that are due (pending verification, SSL provisioning, active re-checks); drives the 72 h / 7-day transitions (§9) |
| `domains:reconcile-provider` | daily 03:30 Asia/Dhaka, no overlap | Compare our custom hostnames with Cloudflare; clean up orphans (§9) |
| `documents:prune` | hourly | Delete generated documents after 24 h |
| `webhooks:prune` | daily | Delete `webhook_events` older than 90 days |
| `idempotency:prune` | hourly | |
| `data:expire-exports` | hourly | |
| `sanctum:prune-expired --hours=24` | daily | |
| `subscriptions:end-trials` | daily | |
| `data:prune-imports` | daily | |
| `carts:prune` | daily | |
| `orders:expire-confirmation-tokens` | daily | |
| `campaigns:dispatch-due` | every minute, no overlap | Phase 8.5: `scheduled → sending` by conditional UPDATE for due campaigns (≤ 3 sending per store), dispatches `StartCampaign` on `campaigns` |
| `campaigns:reap-stuck` | every 5 min, no overlap | Phase 8.5: recipients `sending` > 15 min → `unknown` (never retried); completes campaigns with nothing left |
| `campaigns:prune-recipients` | daily | Phase 8.5: delete `campaign_recipients` older than 13 months (campaign rows and counters kept) |
| `automations:detect-abandoned` | every 5 min, no overlap | Phase 8.6: per store with an `on` checkout-recovery automation, marks idle active carts with a checkout contact once (`recovery_detected_at`, conditional UPDATE) and dispatches `EvaluateAutomation` (`checkout.abandoned`) |
| `automations:resume-due` | every minute, no overlap | Phase 8.6: `waiting → running WHERE resume_at <= now()` by conditional UPDATE (waits, quiet hours until 09:00 store time), dispatches the next step |
| `automations:reap-stuck` | every 5 min, no overlap | Phase 8.6: message steps `sending` > 15 min → `unknown` (never retried); the run continues with its next step |
| `automations:prune-runs` | daily | Phase 8.6: delete `automation_runs` (+ steps) older than 90 days and `automation_conversions` older than 13 months |
| `expenses:repeat` | hourly, no overlap | Phase 8.7: active `expense_recurrences` due today (store tz) → one copy of the series' latest occurrence per due date (`GenerateRecurringExpenses`, queue `default`, idempotent by `UNIQUE(recurrence_id, spent_on)`, catches up after an outage, max 12 per run) |
| `expenses:prune-receipts` | daily 03:30 UTC | Phase 8.7: unattached `expense_receipt` media older than 24 h → row deleted (guarded by NOT EXISTS), private object deleted after commit |
| `fraud:resolve-stale` | every 5 min, no overlap | Phase 8.8a: orders with `guard_hold = 'checking'` older than 10 min (check job lost) → `CheckOrderRisk` re-dispatched per tenant with own-shop data only (idempotent: one check per order). A growing count of `checking` orders means the `default` queue is not draining |
| `fraud:prune` | daily | Phase 8.8a: delete `checkout_otps` older than 24 h and `fraud_guard_events` older than 13 months |
| `analytics:aggregate` | hourly at :20 Asia/Dhaka, no overlap, one server, in-process | Phase 8.2 nightly analytics snapshot + 35-day restatement; later runs are the catch-up (§12) |
| `audit:seal` | every minute, one server | Phase 9d-B: chains new `audit_logs` rows per tenant/platform chain through the definer function (≤ 60 s per run). Behind > 15 min → alert `audit_seal_stale` (SECURITY-INCIDENT §3a). `AUDIT_CHAIN_ENABLED=false` makes it a no-op (emergencies only) |
| `audit:anchor` | daily 00:15 UTC, one server | Phase 9d-B: checkpoints per advanced chain + one daily anchor to `audit_chain_anchors`, Loki (`audit.chain_anchor`) and the private bucket `platform/audit-anchors/{date}.json` (versioned, DEPLOY §10) |
| `audit:verify-chain` | incremental nightly 03:00 Asia/Dhaka, full Fridays 03:00 Asia/Dhaka, one server | Phase 9d-B: independent PHP re-check of the chain (may read the admin replica); single flight; a failed run → alert `audit_chain_broken` (sev1, SECURITY-INCIDENT §3). A run with no progress for 15 min is marked `timed_out` |
| `security:pull-dependency-audit` | hourly, one server | Phase 9d-B: newest `dependency-audit` artifact of a successful `security-scheduled` run (GitHub, `GITHUB_AUDIT_TOKEN`; SECURITY-INCIDENT §10). Empty token → no-op |

Without the scheduler unpaid holds never expire, links never expire and a lost IPN is never reconciled. The `payments:*`,
`payment-links:expire`, `couriers:sync` and `couriers:reconcile-bookings` take `--sync` to run the per-tenant jobs inline during an incident.

Not scheduled (run by hand): `integrations:rotate-key`, `shipping:provision-defaults`, `stores:ensure-content`,
`security:findings-import` (SECURITY-INCIDENT §6).
`couriers:fake-advance` is for fake couriers only.

---

## 7. Rollback

> **Procedure: [ROLLBACK.md](ROLLBACK.md)** (decision table, exact commands, how to confirm). This section keeps the
> reference detail it links to (RLS switch-off §7.2, payments/couriers §7.3, documents §7.4).

### 7.1 Application release
Roll back to the previous image (ADR 0010). Migrations are forward-only and backward compatible, so the previous
release runs on the new schema. Don't roll back migrations in production except for the RLS case below.

### 7.2 RLS: back to app-level isolation only
Use when RLS causes an outage (e.g. a path that sees no rows). Data is not touched.

**Option A, quickest (no code change):** switch the app back to a bypassing user: set `TENANCY_RLS=false` and point
`DB_USERNAME`/`DB_PASSWORD` at `storeplix_owner` (with `TENANCY_RLS=false` the boot checks are off); rolling restart.
Policies stay in place but the owner bypasses them. The web process then holds DDL rights: keep this short. Return
with §2.3 step 3.

**Option B, emergency switch-off script (policies removed):**
1. As `storeplix_owner` (or a superuser):
   ```bash
   psql -v ON_ERROR_STOP=1 -h <db-host> -U storeplix_owner -d <database> -f apps/api/database/sql/rls-emergency-off.sql
   ```
   One transaction: drops every policy, `NO FORCE` + `DISABLE ROW LEVEL SECURITY` on every table of
   `RlsTables::TENANT`, re-grants `UPDATE, DELETE ON audit_logs` to the app role. **The definer functions and GUC
   helpers stay**, so the running app (`TENANCY_RLS=true`) keeps resolving storefront hosts; there is no outage
   between the script and the config change.
2. Set `TENANCY_RLS=false` and restart web, workers and the scheduler at a calm moment. The app may keep connecting as
   `storeplix_app`: without policies the role sees every row, and isolation is app-level only (`BelongsToTenant`).
3. Note the incident: `audit_logs` is no longer append-only at the DB level until RLS is back.

**Re-enable** after the fix:
1. `php artisan tenancy:rls-enable` (defaults to `--database=pgsql_owner`). In one transaction it re-applies ENABLE +
   FORCE RLS and every policy to each table in `RlsTables::TENANT` (idempotent: `RlsPolicies::enable()` drops and
   recreates), and re-revokes `UPDATE, DELETE ON audit_logs` from `storeplix_app`. Data and definer functions are
   untouched. Tested by `RlsReEnableTest` (group `rls`).
2. Set `TENANCY_RLS=true` and restart web, workers and the scheduler; verify with §2.5.
- Do **not** use `migrate:rollback` in production for this: later 5b migrations sit on top of
  `2026_06_01_000100`, so `--step=1` would undo the newest migration instead, and rolling back to `000100` (what CI
  does with `--step=<count>`) drops every 5b table and its data.

Option A is the preferred first move in an incident; it keeps the policies, so re-enabling is only the env switch back.

### 7.3 Payments and couriers
- A gateway or courier outage needs no rollback: checkout falls back to COD where enabled; merchants can disable a
  gateway (`PATCH enabled`) or book parcels manually.
- Never switch `PAYMENTS_FAKE`/`COURIERS_FAKE` on in production (the API refuses to boot).
- A wrong `INTEGRATION_CREDENTIALS_KEY` deploy: put the previous key back (or into `_PREVIOUS_KEYS`); nothing is
  rewritten until `integrations:rotate-key` runs.

### 7.4 Documents
`DOCUMENTS_DRIVER=html` on web and `queue-documents` keeps printing working (HTML instead of PDF) while Gotenberg is
fixed.

---

## 8. Post-deploy checks

> **Procedure: [DEPLOY.md](DEPLOY.md)** (pre-checks incl. a fresh backup, pull, migrate as owner, rolling restart,
> smoke test, 15 minutes of watching). The list below is its §6 step 5.

1. `GET /api/v1/health` → 200 on every web node.
2. Logs: no `RlsMisconfiguredException`, no `storefront.client_ip_missing` warnings, no `PAYMENTS_FAKE`/`COURIERS_FAKE`
   refusal.
3. §2.5 queries clean.
4. A storefront page of a live store renders (host resolution through `sp_resolve_host`); merchant login and the
   order list load (tenant GUC set).
5. `php artisan schedule:list` on the scheduler host shows the §6 commands; queue depth per queue stays near zero.
6. Gotenberg: one label renders and downloads (§5).
7. Staging only: a sandbox payment and a fake-courier booking end to end (`tests/e2e` `phase5b.*`).

---

## 9. Custom domains (Cloudflare for SaaS, Phase 6)

Sources: PHASE-6-CONTRACT §1 (P6-1, P6-11–P6-18), §5.2, §11–§13; DOMAIN-INFRASTRUCTURE; ADR 0003. Owner: QA (ARCH
reviews). Everything marked **VERIFY** is a Cloudflare detail the public docs don't settle; the §13 certification run
resolves it and records the answer in PHASE-6-CONTRACT. Until then treat those lines as the expected setup, not a fact.

How it fits together: a merchant points `shop.acme.com` at `customers.storeplix.com` (CNAME) and publishes a TXT
`_storeplix-verify.shop.acme.com`. Our checker proves both over DNS-over-HTTPS, then creates a Cloudflare custom
hostname (`ssl.method=http`, DV). Cloudflare issues the certificate and proxies the visitor to the **fallback origin**
(our Nginx → Next.js storefront) with the merchant's `Host`. The storefront resolves the store from that host through
the API (`sp_resolve_host`, `active` rows only).

### 9.1 One-time Cloudflare setup (per environment: staging zone first)
1. **Zone.** The platform zone (`storeplix.com`; staging may be a separate zone or the same zone with a staging fallback
   origin, §13). Plan with Cloudflare for SaaS available (VERIFY the custom-hostname quota of the plan against Q70:
   2–5 per paying shop).
2. **Enable Cloudflare for SaaS**: dashboard → zone → SSL/TLS → Custom Hostnames → enable (VERIFY the exact menu path;
   it has moved between dashboard versions).
3. **Fallback origin record.** Create `customers.storeplix.com` as a **proxied** (orange cloud) DNS record pointing at
   the storefront origin (A/AAAA to the load balancer, or CNAME to its hostname). Then set it as the fallback origin:
   dashboard Custom Hostnames → Fallback Origin → `customers.storeplix.com`, or
   `PUT /zones/{zone_id}/custom_hostnames/fallback_origin` `{"origin":"customers.storeplix.com"}`. Wait until the
   fallback origin status is `active`. `customers.storeplix.com` is also `DOMAINS_CNAME_TARGET` (contract default
   `customers.{PLATFORM_DOMAIN}`), so one record is both the merchants' CNAME target and the fallback origin. If ops
   prefers a separate origin record (e.g. `fallback-origin.storeplix.com`), keep `customers.storeplix.com` as a proxied
   CNAME to it; `DOMAINS_CNAME_TARGET` stays `customers.storeplix.com` either way.
4. **SSL mode Full (strict)** for the zone, with a Cloudflare **Origin CA certificate** on the origin Nginx covering
   `customers.storeplix.com` and `*.storeplix.com`. Custom hostnames reach the origin with SNI/Host = the merchant's
   hostname (VERIFY: whether the origin sees the custom hostname or the fallback origin as SNI; Nginx must serve the
   Origin CA certificate as `default_server` either way).
5. **Origin Nginx** (DOMAIN-INFRASTRUCTURE §5): the storefront server block is the `default_server` (any `Host`), and
   accepts traffic **only from Cloudflare IP ranges** (`allow` the published IPv4/IPv6 lists, `deny all`; refresh the
   lists from `https://www.cloudflare.com/ips-v4` / `ips-v6` on every deploy). `set_real_ip_from` the same ranges with
   `real_ip_header CF-Connecting-IP`, so `X-Forwarded-For` (and the storefront's per-shopper limiter, S37) sees the
   shopper, not Cloudflare. Keep the existing rules: `X-Forwarded-Host` overwritten with `$host`, `X-Storefront-*`
   request headers blanked.
6. **API token** (Cloudflare → My Profile → API Tokens → Create custom token):
   - Permissions: **Zone → SSL and Certificates → Edit** (custom hostnames create/read/delete live under it) — VERIFY;
     add **Zone → Zone → Read** only if certification shows list calls need it. Nothing else (no DNS edit, no account
     permissions).
   - Zone resources: **Include → Specific zone → the SaaS zone** only.
   - Client IP filtering: the API/worker egress IPs if they are static. TTL: none, rotated yearly (§9.6).
   - Store it in the secret manager as `CLOUDFLARE_API_TOKEN`; the zone id (zone overview page) as `CLOUDFLARE_ZONE_ID`.

### 9.2 Environment (web, every queue worker, scheduler)
| Key | Production | Notes |
|---|---|---|
| `DOMAINS_FAKE` | **`false`** | `true` with `APP_ENV=production` → the API refuses to boot (P6-13) |
| `CLOUDFLARE_API_TOKEN` | secret manager | Required in production. Boot does not check it (build steps run without secrets); when empty, every domain check fails with `provider_error` and logs `domains.provider_not_configured`, so check the logs after deploy. Never logged, never in a response, `last_check` or audit |
| `CLOUDFLARE_ZONE_ID` | the SaaS zone id | Required in production |
| `CLOUDFLARE_API_BASE` | default `https://api.cloudflare.com/client/v4` | config only |
| `DOMAINS_CNAME_TARGET` | `customers.storeplix.com` | Shown to merchants; changing it later breaks every merchant's CNAME |
| `DOMAINS_ASK_KEY` | 32+ random chars, secret manager (`openssl rand -hex 32`) | Empty → the `ask` endpoint always answers 401 |
| `DOMAINS_VERIFY_WINDOW_HOURS` / `_SSL_WINDOW_HOURS` / `_EXPIRE_AFTER_DAYS` / `_RECLAIM_AFTER_DAYS` | 72 / 24 / 7 / 7 (defaults) | |
| `PLATFORM_DOMAIN` | `storeplix.com` | Its subdomains are reserved (P6-5) |

DoH resolvers (`domains.doh`: `https://cloudflare-dns.com/dns-query`, `https://dns.google/resolve`) are config, not env:
the API and `queue-domains` hosts need outbound HTTPS to both and to `api.cloudflare.com`. Nothing else is called;
the API never connects to a merchant's hostname.

### 9.3 Processes and schedule
| Process / command | Schedule | Notes |
|---|---|---|
| `queue-domains`: `php artisan queue:work redis --queue=domains --tries=3 --timeout=90 --sleep=1` | worker, 1+ | `CheckDomainJob` (60 s job timeout), `DeleteProviderHostnameJob` (5 tries with backoff). Add it to the §1 process list |
| `domains:check` | scheduler, every minute, no overlap | Discovery on `pgsql_admin` (≤ 500 due rows), one job per row on `domains` |
| `domains:reconcile-provider` | scheduler, daily 03:30 Asia/Dhaka (cloudflare driver only) | Deletes Cloudflare custom hostnames older than 1 h that no row references. `--dry-run` lists them only |
| `domains:suspend {hostname} --reason=` / `domains:reinstate {hostname}` | by hand | §9.5 |
| `domains:update-psl` | by hand, monthly | Refreshes `apps/api/resources/data/public_suffix_list.dat`; commit the result (CI never downloads it) |

**Reading the reconcile output:** each line is a provider hostname id + hostname + created time + the action
(`deleted`, `would delete` with `--dry-run`, or `kept: referenced`). A non-zero orphan count every day means removals
are not reaching Cloudflare: check `queue-domains` and failed `DeleteProviderHostnameJob` rows (`php artisan
queue:failed`). **After any database restore** run `domains:reconcile-provider --dry-run` first: a restored DB may lack
rows that still have live, paying merchants on Cloudflare.

### 9.4 The `ask` endpoint (6.5, future Caddy on-demand TLS)
`GET /api/v1/internal/domains/allowed?domain={host}&key={DOMAINS_ASK_KEY}` → 200 `{data:{allowed:true}}` for a
`verified` / `ssl_provisioning` / `active` custom host or an `active` platform host of a non-suspended store; 404
`domain_not_allowed` (unknown, pending, malformed, suspended — byte-identical bodies); 401 without the right key; 429
above 1 200/min per IP. Phase 6 does **not** deploy Caddy; Cloudflare issues certificates. The endpoint exists so a
later Caddy (or an allowlist check) can ask before issuing:
```
{
  on_demand_tls {
    ask http://<internal-api-host>:8000/api/v1/internal/domains/allowed?key=<DOMAINS_ASK_KEY>
  }
}
```
(Caddy appends `domain=`; VERIFY the exact Caddy version's `ask` semantics when Caddy is adopted.)
- **Internal network only.** The public load balancer / Nginx must not route `/api/v1/internal/*` (answer 404 there).
  The reference `infrastructure/nginx/conf.d/api.conf` allows the location only from loopback and RFC 1918 ranges.
- **The key is in the query string**, so no access log may record it: the reference Nginx location has
  `access_log off`; any LB or APM in front must drop the query for this path. Laravel logs the path only.
- Smoke test from an internal host: no key → 401; `domain=unknown.example` → 404; the platform subdomain of a live
  shop → 200.

### 9.5 Operating
- **Suspend one hostname** (phishing, abuse, legal): `php artisan domains:suspend shop.acme.com --reason="ticket 123"`.
  The host stops routing at once (resolver cache forgotten, storefront revalidated); if it was primary the store falls
  back to its platform subdomain; the Cloudflare hostname is kept (so a reinstate is quick). Merchants cannot undo it.
  `php artisan domains:reinstate shop.acme.com` re-checks DNS now. Suspending the whole store (`stores.status`) needs no
  domain command.
- **A merchant says "stuck on Securing"**: `ssl_provisioning` polls every 2 min for 1 h then every 15 min, and fails
  after 24 h (`ssl_timeout`). Look at the Cloudflare dashboard custom hostname (certificate validation errors) — the
  usual cause is a CAA record on the merchant's domain that excludes Cloudflare's CAs, or the merchant's own Cloudflare
  proxy (orange cloud) in front of the CNAME (`cname_mismatch`: tell them to switch it to "DNS only").
- **Apex domains** work only with CNAME flattening / ALIAS at the merchant's DNS (Q75); no A-record IPs are handed out.

### 9.6 Staging certification (PHASE-6-CONTRACT §13; blocker for closing Phase 6)
Needs from the PO (Q69): the staging zone with Cloudflare for SaaS, its zone id, a token per §9.1.6, a fallback
origin reachable from Cloudflare (the staging storefront), and a test domain with DNS access (plus one apex with CNAME
flattening if Q75 is to be certified).
1. Staging API, `queue-domains` and scheduler with `DOMAINS_FAKE=false`, `CLOUDFLARE_*` set, `APP_ENV=staging`.
2. Boot check: start once with `CLOUDFLARE_ZONE_ID` empty and `APP_ENV=production` on a scratch container → refuses.
3. As a Starter test shop add `cert-{date}.<test domain>`; publish the TXT and CNAME shown in the dashboard; wait.
   Expected: `pending_verification → verified → ssl_provisioning → active` without "Check now". Record each transition
   time and the raw Cloudflare `status` / `ssl.status` sequence (VERIFY the status lists in contract §5.2).
4. `curl -vI https://cert-….<test domain>/` → valid certificate for that host (issuer, SAN), 200 from the storefront.
5. Make it primary → `https://<slug>.staging-platform-domain/x?y=1` answers 308 to `https://cert-…/x?y=1`.
6. Duplicate create: add the same hostname to a second test shop after releasing it (reclaim path) → the driver
   adopts / reports the duplicate (VERIFY the Cloudflare error code).
7. Remove the domain → the custom hostname disappears from Cloudflare within one `queue-domains` run (dashboard / `GET
   /zones/{zone}/custom_hostnames?hostname=`).
8. Create a hostname by hand in the dashboard, wait > 1 h, run `domains:reconcile-provider --dry-run` (listed) then
   without `--dry-run` (deleted).
9. Apex with flattening (if available): A set ⊆ the target's A set passes (VERIFY P6-3).
10. Re-record `apps/api/tests/Fixtures/domains/cloudflare/*.json` with `"_source": "staging-YYYY-MM-DD"` (ids and the
    token redacted), resolve every VERIFY in the contract, and run `tests/e2e/specs/phase6.cloudflare.spec.ts`
    (manual dispatch only) once it exists.

### 9.7 Rollback
- **Application rollback** (previous image): the Phase 6 migrations are additive; the previous release ignores the new
  columns. Existing custom hostnames keep routing through Cloudflare (the old resolver serves `active` rows), but
  nothing checks them any more: re-deploy Phase 6 within days, or run `domains:suspend` on hosts that must stop.
- **Stop new connections without a deploy**: there is no runtime flag; remove `custom_domain` from the plans
  (`plan_features`) — adding a domain then answers 402, existing domains keep working (Q71).
- **Cloudflare misconfiguration** (fallback origin wrong, token revoked): domains in `ssl_provisioning` time out after
  24 h, `active` ones keep serving while Cloudflare still has them. Fix the token/fallback origin first; then merchants
  press "Check now" (failed rows go back to `pending_verification` with a fresh 72 h window).
- **Never** set `DOMAINS_FAKE=true` in production (refused at boot) and never run `domains:reconcile-provider` without
  `--dry-run` right after a database restore (§9.3).
- **Leaving Cloudflare for SaaS**: delete custom hostnames only through the app (remove / reconcile), never by disabling
  the feature on the zone while merchants still point at `customers.storeplix.com`: every custom domain would go dark
  at once.

## 10. Platform billing (Phase 7)

Sources: PHASE-7-CONTRACT §1 (P7-4, P7-7–P7-14, P7-20), §4, §6.2, §12, §13; ADR 0008 (amended); ADR 0007. Owner: QA
(ARCH reviews). **VERIFY** lines are provider details the public docs don't settle; the §13 certification run resolves
them. Until then treat them as the expected setup.

How it fits together: merchants pay Storeplix with **Storeplix's own** bKash PGW and SSLCommerz merchant accounts
(never a merchant's `payment_gateway_accounts`). An invoice is paid only after a server-side provider answer (bKash
Execute/Query, SSLCommerz Validation API) with the exact amount, `BDT` and our payment id as reference. Browser returns
and the SSLCommerz IPN only trigger that check. Renewals are manual: an invoice 7 days before period end, `past_due`
for 7 days after it, then the shop drops to Free (nothing is deleted; custom domains above the plan are detached).

### 10.1 Environment (web, every queue worker, scheduler)
| Key | Production | Notes |
|---|---|---|
| `BILLING_FAKE` | **`false`** | `true` with `APP_ENV=production` → the API refuses to boot; `/dev/billing/*` and `/dev/fake-billing-gateway/*` are never registered in production |
| `BILLING_GATEWAY_MODE` | `live` | `sandbox` for staging and certification. bKash live stays unavailable until `BKASH_LIVE_BASE_URL` is set (as 5b) |
| `BILLING_BKASH_APP_KEY`, `_APP_SECRET`, `_USERNAME`, `_PASSWORD` | secret manager | Platform bKash PGW. Empty → bKash is not offered (`meta.providers`), `pay` answers 422 `billing_gateway_unavailable` |
| `BILLING_SSLCOMMERZ_STORE_ID`, `_STORE_PASSWD` | secret manager | Platform SSLCommerz. `store_passwd` also verifies the IPN `verify_sign` |
| `BILLING_VAT_RATE_BPS` / `BILLING_VAT_BIN` / `BILLING_SELLER` | 1500 / company BIN / legal name + address | Printed on invoice PDFs (Q82: accountant sign-off before go-live) |
| `BILLING_OPS_EMAIL` | ops mailbox | Duplicate and mismatched platform payments (money taken without service) |
| `BILLING_GRACE_DAYS` / `_RENEWAL_LEAD_DAYS` / `_DOMAIN_GRACE_DAYS` / `_PAYMENT_HOLD_MINUTES` / `_CHANGE_INVOICE_TTL_HOURS` | 7 / 7 / 7 / 30 / 24 (defaults) | config `billing.php` |
| `MERCHANT_APP_URL` | `https://app.storeplix.com` | The only redirect target after a billing return (`/settings/plan?payment=…`) |
| `PUBLIC_API_URL` | `https://api.storeplix.com` | Base of the signed return URLs and of the IPN URL |

Platform credentials are never stored in the database, never in a response, a log line or a payment's `raw` column.
Rotating them: update the secret manager, restart web + `queue-billing` + scheduler; the cached bKash grant token
(`billing:bkash:token:{fingerprint}`, global cache) is keyed by the credentials and expires on its own.

### 10.2 Provider panels (one-time, per environment)
- **SSLCommerz** merchant panel → IPN settings: `{PUBLIC_API_URL}/api/v1/billing/webhooks/sslcommerz` (POST). This is
  the platform IPN, separate from the merchants' 5b IPN URLs. VERIFY: `product_profile: non-physical-goods` with
  `shipping_method: NO` and no `ship_*` fields is accepted.
- **bKash** has no usable IPN: `billing:reconcile-payments` queries pending payments every 5 minutes. Ask bKash for the
  live base URL and whitelist the API egress IPs if they require it (VERIFY).

### 10.3 Processes and schedule
| Process / command | Schedule | Notes |
|---|---|---|
| `queue-billing`: `php artisan queue:work redis --queue=billing --tries=3 --timeout=150 --sleep=1` | worker, 1+ | `ProcessSubscriptionJob` (one per due tenant, unique 10 min), `ReconcileBillingPaymentJob`, `ProcessBillingIpn`. Add it to the §1 process list |
| `billing:run` | scheduler, hourly, no overlap | Discovery on `pgsql_admin` (≤ 1 000 due tenants): trial end → Free, change-invoice expiry, renewal invoices + reminders, period end, `past_due`, expiry to Free, custom-domain detachment. Replaces `subscriptions:end-trials` (alias kept) |
| `billing:reconcile-payments` | scheduler, every 5 min | Pending payments older than 2 min (and failed/cancelled ones < 48 h old) are queried; past the 30-min hold → `cancelled` |
| Invoice PDFs | `documents` queue (`queue-documents` + Gotenberg, §5) | Rendered after paid/void, cached on the private disk under the tenant prefix |
| Billing mails | `notifications` queue | Owner only |

### 10.4 Ops commands (no super-admin UI until Phase 8.1)
Every command writes an `audit_logs` row (`actor_type: system`) with `--reason`, and needs `--force` in production.
- `php artisan billing:show {tenant}` — subscription, open invoice, last payments (no secrets). Start here.
- `php artisan billing:mark-paid {invoice} --reference="bank txn 123" --reason="ticket 456"` — bank transfer or a
  support case; creates a `manual` payment and applies it like a verified one (plan change / renewal).
- `php artisan billing:void {invoice} --reason=` — void an open invoice.
- `php artisan billing:extend {tenant} --days=7 --reason=` — move `current_period_end` (and `trial_ends_at` while
  trialing) forward, e.g. after a provider outage.
- `php artisan billing:change-plan {tenant} {plan} --interval=month --reason=` — comp plan, no invoice.

### 10.5 Operating
- **"I paid but I'm still on Free"**: `billing:show {tenant}`. A `pending` payment is re-queried by the reconciler
  within 5 minutes; a `failed` one with `failure_code` `amount_mismatch` / `currency_mismatch` / `reference_mismatch`
  means money was taken without service: refund it in the provider panel (Q89) or `billing:mark-paid` the invoice if
  the customer prefers service. A late success after the invoice was voided reactivates the plan from the payment date
  on its own (P7-14).
- **Duplicate payment** (`is_duplicate = true`, ops mail): refund it in the provider panel within 7 days (Q89). There
  is no API refund and no credit balance.
- **Provider outage**: payments stay `pending` and are reconciled later; extend affected shops with `billing:extend`
  if a renewal deadline passes during the outage.
- **Custom domain detached by the plan** (`failure_code: plan_limit`): the merchant upgrades, then presses "Check now"
  on the domain (re-check is 402 until the plan allows it).

### 10.6 Certification (PHASE-7-CONTRACT §13; blocker for closing Phase 7)
Needs from the PO (Q90, Q82): Storeplix's bKash PGW sandbox credentials and SSLCommerz sandbox `store_id` /
`store_passwd`, the company's legal name, address and VAT BIN.
1. Staging API, `queue-billing`, `queue-documents` and the scheduler with `BILLING_FAKE=false`,
   `BILLING_GATEWAY_MODE=sandbox`, the sandbox credentials, and `PUBLIC_API_URL` = a public HTTPS tunnel/host.
2. Register the IPN URL (§10.2) in the SSLCommerz sandbox panel.
3. Boot check on a scratch container: `APP_ENV=production BILLING_FAKE=true` → refuses.
4. With a fresh shop: upgrade Free → Starter with bKash sandbox → `paid`; again with SSLCommerz → `paid`; an SSLCommerz
   IPN arriving before the browser return (close the tab on the provider page) → `paid` once; a cancelled payment →
   `cancelled`, plan unchanged; a renewal paid during `past_due` (use `billing:extend` with negative days on staging
   only, or wait).
5. Record `apps/api/tests/Fixtures/billing/{bkash,sslcommerz}/*.json` with `"_source": "sandbox-YYYY-MM-DD"` (secrets
   and tokens redacted), resolve every VERIFY in the contract and here, and write
   `tests/e2e/specs/phase7.billing.sandbox.spec.ts` (manual dispatch only, never in CI).

### 10.7 Rollback
- **Application rollback**: the Phase 7 migrations are additive; the previous release ignores the new tables and
  columns but also stops running `billing:run`, so renewals, `past_due` and expiries pause. Paid invoices stay paid.
  Re-deploy within days or extend affected shops afterwards.
- **Stop taking payments without a deploy**: clear the platform credentials of one provider (it disappears from the
  pay dialog) or both (`pay` answers 422 `billing_gateway_unavailable`; plans can still be quoted and scheduled).
- **Never** set `BILLING_FAKE=true` in production (refused at boot) and never mark an invoice paid by editing the
  database: use `billing:mark-paid` so the plan change, audit and receipt happen.

## 11. Super admin, impersonation and suspension (Phase 8.1)

Sources: PHASE-8-1-CONTRACT §1–§4, §11; ADR 0015; SECURITY T32, T11. Owner: QA (ARCH reviews).

How it fits together: platform staff sign in to the super-admin app (`ADMIN_APP_URL`) with password **and** TOTP
(switchable, §11.7; always on in production). An
admin session never works on merchant routes and a merchant session never works on `/api/v1/admin/*`. Every admin write
needs a reason and leaves an `audit_logs` row with the platform actor; the merchant sees it as "Store Plix support".
Impersonation is read-only, 15 minutes at most, and audited at start and end on the shop's log.

### 11.1 Environment (web, every queue worker, scheduler)
| Key | Production | Notes |
|---|---|---|
| `ADMIN_APP_URL` | `https://admin.storeplix.com` | Invitation links. Must also be in Sanctum stateful domains and CORS |
| `ADMIN_EMAIL_DOMAINS` | `storeplix.com` (default) | Comma list. Staff outside it can't sign in or be invited. Empty only in local/testing |
| `ADMIN_IP_ALLOWLIST` | office/VPN egress CIDRs, or empty | Applies to `/admin/*` and to `POST /auth/impersonation`. Blocked requests are audited once per hour per IP |
| `ADMIN_SESSION_IDLE_MINUTES` / `ADMIN_SESSION_ABSOLUTE_HOURS` | 30 / 12 | Admin sessions only; merchant sessions keep their own limits |
| `IMPERSONATION_MINUTES` | 15 | Capped at 15 in code |
| `IMPERSONATION_TICKET_SECONDS` | 60 | Single-use ticket in the URL fragment; never logged or stored in plain text |
| `ADMIN_TWO_FACTOR_REQUIRED` | `true` (or unset) | Default for staff two-step sign-in when no super admin has stored a value (§11.7). Unset = false only when `APP_ENV=local`, true everywhere else. **Never `false` in production or staging** |

### 11.2 Processes and schedule
| Command | Schedule | Notes |
|---|---|---|
| `admin:close-impersonations` | scheduler, every 5 min, no overlap | Active sessions past `expires_at` → `ended` (`ended_by: expiry`) with the tenant audit row; unused tickets → `expired` |
| `admin:check-suspensions` | scheduler, hourly, no overlap | Repairs a store whose suspension doesn't match its tenant (crash between the two writes). The tenant status wins; each fix logs a warning. Repeated warnings = investigate |

### 11.3 First super admin (new environment)
There is no sign-up for staff. The first one is granted from the console; everyone after is invited from **Team**.
1. The person registers a normal account (merchant sign-up) with an `ADMIN_EMAIL_DOMAINS` address, or already has one.
2. `php artisan platform:grant someone@storeplix.com super_admin --reason="initial super admin, ticket 123" --force`
   (creates nothing: the user must exist; re-enables a disabled staff member).
3. They sign in at `ADMIN_APP_URL`, enrol TOTP (QR or manual key) and store the 10 recovery codes.
4. Invite the rest from **Team** (roles `super_admin`, `billing`, `support`, `read_only`). Keep at least two super
   admins: the API refuses to remove or demote the last active one (409 `last_super_admin`).

### 11.4 Break glass
Every `platform:*` command writes an audit row with `actor_type: system` and the `--reason` (5–500 chars), and needs
`--force` in production. Run them from a bastion shell, never from a merchant-facing host.
- **Lost authenticator / used all recovery codes**: verify the person out of band (video call + a second super admin),
  then `php artisan platform:reset-2fa {email} --reason="…"`. Clears TOTP and recovery codes and ends their admin
  sessions; they enrol again at next sign-in. A super admin can do the same from Team without the console.
- **Locked out** (5 wrong codes): wait 15 minutes; the lock clears on its own. Repeated locks on one account = treat as
  an attack, reset 2FA and rotate the password.
- **Revoke a staff member** (leaver, compromise): `php artisan platform:revoke {email} --reason="…"` (or Disable/Remove
  in Team). Ends their admin sessions and any impersonation at its next request. Their merchant memberships, if any,
  are untouched. On a suspected compromise also: check `/audit-log` filtered by that actor for the last 30 days.
- **Kill a live impersonation**: Impersonations → Revoke (super admin). The merchant tab shows "Impersonation ended"
  at its next request.

### 11.5 Suspension procedure
Suspend only with a reason code and a ticket reference; the shop owner sees "Your shop is suspended · Contact Store Plix
support" and every storefront host answers the "temporarily unavailable" page (HTTP 503, `noindex`, `Retry-After`).
1. Merchants → the shop → **Suspend**; choose the reason code, write the reason, type the shop name to confirm, choose
   whether to notify the owner. Nothing is deleted.
2. In-flight payments still settle: bKash/SSLCommerz callbacks and courier webhooks keep working for a suspended shop;
   new carts and checkouts are refused.
3. **Reactivate** restores the store's previous status (`draft` → Coming soon again, `active` → live). Storefront
   caches are revalidated on both actions.
4. If a shop looks half-suspended (dashboard blocked but storefront live, or the reverse), run
   `php artisan admin:check-suspensions` and check the log line it writes.

### 11.6 Impersonation (support)
- Start from the shop (or "Impersonate shop" in the top bar) with a reason and an optional ticket ref; it opens the
  merchant dashboard in a new tab with the amber frame and a countdown. Writes are refused (403
  `impersonation_read_only`).
- One impersonation replaces any merchant session in that browser profile. Use a separate browser profile for support
  work if you are also a merchant.
- Exit ends the session at once; otherwise it ends after 15 minutes. Start and end are on the shop's audit log and in
  the merchant's Activity log as "Store Plix support".

### 11.7 Staff two-step sign-in on/off (PHASE-8-1 amendment A1, Q231)
One platform setting, `staff_two_factor_required`, decides whether staff need TOTP after their password.
- **Effective value** = the value a super admin stored (table `platform_settings`), else the environment default:
  `ADMIN_TWO_FACTOR_REQUIRED`, and when that is unset, **off only for `APP_ENV=local`**, on for production, staging
  and testing. Super admin → **Platform settings → Security** shows the value, the environment default and whether it
  comes from the stored setting or the default.
- **Production must keep it on.** Leave `ADMIN_TWO_FACTOR_REQUIRED` unset or `true`, and do not switch it off in the
  UI. Switching it off outside local is allowed only as a short, ticketed emergency (e.g. TOTP provider/time-sync
  outage locking out every staff member); switch it back on as soon as the incident ends.
- **Turn it on/off (UI)**: sign in as a super admin → Platform settings → Security → toggle "Require two-step sign-in
  for platform staff" → confirm with your current password. Takes effect at the next sign-in (existing sessions are not
  ended). Staff who already enrolled keep their authenticator and are asked for it again once it is back on; staff who
  never enrolled are sent through enrolment at their next sign-in.
- **Turn it on without the UI** (suspected staff compromise, no trusted super admin available): a stored value wins over `ADMIN_TWO_FACTOR_REQUIRED`, so changing the
  env alone does not help while a `false` row exists. On a ticket, from a bastion shell with the admin DB role, delete
  the `staff_two_factor_required` row from `platform_settings` (the env default, on outside local, applies again), then
  clear the application cache so the cached `PlatformSettings` value is dropped. Record who did it on the ticket.
- **Audit**: every change writes `admin.settings_updated` `{key, from, to}`; turning it off outside local is flagged
  `meta.risk: "high"`. Review `/audit-log` filtered by action `admin.settings_updated` after any incident; super admins
  see a persistent banner "Two-step sign-in is off for platform staff" while it is off outside local.
- **Local development**: off by default so `php artisan serve` + the super-admin SPA need only a password. The E2E
  stack sets `ADMIN_TWO_FACTOR_REQUIRED=true` so the TOTP specs keep running.

## 12. Platform analytics (Phase 8.2)

Sources: PHASE-8-2-CONTRACT §1 (P82-1 – P82-20), §4, §11; ADR 0016. Owner: QA (ARCH reviews).

How it fits together: the scheduler runs `analytics:aggregate` **hourly at :20 Asia/Dhaka** (in-process, no queue job,
`withoutOverlapping`, `onOneServer`). The first run after Dhaka midnight (00:20) snapshots the day that just closed into
`tenant_daily_metrics` (one row per shop) and `platform_daily_metrics` (one row per day), then restates orders/GMV for
the 35 days before it. Later runs find nothing missing and exit in under a second; they are the catch-up if 00:20
failed. Every super-admin analytics page reads only these tables; "Data as of {day} · updated {time}" in the UI is
`meta.as_of` / `meta.computed_at`.

### 12.1 Environment (web and scheduler)
| Key | Default | Notes |
|---|---|---|
| `ANALYTICS_TIMEZONE` | `Asia/Dhaka` | Day boundaries for every metric. Don't change once data exists |
| `ANALYTICS_RESTATE_DAYS` | `35` | Orders/GMV of older days are frozen |
| `ANALYTICS_CATCHUP_DAYS` | `7` | Missing days older than this are never snapshotted from current state; only the backfill fills them |
| `ANALYTICS_TRIAL_CONVERSION_DAYS` | `7` | A payment up to 7 days after the trial ended still counts as trial → paid |
| `ANALYTICS_CACHE_SECONDS` | `3600` | Response cache; a new run changes the cache key, so no manual flush is needed |

No queue or worker change. The scheduler process needs `pgsql_admin` credentials (it already has them for billing).
`POST /api/v1/dev/analytics/aggregate` exists only with `APP_ENV` `local`/`testing`; a production route list must not
show `/dev/analytics/*` (S90).

### 12.2 First deploy: backfill once
History before the deploy is reconstructed once (Q110). Flows (orders, GMV) are exact; stocks (plan, MRR) are rebuilt
from **paid invoices** and labelled `source = backfill` (comp plans, past-due grace and suspension history can't be
known and count as not paying / active).
1. Deploy, migrate, let the scheduler produce the first `nightly` row (next 00:20 Dhaka), or run
   `php artisan analytics:aggregate` once by hand for yesterday.
2. Find the start: `select min(created_at at time zone 'Asia/Dhaka')::date from tenants;` (as `storeplix_admin`).
3. `php artisan analytics:backfill --from=<that date> --force` (default `--to` = the day before the first `nightly`
   row). It prints a per-month summary; it refuses to overwrite `nightly`/`late` rows. Expect minutes, not hours
   (one transaction per day, 300 s statement timeout each).
4. Check: `/revenue` 12 months shows bars back to the start; `meta.data_starts_on` = that date.

### 12.3 Re-running a day
- **Flows only (safe, any time):** `php artisan analytics:aggregate --date=YYYY-MM-DD` (or `--from= --to=`). Re-runs
  restate orders/GMV and `computed_at`; they never change a stored plan, status or MRR (stocks are insert-only).
  Use after fixing an order-data incident inside the 35-day window.
- **A missing day within 7 days:** the same command fills it from **current** state (`source = late`), or just wait
  for the next hourly catch-up.
- **A missing day older than 7 days:** the command exits 1 with "use analytics:backfill"; run
  `php artisan analytics:backfill --from=D --to=D --force` (approximate stocks, `source = backfill`).
- **Wrong stocks for a day** (e.g. a bug in the snapshot query): `php artisan analytics:aggregate --date=D
  --rebuild-stocks --force` replaces the stocks with the invoice reconstruction. This loses comp/past-due/suspension
  detail for that day; record why in the incident ticket.
- A day ≥ today (Dhaka) is refused in production: an unclosed day has no end-of-day state.

### 12.4 Reading `source`
| `source` | Meaning | Trust |
|---|---|---|
| `nightly` | Snapshot taken before 06:00 Dhaka the next morning | Exact end-of-day state (± 20 min of activity) |
| `late` | Snapshot taken after 06:00 (the night run failed, a later catch-up made it) | Current state at the time of the run; may include the next morning's upgrades/cancellations |
| `backfill` | Reconstructed from invoices | Approximate stocks, exact flows |

The platform row carries the worst source of its tenant rows. Many `late` days in a row = the 00:20 run is failing;
see 12.5. Query: `select day, source, computed_at from platform_daily_metrics order by day desc limit 14;`.

### 12.5 When the catch-up logs `analytics.aggregate_failed`
The log line carries the day. The whole day was rolled back (one transaction), so no partial row exists; the next
hourly run tries again.
1. Read the exception in the same log entry. Typical causes and fixes:
   - **Assertion failed** (partition `active ≠ paying + trialing + comp + free`, or MRR ≠ Σ by plan): a data bug, not
     an infrastructure one. Do **not** re-run with `--force`. Find the tenant (a subscription in an unexpected status,
     a plan without a price), fix the data or the code, then run `analytics:aggregate --date=D`.
   - **`statement_timeout` (300 s)**: check for lock contention or a missing index (`orders(placed_at)`,
     `billing_invoices(tenant_id, paid_at) where status = 'paid'`); re-run by hand off-peak.
   - **Permission denied / connection refused**: the scheduler lost `pgsql_admin` credentials (§2.4).
2. If the failure lasts more than 7 days the day falls out of the catch-up window: fill it with the backfill (12.3)
   and note in the incident that the day's stocks are approximate.
3. The dashboard keeps showing the last good `as_of` meanwhile ("Data as of …" stops moving). No data is wrong, only
   stale.

### 12.6 Rollback
The tables are additive. Rolling back the release only stops the scheduler entry and hides the pages; keep the tables
(forward-only migrations). Restoring the release later: the hourly catch-up fills up to 7 missing days, the backfill
anything older.

---

## 13. Observability (Phase 9a)

Sources: PHASE-9A-CONTRACT §3–§8, §10.4 (P9A-1 – P9A-34), ADR 0031, OPEN-QUESTIONS Q370–Q392. Owner: INFRA (this
section), API (metrics, health, alerts, incidents).

How it fits together: every API, worker, scheduler and storefront line is one JSON object on stdout/stderr with a
`request_id` (also returned as `X-Request-Id` on every response and written by nginx as `rid=`). With the compose
**`observability` profile** on, Grafana Alloy ships those lines to Loki (labels `service` and `level` only), Prometheus
scrapes the API's `GET /api/v1/internal/metrics` through the internal nginx listener `:8001` plus node, postgres and
redis exporters, and Alertmanager emails (and optionally calls one webhook) when a rule in
`infrastructure/observability/prometheus/rules/storeplix.rules.yml` fires. Independently of the profile, the API's
scheduler runs `health:check` and `alerts:evaluate` every minute; that path feeds super admin → **Integration health**
and opens incidents automatically, so the screens work with the profile off. Errors go to a Sentry-compatible
endpoint when a DSN is set.

### 13.1 Enabling the profile
Local:
```bash
# .env (from infrastructure/docker/.env.example): METRICS_TOKEN set (>= 32 chars), GRAFANA_ADMIN_PASSWORD set,
# optionally OBSERVABILITY_PROMETHEUS_URL=http://prometheus:9090 and OBSERVABILITY_GRAFANA_URL=http://localhost:3011
docker compose --profile observability up -d
docker compose --profile observability ps        # prometheus, alertmanager, grafana, loki, alloy, 3 exporters
```
- Grafana http://localhost:3011 (admin / `GRAFANA_ADMIN_PASSWORD`; anonymous access and sign-up are off), Prometheus
  http://localhost:9090, Alertmanager http://localhost:9093, Loki http://localhost:3100. All bound to 127.0.0.1.
- Alert mail goes to Mailpit (http://localhost:8025) by default.
- `docker compose up` without the profile starts none of these. `docker compose --profile observability down` stops
  them; their data stays in the `prometheus_data`, `loki_data`, `grafana_data`, `alertmanager_data`, `alloy_data`
  volumes. Never use `down -v` on the dev stack: it also deletes `pgdata`.
- After changing `METRICS_TOKEN`, recreate both sides: `docker compose up -d api scheduler prometheus` (13.5).

Production placement (**Q390, default in effect**): the profile runs on a **separate small VM** (2 vCPU, 4 GB, 50 GB
disk is plenty at launch, 13.8) so monitoring survives an app-host failure. Differences from the local stack:
- Prometheus targets: copy `prometheus.yml` and replace the compose names with private addresses (`nginx:8001` → each
  app host's private IP `:8001`, `node-db` → the DB host's node-exporter, `postgres`/`redis` → the exporters that run
  next to them). Port 8001 must be open **only** to the monitoring VM (security group / firewall); never on the
  public load balancer (P9A-13).
- Alloy runs on **every app host** (it reads that host's Docker socket) and pushes to the monitoring VM's Loki over the
  private network (`loki.write` URL). Loki, Prometheus, Alertmanager and Grafana listen on the private interface only;
  staff reach Grafana over VPN or `ssh -L 3011:127.0.0.1:3011 <monitoring-vm>`. Set `OBSERVABILITY_GRAFANA_URL` to the
  URL staff actually use, else the button stays hidden.
- `OBSERVABILITY_PROMETHEUS_URL=http://<monitoring-vm-private-ip>:9090` on the scheduler, so the in-app `db_cpu` rule
  has data.
- Alertmanager: real SMTP (`ALERTMANAGER_SMTP_*`, `ALERTMANAGER_SMTP_REQUIRE_TLS=true`), `ALERTMANAGER_EMAIL_TO` = the
  on-call list (Q388), optional `ALERTMANAGER_WEBHOOK_URL`.

### 13.2 Environment
App (web, every worker, scheduler — one env block, see §4):

| Key | Default | Notes |
|---|---|---|
| `LOG_STACK` | `single` (`json` in compose and production) | `json` = one object per line on stderr (P9A-3) |
| `REDIS_OBSERVABILITY_DB` | `2` | Metrics counters and 1-minute windows (TTL 2 h) |
| `METRICS_TOKEN` | empty (route answers 404) | >= 32 chars in production (boot refuses shorter); same value as Prometheus' token file |
| `OBSERVABILITY_NODE_ID` | hash of the hostname | Row key of the readiness DB probe |
| `OBSERVABILITY_API_READY_URL` / `_STOREFRONT_HEALTH_URL` / `_MERCHANT_DASHBOARD_URL` | compose service URLs | Internal probe targets of `health:check` (env only, never input) |
| `OBSERVABILITY_PROMETHEUS_URL` | empty → `db_cpu` shows No data | Prometheus base URL for the in-app `db_cpu` rule |
| `OBSERVABILITY_DB_CPU_QUERY` | node-exporter CPU % for `job="node-db"` | Change only if the DB host's job is named differently |
| `OBSERVABILITY_ONCALL_EMAILS` | empty → `SUPPORT_TEAM_EMAIL` | Incident opened / resolved mail (Q388) |
| `OBSERVABILITY_SENTRY_URL`, `OBSERVABILITY_GRAFANA_URL` | empty (buttons hidden) | Links on Integration health |
| `SENTRY_LARAVEL_DSN`, `SENTRY_ENVIRONMENT`, `APP_RELEASE` | empty, `APP_ENV`, `dev` | 13.6 |

SPAs / storefront (build time): `VITE_SENTRY_DSN`, `VITE_SENTRY_ENVIRONMENT`, `VITE_APP_RELEASE` (merchant dashboard and
super admin, each its own project); `SENTRY_DSN`, `NEXT_PUBLIC_SENTRY_DSN`, `SENTRY_ENVIRONMENT`,
`NEXT_PUBLIC_APP_RELEASE` (storefront). Compose maps them from `MERCHANT_SENTRY_DSN`, `ADMIN_SENTRY_DSN`,
`STOREFRONT_SENTRY_DSN` and `GIT_SHA`.

Monitoring stack: `GRAFANA_ADMIN_USER` / `GRAFANA_ADMIN_PASSWORD`, `ALERTMANAGER_SMTP_HOST` / `_PORT` / `_FROM` /
`_USERNAME` / `_PASSWORD` / `_REQUIRE_TLS`, `ALERTMANAGER_EMAIL_TO`, `ALERTMANAGER_WEBHOOK_URL` (empty = no webhook
receiver), `POSTGRES_EXPORTER_USER` / `_PASSWORD`, ports `GRAFANA_PORT` 3011, `PROMETHEUS_PORT` 9090,
`ALERTMANAGER_PORT` 9093, `LOKI_PORT` 3100. The Alertmanager config is rendered from `alertmanager.yml.tmpl` at start
into the container's `/tmp` (it contains the SMTP password); a value with a single quote breaks the YAML, so avoid
`'` in SMTP passwords.

### 13.3 Where to look first
1. **Super admin → Integration health**: what is down or degraded now, queues over threshold, alert rules firing,
   open incidents. Works without the profile. "Health data is stale" = `health:check` hasn't finished for 3 min:
   the scheduler is the problem (13.4 `scheduler_heartbeat`).
2. **Grafana → Store Plix · Logs** with the **request id**: take `X-Request-Id` from the failing response (browser
   devtools, the merchant's screenshot of an error, a Sentry event tag `request_id`, an `ApiError.requestId`) and paste
   it into the *Request id* box. You get the nginx line (`rid=`), the API lines, any queued job it dispatched (the id
   follows jobs through Laravel `Context`) and the storefront lines, in order. Add `| json` filters in Explore for
   `tenant_id`, `store_id`, `route`, `job`.
3. **Grafana → Store Plix · API & queues**: 5xx share, p95 by route, queue ages, scheduler heartbeat, the in-app alert
   rules. **Store Plix · Providers**: outcomes and p95 per provider. **Store Plix · Infrastructure**: host CPU,
   Postgres connections and transactions, Redis memory.
4. **Sentry** (when configured): the exception with stack trace, tagged `request_id`, `tenant_id`, `store_id`.
5. **Alertmanager** http://localhost:9093 (or via the tunnel): what is firing on the Prometheus path, silences.

### 13.4 Alerts
> **Moved to [ALERTS.md](ALERTS.md)** (Phase 9b, 9.6): one anchored playbook per alert — the seven 9a rules,
> `StoreplixScrapeDown`, and the backup rules `backup_stale`, `wal_archive_stale`, `restore_drill_overdue`,
> `StoreplixBackupReportMissing`. The Prometheus `runbook` annotations point there (`docs/deployment/ALERTS.md#<key>`).

Two paths, one set of thresholds (P9A-15): Prometheus → Alertmanager **mails** (sev1/sev2 also call the webhook; sev3
is mail only), and the in-app evaluator **opens an incident** in super admin (never resolves it; staff do). Thresholds:
`config/observability.php` and `storeplix.rules.yml` must stay equal (Pest parity test); change both in one PR.
Alertmanager groups by rule and component, waits 30 s before the first mail and repeats every 4 h while firing.

### 13.5 Rotating `METRICS_TOKEN`
1. `openssl rand -hex 32` into the secret manager (never into a log, a ticket or the repo).
2. Update the API env (web, workers and scheduler share one block) and restart them (rolling).
3. Update Prometheus' `METRICS_TOKEN` and recreate it (`docker compose up -d prometheus`): the entrypoint rewrites
   `/prometheus/metrics_token`. Between steps 2 and 3 scrapes get 401; under 2 minutes no alert fires.
4. Check Prometheus → Status → Targets: `storeplix-api` is UP.

### 13.6 Sentry
- Sentry hosting is **Q389 (open, default in effect)**: nothing is reported until a DSN is set. Any Sentry-compatible
  endpoint works (sentry.io or self-hosted GlitchTip).
- Create four projects (api, merchant-dashboard, super-admin, storefront). Set `SENTRY_LARAVEL_DSN` on web, workers
  and scheduler; `VITE_SENTRY_DSN` for each SPA build; `SENTRY_DSN` + `NEXT_PUBLIC_SENTRY_DSN` for the storefront.
  `VITE_*` and `NEXT_PUBLIC_*` are baked in at **build** time: rebuild the image after changing them. Browser DSNs are
  public by design; the API DSN is a secret.
- Release = git SHA (`GIT_SHA` → `APP_RELEASE` / `VITE_APP_RELEASE` / `NEXT_PUBLIC_APP_RELEASE`); environment = the
  deploy environment. No source maps are uploaded in 9a (Q392).
- In each project: data scrubbing on (default), IP addresses not stored, event retention 30 days (P9A-14).
- Smoke test after setting the API DSN: `php artisan tinker` → `\Sentry\captureMessage('sentry smoke test');` and see
  the event arrive with release and environment. Empty DSN = SDKs not initialised, no network call.

### 13.7 Exporters in production
- **postgres-exporter** connects locally as the container superuser. In production use a dedicated role:
  ```sql
  CREATE ROLE storeplix_monitor LOGIN PASSWORD '<from the secret manager>' CONNECTION LIMIT 3;
  GRANT pg_monitor TO storeplix_monitor;
  ```
  and set `POSTGRES_EXPORTER_USER=storeplix_monitor`, `POSTGRES_EXPORTER_PASSWORD`. It reads statistics only.
- **node-exporter** must run on the **database host** for `db_cpu` (job `node-db`, Q391). On managed Postgres there is
  none: `db_cpu` stays No data.
- **redis_exporter** next to Redis (or `REDIS_ADDR` pointing at the managed endpoint, with its password via
  `REDIS_PASSWORD`).

### 13.8 Retention and disk sizing (P9A-14)
| Store | Retention | Where set | Sizing rule of thumb |
|---|---|---|---|
| Loki | 14 days (336 h) | `loki.yml` `limits_config.retention_period` + compactor | ~10 % of raw log volume after compression: 50 req/s ≈ 2 GB raw/day ≈ 200–300 MB/day ≈ 4 GB for 14 days |
| Prometheus | 15 days | `--storage.tsdb.retention.time=15d` (compose) | ~1–2 bytes/sample: ~10 k series at 15–30 s ≈ 0.5–1 GB for 15 days |
| `health_samples` | 30 days | `health:prune` (daily 03:55 UTC) | small |
| Redis windows | 2 hours | key TTL | small |
| Incidents | kept | — | small |
| Sentry | project setting (30 days recommended) | Sentry | — |

Budget 20 GB for the monitoring volumes at launch and alert on the host disk (Infrastructure → *Disk used %*). Longer
retention is a later decision (Q392); don't change it ad hoc.

### 13.9 When the monitoring host is down
- Nothing user-facing breaks: the apps only write to stdout and expose one endpoint.
- Lost while it is down: Loki ingestion (Alloy retries for a while, then drops lines), Prometheus samples, and
  **paging by mail** (the Prometheus path). The in-app path keeps working: Integration health stays live and the
  evaluator still opens incidents and mails on-call (P9A-31) — check super admin while the stack is restored.
- Restore: start the VM, `docker compose --profile observability up -d`, check Prometheus targets and Grafana. Data
  volumes survive restarts; a lost disk only loses history within the retention windows.

### 13.10 Switching log shipping to Better Stack (managed alternative, Q372)
No app change: the apps keep writing JSON to stdout. Replace the `loki.write "loki"` block in
`infrastructure/observability/alloy/config.alloy` with Better Stack's Loki-compatible push endpoint (URL and source
token from Better Stack, token in an env var, never in the file), keep the `service`/`level` label rule, and stop the
`loki` service. Grafana's Loki datasource can then be removed or pointed at Better Stack.

### 13.11 Rollback
The profile is additive: `docker compose --profile observability down` removes the stack without touching the apps.
To go back to plain-text logs set `LOG_STACK=single` and restart web, workers and the scheduler. The `X-Request-Id`
header and the `:8001` listener are harmless to keep. The Phase 9a tables are forward-only (§3); the in-app health and
incident features are rolled back with the API release (§7.1).

---

## 14. Backups (Phase 9b)

Sources: PHASE-9B-CONTRACT (P9B-1 – P9B-23), ADR 0032, OPEN-QUESTIONS Q393–Q414. Owner: INFRA (image, scripts, timers,
this section, runbooks), API (report endpoints, health component, alert rules, admin reads, verify/export commands).
**Procedures: [BACKUP-RESTORE.md](BACKUP-RESTORE.md)** (setup, daily check, PITR restore, drill, tenant rows, Redis,
media) and [ALERTS.md](ALERTS.md) (`backup_stale`, `wal_archive_stale`, `restore_drill_overdue`,
`StoreplixBackupReportMissing`).

How it fits together: PostgreSQL 16 on the DB host archives WAL continuously through pgBackRest (`archive_timeout` 30 s,
async push) into an encrypted (`aes-256-cbc`) S3-compatible bucket in a separate account; systemd timers take a full
backup Sunday and a differential Monday–Saturday at 02:00 Asia/Dhaka, run `pgbackrest check` hourly and report a status
snapshot every 15 minutes. Every run, snapshot and restore drill is POSTed to the API's internal listener (`nginx:8001`,
bearer `BACKUP_REPORT_TOKEN`); the API turns them into the `backups` health component (shown when
`BACKUPS_MONITORED=true`), three alert rules and the read-only super-admin Backups page. Nothing can start a backup or
restore from the web.

### 14.1 Pinned versions
| Component | Version | Where |
|---|---|---|
| PostgreSQL base image | `postgres:16.15-alpine3.24@sha256:aa6cb33c…` (2026-11-06) | `infrastructure/docker/postgres-backup/Dockerfile` (`PG_IMAGE`) |
| pgBackRest | **2.60.0** (2026-10-18), built from the release tarball, SHA-256 checked | same Dockerfile (`PGBACKREST_VERSION`, `PGBACKREST_SHA256`) |
| `tini` (PID 1) and runtime libraries (lz4, zstd, bz2, libxml2, openssl, curl, jq, bash) | Alpine 3.24 branch, not pinned to exact apk versions (Alpine removes superseded versions from its mirrors) | same Dockerfile |
| S3-compatible server (dev/CI only) | SeaweedFS `chrislusf/seaweedfs:4.53@sha256:ccad23e1…` (2026-11-08) | `docker-compose.yml` `backup-s3` |

Why SeaweedFS: MinIO stopped publishing community images in late 2025 and `minio/minio` is no longer listed on Docker
Hub, so no tag/digest could be verified; SeaweedFS is Apache-2.0, actively released, and its S3 gateway supports what
pgBackRest uses (path-style, multipart, batch delete, versioning). Bump all pins in one PR, ≥ 14 days after release,
and let the `backup-restore` CI job prove the bump.

### 14.2 Processes and schedule (DB host)
| Unit | Schedule | Runs | Reports |
|---|---|---|---|
| `storeplix-backup-full.timer` | `Sun *-*-* 02:00:00 Asia/Dhaka` | `run-backup.sh full` (`pgbackrest backup --type=full`, expire after) | run `full` |
| `storeplix-backup-differential.timer` | `Mon..Sat *-*-* 02:00:00 Asia/Dhaka` | `run-backup.sh differential` | run `differential` |
| `storeplix-backup-check.timer` | `*-*-* *:17:00` | `run-backup.sh check` (`pgbackrest check`: WAL round trip) | run `archive_check` |
| `storeplix-backup-status.timer` | `*:0/15` | `report-status.sh` (`pgbackrest info` + `pg_stat_archiver`) | status snapshot |

All `Persistent=true` (a missed run starts at boot). Units: `infrastructure/backup/systemd/`; in the default topology
each gets a drop-in that runs the script inside the DB container (BACKUP-RESTORE §2.6). Expire runs after every backup;
`run-backup.sh expire` by hand is reported as kind `expire`. The API prunes `archive_check` runs after 90 days and
snapshots after 7 days (`backups:prune`, daily 04:05 UTC); full/differential/expire runs and drills are kept.

### 14.3 Environment
Backup host (`/etc/storeplix/backup.env`, 0600, plain `KEY=value`; pgBackRest reads `PGBACKREST_*` natively, the
rendered `/etc/pgbackrest/pgbackrest.conf` holds no secret):

| Key | Example | Notes |
|---|---|---|
| `PGBACKREST_STANZA` | `storeplix` | the `archive_command` hard-codes it |
| `PGBACKREST_REPO1_S3_BUCKET` / `_ENDPOINT` / `_REGION` / `_URI_STYLE` | `storeplix-backups-prod` / `https://…` / `ap-southeast-1` / `host` | `path` for MinIO/SeaweedFS-likes |
| `PGBACKREST_REPO1_S3_KEY` / `_KEY_SECRET` | — | bucket-scoped key from the backup account (rw on the DB host, ro on the drill VM) |
| `PGBACKREST_REPO1_CIPHER_PASS` | — | escrowed (Q413); a lost passphrase makes every backup useless |
| `PGBACKREST_PG1_USER` | `postgres` | superuser the tool connects as (local socket) |
| `BACKUP_REPORT_URL` | `http://<app-vm>:8001/api/v1/internal/backups` | internal listener only |
| `BACKUP_REPORT_TOKEN` | — | same value as the API's; ≥ 32 characters |
| `BACKUP_REPORTER_NAME` | `db-1` | first part of every run id |
| `BACKUP_SPOOL_DIR` | `/var/spool/storeplix-backup` | undelivered reports, resent oldest first by the next run |

API (web, workers, scheduler): `BACKUPS_MONITORED` (`true` in production), `BACKUPS_MODE` (`pgbackrest`),
`BACKUP_REPORT_TOKEN`, `BACKUP_REPO_TYPE` / `_BUCKET` / `_REGION` / `_ENCRYPTED` (display only),
`BACKUP_MEDIA_VERSIONING` / `_NONCURRENT_DAYS` / `_REPLICATED` (display only), `BACKUPS_RUNBOOK_URL`,
`OBSERVABILITY_ALERT_BACKUP_MAX_AGE_HOURS` (26) / `_WAL_MAX_LAG_MINUTES` (10) / `_DRILL_MAX_AGE_DAYS` (35) — keep equal
to the Prometheus `storeplix-backups` group (93600 s / 600 s / 3024000 s; parity test). `DB_RESTORE_*` only for a drill
or recovery command. Production refuses to boot with a `BACKUP_REPORT_TOKEN` shorter than 32 characters or the
`backups:fake` data flag present.

Nginx: `infrastructure/nginx/conf.d/metrics.conf` serves `POST /api/v1/internal/backups/{runs,drills,status}` on `:8001`
(64 KB body cap, private networks only); the public `api.conf` answers 404 for `/api/v1/internal/backups*`.

### 14.4 Local and CI
- Local lab: only in a compose project of its own, with named services (`docker compose -p storeplix-lab --profile
  backups up -d --build backup-s3 backup-s3-init postgres-pitr`): its own Postgres (`127.0.0.1:5433`) and SeaweedFS
  (`127.0.0.1:9000`, browser `:9001`). Follow BACKUP-RESTORE §9: scratch storage, explicit drill network, exact cleanup. Demo the screens without pgBackRest: `php artisan backups:fake --scenario=degraded` with
  `BACKUPS_MONITORED=true` (refused in production; `--clear` removes it).
- CI `backup-restore` (on changes to `infrastructure/backup/**`, the image, the verify command or migrations):
  shellcheck, script tests (redaction, delivery, snapshots), `systemd-analyze verify`, compose profile isolation, image build, stanza, full backup (encrypted, reported
  201, replay 200), marker A → WAL switch → T → marker B → differential, `restore-drill.sh --docker` to T, all verify
  checks pass, A present / B absent, drill reported, < 15 min, no secret in any log or command-line argument, no login to
  the drill's servers from another container, drill options and teardown, an S3 outage without a Postgres restart. Part
  of `ci-ok`.

### 14.5 Rollback
The backup tooling is additive: stopping the timers (`systemctl disable --now 'storeplix-backup-*.timer'`) stops backups
but not archiving; `archive_mode` stays on and WAL keeps going to the repository until `postgresql.backup.conf` is
removed and Postgres restarted — never do that without a replacement backup method. `BACKUPS_MONITORED=false` hides the
health component and its alerts. The three platform tables are forward-only.
