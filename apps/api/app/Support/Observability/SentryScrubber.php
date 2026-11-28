<?php

declare(strict_types=1);

namespace App\Support\Observability;

use Illuminate\Support\Facades\Context;
use Sentry\Breadcrumb;
use Sentry\Event;
use Sentry\EventHint;
use Sentry\Stacktrace;
use Sentry\UserDataBag;
use Throwable;

/**
 * PHASE-9A P9A-9 / S360: Sentry `before_send` and `before_breadcrumb`. User = `{id}` only; tags `tenant_id`,
 * `store_id`, `request_id`, `surface`; the request keeps method + redacted URL (no body, cookies, headers or env);
 * exception values, messages, extra, contexts and breadcrumbs go through the Redactor; frame variables are dropped.
 */
final class SentryScrubber
{
    public static function beforeSend(Event $event, ?EventHint $hint = null): ?Event
    {
        try {
            $request = $event->getRequest();
            $event->setRequest(array_filter([
                'method' => $request['method'] ?? null,
                'url' => isset($request['url']) ? Redactor::redactText((string) strtok((string) $request['url'], '?')) : null,
            ]));

            $context = self::context();
            $userId = $context['platform_user_id'] ?? $context['user_id'] ?? null;
            $event->setUser($userId !== null ? UserDataBag::createFromUserIdentifier((string) $userId) : null);
            $tags = [];
            foreach ($event->getTags() as $k => $v) {
                $tags[$k] = Redactor::redactText((string) $v);
            }
            foreach (['tenant_id', 'store_id', 'request_id'] as $key) {
                if (isset($context[$key])) {
                    $tags[$key] = (string) $context[$key];
                }
            }
            $tags['surface'] = self::surface($context);
            $event->setTags($tags);

            /** @var array<string, mixed> $extra */
            $extra = Redactor::redact($event->getExtra());
            $event->setExtra($extra);
            foreach ($event->getContexts() as $name => $data) {
                /** @var array<string, mixed> $clean */
                $clean = is_array($data) ? Redactor::redact($data) : [];
                $event->setContext((string) $name, $clean);
            }
            if ($event->getMessage() !== null) {
                $event->setMessage(Redactor::redactText((string) $event->getMessage()), [], $event->getMessageFormatted() !== null ? Redactor::redactText((string) $event->getMessageFormatted()) : null);
            }
            foreach ($event->getExceptions() as $exception) {
                $exception->setValue(Redactor::redactText($exception->getValue()));
                self::dropVars($exception->getStacktrace());
            }
            self::dropVars($event->getStacktrace());
            $event->setBreadcrumb(array_values(array_filter(array_map(fn (Breadcrumb $b) => self::beforeBreadcrumb($b), $event->getBreadcrumbs()))));
        } catch (Throwable) {
            return null; // never send an event we could not scrub
        }

        return $event;
    }

    public static function beforeBreadcrumb(Breadcrumb $breadcrumb): ?Breadcrumb
    {
        if ($breadcrumb->getCategory() === 'console' || str_starts_with($breadcrumb->getCategory(), 'db.')) {
            return null;
        }
        if ($breadcrumb->getMessage() !== null) {
            $breadcrumb = $breadcrumb->withMessage(Redactor::redactText((string) $breadcrumb->getMessage()));
        }
        foreach ($breadcrumb->getMetadata() as $name => $value) {
            $breadcrumb = in_array($name, ['body', 'request_body', 'response_body', 'headers', 'request_headers', 'response_headers'], true)
                ? $breadcrumb->withoutMetadata($name)
                : $breadcrumb->withMetadata($name, Redactor::isRedactedKey($name) ? Redactor::REDACTED : Redactor::redact($value));
        }

        return $breadcrumb;
    }

    /** @return array<string, mixed> */
    private static function context(): array
    {
        try {
            return Context::all();
        } catch (Throwable) {
            return [];
        }
    }

    /** @param array<string, mixed> $context */
    private static function surface(array $context): string
    {
        return match (true) {
            isset($context['job']) => 'worker',
            isset($context['platform_user_id']) => 'admin',
            ($context['route'] ?? null) !== null && str_starts_with((string) $context['route'], 'storefront') => 'storefront',
            isset($context['request_id']) => 'api',
            default => 'console',
        };
    }

    private static function dropVars(?Stacktrace $stacktrace): void
    {
        foreach ($stacktrace?->getFrames() ?? [] as $frame) {
            $frame->setVars([]);
            $frame->setPreContext([]);
            $frame->setContextLine(null);
            $frame->setPostContext([]);
        }
    }
}
