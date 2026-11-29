<?php

declare(strict_types=1);

namespace App\Domain\Backups\Http;

use App\Domain\Shared\Http\ApiException;
use Closure;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;

/**
 * PHASE-9B §4.1 / P9B-7 / S364: the three machine report endpoints. An empty BACKUP_REPORT_TOKEN disables them (404);
 * a missing or wrong bearer is 401 (constant-time compare). Runs before the Form Request, so a bad token never learns
 * anything about validation. The token is never logged. Served only on the internal Nginx listener.
 */
final class BackupReportToken
{
    public function handle(Request $request, Closure $next): Response
    {
        $token = (string) config('backups.report_token', '');
        if ($token === '') {
            throw new ApiException(404, 'not_found', 'Resource not found.');
        }
        $given = (string) $request->bearerToken();
        if ($given === '' || ! hash_equals($token, $given)) {
            throw new ApiException(401, 'unauthenticated', 'Unauthenticated.');
        }

        return $next($request);
    }
}
