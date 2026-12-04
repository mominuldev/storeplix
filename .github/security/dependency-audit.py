#!/usr/bin/env python3
"""Phase 9d (PHASE-9D-CONTRACT §3, P9D-8, P9D-24; S394): dependency audit gate + `dependency-audit.json`.

Stdlib only (runs on a bare GitHub runner and in CI containers). Two commands:

  check-exceptions --exceptions FILE [--today YYYY-MM-DD]
      Validates .github/security/audit-exceptions.yml: strict format, five required fields, reason >= 20 chars,
      today <= expires_on <= today + 30 days, no duplicate (advisory_id, package). Exit 1 on any problem.

  report --composer-audit F --composer-lock F --pnpm-prod F --pnpm-all F --exceptions F --out F
         [--composer-seconds N] [--pnpm-seconds N] [--run-id ID] [--commit SHA] [--started-at ISO]
         [--gate] [--summary F]
      Normalises `composer audit --locked --format=json` and `pnpm audit --json` (prod-only and all) into
      `DependencyAuditReport` (packages/types, schema storeplix.dependency-audit.v1) and writes it to --out.
      An audit whose JSON is missing or unreadable makes that ecosystem `failed` (fail closed, never "no advisories").
      --gate: exit 1 when an advisory is not covered by a valid exception and is High/Critical in a production
      dependency or Critical in a dev dependency, when an ecosystem could not be audited, or when the exceptions file is
      invalid. Advisory severities that cannot be read count as `high` (fail closed). --summary appends Markdown (e.g.
      $GITHUB_STEP_SUMMARY). Only advisory ids, packages and versions are printed — never tokens or file contents.
"""
import argparse
import datetime as dt
import json
import os
import re
import sys

SCHEMA = "storeplix.dependency-audit.v1"
SEVERITIES = ("critical", "high", "moderate", "low")
FAIL_PROD = {"critical", "high"}
FAIL_DEV = {"critical"}
MAX_EXCEPTION_DAYS = 30
FIELDS = ("advisory_id", "package", "reason", "owner", "expires_on")
MAX_REPORT_BYTES = 5 * 1024 * 1024


# ----------------------------------------------------------------------------------------------- exceptions file
def _scalar(raw, where):
    raw = raw.strip()
    if raw.startswith('"'):
        m = re.fullmatch(r'"((?:[^"\\]|\\.)*)"\s*(#.*)?', raw)
        if not m:
            raise ValueError(f"{where}: unterminated or malformed double-quoted value")
        return json.loads(f'"{m.group(1)}"')
    if raw.startswith("'"):
        m = re.fullmatch(r"'((?:[^']|'')*)'\s*(#.*)?", raw)
        if not m:
            raise ValueError(f"{where}: malformed single-quoted value")
        return m.group(1).replace("''", "'")
    value = re.split(r"\s+#", raw, maxsplit=1)[0].strip()
    if value[:1] in ("[", "{", "&", "*", "!", "|", ">"):
        raise ValueError(f"{where}: only plain or quoted scalars are allowed")
    return value


def parse_exceptions(text):
    """Strict subset: `exceptions: []` or `exceptions:` followed by `- key: value` blocks."""
    entries, current, seen_root, empty_list = [], None, False, False
    for n, line in enumerate(text.splitlines(), 1):
        where = f"line {n}"
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if "\t" in line:
            raise ValueError(f"{where}: tabs are not allowed")
        if not seen_root:
            m = re.fullmatch(r"exceptions:\s*(\[\s*\])?\s*(#.*)?", line)
            if not m:
                raise ValueError(f"{where}: the file must start with `exceptions:`")
            seen_root, empty_list = True, bool(m.group(1))
            continue
        if empty_list:
            raise ValueError(f"{where}: content after `exceptions: []`")
        m = re.fullmatch(r"  - ([a-z_]+):(.*)", line)
        if m:
            current = {}
            entries.append((n, current))
        else:
            m = re.fullmatch(r"    ([a-z_]+):(.*)", line)
            if not m or current is None:
                raise ValueError(f"{where}: expected `  - key: value` or `    key: value`")
        key, raw = m.group(1), m.group(2)
        if key not in FIELDS:
            raise ValueError(f"{where}: unknown key `{key}`")
        if key in current:
            raise ValueError(f"{where}: duplicate key `{key}`")
        current[key] = _scalar(raw, where)
    if not seen_root:
        raise ValueError("missing `exceptions:`")
    return entries


def validate_exceptions(path, today):
    """Returns (valid_entries, problems). Entries keep only the five contract fields."""
    try:
        with open(path, encoding="utf-8") as f:
            raw = parse_exceptions(f.read())
    except (OSError, ValueError) as e:
        return [], [f"{path}: {e}"]
    problems, valid, keys = [], [], set()
    for line, e in raw:
        where = f"{path} entry at line {line}"
        missing = [k for k in FIELDS if not e.get(k)]
        if missing:
            problems.append(f"{where}: missing {', '.join(missing)}")
            continue
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{2,99}", e["advisory_id"]):
            problems.append(f"{where}: advisory_id has an unexpected form")
        if not re.fullmatch(r"[@A-Za-z0-9][A-Za-z0-9._/@-]{0,213}", e["package"]):
            problems.append(f"{where}: package has an unexpected form")
        if len(e["reason"]) < 20:
            problems.append(f"{where}: reason must be at least 20 characters")
        try:
            expires = dt.date.fromisoformat(e["expires_on"])
        except ValueError:
            problems.append(f"{where}: expires_on must be YYYY-MM-DD")
            continue
        if expires < today:
            problems.append(f"{where}: EXPIRED on {expires} ({e['advisory_id']} {e['package']})")
            continue
        if expires > today + dt.timedelta(days=MAX_EXCEPTION_DAYS):
            problems.append(f"{where}: expires_on {expires} is more than {MAX_EXCEPTION_DAYS} days ahead")
            continue
        key = (e["advisory_id"], e["package"])
        if key in keys:
            problems.append(f"{where}: duplicate exception for {key[0]} {key[1]}")
            continue
        keys.add(key)
        valid.append({k: e[k] for k in FIELDS})
    return valid, problems


# ---------------------------------------------------------------------------------------------- audit parsers
def _load_json(path):
    if not path or not os.path.exists(path) or os.path.getsize(path) == 0:
        return None
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read()
    except OSError:
        return None
    # Some tools print a banner before the JSON; start at the first brace.
    start = text.find("{")
    if start < 0:
        return None
    try:
        return json.loads(text[start:])
    except json.JSONDecodeError:
        return None


def _severity(value):
    v = str(value or "").strip().lower()
    if v == "medium":
        v = "moderate"
    if v in ("info", "none"):
        v = "low"
    return v if v in SEVERITIES else "high"  # unknown → fail closed


def _fixed_from_range(patched):
    """'>=1.2.3' → '1.2.3'; '<0.0.0' (no fix) → None; anything else → as given (trimmed)."""
    if not patched:
        return None
    p = str(patched).strip()
    if p in ("<0.0.0", "", "None"):
        return None
    m = re.fullmatch(r">=\s*v?([0-9][0-9A-Za-z.+-]*)", p)
    return m.group(1) if m else p[:100]


def composer_ecosystem(audit_path, lock_path, seconds):
    audit, lock = _load_json(audit_path), _load_json(lock_path)
    eco = {"key": "composer", "packages": 0, "result": "failed", "duration_seconds": int(seconds or 0),
           "advisories": []}
    if lock is None:
        return eco, "composer.lock unreadable"
    prod = {p["name"]: p.get("version", "") for p in lock.get("packages", [])}
    dev = {p["name"]: p.get("version", "") for p in lock.get("packages-dev", [])}
    eco["packages"] = len(prod) + len(dev)
    if audit is None or not isinstance(audit.get("advisories", {}), (dict, list)):
        return eco, "composer audit produced no JSON"
    advisories = audit.get("advisories") or {}
    if isinstance(advisories, list):  # composer prints [] when there are none
        advisories = {}
    for package, items in advisories.items():
        if isinstance(items, dict):
            items = list(items.values())
        for a in items:
            name = a.get("packageName") or package
            eco["advisories"].append({
                "advisory_id": str(a.get("advisoryId") or a.get("cve") or "unknown")[:100],
                "package": name,
                "title": str(a.get("title") or "")[:300],
                "severity": _severity(a.get("severity")),
                "installed_version": str(prod.get(name) or dev.get(name) or "")[:100],
                "fixed_version": None,  # composer reports affected ranges only
                "dev_only": name in dev and name not in prod,
                "apps": ["api"],
            })
    return eco, None


def _pnpm_importer_app(path_entry):
    first = str(path_entry).split(">", 1)[0].strip()
    first = first.replace("__", "/")
    if first in (".", ""):
        return "root"
    return first.rstrip("/").split("/")[-1]


def _pnpm_advisories(doc):
    """Yields dicts with id, package, title, severity, installed, fixed, apps from either pnpm JSON form."""
    advisories = doc.get("advisories")
    if isinstance(advisories, dict):  # npm v6 audit shape (pnpm)
        for key, a in advisories.items():
            findings = a.get("findings") or []
            installed = sorted({str(f.get("version")) for f in findings if f.get("version")})
            apps = sorted({_pnpm_importer_app(p) for f in findings for p in (f.get("paths") or [])})
            yield {
                "advisory_id": str(a.get("github_advisory_id") or a.get("id") or key)[:100],
                "package": str(a.get("module_name") or "unknown"),
                "title": str(a.get("title") or "")[:300],
                "severity": _severity(a.get("severity")),
                "installed_version": ", ".join(installed)[:100],
                "fixed_version": _fixed_from_range(a.get("patched_versions")),
                "apps": apps,
            }
        return
    vulns = doc.get("vulnerabilities")
    if isinstance(vulns, dict):  # npm v7+ shape
        for name, v in vulns.items():
            for via in v.get("via") or []:
                if not isinstance(via, dict):
                    continue
                url = str(via.get("url") or "")
                ghsa = url.rsplit("/", 1)[-1] if "GHSA-" in url else str(via.get("source") or "unknown")
                fix = v.get("fixAvailable")
                yield {
                    "advisory_id": ghsa[:100],
                    "package": str(via.get("name") or name),
                    "title": str(via.get("title") or "")[:300],
                    "severity": _severity(via.get("severity")),
                    "installed_version": str(v.get("range") or "")[:100],
                    "fixed_version": (fix.get("version") if isinstance(fix, dict) else None),
                    "apps": [],
                }


def _pnpm_ok(doc):
    return isinstance(doc, dict) and (isinstance(doc.get("advisories"), dict)
                                      or isinstance(doc.get("vulnerabilities"), dict))


def pnpm_ecosystem(prod_path, all_path, seconds):
    prod_doc, all_doc = _load_json(prod_path), _load_json(all_path)
    eco = {"key": "pnpm", "packages": 0, "result": "failed", "duration_seconds": int(seconds or 0), "advisories": []}
    if not _pnpm_ok(prod_doc) or not _pnpm_ok(all_doc):
        err = (prod_doc or {}).get("error") or (all_doc or {}).get("error")
        detail = f" ({str(err.get('code') if isinstance(err, dict) else err)[:80]})" if err else ""
        return eco, f"pnpm audit produced no usable JSON{detail}"
    meta = all_doc.get("metadata") or {}
    eco["packages"] = int(meta.get("totalDependencies") or meta.get("dependencies") or 0)
    prod_keys = {(a["advisory_id"], a["package"]) for a in _pnpm_advisories(prod_doc)}
    seen = set()
    for a in _pnpm_advisories(all_doc):
        key = (a["advisory_id"], a["package"])
        if key in seen:
            continue
        seen.add(key)
        a["dev_only"] = key not in prod_keys
        eco["advisories"].append(a)
    return eco, None


# --------------------------------------------------------------------------------------------------- report
def gate_reason(adv):
    if adv["dev_only"]:
        return "critical in a dev dependency" if adv["severity"] in FAIL_DEV else None
    return f"{adv['severity']} in a production dependency" if adv["severity"] in FAIL_PROD else None


def cmd_report(a):
    today = dt.datetime.now(dt.timezone.utc).date()
    exceptions, exc_problems = validate_exceptions(a.exceptions, today)
    excepted = {(e["advisory_id"], e["package"]) for e in exceptions}
    ecosystems, errors, blocking, used = [], [], [], set()
    for eco, err in (composer_ecosystem(a.composer_audit, a.composer_lock, a.composer_seconds),
                     pnpm_ecosystem(a.pnpm_prod, a.pnpm_all, a.pnpm_seconds)):
        eco["advisories"].sort(key=lambda x: (SEVERITIES.index(x["severity"]), x["package"], x["advisory_id"]))
        failing = False
        for adv in eco["advisories"]:
            key = (adv["advisory_id"], adv["package"])
            reason = gate_reason(adv)
            if key in excepted:
                used.add(key)
                continue
            if reason:
                failing = True
                blocking.append((eco["key"], adv, reason))
        if err:
            errors.append(f"{eco['key']}: {err}")
        eco["result"] = "failed" if (failing or err) else "passed"
        ecosystems.append(eco)

    now = dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
    report = {
        "schema": SCHEMA,
        "run_id": str(a.run_id or "local"),
        "commit_sha": str(a.commit or "unknown"),
        "started_at": a.started_at or now,
        "finished_at": now,
        "ecosystems": ecosystems,
        "exceptions": exceptions,
    }
    body = json.dumps(report, indent=2, sort_keys=False) + "\n"
    if len(body.encode()) > MAX_REPORT_BYTES:
        errors.append("report exceeds 5 MB (the API rejects it)")
    with open(a.out, "w", encoding="utf-8") as f:
        f.write(body)

    unused = sorted(excepted - used)
    lines = ["## Dependency audit (PHASE-9D P9D-8)", "",
             "| Ecosystem | Packages | Critical | High | Moderate | Low | Result |", "|---|---|---|---|---|---|---|"]
    for eco in ecosystems:
        counts = {s: sum(1 for x in eco["advisories"] if x["severity"] == s) for s in SEVERITIES}
        lines.append(f"| {eco['key']} | {eco['packages']} | {counts['critical']} | {counts['high']} | "
                     f"{counts['moderate']} | {counts['low']} | {eco['result']} |")
    lines.append("")
    if blocking:
        lines += ["**Blocking advisories** (fix, or add a dated exception in `.github/security/audit-exceptions.yml`):",
                  ""]
        for eco_key, adv, reason in blocking:
            fixed = adv["fixed_version"] or "no fix listed"
            lines.append(f"- `{eco_key}` `{adv['package']}` {adv['installed_version'] or '?'} — {adv['advisory_id']} "
                         f"({reason}; fixed in {fixed}; apps: {', '.join(adv['apps']) or '-'})")
        lines.append("")
    for p in exc_problems + errors:
        lines.append(f"- **error:** {p}")
    for k in unused:
        lines.append(f"- note: exception {k[0]} {k[1]} matches no current advisory — remove it")
    for e in exceptions:
        if (e["advisory_id"], e["package"]) in used:
            lines.append(f"- excepted until {e['expires_on']}: {e['advisory_id']} {e['package']} (owner {e['owner']})")
    text = "\n".join(lines) + "\n"
    print(text)
    if a.summary:
        with open(a.summary, "a", encoding="utf-8") as f:
            f.write(text)
    for eco_key, adv, reason in blocking:
        print(f"::error::{eco_key} {adv['package']} {adv['advisory_id']}: {reason}")
    for p in exc_problems + errors:
        print(f"::error::{p}")
    failed = bool(blocking or exc_problems or errors)
    print(f"dependency audit: {'FAILED' if failed else 'passed'} -> {a.out}")
    return 1 if (a.gate and failed) else 0


def cmd_check_exceptions(a):
    today = dt.date.fromisoformat(a.today) if a.today else dt.datetime.now(dt.timezone.utc).date()
    valid, problems = validate_exceptions(a.exceptions, today)
    for p in problems:
        print(f"::error::{p}")
    print(f"{a.exceptions}: {len(valid)} valid exception(s), {len(problems)} problem(s)")
    return 1 if problems else 0


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("check-exceptions")
    c.add_argument("--exceptions", required=True)
    c.add_argument("--today")
    r = sub.add_parser("report")
    for name in ("composer-audit", "composer-lock", "pnpm-prod", "pnpm-all", "exceptions", "out"):
        r.add_argument(f"--{name}", required=True)
    r.add_argument("--composer-seconds", type=int, default=0)
    r.add_argument("--pnpm-seconds", type=int, default=0)
    r.add_argument("--run-id")
    r.add_argument("--commit")
    r.add_argument("--started-at")
    r.add_argument("--gate", action="store_true")
    r.add_argument("--summary")
    a = ap.parse_args()
    sys.exit(cmd_check_exceptions(a) if a.cmd == "check-exceptions" else cmd_report(a))


if __name__ == "__main__":
    main()
