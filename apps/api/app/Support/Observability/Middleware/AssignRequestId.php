<?php

declare(strict_types=1);

namespace App\Support\Observability\Middleware;

use App\Support\Observability\LogContext;
use App\Support\Observability\RequestId;
use Closure;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Context;
use Symfony\Component\HttpFoundation\Response;

/**
 * PHASE-9A P9A-4 (global, right after the RLS session reset): keeps a well-formed inbound `X-Request-Id`, else makes a
 * ULID; stores it in `Context` and returns it on every response (errors, 204 and health included). The request header
 * is rewritten so downstream code only ever sees the accepted value.
 */
final class AssignRequestId
{
    public function handle(Request $request, Closure $next): Response
    {
        $id = RequestId::accept($request->headers->get(RequestId::HEADER));
        $request->headers->set(RequestId::HEADER, $id);
        Context::add(RequestId::CONTEXT_KEY, $id);
        LogContext::beginRequest();

        $response = $next($request);
        $response->headers->set(RequestId::HEADER, $id);

        return $response;
    }
}
