# syntax=docker/dockerfile:1
# Store Plix — PostgreSQL 16 with pgBackRest (PHASE-9B-CONTRACT §3.1, ADR 0032). Used by the compose `backups`
# profile (`postgres-pitr`, `backup-s3-init`, `backup-reporter`), the CI job `backup-restore`, restore drills
# (restore-drill.sh --docker) and, in the default production topology (Q412), the database VM.
#
# Build (context = infrastructure/):
#   docker build -f infrastructure/docker/postgres-backup/Dockerfile -t storeplix-postgres-backup:dev infrastructure
#
# Pins (each released >= 14 days before 2026-11-29, PHASE-9B standing rules):
#   - postgres:16.15-alpine3.24 by digest (pushed 2026-11-06). Same Alpine/musl family as the dev `postgres:16-alpine`
#     image, so a data directory moves between them without a collation change. Bump both together.
#   - pgBackRest 2.60.0 (released 2026-10-18; 2.60.1 of 2026-11-16 was < 14 days old). Built from the release tarball,
#     verified by SHA-256. Supports PostgreSQL 16, `repo1-s3-uri-style=path` and http:// S3 endpoints (dev/CI only).
#   - tini (the init, see ENTRYPOINT) and the runtime libraries come from the pinned Alpine 3.24 branch (security fixes only). Alpine drops superseded package
#     versions from its mirrors, so they are not pinned to exact apk versions (recorded in RUNBOOK §14).

ARG PG_IMAGE=postgres:16.15-alpine3.24@sha256:aa6cb33cf4c19c765cefcf48d96176258800870a9a1e930ad126200f9d825139

FROM ${PG_IMAGE} AS build
ARG PGBACKREST_VERSION=2.60.0
ARG PGBACKREST_SHA256=7409309d5b69365ecc21f3f9c377056a6a4cdc327ce062e41354a442989d22d0
RUN set -eux; \
    # py3-yaml: the 2.60 meson build runs build/build.py, which imports yaml.
    apk add --no-cache --virtual .build-deps build-base meson ninja pkgconf py3-yaml curl \
        openssl-dev lz4-dev zstd-dev bzip2-dev libxml2-dev zlib-dev; \
    # libpq headers + pkg-config file ship with the postgres image under /usr/local; fall back to Alpine's libpq-dev.
    if [ ! -f /usr/local/lib/pkgconfig/libpq.pc ]; then apk add --no-cache --virtual .libpq-dev libpq-dev; fi; \
    curl -fsSL -o /tmp/pgbackrest.tar.gz \
        "https://github.com/pgbackrest/pgbackrest/archive/release/${PGBACKREST_VERSION}.tar.gz"; \
    echo "${PGBACKREST_SHA256}  /tmp/pgbackrest.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/pgbackrest.tar.gz -C /tmp; \
    PKG_CONFIG_PATH=/usr/local/lib/pkgconfig:/usr/lib/pkgconfig \
        meson setup /tmp/build "/tmp/pgbackrest-release-${PGBACKREST_VERSION}" \
        --buildtype=release -Dlibssh2=disabled -Dlibsystemd=disabled -Dlibzstd=enabled; \
    ninja -C /tmp/build; \
    strip /tmp/build/src/pgbackrest; \
    install -m 0755 /tmp/build/src/pgbackrest /usr/local/bin/pgbackrest; \
    /usr/local/bin/pgbackrest version

FROM ${PG_IMAGE}
ARG PGBACKREST_VERSION=2.60.0
LABEL org.opencontainers.image.title="storeplix-postgres-backup" \
      org.opencontainers.image.description="PostgreSQL 16 + pgBackRest ${PGBACKREST_VERSION} (Store Plix Phase 9b)"

# Phase 9d (P9D-9, CI image-scan): take the Alpine branch's security fixes for packages already in the base image too.
RUN set -eux; \
    apk upgrade --no-cache; \
    apk add --no-cache bash curl jq openssl su-exec tini tzdata \
        lz4-libs zstd-libs libbz2 libxml2 zlib; \
    if ! ls /usr/local/lib/libpq.so.5* >/dev/null 2>&1; then apk add --no-cache libpq; fi; \
    # The base image's gosu is a Go binary whose stdlib Trivy flags (High/Critical, fixed only in newer Go). su-exec (C,
    # Alpine branch, security fixes via apk) takes the same `gosu USER CMD...` form the postgres entrypoint uses.
    rm -f /usr/local/bin/gosu; mkdir -p /usr/local/sbin; ln -s /sbin/su-exec /usr/local/sbin/gosu; \
    gosu postgres true; \
    install -d -o postgres -g postgres -m 0750 /var/spool/pgbackrest /var/log/pgbackrest /var/lib/pgbackrest; \
    install -d -o postgres -g postgres -m 0700 /var/spool/storeplix-backup; \
    install -d -m 0755 /etc/pgbackrest /etc/postgresql /etc/storeplix

COPY --from=build /usr/local/bin/pgbackrest /usr/bin/pgbackrest
COPY backup/postgresql.backup.conf /etc/postgresql/postgresql.backup.conf
COPY backup/pgbackrest.conf.tmpl /etc/pgbackrest/pgbackrest.conf.tmpl
COPY backup/drill_pg_hba.conf /etc/storeplix/drill_pg_hba.conf
COPY --chmod=0755 backup/lib.sh backup/run-backup.sh backup/report-run.sh backup/report-status.sh \
     backup/restore-drill.sh backup/render-pgbackrest-conf.sh backup/backup-s3-init.sh \
     backup/storeplix-entrypoint.sh /usr/local/bin/
COPY --chmod=0755 backup/initdb-backup.sh /docker-entrypoint-initdb.d/00-storeplix-backup.sh

RUN set -eux; \
    pgbackrest version | grep -qx "pgBackRest ${PGBACKREST_VERSION}"; \
    postgres --version | grep -q ' 16\.'; \
    chown root:postgres /etc/pgbackrest; chmod 0775 /etc/pgbackrest

# PID 1 must be a real init, in the image itself (a VM or `docker run` gets it too, not only compose). pgBackRest's async
# archive-push process is orphaned on purpose; with Postgres as PID 1 it is re-parented to the postmaster, which takes
# its non-zero exit (repository down) for a crashed server process and restarts the whole database. tini adopts and
# reaps it instead, and forwards signals (STOPSIGNAL SIGINT = fast shutdown). -s: also works under `docker run --init`.
# The data VOLUME is inherited from the base image and cannot be removed here: a container of this image that runs no
# database must mount a tmpfs there (compose: backup-s3-init, backup-reporter) or run with --rm, else Docker leaves an
# anonymous volume behind.
ENTRYPOINT ["/sbin/tini", "-s", "--", "storeplix-entrypoint.sh"]
CMD ["postgres"]
