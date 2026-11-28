<?php

declare(strict_types=1);

use App\Domain\Tenancy\Database\RlsPolicies;
use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

/**
 * PHASE-9A §4.2 / §11: the readiness write probe (one row per API node, UPSERT + SELECT through the app connection).
 * Platform table (RlsTables::PLATFORM): the app role may SELECT, INSERT and UPDATE it — nothing else (S363).
 */
return new class extends Migration
{
    public function up(): void
    {
        Schema::create('health_probes', function (Blueprint $table) {
            $table->string('node', 64)->primary();
            $table->timestampTz('checked_at');
        });

        $db = DB::connection();
        if ($db->getDriverName() === 'pgsql' && RlsPolicies::roleExists($db, RlsPolicies::APP_ROLE)) {
            $db->statement('REVOKE ALL ON health_probes FROM '.RlsPolicies::APP_ROLE);
            $db->statement('GRANT SELECT, INSERT, UPDATE ON health_probes TO '.RlsPolicies::APP_ROLE);
        }
    }

    public function down(): void
    {
        Schema::dropIfExists('health_probes');
    }
};
