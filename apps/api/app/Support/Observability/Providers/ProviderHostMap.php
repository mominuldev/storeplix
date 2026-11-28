<?php

declare(strict_types=1);

namespace App\Support\Observability\Providers;

/**
 * PHASE-9A P9A-16 / S357: host → provider component, built only from the drivers' configured sandbox + live base URLs
 * (never from merchant input). Merchant-supplied hosts (GTM tagging servers, outbound webhook URLs, the SMS generic
 * endpoint) are never here, so they are never counted. SMS (database-configured platform providers) and Anthropic (SDK
 * on Guzzle) record explicitly through ProviderCallRecorder; email from mailer events.
 */
final class ProviderHostMap
{
    /** @var array<string, string>|null */
    private ?array $map = null;

    /** @return array<string, string> host → provider */
    public function all(): array
    {
        if ($this->map !== null) {
            return $this->map;
        }
        $urls = [];
        foreach (['bkash', 'sslcommerz', 'nagad'] as $p) {
            foreach ((array) config("payments.providers.{$p}.base_urls", []) as $url) {
                $urls[] = [$p, $url];
            }
        }
        foreach (['steadfast', 'pathao', 'redx'] as $p) {
            foreach ((array) config("couriers.providers.{$p}.base_urls", []) as $url) {
                $urls[] = [$p, $url];
            }
        }
        $urls[] = ['meta', config('feeds.meta.graph_url')];
        $urls[] = ['meta', config('tracking.meta.base_url')];
        $urls[] = ['google_merchant', config('feeds.google.merchant_url')];
        $urls[] = ['google_merchant', config('feeds.google.token_url')];
        $urls[] = ['google_merchant', config('feeds.google.site_verification_url')];
        $urls[] = ['cloudflare', config('domains.cloudflare.api_base')];

        $map = [];
        foreach ($urls as [$provider, $url]) {
            $host = is_string($url) && $url !== '' ? parse_url($url, PHP_URL_HOST) : null;
            if (is_string($host) && $host !== '') {
                $map[strtolower($host)] ??= $provider;
            }
        }

        return $this->map = $map;
    }

    public function providerFor(string $url): ?string
    {
        $host = parse_url($url, PHP_URL_HOST);

        return is_string($host) ? ($this->all()[strtolower($host)] ?? null) : null;
    }

    public function flush(): void
    {
        $this->map = null;
    }
}
