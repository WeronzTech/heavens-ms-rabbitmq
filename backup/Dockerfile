FROM alpine:3.20

RUN apk update && \
    apk add --no-cache \
      aws-cli \
      bash \
      ca-certificates \
      coreutils \
      curl \
      gnupg \
      mongodb-tools \
      tzdata

COPY backup/backup.sh /usr/local/bin/backup.sh
COPY backup/restore.sh /usr/local/bin/restore.sh
COPY backup/entrypoint.sh /usr/local/bin/entrypoint.sh

# Normalize line endings in case repo was checked out on Windows and mark executable
RUN sed -i 's/\r$//' /usr/local/bin/backup.sh /usr/local/bin/restore.sh /usr/local/bin/entrypoint.sh && \
    chmod +x /usr/local/bin/backup.sh /usr/local/bin/restore.sh /usr/local/bin/entrypoint.sh

WORKDIR /backups
VOLUME ["/backups"]

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["cron"]
