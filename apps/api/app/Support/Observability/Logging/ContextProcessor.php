<?php

declare(strict_types=1);

namespace App\Support\Observability\Logging;

use App\Domain\Stores\Http\Middleware\ResolveStorefront;
use App\Domain\Stores\Services\ResolvedStorefront;
use App\Support\Observability\LogContext;
use Illuminate\Container\Container;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Context;
use Monolog\LogRecord;
use Monolog\Processor\ProcessorInterface;
use Throwable;

/**
 * PHASE-9A §3.1 / P9A-3, P9A-5: puts the `Context` fields (request id, tenant, store, user / platform user, job) on
 * every record's `extra`, plus `store_id` and `route` from the current request when they are known (a store route
 * parameter or a resolved storefront). Never reads the session, the body or headers.
 */
final class ContextProcessor implements ProcessorInterface
{
    public function __invoke(LogRecord $record): LogRecord
    {
        $extra = $record->extra;
        try {
            foreach (Context::all() as $key => $value) {
                if (in_array($key, LogContext::FIELDS, true) && (is_scalar($value) || $value === null)) {
                    $extra[$key] = $value;
                }
            }
            $app = Container::getInstance();
            if (! $app->bound('request')) {
                return $record->with(extra: $extra);
            }
            $request = $app->make('request');
            if ($request instanceof Request && ($route = $request->route()) !== null) {
                $extra['route'] ??= $route->getName() ?? 'unnamed';
                if (! isset($extra['store_id'])) {
                    $store = $route->parameter('store');
                    $resolved = $request->attributes->get(ResolveStorefront::ATTRIBUTE);
                    $storeId = is_object($store) && method_exists($store, 'getKey') ? (string) $store->getKey()
                        : ($resolved instanceof ResolvedStorefront ? $resolved->storeId : null);
                    if ($storeId !== null) {
                        $extra['store_id'] = $storeId;
                    }
                }
            }
        } catch (Throwable) {
            // Logging must never fail because of its context.
        }

        return $record->with(extra: $extra);
    }
}
