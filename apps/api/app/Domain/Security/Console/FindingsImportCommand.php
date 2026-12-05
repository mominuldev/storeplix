<?php

declare(strict_types=1);

namespace App\Domain\Security\Console;

use App\Domain\Security\Findings\FindingImporter;
use Illuminate\Console\Command;

/**
 * PHASE-9D P9D-25 `security:findings-import {file} {--pentest=}`: imports the person-entered findings JSON (idempotent by
 * ref). Prints counts only — never titles or descriptions (the console output may end up in shared logs).
 */
class FindingsImportCommand extends Command
{
    protected $signature = 'security:findings-import {file : Path to the findings JSON} {--pentest= : Pentest label, e.g. "Pentest Jan 2027"}';

    protected $description = 'Import pentest findings into the security findings register';

    public function handle(FindingImporter $importer): int
    {
        $file = (string) $this->argument('file');
        if (! is_file($file) || ! is_readable($file) || filesize($file) > 5 * 1024 * 1024) {
            $this->error('The file does not exist, is not readable or is larger than 5 MB.');

            return self::FAILURE;
        }
        $pentest = $this->option('pentest');
        $result = $importer->import((string) file_get_contents($file), is_string($pentest) && $pentest !== '' ? $pentest : null);
        if ($result['errors'] !== []) {
            $this->error('Nothing imported. Invalid entries: '.count($result['errors']));
            foreach ($result['errors'] as $error) {
                $this->line(' - '.$error);
            }

            return self::FAILURE;
        }
        $this->info("Imported {$result['imported']}, unchanged {$result['unchanged']}.");

        return self::SUCCESS;
    }
}
