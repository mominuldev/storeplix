<?php

declare(strict_types=1);

/*
| PHASE-9D §4 (9d-B, ADR 0034): hash-chained audit log and before/after diffs.
|
| `diff.subjects`: per audit subject type (AuditLogger::SUBJECT_TYPES value, or the extra keys below) the scalar fields
| AuditDiff records with values (`fields`) and the fields recorded as changed WITHOUT values (`secret`: credentials,
| tokens, contact values). A pattern ending in `.*` allows every key under that prefix (e.g. `permissions.*`). Any other
| field is omitted. Values are strings ≤ `max_string` chars, ints, floats, bools or null; the result also passes the 9a
| Redactor plus e-mail masking (P9D-21, S403).
*/

return [
    'chain' => [
        // P9D-16 / §5.3: false = audit:seal, audit:anchor and audit:verify-chain do nothing (logged at boot).
        'enabled' => (bool) env('AUDIT_CHAIN_ENABLED', true),
        // §4.3: rows per audit_logs_seal() call (1–5000) and the time budget of one audit:seal run.
        'seal_limit' => 2000,
        'seal_budget_seconds' => 55,
        // P9D-23: oldest unsealed row older than this → `audit_seal_stale`.
        'seal_stale_seconds' => 900,
        // §4.1: a verification without progress for this long is marked error (`timed_out`).
        'verification_timeout_seconds' => 900,
        // §4.1: rows_checked is written at least every this many rows.
        'progress_every' => 1000,
        'max_breaks' => 20,
        // §4.5: unsealed-row gauge cap and cache.
        'unsealed_cap' => 10000,
        'gauge_cache_seconds' => 60,
        // P9D-19: anchors on the private disk.
        'anchor_prefix' => 'platform/audit-anchors',
    ],

    'export' => [
        // P9D-26
        'max_rows' => 50000,
        'per_hour' => 5,
    ],

    'diff' => [
        'max_string' => 200,
        'subjects' => [
            // 8.3 / staff: a member's role (staff.role_changed)
            'staff_member' => ['fields' => ['role', 'role_id'], 'secret' => []],
            // 8.3 merchant role edits (role.updated): name + `permissions.<key>` booleans; the free-text description
            // only as changed (S403)
            'role' => ['fields' => ['name', 'permissions.*'], 'secret' => ['description']],
            // 8.1 platform staff role change (admin.staff_role_changed)
            'user' => ['fields' => ['platform_role'], 'secret' => ['email', 'phone', 'password', 'totp_secret']],
            // admin plan change / extend (subscription.plan_changed, billing.period_extended)
            'subscription' => ['fields' => ['plan', 'interval', 'status', 'current_period_end', 'trial_ends_at', 'grace_ends_at'], 'secret' => []],
            // domain.primary_changed (shop hostnames, not personal data)
            'store_domain' => ['fields' => ['primary'], 'secret' => []],
            // gateway / courier accounts: mode and switches only; credentials and webhook secrets never with values
            'payment_gateway' => ['fields' => ['mode', 'enabled', 'is_default'], 'secret' => ['credentials']],
            'courier' => ['fields' => ['mode', 'enabled', 'is_default'], 'secret' => ['credentials', 'webhook_secret']],
            // api_key.renamed (scopes are fixed at creation; `scopes.*` kept for a future scope edit)
            'api_key' => ['fields' => ['name', 'scopes.*'], 'secret' => ['token', 'prefix']],
            // store.settings_updated: non-contact keys with values; contact, address and social values never
            'store_settings' => [
                'fields' => [
                    'identity.name', 'identity.name_bn', 'identity.business_categories', 'region.country', 'region.currency', 'region.timezone',
                    'branding.logo_media_id', 'branding.favicon_media_id', 'contact.support_hours', 'address.use_for_returns',
                    'seo.title', 'seo.description', 'seo.share_image_media_id', 'seo.hide_from_search',
                    'checkout.cod_enabled', 'checkout.cod_advance', 'notifications.new_order_email', 'notifications.sms_language',
                    'notifications.customer_sms.*', 'tax.display', 'tax.rate_bps', 'order_prefix',
                ],
                'secret' => [
                    'contact.phone', 'contact.email', 'contact.whatsapp', 'address.street', 'address.division', 'address.district',
                    'address.area', 'address.postcode', 'social.*', 'tax.bin', 'invoice.footer',
                ],
            ],
            'security_finding' => [
                'fields' => ['status', 'owner_id', 'due_on', 'retest_status', 'retest_on', 'retest_by', 'linked_fix', 'accepted_until', 'accepted_reason'],
                'secret' => [],
            ],
        ],
    ],
];
