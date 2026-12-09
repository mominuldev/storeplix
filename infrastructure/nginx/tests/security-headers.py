#!/usr/bin/env python3
"""Phase 9d (PHASE-9D-CONTRACT §2.2–§2.4, §2.6, §8; S389, S390, S392, S393): CI `security-headers`.

Starts the real nginx config in throwaway containers and checks the exact header set of every nginx surface:
  * API listener :8000 (conf.d, as in docker-compose / production): shared set, no X-Powered-By, upstream values kept
    without a duplicate (Referrer-Policy: no-referrer, own CSP, own X-Frame-Options), nginx's own 404/413 answers.
  * Dev SPA host (conf.d/spa.conf): shared set + the Vite dev CSP, no second CSP on API JSON.
  * Production SPA (production/templates + snippets): exact merchant/admin CSP per CSP_MODE_* (off | report-only |
    enforce | empty/garbage = enforce), Reporting-Endpoints, HSTS only when HSTS_ENABLED=true and never on *.localhost,
    every template variable rendered.
The storefront's headers come from Next (SF Vitest, QA phase9d-headers) and the API's CSP / no-store / HSTS from
Laravel (Pest); php-fpm is replaced by tests/fcgi-echo.js, which can be told to send headers (X-Echo-Headers).

Usage: security-headers.py --nginx-image IMG --node-image IMG [--prefix sp9d-infra-sh] [--dist-merchant DIR --dist-admin DIR]
Without --dist-* a stub build (index.html + one asset) is used. Only containers/networks named <prefix>-* are created
and removed. Exit 1 on any mismatch.
"""
import argparse
import http.client
import os
import subprocess
import sys
import tempfile
import time

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
NGINX = os.path.join(ROOT, "infrastructure", "nginx")

SHARED = {
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "strict-origin-when-cross-origin",
    "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), hid=(), "
                          "bluetooth=(), browsing-topics=()",
    "cross-origin-opener-policy": "same-origin",
}
NEVER = ["x-powered-by", "x-xss-protection"]
HSTS_PLATFORM = "max-age=31536000; includeSubDomains"
MEDIA = "https://media.storeplix.test"
SENTRY = "https://o1.ingest.sentry.test"
BILLING = ""


def spa_policy(app):
    frame = "https:" if app == "merchant" else "'none'"
    return ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
            "font-src 'self' https://fonts.gstatic.com; "
            f"img-src 'self' data: blob: {MEDIA}; connect-src 'self' {SENTRY}; frame-src {frame}; "
            "worker-src 'self' blob:; object-src 'none'; base-uri 'self'; "
            f"form-action 'self' {BILLING}; frame-ancestors 'none'; upgrade-insecure-requests; "
            f"report-uri /api/v1/csp-reports?app={app}; report-to csp")


DEV_SPA_CSP = ("default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline' "
               "https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com; img-src 'self' data: blob: "
               "http://localhost:8010; connect-src 'self' ws: wss:; frame-src http://*.localhost http://*.storeplix.test; "
               "frame-ancestors 'none'; base-uri 'self'; form-action 'self'")

errors = []


def sh(*args, check=True, capture=True):
    r = subprocess.run(list(args), capture_output=capture, text=True)
    if check and r.returncode != 0:
        raise SystemExit(f"command failed ({r.returncode}): {' '.join(args)}\n{r.stdout}\n{r.stderr}")
    return r.stdout.strip() if capture else ""


def published(name, port):
    out = sh("docker", "port", name, str(port))
    return int(out.splitlines()[0].rsplit(":", 1)[1])


def wait_http(port, host="localhost", path="/"):
    for _ in range(60):
        try:
            request(port, host, path)
            return
        except OSError:
            time.sleep(0.5)
    raise SystemExit(f"nothing answers on 127.0.0.1:{port}")


def request(port, host, path, method="GET", headers=None, body=None):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    h = {"Host": host}
    h.update(headers or {})
    conn.request(method, path, body=body, headers=h)
    resp = conn.getresponse()
    resp.read()
    hdrs = {}
    for k, v in resp.getheaders():
        hdrs.setdefault(k.lower(), []).append(v)
    conn.close()
    return resp.status, hdrs


def check(label, port, host, path, *, status=None, expect=None, absent=(), method="GET", headers=None, body=None):
    """expect: header -> exact value (sent exactly once). absent: headers that must not be sent."""
    got_status, hdrs = request(port, host, path, method, headers, body)
    problems = []
    if status is not None and got_status != status:
        problems.append(f"status {got_status}, want {status}")
    want = dict(SHARED)
    want.update(expect or {})
    for name, value in want.items():
        values = hdrs.get(name, [])
        if value is None:
            if values:
                problems.append(f"{name} must be absent, got {values}")
        elif values != [value]:
            problems.append(f"{name}: got {values}, want [{value!r}]")
    for name in list(NEVER) + list(absent):
        if name in hdrs:
            problems.append(f"{name} must be absent, got {hdrs[name]}")
    server = hdrs.get("server", [""])
    if server != ["nginx"]:
        problems.append(f"server banner {server} (server_tokens off expected)")
    if problems:
        errors.append(f"{label}: " + "; ".join(problems))
        print(f"FAIL {label}")
        for p in problems:
            print(f"     {p}")
    else:
        print(f"ok   {label}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--nginx-image", required=True)
    ap.add_argument("--node-image", required=True)
    ap.add_argument("--prefix", default="sp9d-infra-sh")
    ap.add_argument("--dist-merchant")
    ap.add_argument("--dist-admin")
    a = ap.parse_args()
    p = a.prefix
    net = f"{p}-net"
    names = [f"{p}-fcgi", f"{p}-dev", f"{p}-prod-a", f"{p}-prod-b", f"{p}-prod-c"]

    tmp = tempfile.mkdtemp(prefix=f"{p}-")
    os.chmod(tmp, 0o755)
    empty = os.path.join(tmp, "empty.conf")
    open(empty, "w").close()
    dists = {}
    for app, given in (("merchant-dashboard", a.dist_merchant), ("super-admin", a.dist_admin)):
        if given:
            dists[app] = os.path.abspath(given)
            continue
        d = os.path.join(tmp, app)
        os.makedirs(os.path.join(d, "assets"))
        with open(os.path.join(d, "index.html"), "w") as f:
            f.write('<!doctype html><html><head><script type="module" src="/assets/app.js"></script></head>'
                    '<body><div id="root"></div></body></html>\n')
        with open(os.path.join(d, "assets", "app.js"), "w") as f:
            f.write("document.getElementById('root').textContent = 'ok';\n")
        for root, dirs, files in os.walk(tmp):
            for x in dirs:
                os.chmod(os.path.join(root, x), 0o755)
            for x in files:
                os.chmod(os.path.join(root, x), 0o644)
        dists[app] = d

    def cleanup():
        for n in names:
            subprocess.run(["docker", "rm", "-f", n], capture_output=True)
        subprocess.run(["docker", "network", "rm", net], capture_output=True)

    cleanup()
    try:
        sh("docker", "network", "create", net)
        sh("docker", "run", "-d", "--name", f"{p}-fcgi", "--network", net, "--network-alias", "api",
           "-v", f"{NGINX}/tests/fcgi-echo.js:/echo.js:ro", a.node_image, "node", "/echo.js")

        # ---- dev / API: the conf.d directory exactly as docker-compose mounts it
        sh("docker", "run", "-d", "--name", f"{p}-dev", "--network", net,
           "-p", "127.0.0.1::8000", "-p", "127.0.0.1::80",
           "-v", f"{NGINX}/nginx.conf:/etc/nginx/nginx.conf:ro", "-v", f"{NGINX}/conf.d:/etc/nginx/conf.d:ro",
           a.nginx_image)

        common_prod = [
            "-e", f"SPA_MEDIA_ORIGINS={MEDIA}", "-e", f"SPA_SENTRY_ORIGINS={SENTRY}",
            "-e", f"SPA_BILLING_FORM_ORIGINS={BILLING}", "-e", "SPA_API_FASTCGI=api:9000",
            "-v", f"{NGINX}/nginx.conf:/etc/nginx/nginx.conf:ro",
            "-v", f"{empty}:/etc/nginx/conf.d/default.conf:ro",
            "-v", f"{NGINX}/conf.d/security-headers.conf:/etc/nginx/conf.d/security-headers.conf:ro",
            "-v", f"{NGINX}/snippets:/etc/nginx/snippets:ro",
            "-v", f"{NGINX}/production/templates:/etc/nginx/templates:ro",
            "-v", f"{dists['merchant-dashboard']}:/usr/share/storeplix/merchant-dashboard:ro",
            "-v", f"{dists['super-admin']}:/usr/share/storeplix/super-admin:ro",
        ]
        modes = {
            "a": {"CSP_MODE_MERCHANT": "enforce", "CSP_MODE_ADMIN": "report-only", "HSTS_ENABLED": "true"},
            "b": {"CSP_MODE_MERCHANT": "off", "CSP_MODE_ADMIN": "enforce", "HSTS_ENABLED": "false"},
            "c": {"CSP_MODE_MERCHANT": "", "CSP_MODE_ADMIN": "bogus", "HSTS_ENABLED": ""},
        }
        for key, env in modes.items():
            args = ["docker", "run", "-d", "--name", f"{p}-prod-{key}", "--network", net, "-p", "127.0.0.1::8080"]
            for k, v in env.items():
                args += ["-e", f"{k}={v}"]
            sh(*(args + common_prod + [a.nginx_image]))

        dev_api, dev_web = published(f"{p}-dev", 8000), published(f"{p}-dev", 80)
        prod = {k: published(f"{p}-prod-{k}", 8080) for k in modes}
        wait_http(dev_api)
        for port in prod.values():
            wait_http(port)

        for n in [f"{p}-dev"] + [f"{p}-prod-{k}" for k in modes]:
            out = subprocess.run(["docker", "exec", n, "nginx", "-t"], capture_output=True, text=True)
            ok = out.returncode == 0
            print(("ok  " if ok else "FAIL") + f" nginx -t {n}")
            if not ok:
                errors.append(f"nginx -t {n}: {out.stderr.strip()}")
        for k in modes:
            rendered = sh("docker", "exec", f"{p}-prod-{k}", "sh", "-c",
                          "cat /etc/nginx/conf.d/spa-security.conf /etc/nginx/conf.d/spa.conf | grep -v '^ *#' | grep -c '[$]{' || true")
            if rendered != "0":
                errors.append(f"prod-{k}: {rendered} unrendered template variable line(s)")
                print(f"FAIL prod-{k} template variables left: {rendered}")

        print("--- API listener :8000")
        check("api: php-fpm answer, nothing set upstream", dev_api, "localhost", "/api/v1/health", status=200,
              expect={"content-security-policy": None, "strict-transport-security": None})
        check("api: upstream values win, no duplicate", dev_api, "localhost", "/api/v1/stores/x/receipt", status=200,
              headers={"X-Echo-Headers": "Referrer-Policy: no-referrer || X-Frame-Options: SAMEORIGIN || "
                                          "Content-Security-Policy: default-src 'none'; sandbox || "
                                          "Strict-Transport-Security: max-age=31536000; includeSubDomains"},
              expect={"referrer-policy": "no-referrer", "x-frame-options": "SAMEORIGIN",
                      "content-security-policy": "default-src 'none'; sandbox",
                      "strict-transport-security": HSTS_PLATFORM})
        check("api: nginx 404 (internal path)", dev_api, "localhost", "/api/v1/internal/metrics", status=404)
        check("api: nginx 404 (.php path info)", dev_api, "localhost", "/index.php/api/v1/x", status=404)
        check("api: nginx 413", dev_api, "localhost", "/api/v1/x", method="POST", body=b"a" * (7 * 1024 * 1024),
              status=413)

        print("--- dev SPA host (Vite policy)")
        check("dev spa: page (Vite down = 502)", dev_web, "app.localhost", "/orders", status=502,
              expect={"content-security-policy": DEV_SPA_CSP})
        check("dev spa: API JSON keeps only Laravel's CSP", dev_web, "admin.localhost", "/api/v1/admin/me", status=200,
              headers={"X-Echo-Headers": "Content-Security-Policy: default-src 'none'; frame-ancestors 'none'"},
              expect={"content-security-policy": "default-src 'none'; frame-ancestors 'none'"})

        print("--- production SPA")
        m, ad = spa_policy("merchant"), spa_policy("admin")
        rep_m, rep_a = 'csp="/api/v1/csp-reports?app=merchant"', 'csp="/api/v1/csp-reports?app=admin"'
        off = {"content-security-policy": None, "content-security-policy-report-only": None,
               "reporting-endpoints": None}
        enf = lambda pol, rep: {"content-security-policy": pol, "content-security-policy-report-only": None,  # noqa: E731
                                "reporting-endpoints": rep}
        # P9DA-QA-3: the report-only value drops `upgrade-insecure-requests` (ignored there, warns in the console).
        ro = lambda pol, rep: {"content-security-policy": None,  # noqa: E731
                               "content-security-policy-report-only": pol.replace(" upgrade-insecure-requests;", ""),
                               "reporting-endpoints": rep}
        a_ = prod["a"]
        check("A merchant enforce + HSTS: /", a_, "app.storeplix.test", "/", status=200,
              expect={**enf(m, rep_m), "strict-transport-security": HSTS_PLATFORM, "cache-control": "no-cache"})
        check("A merchant: client route /orders", a_, "app.storeplix.test", "/orders", status=200,
              expect={**enf(m, rep_m), "strict-transport-security": HSTS_PLATFORM})
        check("A merchant: asset", a_, "app.storeplix.test", "/assets/" + first_asset(dists["merchant-dashboard"]),
              status=200, expect={**enf(m, rep_m), "strict-transport-security": HSTS_PLATFORM,
                                  "cache-control": "public, max-age=31536000, immutable"})
        check("A merchant: missing asset 404", a_, "app.storeplix.test", "/assets/missing.js", status=404,
              expect={**enf(m, rep_m), "strict-transport-security": HSTS_PLATFORM})
        check("A merchant: internal 404", a_, "app.storeplix.test", "/api/v1/internal/metrics", status=404,
              expect={**enf(m, rep_m), "strict-transport-security": HSTS_PLATFORM})
        check("A merchant: API JSON keeps Laravel CSP + HSTS", a_, "app.storeplix.test", "/api/v1/me", status=200,
              headers={"X-Echo-Headers": "Content-Security-Policy: default-src 'none' || "
                                          "Strict-Transport-Security: max-age=31536000; includeSubDomains"},
              expect={"content-security-policy": "default-src 'none'", "content-security-policy-report-only": None,
                      "reporting-endpoints": None, "strict-transport-security": HSTS_PLATFORM})
        check("A admin report-only + HSTS", a_, "admin.storeplix.test", "/audit-log", status=200,
              expect={**ro(ad, rep_a), "strict-transport-security": HSTS_PLATFORM})
        check("A merchant on app.localhost: no HSTS", a_, "app.localhost", "/", status=200,
              expect={**enf(m, rep_m), "strict-transport-security": None})
        b_ = prod["b"]
        check("B merchant off, no HSTS", b_, "app.storeplix.test", "/", status=200,
              expect={**off, "strict-transport-security": None})
        check("B admin enforce, no HSTS", b_, "admin.storeplix.test", "/", status=200,
              expect={**enf(ad, rep_a), "strict-transport-security": None})
        c_ = prod["c"]
        check("C merchant empty mode = enforce", c_, "app.storeplix.test", "/", status=200,
              expect={**enf(m, rep_m), "strict-transport-security": None})
        check("C admin unknown mode = enforce", c_, "admin.storeplix.test", "/", status=200,
              expect={**enf(ad, rep_a), "strict-transport-security": None})
    finally:
        if errors:
            for n in names:
                out = subprocess.run(["docker", "logs", "--tail", "20", n], capture_output=True, text=True)
                print(f"--- logs {n}\n{out.stdout}{out.stderr}")
        cleanup()

    print(f"\n{len(errors)} failure(s)")
    for e in errors:
        print(f"::error::{e}")
    sys.exit(1 if errors else 0)


def first_asset(dist):
    for name in sorted(os.listdir(os.path.join(dist, "assets"))):
        if name.endswith(".js"):
            return name
    raise SystemExit(f"no .js asset in {dist}/assets")


if __name__ == "__main__":
    main()
