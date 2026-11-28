<?php

declare(strict_types=1);

namespace App\Domain\Observability\Incidents;

use App\Domain\Admin\Authorization\PlatformPermission;
use App\Domain\Admin\Authorization\PlatformRole;
use App\Domain\Identity\Models\User;
use App\Domain\Shared\Http\UserRef;

/** PHASE-9A §7.4: possible owners = active staff (not disabled) whose role holds `manage_incidents`; you first. */
final class IncidentOwners
{
    /** @return list<string> */
    public static function roles(): array
    {
        return array_values(array_map(fn (PlatformRole $r) => $r->value,
            array_filter(PlatformRole::cases(), fn (PlatformRole $r) => $r->can(PlatformPermission::ManageIncidents))));
    }

    public static function isValid(string $userId): bool
    {
        return User::query()->whereKey(strtolower($userId))->whereIn('platform_role', self::roles())->whereNull('platform_disabled_at')->exists();
    }

    /** @return list<array{user: array{id: string, name: string}|null, platform_role: string, is_you: bool}> */
    public static function options(User $you): array
    {
        $users = User::query()->whereIn('platform_role', self::roles())->whereNull('platform_disabled_at')->orderBy('name')->orderBy('id')->get();

        return $users->sortBy(fn (User $u) => $u->id === $you->id ? 0 : 1, SORT_NUMERIC)->values()
            ->map(fn (User $u) => ['user' => UserRef::of($u), 'platform_role' => (string) $u->platform_role, 'is_you' => $u->id === $you->id])
            ->all();
    }
}
