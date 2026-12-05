#!/usr/bin/env python3
"""Store Plix: static checks of the Phase 9c compose profiles (PHASE-9C-CONTRACT §2.4, §4.2, §5.3).

Usage (from the repository root; the JSON holds every resolved secret of the shell, so keep it in a temp dir):
    COMPOSE_PROFILES= docker compose config --format json > "$tmp/default.json"
    docker compose --profile <profile> config --format json > "$tmp/<profile>.json"
    python3 infrastructure/loadtest/tests/check-profiles.py "$tmp/default.json" <profile>=$tmp/<profile>.json ...

Profiles: replica, storefront-cache, loadtest. Prints one line per problem and exits 1 if there is any. It never
prints environment values.
"""
import json
import sys

PROFILES = {
    "replica": {"postgres-replica-primary", "postgres-replica"},
    "storefront-cache": {"redis-cache"},
    "loadtest": {
        "redis-cache-load", "postgres-load", "redis-load", "api-load-migrate", "api-load", "queue-load", "nginx-load",
        "storefront-load-build", "storefront-load-a", "storefront-load-b", "k6",
    },
}
# Contract ports (127.0.0.1 only).
PORTS = {
    "postgres-replica": {"5435"}, "postgres-replica-primary": {"5434"}, "redis-cache": {"6380"},
    "storefront-load-a": {"3020"}, "storefront-load-b": {"3021"}, "nginx-load": {"8020"},
}
DEV_VOLUMES = {"pgdata", "redisdata", "pgdata_pitr", "nm_root", "nm_merchant", "nm_admin", "nm_storefront", "nm_ui",
               "nm_types", "nm_api_client", "nm_config"}
# Load services that must have no route out (internal network only).
LOAD_INTERNAL_ONLY = {"redis-cache-load", "postgres-load", "redis-load", "api-load-migrate", "api-load", "queue-load", "k6"}
# The only writable bind mounts allowed in the load stack (k6 summaries, git-ignored).
LOAD_RW_BINDS = {"tests/load/results"}
# Images that are built here (not pulled) and need no digest.
BUILT = {"storeplix-api:load"}

errors = []


def err(msg):
    errors.append(msg)


def load(path):
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


def main(argv):
    if len(argv) < 3:
        print(__doc__)
        return 2
    default = load(argv[1])
    dsvc = default["services"]
    all_9c = set().union(*PROFILES.values())
    for name in sorted(all_9c & set(dsvc)):
        err(f"{name} starts without its profile")

    for arg in argv[2:]:
        profile, _, path = arg.partition("=")
        if profile not in PROFILES:
            err(f"unknown profile {profile}")
            continue
        cfg = load(path)
        svc = cfg["services"]
        nets = cfg.get("networks", {})
        expected = PROFILES[profile]
        # The profile adds exactly its services and leaves every default service as it is.
        if set(svc) - set(dsvc) != expected:
            err(f"[{profile}] services added: {sorted(set(svc) - set(dsvc))}, expected {sorted(expected)}")
        for name in dsvc:
            if dsvc[name] != svc.get(name):
                err(f"[{profile}] changes the default service {name}")
        for name in sorted(expected & set(svc)):
            s = svc[name]
            if profile not in (s.get("profiles") or []):
                err(f"[{profile}] {name}: not in profile {profile}")
            image = s.get("image", "")
            if image not in BUILT and "@sha256:" not in image:
                err(f"[{profile}] {name}: image not pinned by digest ({image})")
            if ":latest" in image:
                err(f"[{profile}] {name}: image uses :latest")
            published = set()
            for port in s.get("ports", []):
                published.add(str(port.get("published")))
                if port.get("host_ip") != "127.0.0.1":
                    err(f"[{profile}] {name}: port {port.get('published')} is not bound to 127.0.0.1")
            if name in PORTS and published != PORTS[name]:
                err(f"[{profile}] {name}: published ports {sorted(published)}, expected {sorted(PORTS[name])}")
            if name not in PORTS and published:
                err(f"[{profile}] {name}: publishes {sorted(published)} but should publish nothing")
            for vol in s.get("volumes", []):
                src = vol.get("source", "")
                if vol.get("type") == "volume" and src in DEV_VOLUMES:
                    err(f"[{profile}] {name}: uses the dev volume {src}")
                if profile == "loadtest" and vol.get("type") == "bind" and not vol.get("read_only"):
                    if not any(src.endswith(p) for p in LOAD_RW_BINDS):
                        err(f"[{profile}] {name}: writable bind mount {vol.get('target')} (only tests/load/results may be)")
            if profile == "loadtest" and name in LOAD_INTERNAL_ONLY:
                for net in s.get("networks", {}):
                    if not nets.get(net, {}).get("internal"):
                        err(f"[{profile}] {name}: on network {net}, which has a route out (must be internal only)")
            if profile == "loadtest" and name == "k6":
                tag = image.split("@")[0]
                if not tag.startswith("grafana/k6:") or tag.endswith(":latest"):
                    err(f"[{profile}] k6: must be grafana/k6 with an exact version ({tag})")
            command = " ".join(s.get("command") or [])
            if profile == "loadtest" and ("next dev" in command or "artisan serve" in command):
                err(f"[{profile}] {name}: runs a dev server")
        if profile == "loadtest":
            env = svc.get("api-load", {}).get("environment", {})
            if env.get("DB_HOST") != "postgres-load" or env.get("REDIS_HOST") != "redis-load":
                err("[loadtest] api-load must use postgres-load and redis-load")
            for flag in ("PAYMENTS_FAKE", "COURIERS_FAKE", "DOMAINS_FAKE", "WEBHOOKS_OUT_FAKE", "BILLING_FAKE"):
                if env.get(flag) != "true":
                    err(f"[loadtest] api-load: {flag} must be true")
            for key, want in (("SMS_DRIVER", "log"), ("MAIL_MAILER", "log"), ("CAMPAIGN_MAILER", "log"),
                              ("APP_DEBUG", "false"), ("LOAD_TOOLS_ENABLED", "true")):
                if env.get(key) != want:
                    err(f"[loadtest] api-load: {key} must be {want}")
            if env.get("APP_ENV") in ("local", "production"):
                err("[loadtest] api-load: APP_ENV must be neither local nor production")
            cmd = " ".join(svc.get("api-load", {}).get("command") or [])
            if "artisan serve" in cmd or "php-fpm" not in cmd:
                err("[loadtest] api-load must run php-fpm, not artisan serve")
            if svc.get("api-load", {}).get("build", {}).get("target") != "app":
                err("[loadtest] api-load must build the Dockerfile target `app` (php-fpm)")
            for sf in ("storefront-load-a", "storefront-load-b"):
                cmd = " ".join(svc.get(sf, {}).get("command") or [])
                if "storefront-start.sh" not in cmd:
                    err(f"[loadtest] {sf}: must run next start through storefront-start.sh")
                vols = {v.get("source"): v.get("read_only") for v in svc.get(sf, {}).get("volumes", []) if v.get("type") == "volume"}
                if vols.get("load_sf_build") is not True:
                    err(f"[loadtest] {sf}: must mount the shared build load_sf_build read-only")
            if not nets.get("load", {}).get("internal"):
                err("[loadtest] network `load` must be internal")
        print(f"[{profile}] checked {len(expected & set(svc))} services")

    for line in errors:
        print(f"ERROR {line}")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
