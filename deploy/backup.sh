#!/usr/bin/env bash
# Daily encrypted backup of the Chronicle archive (spec §8.5).
#
# - tars /var/lib/chronicle/archive and encrypts it to the age recipient in
#   /etc/chronicle/backup.recipient (a public key; the matching private key
#   lives OFF the VM with the user).
# - keeps the newest 14 archives in /var/backups/chronicle.
# - optionally copies them off the VM with rclone when
#   /etc/chronicle/backup.conf defines RCLONE_REMOTE, e.g.
#       RCLONE_REMOTE="mydrive:chronicle-backups"
#
# Restoring (on any machine holding the age private key):
#   age -d -i backup.age.key -o chronicle.tar.gz < chronicle-YYYYmmdd-HHMM.tar.age
#   tar -tzf chronicle.tar.gz          # inspect
#   tar -xzf chronicle.tar.gz          # produces ./archive
#   # then move it to /var/lib/chronicle/archive on a fresh VM.
set -euo pipefail

ARCHIVE=/var/lib/chronicle/archive
RECIPIENT_FILE=/etc/chronicle/backup.recipient
BACKUP_DIR=/var/backups/chronicle
KEEP=14

if [ ! -d "$ARCHIVE" ] || [ ! -s "$RECIPIENT_FILE" ]; then
    echo "chronicle-backup: archive or recipient not provisioned yet; skipping."
    exit 0
fi

mkdir -p "$BACKUP_DIR"
stamp=$(date -u +%Y%m%d-%H%M%S)
target="$BACKUP_DIR/chronicle-$stamp.tar.age"

tar -C "$(dirname "$ARCHIVE")" -czf - "$(basename "$ARCHIVE")" \
    | age -R "$RECIPIENT_FILE" > "$target"

# Keep only the newest $KEEP archives locally.
ls -1t "$BACKUP_DIR"/chronicle-*.tar.age 2>/dev/null \
    | tail -n +$((KEEP + 1)) | xargs -r rm -f

# Optional off-VM sync (free-tier object store or a machine you control).
if [ -f /etc/chronicle/backup.conf ] && command -v rclone >/dev/null 2>&1; then
    # shellcheck disable=source=/dev/null
    . /etc/chronicle/backup.conf
    if [ -n "${RCLONE_REMOTE:-}" ]; then
        rclone copy "$BACKUP_DIR" "$RCLONE_REMOTE" --max-age 48h
    fi
fi

echo "chronicle-backup: wrote $target"
