#!/bin/sh
# Renders alertmanager.yml.tmpl with values from the environment (PHASE-9A-CONTRACT §8.1).
#   render.sh <template> <output>
# The Alertmanager image is busybox (no envsubst), so this is plain awk: every ${NAME} becomes ENVIRON[NAME]
# (taken literally, no regex or shell expansion of the value). Lines between "# webhook-begin" and "# webhook-end"
# are kept only when ALERTMANAGER_WEBHOOK_URL is non-empty. Used by the compose entrypoint and by CI
# (observability-config) before `amtool check-config`.
set -eu

tmpl="${1:?template path}"
out="${2:?output path}"

: "${ALERTMANAGER_SMTP_HOST:=mailpit}"
: "${ALERTMANAGER_SMTP_PORT:=1025}"
: "${ALERTMANAGER_SMTP_FROM:=alerts@storeplix.test}"
: "${ALERTMANAGER_SMTP_USERNAME:=}"
: "${ALERTMANAGER_SMTP_PASSWORD:=}"
: "${ALERTMANAGER_SMTP_REQUIRE_TLS:=false}"
: "${ALERTMANAGER_EMAIL_TO:=oncall@storeplix.test}"
: "${ALERTMANAGER_WEBHOOK_URL:=}"
export ALERTMANAGER_SMTP_HOST ALERTMANAGER_SMTP_PORT ALERTMANAGER_SMTP_FROM ALERTMANAGER_SMTP_USERNAME \
  ALERTMANAGER_SMTP_PASSWORD ALERTMANAGER_SMTP_REQUIRE_TLS ALERTMANAGER_EMAIL_TO ALERTMANAGER_WEBHOOK_URL

case "$ALERTMANAGER_SMTP_REQUIRE_TLS" in
  true|false) ;;
  *) echo "render.sh: ALERTMANAGER_SMTP_REQUIRE_TLS must be true or false" >&2; exit 1 ;;
esac

umask 077
awk '
  /^[[:space:]]*# webhook-begin/ { inhook = 1; next }
  /^[[:space:]]*# webhook-end/   { inhook = 0; next }
  inhook && ENVIRON["ALERTMANAGER_WEBHOOK_URL"] == "" { next }
  {
    line = $0
    res = ""
    while ((start = index(line, "${")) > 0) {
      rest = substr(line, start + 2)
      stop = index(rest, "}")
      if (stop == 0) break
      name = substr(rest, 1, stop - 1)
      res = res substr(line, 1, start - 1) ENVIRON[name]
      line = substr(rest, stop + 1)
    }
    print res line
  }
' "$tmpl" > "$out"
