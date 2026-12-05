-- PHASE-9C §5.2 correctness check, after each load run. READ ONLY, and only on the isolated load database.
-- Run it through check.sh (it validates the variables and sets the session read-only). Variables:
--   run_id           the k6 run id (setup log / summary file), [a-z0-9]{6,40}
--   expected_orders  orders_created from the k6 summary
--   expected_units   units_sold from the k6 summary
--
-- Columns come from the migrations: orders (2026_05_01_001200: idempotency_key, created_via, payment_method, status,
-- placed_at; unique partial index (store_id, idempotency_key)), order_items (2026_05_01_001300 + 2026_12_07_000500:
-- quantity, tracked, variant_id, location_id), inventories (2026_04_01_000600 + 2026_12_07_000300: on_hand, committed,
-- location_id), inventory_movements (2026_04_01_000700 + 2026_12_07_000400), idempotency_keys (2026_05_01_001800),
-- product_variants.allow_backorder (2026_04_01_000300), store_domains.hostname (2026_01_01_000200).
--
-- How stock moves in this codebase (InventoryService): checkout only RESERVES stock (`inventories.committed +=
-- quantity` at the online location); `on_hand` and the `inventory_movements` ledger change only when an order ships,
-- is cancelled after shipping, or is returned. So "stock movement = quantity sold" is checked as: the committed stock of
-- every load-shop row equals the quantity of its open orders, the run's units equal k6's units, and no ledger row was
-- written during the run.

\set ON_ERROR_STOP on
\pset footer off
\pset null '(null)'

BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;

-- Guards: the database, the session and the role. A role without BYPASSRLS would see zero rows (forced RLS) and every
-- "= 0" check below would pass for the wrong reason.
SELECT current_database() ~ '_load$' AS db_is_load,
       current_setting('transaction_read_only') = 'on' AS read_only,
       (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = current_user) AS sees_all_rows,
       (SELECT count(DISTINCT store_id) FROM store_domains WHERE hostname ~ '^load-[0-9]{2}\.localhost$') AS load_shops
\gset
\if :db_is_load
\else
  \echo 'REFUSED: the database name must end in _load (the isolated load database).'
  SELECT 1 / 0 AS refused;
\endif
\if :read_only
\else
  \echo 'REFUSED: the session is not read-only.'
  SELECT 1 / 0 AS refused;
\endif
\if :sees_all_rows
\else
  \echo 'REFUSED: connect as a role with BYPASSRLS (storeplix_admin); with forced RLS this role sees no rows.'
  SELECT 1 / 0 AS refused;
\endif
SELECT :load_shops >= 1 AS has_load_shops \gset
\if :has_load_shops
\else
  \echo 'REFUSED: no load-NN.localhost shop in this database (run load:seed).'
  SELECT 1 / 0 AS refused;
\endif

\echo 'Load shops:' :load_shops

WITH load_stores AS (
  SELECT DISTINCT store_id FROM store_domains WHERE hostname ~ '^load-[0-9]{2}\.localhost$'
),
run_orders AS (
  SELECT o.id, o.store_id, o.idempotency_key, o.created_via, o.payment_method, o.placed_at
  FROM orders o JOIN load_stores s ON s.store_id = o.store_id
  WHERE o.idempotency_key LIKE 'lt-' || :'run_id' || '-%'
),
run_units AS (
  SELECT coalesce(sum(i.quantity), 0) AS n FROM order_items i JOIN run_orders r ON r.id = i.order_id
),
open_lines AS (
  -- Lines that still hold stock: placed, not shipped / delivered / returned / cancelled.
  SELECT i.store_id, i.variant_id, i.location_id, sum(i.quantity)::bigint AS qty
  FROM order_items i
  JOIN orders o ON o.id = i.order_id
  JOIN load_stores s ON s.store_id = o.store_id
  WHERE i.tracked AND i.variant_id IS NOT NULL
    AND o.status IN ('pending_payment', 'pending', 'confirmed', 'ready_to_ship')
  GROUP BY 1, 2, 3
),
stock AS (
  SELECT inv.store_id, inv.variant_id, inv.location_id, inv.on_hand, inv.committed, v.allow_backorder
  FROM inventories inv
  JOIN load_stores s ON s.store_id = inv.store_id
  JOIN product_variants v ON v.id = inv.variant_id
),
checks AS (
  SELECT 1 AS n, 'orders created = successful checkouts (k6 orders_created)' AS check_name,
         :'expected_orders'::bigint AS expected, (SELECT count(*) FROM run_orders) AS actual
  UNION ALL
  SELECT 2, 'units ordered = units sold (k6 units_sold)', :'expected_units'::bigint, (SELECT n FROM run_units)
  UNION ALL
  SELECT 3, 'duplicate orders per (shop, idempotency key)', 0,
         (SELECT count(*) FROM (SELECT 1 FROM run_orders GROUP BY store_id, idempotency_key HAVING count(*) > 1) d)
  UNION ALL
  SELECT 4, 'idempotency keys used by more than one order (any shop)', 0,
         (SELECT count(*) FROM (SELECT 1 FROM run_orders GROUP BY idempotency_key HAVING count(*) > 1) d)
  UNION ALL
  SELECT 5, 'completed checkout idempotency rows = orders created', (SELECT count(*) FROM run_orders),
         (SELECT count(*) FROM idempotency_keys k JOIN load_stores s ON s.store_id = k.store_id
           WHERE k.scope = 'storefront.checkout' AND k.key LIKE 'lt-' || :'run_id' || '-%' AND k.status = 'completed')
  UNION ALL
  SELECT 6, 'checkout idempotency rows stuck in processing', 0,
         (SELECT count(*) FROM idempotency_keys k JOIN load_stores s ON s.store_id = k.store_id
           WHERE k.scope = 'storefront.checkout' AND k.key LIKE 'lt-' || :'run_id' || '-%' AND k.status = 'processing')
  UNION ALL
  SELECT 7, 'run orders not placed as storefront COD', 0,
         (SELECT count(*) FROM run_orders WHERE created_via <> 'storefront' OR payment_method <> 'cod')
  UNION ALL
  SELECT 8, 'stock rows with negative on_hand or committed', 0,
         (SELECT count(*) FROM stock WHERE on_hand < 0 OR committed < 0)
  UNION ALL
  SELECT 9, 'stock rows oversold (committed > on_hand, no backorder)', 0,
         (SELECT count(*) FROM stock WHERE committed > on_hand AND NOT allow_backorder)
  UNION ALL
  SELECT 10, 'stock rows whose committed <> quantity of their open order lines', 0,
         (SELECT count(*) FROM stock st
           FULL JOIN open_lines ol ON ol.store_id = st.store_id AND ol.variant_id = st.variant_id AND ol.location_id = st.location_id
           WHERE coalesce(st.committed, 0) <> coalesce(ol.qty, 0))
  UNION ALL
  SELECT 11, 'ledger rows written in load shops since the run started (checkout must only reserve)', 0,
         (SELECT count(*) FROM inventory_movements m JOIN load_stores s ON s.store_id = m.store_id
           WHERE m.created_at >= (SELECT coalesce(min(placed_at), 'infinity'::timestamptz) FROM run_orders))
)
SELECT string_agg(format('%s  %-4s  %-82s expected %s, actual %s', lpad(n::text, 2), CASE WHEN expected = actual THEN 'PASS' ELSE 'FAIL' END,
                         check_name, expected, actual), E'\n' ORDER BY n) AS report,
       bool_and(expected = actual) AS all_pass
FROM checks
\gset
\echo :report
COMMIT;
\if :all_pass
  \echo 'Correctness: PASS'
\else
  \echo 'Correctness: FAIL'
  SELECT 1 / 0 AS correctness_failed;
\endif
