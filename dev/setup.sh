#!/bin/sh
# Prepares the Paperless from dev/compose.yaml for SignDesk and writes server/dev.env.
# Usage: dev/setup.sh [--force]   (--force overwrites an existing server/dev.env)
set -eu

PAPERLESS=http://localhost:8000
ADMIN=admin:admin
USER_NAME=signdesk
USER_PASSWORD=signdesk-dev
APP_PASSWORD=signdesk
ENV_FILE="$(cd "$(dirname "$0")/.." && pwd)/server/dev.env"

if [ -e "$ENV_FILE" ] && [ "${1:-}" != --force ]; then
  echo "$ENV_FILE exists. Run with --force to overwrite it." >&2
  exit 1
fi

# Read one required property from a JSON response.
json() {
  node -e '
    const key = process.argv[1]
    const value = JSON.parse(require("node:fs").readFileSync(0, "utf8"))[key]
    if (value == null || value === "") throw new Error("Missing property " + key)
    console.log(value)
  ' "$1"
}

printf 'Waiting for Paperless at %s ' "$PAPERLESS"
tries=0
until curl -fsS -o /dev/null -u "$ADMIN" "$PAPERLESS/api/" 2>/dev/null; do
  tries=$((tries + 1))
  if [ "$tries" -ge 90 ]; then
    echo
    echo 'Paperless did not answer. Is it running? Start it with podman compose up -d in dev/' >&2
    exit 1
  fi
  printf .
  sleep 2
done
echo ' ready'

count=$(curl -fsS -u "$ADMIN" "$PAPERLESS/api/users/?username__iexact=$USER_NAME" | json count)
if [ "$count" = 0 ]; then
  # The rights that production needs, see deploy/signdesk.env.example
  curl -fsS -o /dev/null -u "$ADMIN" -H 'Content-Type: application/json' \
    -d '{
      "username": "'"$USER_NAME"'",
      "password": "'"$USER_PASSWORD"'",
      "is_active": true,
      "user_permissions": [
        "view_document", "add_document", "change_document", "delete_document",
        "view_tag", "add_tag", "change_tag",
        "view_documenttype", "add_documenttype", "change_documenttype",
        "view_customfield", "add_customfield", "change_customfield",
        "view_note", "add_note", "change_note",
        "view_paperlesstask"
      ]
    }' "$PAPERLESS/api/users/"
  echo "Created Paperless user $USER_NAME"
else
  echo "Paperless user $USER_NAME exists"
fi

token=$(curl -fsS --data-urlencode "username=$USER_NAME" --data-urlencode "password=$USER_PASSWORD" \
  "$PAPERLESS/api/token/" | json token)

secret=$(openssl rand -hex 32)
umask 077
tmp=$(mktemp "$ENV_FILE.XXXXXX")
trap 'rm -f "$tmp"' EXIT
cat > "$tmp" <<EOF
# Written by dev/setup.sh for the Paperless from dev/compose.yaml
APP_PASSWORD=$APP_PASSWORD
SESSION_SECRET=$secret
COOKIE_SECURE=false
PAPERLESS_URL=$PAPERLESS
PAPERLESS_TOKEN=$token
LLM_URL=
LLM_API_KEY=
LLM_MODEL=
EOF
mv "$tmp" "$ENV_FILE"

cat <<EOF
Wrote $ENV_FILE

Next:
  cd "$(dirname "$ENV_FILE")" && set -a && . ./dev.env && set +a && npm run dev   # API on port 3001
  npm run dev                                                   # UI, from the repository root

SignDesk:  http://localhost:5173  password: $APP_PASSWORD
Paperless: $PAPERLESS  admin / admin
EOF
