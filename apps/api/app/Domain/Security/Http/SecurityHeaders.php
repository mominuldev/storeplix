<?php

declare(strict_types=1);

namespace App\Domain\Security\Http;

use App\Domain\Developer\External\Http\Middleware\AuthenticateApiKey;
use Closure;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Auth;
use Symfony\Component\HttpFoundation\Response;
use Throwable;

/**
 * PHASE-9D §2.3 / §2.4 (P9D-6, P9D-7, S392, S393): the API's header baseline on every response (global middleware, so
 * the `api` and `web` groups, the health route and every error answer carry it).
 *
 * - Always: `X-Content-Type-Options: nosniff`, `Permissions-Policy` deny-list, `Cross-Origin-Opener-Policy: same-origin`;
 *   `X-Powered-By` removed (the image also sets `expose_php=Off`, INFRA); no `X-XSS-Protection`.
 * - Only when the controller set none: `Referrer-Policy`, `X-Frame-Options: DENY`, and the API CSP
 *   `default-src 'none'; frame-ancestors 'none'; base-uri 'none'` (downloads / receipts / fake gateway pages keep their
 *   own, e.g. `sandbox`). PDF responses get no CSP: browser PDF viewers render inside the document's policy.
 * - Authenticated requests (session user or API key): `Cache-Control: no-store, private` unless the controller set its
 *   own (Symfony's computed default `no-cache, private` counts as "not set").
 * - HSTS (platform value) when HSTS_ENABLED and the request is secure (proto from a trusted proxy only), never on
 *   `localhost` / `*.localhost`.
 */
final class SecurityHeaders
{
    public const PERMISSIONS_POLICY = 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), hid=(), bluetooth=(), browsing-topics=()';

    public const CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'";

    public const REFERRER_POLICY = 'strict-origin-when-cross-origin';

    public const COOP = 'same-origin';

    /** Symfony's computed defaults: HTTP/1.1 and, after `prepare()`, HTTP/1.0 (P9DA-QA-2). Anything else was set on purpose. */
    private const DEFAULT_CACHE_CONTROLS = ['no-cache, private', 'private, must-revalidate'];

    public function handle(Request $request, Closure $next): Response
    {
        $response = $next($request);
        $this->apply($request, $response);

        return $response;
    }

    public function apply(Request $request, Response $response): void
    {
        $h = $response->headers;
        $h->set('X-Content-Type-Options', 'nosniff');
        $h->set('Permissions-Policy', self::PERMISSIONS_POLICY);
        $h->set('Cross-Origin-Opener-Policy', self::COOP);
        $h->remove('X-Powered-By');
        $h->remove('X-XSS-Protection');
        if (function_exists('header_remove') && ! app()->runningInConsole()) {
            @header_remove('X-Powered-By');
        }

        if (! $h->has('Referrer-Policy')) {
            $h->set('Referrer-Policy', self::REFERRER_POLICY);
        }
        if (! $h->has('X-Frame-Options')) {
            $h->set('X-Frame-Options', 'DENY');
        }
        if (! $h->has('Content-Security-Policy') && ! $this->isPdf($response)) {
            $h->set('Content-Security-Policy', self::CSP);
        }

        if ($this->authenticated($request) && $this->cacheControlUnset($response)) {
            $h->set('Cache-Control', 'no-store, private');
        }

        if ($this->hstsApplies($request)) {
            $h->set('Strict-Transport-Security', (string) config('security.hsts.platform'));
        }
    }

    private function isPdf(Response $response): bool
    {
        return str_starts_with(strtolower((string) $response->headers->get('Content-Type', '')), 'application/pdf');
    }

    private function cacheControlUnset(Response $response): bool
    {
        $value = strtolower(trim((string) $response->headers->get('Cache-Control', '')));

        return $value === '' || in_array($value, self::DEFAULT_CACHE_CONTROLS, true);
    }

    private function authenticated(Request $request): bool
    {
        if ($request->attributes->get(AuthenticateApiKey::ATTRIBUTE) !== null) {
            return true;
        }
        try {
            foreach (array_keys((array) config('auth.guards', [])) as $guard) {
                if (Auth::guard((string) $guard)->hasUser()) {
                    return true;
                }
            }
        } catch (Throwable) {
            return false;
        }

        return false;
    }

    private function hstsApplies(Request $request): bool
    {
        if (! (bool) config('security.hsts.enabled') || ! $request->isSecure()) {
            return false;
        }
        $host = strtolower($request->getHost());

        return $host !== 'localhost' && ! str_ends_with($host, '.localhost');
    }
}
