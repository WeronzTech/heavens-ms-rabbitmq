#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Heavens Microservices - MongoDB Restore Script
# Supports restoring from local /backups/<TIMESTAMP> or directly from Cloudflare R2 / S3.
#
# Usage:
#   ./restore.sh --list-remote
#   ./restore.sh <backup_dir> <service|all> [--target-db <db_name>] [--drop] [--dry-run] [--yes]
#   ./restore.sh --from-remote <timestamp> <service|all> [--target-db <db_name>] [--drop] [--dry-run] [--yes]
#
# Examples:
#   # List available backup timestamps in Cloudflare R2:
#   ./restore.sh --list-remote
#
#   # Download from R2 and dry-run validate all 9 archives:
#   ./restore.sh --from-remote 2026-12-14_03-00-00 all --dry-run --yes
#
#   # Download from R2 and restore accountsDB into a temporary verification DB:
#   ./restore.sh --from-remote 2026-12-14_03-00-00 accounts-service --target-db accountsDB_verify
#
#   # Production in-place restore of a single service (drops existing collections first):
#   ./restore.sh --from-remote 2026-12-14_03-00-00 accounts-service --drop
# ==============================================================================

usage() {
  cat <<'EOF'
Usage:
  restore.sh --list-remote
  restore.sh <backup_dir> <service|all> [options]
  restore.sh --from-remote <timestamp> <service|all> [options]

Services:
  accounts-service | auth-service | client-service | inventory-service |
  notification-service | order-service | property-service | socket-service |
  user-service | all

Options:
  --list-remote        List available backup timestamps in BACKUP_S3_BUCKET/daily/
  --from-remote <ts>   Download <ts> from BACKUP_S3_BUCKET/daily/<ts>/ before restoring (alias: --from-r2)
  --target-db <name>   Restore into an alternate DB name (safe verification; single service only)
  --drop               Drop collections before restoring
  --dry-run            Validate archive without writing to MongoDB
  --yes                Skip interactive confirmation prompt
EOF
  exit 1
}

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${ENV_FILE:-${REPO_ROOT}/.env}"
BACKUP_ROOT="${BACKUP_ROOT:-/backups}"

load_env_safe() {
  local file="$1"
  [[ -f "${file}" ]] || return 0
  while IFS= read -r raw_line || [[ -n "${raw_line}" ]]; do
    local line="${raw_line%$'\r'}"
    [[ -z "${line}" || "${line}" =~ ^[[:space:]]*# ]] && continue
    if [[ "${line}" =~ ^([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*=[[:space:]]*(.*)$ ]]; then
      local key="${BASH_REMATCH[1]}"
      local val="${BASH_REMATCH[2]}"
      if [[ "${key}" == *_MONGO_URI || "${key}" == MONGO_BACKUP_URI || "${key}" == BACKUP_* || "${key}" == AWS_* ]]; then
        val="${val#\"}"
        val="${val%\"}"
        val="${val#\'}"
        val="${val%\'}"
        if [[ -z "${!key:-}" ]]; then
          export "${key}=${val}"
        fi
      fi
    fi
  done < "${file}"
}

load_env_safe "${ENV_FILE}"

export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-auto}"
export AWS_REQUEST_CHECKSUM_CALCULATION="${AWS_REQUEST_CHECKSUM_CALCULATION:-when_required}"
export AWS_RESPONSE_CHECKSUM_VALIDATION="${AWS_RESPONSE_CHECKSUM_VALIDATION:-when_required}"

LIST_REMOTE="false"
REMOTE_TIMESTAMP=""
POSITIONAL=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --list-remote)
      LIST_REMOTE="true"
      shift
      ;;
    --from-remote|--from-r2)
      REMOTE_TIMESTAMP="${2:?$1 requires a backup timestamp (e.g. 2026-12-14_03-00-00)}"
      shift 2
      ;;
    --target-db)
      POSITIONAL+=("$1" "${2:?--target-db requires a database name}")
      shift 2
      ;;
    --drop|--dry-run|--yes)
      POSITIONAL+=("$1")
      shift
      ;;
    -h|--help)
      usage
      ;;
    *)
      POSITIONAL+=("$1")
      shift
      ;;
  esac
done

s3_endpoint_args=()
if [[ -n "${BACKUP_S3_ENDPOINT:-}" ]]; then
  s3_endpoint_args+=(--endpoint-url "${BACKUP_S3_ENDPOINT}")
fi

if [[ "${LIST_REMOTE}" == "true" ]]; then
  : "${BACKUP_S3_BUCKET:?BACKUP_S3_BUCKET must be set to list remote backups}"
  aws s3 ls "${BACKUP_S3_BUCKET%/}/daily/" ${s3_endpoint_args[@]+"${s3_endpoint_args[@]}"}
  exit 0
fi

set -- ${POSITIONAL[@]+"${POSITIONAL[@]}"}

if [[ -n "${REMOTE_TIMESTAMP}" ]]; then
  if [[ $# -lt 1 ]]; then
    usage
  fi
  TARGET_SERVICE="$1"
  shift 1
  : "${BACKUP_S3_BUCKET:?BACKUP_S3_BUCKET must be set when using --from-remote}"
  BACKUP_DIR="${BACKUP_ROOT}/${REMOTE_TIMESTAMP}"
  mkdir -p "${BACKUP_DIR}"
  echo "Downloading ${BACKUP_S3_BUCKET%/}/daily/${REMOTE_TIMESTAMP}/ -> ${BACKUP_DIR}/..."
  aws s3 cp "${BACKUP_S3_BUCKET%/}/daily/${REMOTE_TIMESTAMP}/" "${BACKUP_DIR}/" \
    --recursive ${s3_endpoint_args[@]+"${s3_endpoint_args[@]}"}
else
  if [[ $# -lt 2 ]]; then
    usage
  fi
  BACKUP_DIR="$1"
  TARGET_SERVICE="$2"
  shift 2
fi

TARGET_DB=""
DROP_FLAG=""
DRY_RUN_FLAG=""
AUTO_YES="false"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target-db)
      TARGET_DB="${2:?--target-db requires a database name}"
      shift 2
      ;;
    --drop)
      DROP_FLAG="--drop"
      shift
      ;;
    --dry-run)
      DRY_RUN_FLAG="--dryRun"
      shift
      ;;
    --yes)
      AUTO_YES="true"
      shift
      ;;
    *)
      echo "Unknown option: $1"
      usage
      ;;
  esac
done

if [[ ! -d "${BACKUP_DIR}" ]]; then
  echo "ERROR: Backup directory not found: ${BACKUP_DIR}"
  exit 1
fi

if [[ -n "${TARGET_DB}" && "${TARGET_SERVICE}" == "all" ]]; then
  echo "ERROR: --target-db can only be used when restoring a single service."
  exit 1
fi

# Handle encrypted backups in a temporary directory
WORK_DIR="${BACKUP_DIR}"
TEMP_DECRYPT_DIR=""
cleanup() {
  if [[ -n "${TEMP_DECRYPT_DIR}" && -d "${TEMP_DECRYPT_DIR}" ]]; then
    rm -rf "${TEMP_DECRYPT_DIR}"
  fi
}
trap cleanup EXIT

if ls "${BACKUP_DIR}"/*.archive.gz.gpg >/dev/null 2>&1; then
  : "${BACKUP_GPG_PASSPHRASE:?Backup is GPG-encrypted; set BACKUP_GPG_PASSPHRASE to restore}"
  if [[ -f "${BACKUP_DIR}/SHA256SUMS.gpg" ]]; then
    (cd "${BACKUP_DIR}" && sha256sum -c SHA256SUMS.gpg)
  fi
  TEMP_DECRYPT_DIR="$(mktemp -d)"
  for enc_file in "${BACKUP_DIR}"/*.archive.gz.gpg; do
    base_name="$(basename "${enc_file}" .gpg)"
    gpg --batch --yes --decrypt --passphrase "${BACKUP_GPG_PASSPHRASE}" \
      --output "${TEMP_DECRYPT_DIR}/${base_name}" "${enc_file}"
  done
  cp -f "${BACKUP_DIR}/SHA256SUMS" "${TEMP_DECRYPT_DIR}/" 2>/dev/null || true
  WORK_DIR="${TEMP_DECRYPT_DIR}"
fi

if [[ -f "${WORK_DIR}/SHA256SUMS" ]]; then
  echo "Verifying SHA-256 checksums..."
  (cd "${WORK_DIR}" && sha256sum -c SHA256SUMS)
fi

if [[ "${AUTO_YES}" != "true" && -z "${DRY_RUN_FLAG}" ]]; then
  echo "WARNING: About to restore '${TARGET_SERVICE}' from '${BACKUP_DIR}'."
  [[ -n "${DROP_FLAG}" ]] && echo "WARNING: --drop is enabled; existing target collections will be dropped!"
  [[ -n "${TARGET_DB}" ]] && echo "Target override database: ${TARGET_DB}"
  read -r -p "Type RESTORE to continue: " confirm
  if [[ "${confirm}" != "RESTORE" ]]; then
    echo "Restore aborted."
    exit 1
  fi
fi

# Extract DB name from mongodb URI (path segment before ?)
extract_db_from_uri() {
  local uri="$1"
  local without_query="${uri%%\?*}"
  echo "${without_query##*/}"
}

restore_service() {
  local service="$1"
  local env_var="$2"
  local archive_file="${WORK_DIR}/${service}.archive.gz"
  local cluster_archive="${WORK_DIR}/all-databases.archive.gz"
  local uri="${!env_var:-}"

  if [[ -z "${uri}" ]]; then
    echo "ERROR: ${env_var} is not set."
    exit 1
  fi

  local source_db
  source_db="$(extract_db_from_uri "${uri}")"
  local ns_args=()

  if [[ -n "${TARGET_DB}" ]]; then
    ns_args+=(--nsFrom="${source_db}.*" --nsTo="${TARGET_DB}.*")
  fi

  if [[ -f "${archive_file}" ]]; then
    echo "Restoring ${service} (${source_db}) from ${archive_file}..."
    mongorestore \
      --uri="${uri}" \
      --gzip \
      --archive="${archive_file}" \
      ${DROP_FLAG} \
      ${DRY_RUN_FLAG} \
      ${ns_args[@]+"${ns_args[@]}"}
  elif [[ -f "${cluster_archive}" ]]; then
    echo "Restoring ${service} (${source_db}) from cluster archive ${cluster_archive}..."
    mongorestore \
      --uri="${uri}" \
      --gzip \
      --archive="${cluster_archive}" \
      --nsInclude="${source_db}.*" \
      ${DROP_FLAG} \
      ${DRY_RUN_FLAG} \
      ${ns_args[@]+"${ns_args[@]}"}
  else
    echo "ERROR: No archive found for ${service} in ${WORK_DIR}."
    exit 1
  fi
}

declare -A SERVICE_ENV_MAP=(
  ["accounts-service"]="ACCOUNTS_MONGO_URI"
  ["auth-service"]="AUTH_MONGO_URI"
  ["client-service"]="CLIENT_MONGO_URI"
  ["inventory-service"]="INVENTORY_MONGO_URI"
  ["notification-service"]="NOTIFICATION_MONGO_URI"
  ["order-service"]="ORDER_MONGO_URI"
  ["property-service"]="PROPERTY_MONGO_URI"
  ["socket-service"]="SOCKET_MONGO_URI"
  ["user-service"]="USER_MONGO_URI"
)

if [[ "${TARGET_SERVICE}" == "all" ]]; then
  if [[ -f "${WORK_DIR}/all-databases.archive.gz" && -n "${MONGO_BACKUP_URI:-}" ]]; then
    echo "Restoring all databases from cluster archive..."
    mongorestore \
      --uri="${MONGO_BACKUP_URI}" \
      --gzip \
      --archive="${WORK_DIR}/all-databases.archive.gz" \
      ${DROP_FLAG} \
      ${DRY_RUN_FLAG}
  else
    for svc in "${!SERVICE_ENV_MAP[@]}"; do
      restore_service "${svc}" "${SERVICE_ENV_MAP[${svc}]}"
    done
  fi
else
  env_var="${SERVICE_ENV_MAP[${TARGET_SERVICE}]:-}"
  if [[ -z "${env_var}" ]]; then
    echo "ERROR: Unknown service '${TARGET_SERVICE}'."
    usage
  fi
  restore_service "${TARGET_SERVICE}" "${env_var}"
fi

echo "Restore finished successfully."
