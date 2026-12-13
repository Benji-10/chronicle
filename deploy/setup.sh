#!/usr/bin/env bash
# Chronicle Phase 2 provisioning — run once on the Oracle VM (idempotent):
#   sudo /usr/local/sbin/chronicle-setup.sh
#
# Prompts for the API domain, the deployed frontend origin (CORS) and the
# archive password, then:
#   1. creates the chronicle user and directories
#   2. clones/updates the repository at /opt/chronicle (public clone, or a
#      read-only deploy key it generates for you)
#   3. builds the backend virtualenv
#   4. writes /etc/chronicle/chronicle.env — scrypt password hash, random
#      session secret (0640 root:chronicle)
#   5. installs and starts chronicle-api (systemd)
#   6. configures Caddy with automatic Let's Encrypt TLS for the domain
#   7. sets up encrypted backups and runs the first one
#
# Re-running updates the repo and reuses secrets that already exist.
set -euo pipefail

REPO_URL="${CHRONICLE_REPO_URL:-https://github.com/Benji-10/chronicle.git}"
APP_DIR=/opt/chronicle
DATA_DIR=/var/lib/chronicle
ARCHIVE_DIR="$DATA_DIR/archive"
ENV_DIR=/etc/chronicle
ENV_FILE="$ENV_DIR/chronicle.env"
KEY_FILE="$ENV_DIR/deploy_key"
VENV="$APP_DIR/backend/.venv"

log() { printf '\n==> %s\n' "$*"; }
die() { printf 'chronicle-setup: ERROR: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run as root: sudo /usr/local/sbin/chronicle-setup.sh"

# --- inputs ---------------------------------------------------------------

printf 'Chronicle Phase 2 setup\n\n'
read -rp 'API domain pointing at this VM (e.g. api.example.com): ' DOMAIN
read -rp 'Deployed frontend origin for CORS (e.g. https://chronicle.netlify.app): ' FRONTEND_ORIGIN
read -rsp 'Archive password (input hidden): ' PASSWORD
printf '\n'

DOMAIN="${DOMAIN#https://}"; DOMAIN="${DOMAIN%/}"; DOMAIN="${DOMAIN//[[:space:]]/}"
[ -n "$DOMAIN" ] || die "a domain is required (Let's Encrypt does not issue certs for bare IPs)"
case "$DOMAIN" in *.*) ;; *) die "'$DOMAIN' does not look like a hostname";; esac
[ -n "$FRONTEND_ORIGIN" ] || die "the frontend origin is required"
case "$FRONTEND_ORIGIN" in
    https://*) ;;
    *) die "the frontend origin must start with https:// (e.g. https://chronicle.netlify.app)";;
esac
FRONTEND_ORIGIN="${FRONTEND_ORIGIN%/}"
[ -n "$PASSWORD" ] || die "the password must not be empty"

# --- user and directories ---------------------------------------------------

log 'Creating the chronicle user and directories'
if ! id -u chronicle >/dev/null 2>&1; then
    useradd --system --home-dir "$DATA_DIR" --create-home --shell /usr/sbin/nologin chronicle
fi
mkdir -p "$ARCHIVE_DIR" "$ENV_DIR" /var/backups/chronicle
chown chronicle:chronicle "$DATA_DIR" "$ARCHIVE_DIR" /var/backups/chronicle
chmod 750 "$DATA_DIR" "$ARCHIVE_DIR" /var/backups/chronicle

# --- repository -------------------------------------------------------------

log 'Fetching the Chronicle repository'
if [ -d "$APP_DIR/.git" ]; then
    git -C "$APP_DIR" fetch origin
    git -C "$APP_DIR" reset --hard origin/main
elif git clone "$REPO_URL" "$APP_DIR" 2>/dev/null; then
    :
elif [ -f "$KEY_FILE" ]; then
    GIT_SSH_COMMAND="ssh -i $KEY_FILE -o StrictHostKeyChecking=accept-new" \
        git clone "$REPO_URL" "$APP_DIR"
else
    log 'The repository is private. Generating a read-only deploy key:'
    ssh-keygen -t ed25519 -N '' -C chronicle-vm -f "$KEY_FILE"
    chmod 600 "$KEY_FILE"
    printf '\n%s\n\n' "$(cat "$KEY_FILE.pub")"
    die "add the public key above as a READ-ONLY deploy key at
github.com/Benji-10/chronicle -> Settings -> Deploy keys, then re-run this script."
fi

# --- virtualenv -------------------------------------------------------------

log 'Building the backend virtualenv'
python3 -m venv "$VENV"
"$VENV/bin/pip" install --quiet --upgrade pip
"$VENV/bin/pip" install --quiet -r "$APP_DIR/backend/requirements.txt"

# --- secrets ----------------------------------------------------------------

log 'Deriving secrets'
HASH_LINE="$(printf '%s\n' "$PASSWORD" | (cd "$APP_DIR/backend" && "$VENV/bin/python" -m chronicle.auth))"
case "$HASH_LINE" in
    CHRONICLE_PASSWORD_HASH=scrypt:*) ;;
    *) die "password hashing failed unexpectedly";;
esac
HASH="${HASH_LINE#CHRONICLE_PASSWORD_HASH=}"

if [ -f "$ENV_FILE" ] && grep -q '^CHRONICLE_SESSION_SECRET=[0-9a-f]\{64\}$' "$ENV_FILE"; then
    SECRET="$(grep '^CHRONICLE_SESSION_SECRET=' "$ENV_FILE" | cut -d= -f2)"
    echo '  (keeping the existing CHRONICLE_SESSION_SECRET)'
else
    SECRET="$(openssl rand -hex 32)"
fi

log 'Writing /etc/chronicle/chronicle.env'
umask 027
cat > "$ENV_FILE" <<EOF
# Chronicle backend environment (managed by chronicle-setup.sh)
CHRONICLE_ARCHIVE=$ARCHIVE_DIR
CHRONICLE_CORS_ORIGINS=$FRONTEND_ORIGIN
CHRONICLE_SESSION_SECRET=$SECRET
CHRONICLE_PASSWORD_HASH=$HASH
CHRONICLE_SESSION_DAYS=30
CHRONICLE_COOKIE_SECURE=1
EOF
chown root:chronicle "$ENV_FILE"
chmod 640 "$ENV_FILE"

# --- systemd ----------------------------------------------------------------

log 'Installing and starting chronicle-api'
install -m 644 "$APP_DIR/deploy/chronicle-api.service" /etc/systemd/system/
install -m 644 "$APP_DIR/deploy/chronicle-keepalive.service" /etc/systemd/system/
install -m 644 "$APP_DIR/deploy/chronicle-keepalive.timer" /etc/systemd/system/
install -m 644 "$APP_DIR/deploy/chronicle-backup.service" /etc/systemd/system/
install -m 644 "$APP_DIR/deploy/chronicle-backup.timer" /etc/systemd/system/
# From now on the repository copies are canonical.
install -m 0755 "$APP_DIR/deploy/setup.sh" /usr/local/sbin/chronicle-setup.sh
install -m 0755 "$APP_DIR/deploy/backup.sh" /usr/local/sbin/chronicle-backup.sh
systemctl daemon-reload
systemctl enable --now chronicle-api
sleep 2
curl -fsS http://127.0.0.1:8000/api/health >/dev/null \
    || die 'the API did not come up (inspect: journalctl -u chronicle-api -e)'

# --- Caddy ------------------------------------------------------------------

log 'Configuring Caddy'
if ! command -v caddy >/dev/null 2>&1; then
    # Official Caddy apt repository (caddyserver.com/docs/install) — normally
    # already installed by cloud-init; this is the fallback.
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
        | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/deb/ubuntu.deb.txt' \
        -o /etc/apt/sources.list.d/caddy-stable.list
    apt-get update -qq
    apt-get install -y -qq caddy
fi
cat > /etc/caddy/Caddyfile <<EOF
# Managed by chronicle-setup.sh — TLS certificates are automatic (Let's Encrypt).
$DOMAIN {
    encode zstd gzip
    reverse_proxy 127.0.0.1:8000
}
EOF
systemctl enable --now caddy
systemctl reload caddy || systemctl restart caddy

log 'Waiting for TLS (DNS must already point at this VM)'
up=""
for _ in $(seq 1 12); do
    if curl -fsS --max-time 10 "https://$DOMAIN/api/health" >/dev/null 2>&1; then
        up=1
        break
    fi
    sleep 10
done
if [ -n "$up" ]; then
    echo "  https://$DOMAIN/api/health is live"
else
    cat <<'EOF'
  WARNING: https://<domain>/api/health did not respond yet. Check:
    - the DNS A record for the domain points at this VM's public IP
    - the OCI Security List / NSG allows ingress TCP 80 and 443
  Caddy keeps retrying certificate issuance in the background; re-run this
  script after fixing DNS.
EOF
fi

# --- backups ------------------------------------------------------------------

log 'Configuring encrypted backups'
if [ ! -f "$ENV_DIR/backup.age.key" ]; then
    age-keygen -o "$ENV_DIR/backup.age.key" 2>/dev/null
    chmod 600 "$ENV_DIR/backup.age.key"
fi
age-keygen -y "$ENV_DIR/backup.age.key" > "$ENV_DIR/backup.recipient"
chmod 644 "$ENV_DIR/backup.recipient"
systemctl enable --now chronicle-backup.timer
/usr/local/sbin/chronicle-backup.sh

# --- summary ------------------------------------------------------------------

cat <<EOF

Chronicle is up.

  API:      https://$DOMAIN (TLS automatic)
  Archive:  $ARCHIVE_DIR (plain Markdown — the source of truth)

Remaining steps:
  1. Netlify -> Site configuration -> Environment variables:
         VITE_API_BASE_URL=https://$DOMAIN
     then Trigger deploy -> Deploy site. (VITE_ variables are baked at
     build time, so the redeploy is required.)
  2. Copy the age private key OFF the VM, then delete it from the VM:
         scp ubuntu@<vm-ip>:/etc/chronicle/backup.age.key ./chronicle-backup-key.txt
     It is the ONLY way to restore backups (spec §8.5). Store it with your
     passwords — safely offline.
  3. Optionally configure off-VM sync in /etc/chronicle/backup.conf:
         echo 'RCLONE_REMOTE="mydrive:chronicle-backups"' | sudo tee /etc/chronicle/backup.conf
EOF
