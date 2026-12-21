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

# Reads JSON from stdin and prints the value of a JavaScript expression on it (d)
json() {
  node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{const d=JSON.parse(s);console.log(eval(process.argv[1]))})' "$1"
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

count=$(curl -fsS -u "$ADMIN" "$PAPERLESS/api/users/?username__iexact=$USER_NAME" | json 'd.count')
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
  "$PAPERLESS/api/token/" | json 'd.token')

umask 077
cat > "$ENV_FILE" <<EOF
# Written by dev/setup.sh for the Paperless from dev/compose.yaml
APP_PASSWORD=$APP_PASSWORD
SESSION_SECRET=$(openssl rand -hex 32)
COOKIE_SECURE=false
PAPERLESS_URL=$PAPERLESS
PAPERLESS_TOKEN=$token
LLM_URL=
LLM_API_KEY=
LLM_MODEL=
EOF

cat <<EOF
Wrote $ENV_FILE

Next:
  cd server && set -a && . ./dev.env && set +a && npm run dev   # API on port 3001
  npm run dev                                                   # UI, from the repository root

SignDesk:  http://localhost:5173  password: $APP_PASSWORD
Paperless: $PAPERLESS  admin / admin
EOF
