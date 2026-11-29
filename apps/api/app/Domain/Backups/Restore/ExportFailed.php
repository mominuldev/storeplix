<?php

declare(strict_types=1);

namespace App\Domain\Backups\Restore;

use RuntimeException;

/** PHASE-9B §8.4: `backups:export-tenant-rows` cannot go on (its message is safe to print). */
final class ExportFailed extends RuntimeException {}
