<?php

declare(strict_types=1);

namespace App\Domain\Security\Dependencies;

use Illuminate\Http\Client\ConnectionException;
use Illuminate\Http\Client\PendingRequest;
use Illuminate\Http\Client\RequestException;
use Illuminate\Http\Client\Response;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Log;
use RuntimeException;
use Throwable;
use ZipArchive;

/**
 * PHASE-9D §3 / P9D-24 (S406) `security:pull-dependency-audit`: outbound, read-only pull of the newest SUCCESSFUL
 * `security-scheduled.yml` run on main → its artifact `dependency-audit` → `dependency-audit.json`.
 *
 * - Only `https://api.github.com/repos/{GITHUB_AUDIT_REPOSITORY}/…` with the token (fine-grained, actions:read).
 * - The artifact zip URL is requested WITHOUT following redirects; the redirect target must be https on an allowlisted
 *   host (`security.dependency_audit.redirect_hosts`) and is fetched without the token, no further redirects.
 * - Zip and JSON each ≤ 5 MB (Content-Length and real size), schema-validated, never stored raw.
 * - Every refusal logs `security.dependency_audit_rejected` {reason} and throws DependencyAuditRejected.
 */
final class DependencyAuditPuller
{
    public const REJECTED_EVENT = 'security.dependency_audit_rejected';

    public const STORED_EVENT = 'security.dependency_audit_stored';

    public function __construct(private readonly DependencyAuditStore $store) {}

    public static function configured(): bool
    {
        return self::token() !== '' && self::repository() !== null;
    }

    private static function token(): string
    {
        return trim((string) config('security.dependency_audit.token', ''));
    }

    private static function repository(): ?string
    {
        $repo = trim((string) config('security.dependency_audit.repository', ''));

        return preg_match('#^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$#', $repo) === 1 ? $repo : null;
    }

    /**
     * @return array{status: 'stored'|'unchanged', run_id: string}
     *
     * @throws DependencyAuditRejected
     */
    public function pull(): array
    {
        try {
            return $this->doPull();
        } catch (DependencyAuditRejected $e) {
            Log::warning(self::REJECTED_EVENT, ['reason' => $e->reason]);
            throw $e;
        } catch (ConnectionException|RequestException) {
            Log::warning(self::REJECTED_EVENT, ['reason' => 'http_error']);
            throw new DependencyAuditRejected('http_error');
        }
    }

    /** @return array{status: 'stored'|'unchanged', run_id: string} */
    private function doPull(): array
    {
        $base = rtrim((string) config('security.dependency_audit.api_base', 'https://api.github.com'), '/');
        $repo = (string) self::repository();
        $workflow = rawurlencode((string) config('security.dependency_audit.workflow', 'security-scheduled.yml'));

        $runs = $this->api()->get("{$base}/repos/{$repo}/actions/workflows/{$workflow}/runs", [
            'branch' => (string) config('security.dependency_audit.branch', 'main'), 'status' => 'success', 'per_page' => 5,
        ]);
        $this->ok($runs);
        $run = collect((array) $runs->json('workflow_runs'))->first(fn ($r) => is_array($r) && ($r['conclusion'] ?? null) === 'success'
            && (is_int($r['id'] ?? null) || is_string($r['id'] ?? null)));
        if ($run === null) {
            throw new DependencyAuditRejected('no_run');
        }
        $runId = (string) $run['id'];
        if (preg_match('/^[0-9]{1,20}$/', $runId) !== 1) {
            throw new DependencyAuditRejected('no_run');
        }
        if (DependencyAuditStore::has($runId)) {
            return ['status' => 'unchanged', 'run_id' => $runId];
        }

        $name = (string) config('security.dependency_audit.artifact', 'dependency-audit');
        $list = $this->api()->get("{$base}/repos/{$repo}/actions/runs/{$runId}/artifacts", ['name' => $name, 'per_page' => 20]);
        $this->ok($list);
        $artifact = collect((array) $list->json('artifacts'))->first(fn ($a) => is_array($a) && ($a['name'] ?? null) === $name && ! ($a['expired'] ?? false));
        if ($artifact === null || ! is_int($artifact['id'] ?? null)) {
            throw new DependencyAuditRejected('no_artifact');
        }
        $max = (int) config('security.dependency_audit.max_bytes', 5242880);
        if (is_int($artifact['size_in_bytes'] ?? null) && $artifact['size_in_bytes'] > $max) {
            throw new DependencyAuditRejected('too_large');
        }

        // The download URL is built from the id (never taken from the response), on the fixed host.
        $zipUrl = "{$base}/repos/{$repo}/actions/artifacts/{$artifact['id']}/zip";
        $first = $this->api()->get($zipUrl);
        if ($first->status() >= 300 && $first->status() < 400) {
            $location = (string) $first->header('Location');
            if (! self::allowedRedirect($location)) {
                throw new DependencyAuditRejected('redirect_refused');
            }
            $download = $this->plain()->get($location);
        } else {
            $download = $first;
        }
        $this->ok($download);
        $length = $download->header('Content-Length');
        if ((is_numeric($length) && (int) $length > $max) || strlen($download->body()) > $max) {
            throw new DependencyAuditRejected('too_large');
        }

        $json = $this->unzip($download->body(), (string) config('security.dependency_audit.file', 'dependency-audit.json'), $max);
        $report = DependencyAuditReport::parse($json);
        if ($report['run_id'] !== $runId) {
            throw new DependencyAuditRejected('run_mismatch');
        }
        $stored = $this->store->store($report);
        if ($stored === null) {
            return ['status' => 'unchanged', 'run_id' => $runId];
        }
        Log::info(self::STORED_EVENT, ['run_id' => $runId, 'advisories' => array_sum(array_map(fn ($e) => count($e['advisories']), $report['ecosystems']))]);

        return ['status' => 'stored', 'run_id' => $runId];
    }

    public static function allowedRedirect(string $url): bool
    {
        $parts = parse_url($url);
        if (! is_array($parts) || ($parts['scheme'] ?? '') !== 'https' || ! isset($parts['host']) || isset($parts['user']) || isset($parts['pass'])
            || (isset($parts['port']) && $parts['port'] !== 443)) {
            return false;
        }
        $host = strtolower($parts['host']);
        foreach ((array) config('security.dependency_audit.redirect_hosts', []) as $pattern) {
            $pattern = strtolower((string) $pattern);
            if (str_starts_with($pattern, '*.') ? str_ends_with($host, substr($pattern, 1)) && strlen($host) > strlen($pattern) - 1 : $host === $pattern) {
                return true;
            }
        }

        return false;
    }

    private function api(): PendingRequest
    {
        return $this->plain()->withToken(self::token())->withHeaders([
            'Accept' => 'application/vnd.github+json', 'X-GitHub-Api-Version' => '2022-11-28',
        ]);
    }

    private function plain(): PendingRequest
    {
        $timeout = (int) config('security.dependency_audit.timeout_seconds', 20);
        $max = (int) config('security.dependency_audit.max_bytes', 5242880);

        return Http::withoutRedirecting()->connectTimeout(5)->timeout($timeout)->withUserAgent('storeplix-api')
            ->withOptions(['progress' => function ($total, $downloaded) use ($max): void {
                if ($downloaded > $max) {
                    throw new RuntimeException('download over the cap');
                }
            }]);
    }

    private function ok(Response $response): void
    {
        if (! $response->successful()) {
            throw new DependencyAuditRejected('http_error', 'HTTP '.$response->status());
        }
    }

    private function unzip(string $bytes, string $file, int $max): string
    {
        $tmp = tempnam(sys_get_temp_dir(), 'sp-depaudit-');
        if ($tmp === false) {
            throw new DependencyAuditRejected('bad_zip');
        }
        try {
            file_put_contents($tmp, $bytes);
            $zip = new ZipArchive;
            if ($zip->open($tmp, ZipArchive::RDONLY) !== true) {
                throw new DependencyAuditRejected('bad_zip');
            }
            try {
                if ($zip->numFiles > 20) {
                    throw new DependencyAuditRejected('bad_zip');
                }
                $stat = $zip->statName($file);
                if ($stat === false) {
                    throw new DependencyAuditRejected('bad_zip', 'file missing');
                }
                if ((int) $stat['size'] > $max) {
                    throw new DependencyAuditRejected('too_large');
                }
                $json = $zip->getFromName($file, $max + 1);
                if ($json === false || strlen($json) > $max) {
                    throw new DependencyAuditRejected('too_large');
                }

                return $json;
            } finally {
                $zip->close();
            }
        } catch (DependencyAuditRejected $e) {
            throw $e;
        } catch (Throwable) {
            throw new DependencyAuditRejected('bad_zip');
        } finally {
            @unlink($tmp);
        }
    }
}
