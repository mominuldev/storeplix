<?php

namespace App\Domain\Stores\Services;

use App\Domain\Orders\Notifications\StoreCommerce;
use App\Domain\Shared\Http\ApiException;
use App\Domain\Shared\Support\Phone;
use App\Domain\Stores\Models\Store;
use App\Domain\Stores\Models\StoreSetting;
use App\Domain\Tenancy\Support\AuditDiff;
use App\Domain\Tenancy\Support\AuditLogger;
use App\Domain\Themes\StoreThemeService;
use Illuminate\Support\Facades\DB;

/**
 * Applies a partial UpdateStoreSettingsInput. Returns the list of changed keys ("section.key").
 * Colours live in the active theme (store_themes, draft + published, P3-8); SEO in store_settings (Phase 3 §3.4).
 */
class StoreSettingsUpdater
{
    /** input key => [model, column] */
    private const MAP = [
        'identity.name' => ['store', 'name'],
        'identity.name_bn' => ['store', 'name_bn'],
        'identity.business_categories' => ['store', 'business_categories'],
        'region.country' => ['store', 'country'],
        'region.currency' => ['store', 'currency'],
        'region.timezone' => ['store', 'timezone'],
        'branding.logo_media_id' => ['settings', 'logo_media_id'],
        'branding.favicon_media_id' => ['settings', 'favicon_media_id'],
        'contact.phone' => ['settings', 'contact_phone'],
        'contact.email' => ['settings', 'contact_email'],
        'contact.whatsapp' => ['settings', 'whatsapp'],
        'contact.support_hours' => ['settings', 'support_hours'],
        'address.use_for_returns' => ['settings', 'use_address_for_returns'],
        'seo.title' => ['settings', 'seo_title'],
        'seo.description' => ['settings', 'seo_description'],
        'seo.share_image_media_id' => ['settings', 'og_image_media_id'],
        'seo.hide_from_search' => ['settings', 'noindex'],
    ];

    public const CURRENCY_LOCKED = "Your shop's currency can't be changed after the first order or expense.";

    public function __construct(
        private readonly AuditLogger $audit,
        private readonly StoreThemeService $themes,
    ) {}

    /**
     * @param  array<string, array<string, mixed>>  $input  validated, partial
     * @return list<string>
     */
    public function update(Store $store, StoreSetting $settings, array $input): array
    {
        $changed = [];
        // PHASE-9D §4.6: before/after per changed key for meta.diff (AuditDiff keeps allowlisted non-contact values only).
        $before = [];
        $after = [];

        foreach (self::MAP as $key => [$target, $column]) {
            [$section, $field] = explode('.', $key);
            if (! array_key_exists($section, $input) || ! array_key_exists($field, $input[$section])) {
                continue;
            }

            $value = $input[$section][$field];
            if (in_array($key, ['contact.phone', 'contact.whatsapp'], true) && $value !== null) {
                $value = Phone::e164($value);
            }
            if ($key === 'seo.hide_from_search') {
                $value = (bool) $value;
            }
            if ($key === 'identity.business_categories') {
                $value = array_values(array_unique($value));
            }

            $model = $target === 'store' ? $store : $settings;
            if ($model->getAttribute($column) != $value) {
                $before[$key] = $model->getAttribute($column);
                $after[$key] = $value;
                $model->setAttribute($column, $value);
                $changed[] = $key;
            }
        }

        if (isset($input['social']) && is_array($input['social'])) {
            $social = $settings->social_links ?? [];
            foreach ($input['social'] as $network => $url) {
                if (($social[$network] ?? null) !== $url) {
                    [$before["social.{$network}"], $after["social.{$network}"]] = [$social[$network] ?? null, $url];
                    $social[$network] = $url;
                    $changed[] = "social.{$network}";
                }
            }
            $settings->social_links = $social;
        }

        if (isset($input['address']) && is_array($input['address'])) {
            $address = $settings->business_address ?? [];
            foreach (['street', 'division', 'district', 'area', 'postcode'] as $field) {
                if (array_key_exists($field, $input['address']) && ($address[$field] ?? null) !== $input['address'][$field]) {
                    [$before["address.{$field}"], $after["address.{$field}"]] = [$address[$field] ?? null, $input['address'][$field]];
                    $address[$field] = $input['address'][$field];
                    $changed[] = "address.{$field}";
                }
            }
            $settings->business_address = $address;
        }

        // Phase 5 §3.5: checkout / numbering / notification settings.
        foreach ([
            'checkout.cod_enabled' => 'cod_enabled', 'checkout.cod_advance' => 'cod_advance', 'notifications.new_order_email' => 'notify_new_order_email', 'notifications.sms_language' => 'sms_language',
            // Phase 5b (P5B-56)
            'tax.display' => 'tax_display', 'tax.rate_bps' => 'tax_rate_bps', 'tax.bin' => 'tax_bin', 'invoice.footer' => 'invoice_footer',
        ] as $key => $column) {
            [$section, $field] = explode('.', $key);
            if (isset($input[$section]) && is_array($input[$section]) && array_key_exists($field, $input[$section]) && $settings->getAttribute($column) !== $input[$section][$field]) {
                [$before[$key], $after[$key]] = [$settings->getAttribute($column), $input[$section][$field]];
                $settings->setAttribute($column, $input[$section][$field]);
                $changed[] = $key;
            }
        }
        if (array_key_exists('order_prefix', $input) && $settings->order_prefix !== $input['order_prefix']) {
            [$before['order_prefix'], $after['order_prefix']] = [$settings->order_prefix, $input['order_prefix']];
            $settings->order_prefix = $input['order_prefix'];
            $changed[] = 'order_prefix';
        }
        if (isset($input['notifications']['customer_sms']) && is_array($input['notifications']['customer_sms'])) {
            $toggles = (array) ($settings->customer_sms ?? []) + StoreCommerce::SMS_DEFAULTS;
            foreach ($input['notifications']['customer_sms'] as $event => $on) {
                if (($toggles[$event] ?? null) !== $on) {
                    [$before["notifications.customer_sms.{$event}"], $after["notifications.customer_sms.{$event}"]] = [$toggles[$event] ?? null, $on];
                    $toggles[$event] = $on;
                    $changed[] = "notifications.customer_sms.{$event}";
                }
            }
            $settings->customer_sms = $toggles;
        }

        // P3-8: Phase 2 colour shortcut writes the active theme's draft AND published colours.
        $colors = [];
        foreach (['primary_color' => 'primaryColor', 'secondary_color' => 'secondaryColor'] as $field => $themeKey) {
            if (isset($input['branding'][$field])) {
                $colors[$themeKey] = strtolower($input['branding'][$field]);
            }
        }

        DB::transaction(function () use ($store, $settings, $colors, &$changed) {
            // PHASE-8-7 §6.4 (P87-18): the currency locks once the store has an order (any status) or an expense. The
            // store row lock (FOR UPDATE) serialises this against a first expense, which takes it FOR SHARE.
            if (in_array('region.currency', $changed, true)) {
                DB::table('stores')->where('tenant_id', $store->tenant_id)->where('id', $store->id)->lockForUpdate()->value('id');
                if (self::currencyLocked($store)) {
                    $store->currency = $store->getOriginal('currency');
                    throw new ApiException(409, 'currency_locked', self::CURRENCY_LOCKED);
                }
            }
            foreach ($this->themes->setBrandColors($store, $colors) as $key) {
                $changed[] = $key === 'primaryColor' ? 'branding.primary_color' : 'branding.secondary_color';
            }
            if ($changed !== []) {
                $store->save();
                $settings->save();
            }
        });

        if ($changed === []) {
            return [];
        }

        // Redacted: changed key names only, never contact values.
        $this->audit->log('store.settings_updated', $settings, AuditDiff::attach(['changes' => $changed], $before, $after, 'store_settings'));

        return $changed;
    }

    /** P87-18: true when the store has at least one order (any status) or one expense (`StoreSettings.region.currency_locked`). */
    public static function currencyLocked(Store $store): bool
    {
        $has = fn (string $table) => DB::table($table)->where('tenant_id', $store->tenant_id)->where('store_id', $store->id)->exists();

        return $has('orders') || $has('expenses');
    }
}
