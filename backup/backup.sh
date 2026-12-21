#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Heavens Microservices - Production MongoDB Backup Script
# Supports:
#   1) Cluster-wide dump via MONGO_BACKUP_URI (recommended if using readAnyDatabase user)
#   2) Per-service dumps across all 9 microservice databases from .env
#   3) Gzip integrity verification & SHA-256 checksums
#   4) Optional AES-256 GPG encryption (BACKUP_GPG_PASSPHRASE)
#   5) Optional off-site upload to AWS S3 / R2 / B2 / Spaces (BACKUP_S3_BUCKET)
#   6) Local retention cleanup (BACKUP_RETENTION_DAYS) & webhook/healthcheck alerts
# ==============================================================================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
ENV_FILE="${ENV_FILE:-${REPO_ROOT}/.env}"
BACKUP_ROOT="${BACKUP_ROOT:-/backups}"
BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
BACKUP_USE_OPLOG="${BACKUP_USE_OPLOG:-false}"
BACKUP_READ_PREFERENCE="${BACKUP_READ_PREFERENCE:-secondaryPreferred}"
BACKUP_S3_STORAGE_CLASS="${BACKUP_S3_STORAGE_CLASS:-STANDARD}"
BACKUP_S3_SSE="${BACKUP_S3_SSE:-none}"
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-auto}"
export AWS_REQUEST_CHECKSUM_CALCULATION="${AWS_REQUEST_CHECKSUM_CALCULATION:-when_required}"
export AWS_RESPONSE_CHECKSUM_VALIDATION="${AWS_RESPONSE_CHECKSUM_VALIDATION:-when_required}"

TIMESTAMP="$(date -u +"%Y-%m-%d_%H-%M-%S")"
TARGET_DIR="${BACKUP_ROOT}/${TIMESTAMP}"
LOG_PREFIX="[mongo-backup]"

log() {
  echo "$(date -u +"%Y-%m-%dT%H:%M:%SZ") ${LOG_PREFIX} $*"
}

notify_failure() {
  local exit_code=$?
  local line_no=$1
  log "ERROR: Backup failed at line ${line_no} (exit code ${exit_code})."

  if [[ -n "${BACKUP_FAILURE_WEBHOOK_URL:-}" ]]; then
    curl -fsS -X POST -H "Content-Type: application/json" \
      -d "{\"text\":\"[Heavens Backup FAILED] Timestamp: ${TIMESTAMP}, line: ${line_no}, exit code: ${exit_code}\"}" \
      "${BACKUP_FAILURE_WEBHOOK_URL}" >/dev/null 2>&1 || true
  fi

  # Remove incomplete temporary directory on failure so partial dumps aren't mistaken for valid backups
  if [[ -d "${TARGET_DIR}" ]]; then
    rm -rf "${TARGET_DIR}"
  fi
  exit "${exit_code}"
}

trap 'notify_failure $LINENO' ERR

# Safely extract only Mongo/Backup variables from .env when run directly on host
# (Avoids sourcing multiline keys like Firebase PRIVATE_KEY or unquoted spaced values)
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
        # Strip surrounding single or double quotes if present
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

if ! command -v mongodump >/dev/null 2>&1; then
  log "ERROR: mongodump is not installed in PATH."
  exit 1
fi

mkdir -p "${TARGET_DIR}"

dump_single_uri() {
  local label="$1"
  local uri="$2"
  local archive_file="${TARGET_DIR}/${label}.archive.gz"
  local extra_args=()

  if [[ -n "${BACKUP_READ_PREFERENCE}" ]]; then
    extra_args+=(--readPreference="${BACKUP_READ_PREFERENCE}")
  fi
  if [[ "${BACKUP_USE_OPLOG}" == "true" ]]; then
    extra_args+=(--oplog)
  fi

  log "Dumping ${label}..."
  mongodump \
    --uri="${uri}" \
    --gzip \
    --archive="${archive_file}" \
    ${extra_args[@]+"${extra_args[@]}"}

  if [[ ! -s "${archive_file}" ]]; then
    log "ERROR: Archive ${archive_file} is empty."
    return 1
  fi

  gzip -t "${archive_file}"
  local size_bytes
  size_bytes="$(wc -c < "${archive_file}")"
  log "Verified ${label}.archive.gz (${size_bytes} bytes)."
}

# Service-to-env mapping matching all 9 database-backed microservices
SERVICES=(
  "accounts-service:ACCOUNTS_MONGO_URI"
  "auth-service:AUTH_MONGO_URI"
  "client-service:CLIENT_MONGO_URI"
  "inventory-service:INVENTORY_MONGO_URI"
  "notification-service:NOTIFICATION_MONGO_URI"
  "order-service:ORDER_MONGO_URI"
  "property-service:PROPERTY_MONGO_URI"
  "socket-service:SOCKET_MONGO_URI"
  "user-service:USER_MONGO_URI"
)

BACKED_UP_ITEMS=()

if [[ -n "${MONGO_BACKUP_URI:-}" ]]; then
  log "Using cluster-wide MONGO_BACKUP_URI mode."
  dump_single_uri "all-databases" "${MONGO_BACKUP_URI}"
  BACKED_UP_ITEMS+=("all-databases")
else
  log "Using per-service URI mode (9 microservices)."
  for entry in "${SERVICES[@]}"; do
    service_name="${entry%%:*}"
    env_var="${entry##*:}"
    uri="${!env_var:-}"

    if [[ -z "${uri}" ]]; then
      log "ERROR: Required variable ${env_var} is missing or empty."
      exit 1
    fi

    dump_single_uri "${service_name}" "${uri}"
    BACKED_UP_ITEMS+=("${service_name}")
  done
fi

# Generate integrity checksums before optional encryption
(
  cd "${TARGET_DIR}"
  sha256sum *.archive.gz > SHA256SUMS
)

# Write non-sensitive metadata manifest
cat > "${TARGET_DIR}/manifest.json" <<EOF
{
  "timestampUtc": "${TIMESTAMP}",
  "mode": "$( [[ -n "${MONGO_BACKUP_URI:-}" ]] && echo "cluster" || echo "per-service" )",
  "readPreference": "${BACKUP_READ_PREFERENCE}",
  "oplog": ${BACKUP_USE_OPLOG},
  "encrypted": $( [[ -n "${BACKUP_GPG_PASSPHRASE:-}" ]] && echo "true" || echo "false" ),
  "items": [$(printf '"%s",' "${BACKED_UP_ITEMS[@]}" | sed 's/,$//')]
}
EOF

# Optional symmetric AES-256 GPG encryption
if [[ -n "${BACKUP_GPG_PASSPHRASE:-}" ]]; then
  if ! command -v gpg >/dev/null 2>&1; then
    log "ERROR: BACKUP_GPG_PASSPHRASE is set but gpg is not installed."
    exit 1
  fi
  log "Encrypting archives with AES-256..."
  for archive in "${TARGET_DIR}"/*.archive.gz; do
    gpg --batch --yes --symmetric --cipher-algo AES256 \
      --passphrase "${BACKUP_GPG_PASSPHRASE}" \
      --output "${archive}.gpg" \
      "${archive}"
    rm -f "${archive}"
  done
  (
    cd "${TARGET_DIR}"
    sha256sum *.archive.gz.gpg > SHA256SUMS.gpg
  )
fi

# Optional off-site upload to S3 / Cloudflare R2 / Backblaze B2 / Spaces
if [[ -n "${BACKUP_S3_BUCKET:-}" ]]; then
  if ! command -v aws >/dev/null 2>&1; then
    log "ERROR: BACKUP_S3_BUCKET is set but aws CLI is not installed."
    exit 1
  fi

  s3_dest="${BACKUP_S3_BUCKET%/}/daily/${TIMESTAMP}/"
  s3_args=(--storage-class "${BACKUP_S3_STORAGE_CLASS}")
  if [[ -n "${BACKUP_S3_ENDPOINT:-}" ]]; then
    s3_args+=(--endpoint-url "${BACKUP_S3_ENDPOINT}")
  fi
  if [[ "${BACKUP_S3_SSE}" != "none" ]]; then
    s3_args+=(--sse "${BACKUP_S3_SSE}")
  fi

  log "Uploading backup to ${s3_dest}..."
  aws s3 cp "${TARGET_DIR}/" "${s3_dest}" --recursive ${s3_args[@]+"${s3_args[@]}"}
  log "Off-site upload completed."
fi

# Prune local backups older than BACKUP_RETENTION_DAYS (only after success)
if [[ "${BACKUP_RETENTION_DAYS}" =~ ^[0-9]+$ ]] && [[ "${BACKUP_RETENTION_DAYS}" -gt 0 ]]; then
  log "Cleaning local backups older than ${BACKUP_RETENTION_DAYS} days in ${BACKUP_ROOT}..."
  find "${BACKUP_ROOT}" -mindepth 1 -maxdepth 1 -type d -name '20??-??-??_??-??-??' \
    -mtime +"${BACKUP_RETENTION_DAYS}" -exec rm -rf {} +
fi

# Optional dead-man's-switch healthcheck ping
if [[ -n "${BACKUP_HEALTHCHECK_URL:-}" ]]; then
  curl -fsS -m 10 "${BACKUP_HEALTHCHECK_URL}" >/dev/null 2>&1 || true
fi

log "Backup finished successfully: ${TARGET_DIR}"
