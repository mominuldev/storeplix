<?php

/*
| PHASE-9C §5.1 (P9C-9, P9C-10, Q422, Q423, S386): `load:seed` / `load:clean` for the k6 load test. Off unless
| LOAD_TOOLS_ENABLED=true, and refused in production whatever the flags.
*/

return [
    'enabled' => (bool) env('LOAD_TOOLS_ENABLED', false),

    // Hard caps of the seeder (shops load-01 … load-NN, products per shop).
    'max_shops' => 50,
    'max_products' => 500,

    // On-hand per variant after a seed (and topped up again by a re-seed when below half): far above what a 10-minute
    // run at 50 checkouts/min sells.
    'stock_per_variant' => 100000,
];
