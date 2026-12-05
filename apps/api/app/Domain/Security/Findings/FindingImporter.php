<?php

declare(strict_types=1);

namespace App\Domain\Security\Findings;

use App\Domain\Security\Findings\Models\SecurityFinding;
use App\Domain\Security\SecurityDb;
use App\Domain\Tenancy\Support\AuditLogger;
use Carbon\CarbonImmutable;
use Illuminate\Support\Facades\Validator;
use Illuminate\Support\Str;

/**
 * PHASE-9D P9D-25 `security:findings-import`: loads the person-entered findings JSON (the vendor report's annex), all or
 * nothing. Idempotent: a finding whose `ref` (PT-n) exists — or, without a ref, whose pentest label + title exists — is
 * left unchanged (imports never overwrite triage). New findings get the next PT number when they carry no ref, the SLA
 * due date (P9D-14) when none is given, an `imported` history event and an audit row `security_finding.imported`.
 *
 * Accepted shapes: `{"pentest": "Pentest Jan 2027", "findings": [ … ]}` or a plain list (then --pentest is required).
 * Item: ref?, title, area, severity, cvss?, found_on (or found_at), report_ref, description, due_on?.
 */
final class FindingImporter
{
    public const MAX_ITEMS = 500;

    /**
     * @return array{imported: int, unchanged: int, errors: list<string>} errors name item index + field only (no content)
     */
    public function import(string $json, ?string $pentest): array
    {
        $doc = json_decode($json, true);
        if (! is_array($doc)) {
            return ['imported' => 0, 'unchanged' => 0, 'errors' => ['file: not valid JSON']];
        }
        $items = array_is_list($doc) ? $doc : ($doc['findings'] ?? null);
        $label = $pentest ?? (is_string($doc['pentest'] ?? null) ? $doc['pentest'] : null);
        $label = $label !== null ? trim($label) : null;
        $errors = [];
        if ($label === null || $label === '' || mb_strlen($label) > 80) {
            $errors[] = 'pentest: label required (≤ 80 chars), in the file or --pentest';
        }
        if (! is_array($items) || ! array_is_list($items) || $items === [] || count($items) > self::MAX_ITEMS) {
            $errors[] = 'findings: a list of 1–'.self::MAX_ITEMS.' items';
            $items = [];
        }
        $clean = [];
        foreach ($items as $i => $item) {
            if (is_array($item) && ! isset($item['found_on']) && isset($item['found_at'])) {
                $item['found_on'] = substr((string) $item['found_at'], 0, 10);
            }
            $v = Validator::make(is_array($item) ? $item : [], [
                'ref' => ['sometimes', 'nullable', 'string', 'regex:/^PT-[1-9][0-9]{0,8}$/'],
                'title' => ['required', 'string', 'max:160'],
                'area' => ['required', 'string', 'max:80'],
                'severity' => ['required', 'string', 'in:'.implode(',', SecurityFinding::SEVERITIES)],
                'cvss' => ['sometimes', 'nullable', 'numeric', 'min:0', 'max:10'],
                'found_on' => ['required', 'date_format:Y-m-d'],
                'report_ref' => ['required', 'string', 'max:120'],
                'description' => ['required', 'string', 'max:20000'],
                'due_on' => ['sometimes', 'nullable', 'date_format:Y-m-d'],
            ]);
            if ($v->fails()) {
                foreach (array_keys($v->errors()->toArray()) as $field) {
                    $errors[] = "findings.{$i}.{$field}";
                }

                continue;
            }
            $clean[] = $v->validated();
        }
        if ($errors !== []) {
            return ['imported' => 0, 'unchanged' => 0, 'errors' => $errors];
        }

        return SecurityDb::transaction(function () use ($clean, $label): array {
            $db = SecurityDb::connection();
            $imported = 0;
            $unchanged = 0;
            $now = CarbonImmutable::now();
            if (SecurityDb::pgsql()) {
                // One import at a time (FOR UPDATE is not allowed with max()); U(ref_number) is the backstop.
                $db->statement("select pg_advisory_xact_lock(hashtext('security_findings_import'))");
            }
            $next = (int) $db->table('security_findings')->max('ref_number') + 1;
            foreach ($clean as $item) {
                $ref = $item['ref'] ?? null;
                $exists = $ref !== null
                    ? $db->table('security_findings')->where('ref', $ref)->exists()
                    : $db->table('security_findings')->where('pentest_label', $label)->where('title', trim($item['title']))->exists();
                if ($exists) {
                    $unchanged++;

                    continue;
                }
                $number = $ref !== null ? (int) substr($ref, 3) : $next;
                $next = max($next, $number + 1);
                $sla = SecurityFinding::SLA_DAYS[$item['severity']];
                $due = $item['due_on'] ?? ($sla !== null ? CarbonImmutable::parse($item['found_on'])->addDays($sla)->toDateString() : null);
                $finding = new SecurityFinding;
                $finding->setConnection(SecurityDb::name());
                $finding->fill([
                    'ref' => 'PT-'.$number, 'ref_number' => $number, 'pentest_label' => $label, 'title' => trim($item['title']),
                    'area' => trim($item['area']), 'severity' => $item['severity'],
                    'cvss' => isset($item['cvss']) ? round((float) $item['cvss'], 1) : null, 'found_on' => $item['found_on'],
                    'report_ref' => trim($item['report_ref']), 'description' => $item['description'], 'due_on' => $due,
                    'status' => 'open', 'retest_status' => 'pending', 'version' => 1,
                ]);
                $finding->save();
                $db->table('security_finding_events')->insert([
                    'id' => strtolower((string) Str::ulid()), 'finding_id' => $finding->id, 'kind' => 'imported', 'from' => null,
                    'to' => $label, 'note' => null, 'actor_id' => null, 'created_at' => $now,
                ]);
                app(AuditLogger::class)->log('security_finding.imported', $finding, ['ref' => $finding->ref, 'severity' => $finding->severity, 'pentest' => $label],
                    tenantId: false, system: true, connection: SecurityDb::name());
                $imported++;
            }

            return ['imported' => $imported, 'unchanged' => $unchanged, 'errors' => []];
        });
    }
}
