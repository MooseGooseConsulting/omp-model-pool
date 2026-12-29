#!/usr/bin/env bash
# Only for disposable Linux runners. Docker allocates the loopback port.
set -euo pipefail
cd "$(dirname "$0")/../.."
project="omp-langfuse-$$-$RANDOM"
# Avoid Compose inheriting any real credentials from the invoking shell or .env.
stack() {
  env -i PATH="$PATH" HOME="$HOME" docker compose -p "$project" --env-file "$file" -f test/live/langfuse-compose.yml "$@"
}
cleanup() {
  local rc=$?
  stack down -v --remove-orphans || rc=1
  rm -f "$file"
  exit "$rc"
}
file=$(mktemp)
trap cleanup EXIT
trap 'exit 130' INT TERM
pg=$(openssl rand -hex 16)
s3=$(openssl rand -hex 16)
public="pk-lf-$(openssl rand -hex 32)"
secret="sk-lf-$(openssl rand -hex 32)"
cat > "$file" <<EOF
DATABASE_URL=postgresql://postgres:$pg@postgres:5432/postgres
POSTGRES_PASSWORD=$pg
SALT=$(openssl rand -hex 32)
ENCRYPTION_KEY=$(openssl rand -hex 32)
NEXTAUTH_SECRET=$(openssl rand -hex 32)
CLICKHOUSE_PASSWORD=$(openssl rand -hex 16)
REDIS_AUTH=$(openssl rand -hex 16)
MINIO_ROOT_PASSWORD=$s3
LANGFUSE_S3_EVENT_UPLOAD_SECRET_ACCESS_KEY=$s3
LANGFUSE_S3_MEDIA_UPLOAD_SECRET_ACCESS_KEY=$s3
TELEMETRY_ENABLED=false
LANGFUSE_INIT_ORG_ID=omp-live-org
LANGFUSE_INIT_ORG_NAME=OMP Live Org
LANGFUSE_INIT_PROJECT_ID=omp-live-project
LANGFUSE_INIT_PROJECT_NAME=OMP Live Project
LANGFUSE_INIT_PROJECT_PUBLIC_KEY=$public
LANGFUSE_INIT_PROJECT_SECRET_KEY=$secret
LANGFUSE_INIT_USER_EMAIL=omp-live@example.invalid
LANGFUSE_INIT_USER_NAME=OMP Live
LANGFUSE_INIT_USER_PASSWORD=$(openssl rand -hex 20)
EOF
stack up -d --quiet-pull
base="http://$(stack port langfuse-web 3000)"
deadline=$((SECONDS+240))
until curl -fs --max-time 5 -u "$public:$secret" "$base/api/public/scores" >/dev/null; do
  if (( SECONDS >= deadline )); then
    stack ps
    echo 'Langfuse project did not become ready' >&2
    exit 1
  fi
  sleep 3
done
echo 'Local Langfuse project ready; authenticated score query succeeded.'
LANGFUSE_LIVE_BASE_URL="$base" LANGFUSE_LIVE_PUBLIC_KEY="$public" LANGFUSE_LIVE_SECRET_KEY="$secret" node test/live/langfuse.mjs
