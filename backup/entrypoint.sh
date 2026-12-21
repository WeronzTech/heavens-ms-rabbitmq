#!/usr/bin/env bash
set -euo pipefail

MODE="${1:-cron}"
SCHEDULE="${BACKUP_CRON_SCHEDULE:-0 3 * * *}"

case "${MODE}" in
  run-once)
    exec /usr/local/bin/backup.sh
    ;;
  cron)
    echo "${SCHEDULE} /usr/local/bin/backup.sh >> /proc/1/fd/1 2>> /proc/1/fd/2" > /etc/crontabs/root
    echo "[mongo-backup] Scheduler started with cron '${SCHEDULE}' (TZ=${TZ:-UTC})"
    exec crond -f -l 8
    ;;
  *)
    exec "$@"
    ;;
esac
