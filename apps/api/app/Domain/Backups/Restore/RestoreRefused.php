<?php

declare(strict_types=1);

namespace App\Domain\Backups\Restore;

use RuntimeException;

/** PHASE-9B S374: the connection is, or cannot be told apart from, the production database. Safe to print. */
final class RestoreRefused extends RuntimeException {}
