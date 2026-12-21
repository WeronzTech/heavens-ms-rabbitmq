# Database Backup Setup (MongoDB + Cloudflare R2)

Standalone backup and restore tooling for `heavens-ms-js` covering all **9 MongoDB microservice databases** (`accountsDB`, `authDB`, `clientDB`, `inventoryDB`, `notificationDB`, `orderDB`, `propertyDB`, `socketDB`, `userDB`) without altering any existing application code, `docker-compose.prod.yml`, or CI/CD workflows.

---

## 1. Add Cloudflare R2 Credentials to `.env`

See [backup/.env.r2.example](.env.r2.example). Once your R2 bucket and token are created, append these to `.env`:

```env
BACKUP_S3_BUCKET=s3://<your-r2-bucket-name>
BACKUP_S3_ENDPOINT=https://<CLOUDFLARE_ACCOUNT_ID>.r2.cloudflarestorage.com
AWS_ACCESS_KEY_ID=<r2-access-key-id>
AWS_SECRET_ACCESS_KEY=<r2-secret-access-key>
BACKUP_GPG_PASSPHRASE=<strong-random-passphrase>
```

> R2 compatibility defaults (`BACKUP_S3_STORAGE_CLASS=STANDARD`, `BACKUP_S3_SSE=none`, `AWS_DEFAULT_REGION=auto`, and `when_required` checksum settings) are already preconfigured in `docker-compose.backup.yml`, `backup/backup.sh`, and `backup/restore.sh`.

---

## 2. Run a One-Time Backup

```bash
docker compose -f docker-compose.backup.yml run --rm mongo-backup run-once
```

Creates `./backups/<YYYY-MM-DD_HH-MM-SS>/` with verified `.archive.gz` (or `.archive.gz.gpg` when encrypted), `SHA256SUMS`, and `manifest.json`, and uploads to `<BACKUP_S3_BUCKET>/daily/<TIMESTAMP>/`.

---

## 3. Start Automated Daily Backups (03:00 AM IST)

```bash
docker compose -f docker-compose.backup.yml up -d
docker logs -f heavens-mongo-backup
```

- Runs on schedule `0 3 * * *` (`Asia/Kolkata`) — after `accounts-service` monthly salary/payroll crons (`00:00` and `02:00` IST).
- Keeps local backups for **14 days** (`BACKUP_RETENTION_DAYS=14`), pruning older local directories only after a successful backup.

---

## 4. Restore & Verification

**List available backups in Cloudflare R2:**
```bash
docker compose -f docker-compose.backup.yml run --rm --entrypoint /usr/local/bin/restore.sh \
  mongo-backup --list-remote
```

**Download from R2 and dry-run validate all 9 archives (non-destructive):**
```bash
docker compose -f docker-compose.backup.yml run --rm --entrypoint /usr/local/bin/restore.sh \
  mongo-backup --from-remote <TIMESTAMP> all --dry-run --yes
```

**Download from R2 and restore one service into a temporary verification DB:**
```bash
docker compose -f docker-compose.backup.yml run --rm --entrypoint /usr/local/bin/restore.sh \
  mongo-backup --from-remote <TIMESTAMP> accounts-service --target-db accountsDB_verify
```

**Restore a single service database in-place (drops & replaces collections):**
```bash
docker compose -f docker-compose.backup.yml run --rm --entrypoint /usr/local/bin/restore.sh \
  mongo-backup --from-remote <TIMESTAMP> accounts-service --drop
```

**Full disaster recovery (all 9 databases):**
```bash
docker compose -f docker-compose.prod.yml stop
docker compose -f docker-compose.backup.yml run --rm --entrypoint /usr/local/bin/restore.sh \
  mongo-backup --from-remote <TIMESTAMP> all --drop
docker compose -f docker-compose.prod.yml up -d
```

---

## 5. All Supported Env Overrides

| Variable | Default | Purpose |
|---|---|---|
| `BACKUP_S3_BUCKET` | `""` | R2/S3 bucket URI (`s3://bucket-name`) |
| `BACKUP_S3_ENDPOINT` | `""` | R2 endpoint (`https://<ACCOUNT_ID>.r2.cloudflarestorage.com`) |
| `BACKUP_S3_STORAGE_CLASS` | `STANDARD` | Object storage class |
| `BACKUP_S3_SSE` | `none` | Server-side encryption header (`none` for R2, `AES256` for AWS S3) |
| `BACKUP_GPG_PASSPHRASE` | `""` | Symmetric AES-256 encryption passphrase |
| `BACKUP_CRON_SCHEDULE` | `0 3 * * *` | Cron schedule (`Asia/Kolkata`) |
| `BACKUP_RETENTION_DAYS` | `14` | Days to retain local backups |
| `MONGO_BACKUP_URI` | `""` | Optional cluster-wide read-only URI (`backup` role) |
| `BACKUP_USE_OPLOG` | `false` | Set `true` on M10+ dedicated Atlas clusters with `MONGO_BACKUP_URI` |
| `BACKUP_HEALTHCHECK_URL` | `""` | Ping URL on successful backup |
| `BACKUP_FAILURE_WEBHOOK_URL` | `""` | Webhook notified on backup failure |
