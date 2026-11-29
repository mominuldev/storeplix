#!/usr/bin/env bash
# TEST ONLY (S373): deterministic check that no secret is ever a command-line argument. Not `ps` sampling: a program
# that lives for a millisecond is caught too.
#
#   argv-shims.sh install <dir>          put a shim for every program below into <dir>; run the script under test with
#                                        PATH=<dir>:$PATH and ARGV_LOG=<file>. Each call is logged, then really executed.
#   argv-shims.sh check <log> [NAME ...] fail when an argument in the log holds the value of one of the environment
#                                        variables NAME, or looks like a secret assignment (…PASSWORD=x, …_SECRET=x,
#                                        …TOKEN=x, …CIPHER_PASS=x, APP_KEY=x, a bearer header). Prints program names and
#                                        variable names, never values.
# Optional hook for the network test: with DRILL_PROBE=<script>, the docker shim runs `<script> replay <container>`
# before `docker stop` of a drill's replay server (the one that has the repository credentials) and logs its result.
set -euo pipefail

programs=(env php docker curl psql jq pgbackrest sed grep awk git)

case "${1:-}" in
  install)
    dir="${2:?directory}"
    mkdir -p "$dir"
    dir="$(cd "$dir" && pwd)"
    cat >"${dir}/.shim" <<'SHIM'
#!/bin/bash
name="${0##*/}"
self="${0%/*}"
real=""
IFS=: read -ra parts <<<"$PATH"
for part in "${parts[@]}"; do
  if [ "$part" != "$self" ] && [ -x "${part}/${name}" ]; then
    real="${part}/${name}"
    break
  fi
done
[ -n "$real" ] || { echo "argv shim: ${name} not found" >&2; exit 127; }
if [ -n "${ARGV_LOG:-}" ]; then
  # One line per call: program, then each argument after a unit separator (newlines and tabs flattened).
  line="$name"
  for arg in "$@"; do line+=$'\x1f'"${arg//[$'\n\t']/ }"; done
  printf '%s\n' "$line" >>"$ARGV_LOG"
fi
if [ "$name" = docker ] && [ -n "${DRILL_PROBE:-}" ] && [ "${1:-}" = stop ] && [[ "${*: -1}" == storeplix-drill-*-replay ]]; then
  PATH="${PATH//"${self}:"/}" DRILL_PROBE='' "$DRILL_PROBE" replay "${*: -1}" >>"${DRILL_PROBE_LOG:?}" 2>&1 \
    || echo "PROBE FAILED" >>"$DRILL_PROBE_LOG"
fi
exec "$real" "$@"
SHIM
    chmod 0755 "${dir}/.shim"
    for program in "${programs[@]}"; do
      cp "${dir}/.shim" "${dir}/${program}"
    done
    echo "shims installed for: ${programs[*]}"
    ;;
  check)
    log="${2:?log file}"
    shift 2
    [ -s "$log" ] || { echo "argv check: ${log} is empty, the shims were not used" >&2; exit 1; }
    bad=0
    calls=0
    while IFS= read -r line; do
      calls=$((calls + 1))
      program="${line%%$'\x1f'*}"
      for name in "$@"; do
        value="${!name:-}"
        if [ "${#value}" -ge 4 ] && [[ "$line" == *"$value"* ]]; then
          echo "argv check: the value of ${name} is an argument of ${program}" >&2
          bad=1
        fi
      done
      if [[ "$line" =~ ([A-Z_]*(PASSWORD|PASSWD|_SECRET|_KEY_SECRET|TOKEN|CIPHER_PASS|APP_KEY|_S3_KEY))=([^$'\x1f'[:space:]]) ]]; then
        # shellcheck disable=SC2016
        case "${BASH_REMATCH[3]}" in '$') ;; *)
          echo "argv check: ${BASH_REMATCH[1]}=<value> is an argument of ${program}" >&2
          bad=1
          ;;
        esac
      fi
      if [[ "$line" =~ [Bb]earer[[:space:]]+[A-Za-z0-9] ]]; then
        echo "argv check: a bearer header is an argument of ${program}" >&2
        bad=1
      fi
    done <"$log"
    echo "argv check: ${calls} calls, $([ "$bad" -eq 0 ] && echo "no secret in any argument" || echo FAILED)"
    exit "$bad"
    ;;
  *)
    sed -n '2,15p' "$0" >&2
    exit 2
    ;;
esac
