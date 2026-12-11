#!/usr/bin/env bash
# Dump the orders table to a compressed SQL file.
#
# Needs the database connection string (Supabase dashboard → Project Settings →
# Database → Connection string → URI). It is a secret: keep it in your shell or
# password manager, never in this repo.
#
#   export SUPABASE_DB_URL='postgresql://postgres:...@db.<project-ref>.supabase.co:5432/postgres'
#   ./scripts/backup-orders.sh
#
# A daily copy also lands inside the database itself (private.orders_snapshots,
# kept 60 days) via pg_cron, so a bad edit is recoverable even without this.
set -euo pipefail
: "${SUPABASE_DB_URL:?set SUPABASE_DB_URL first}"
out="overprint-orders-$(date -u +%Y%m%dT%H%M%SZ).sql.gz"
pg_dump "$SUPABASE_DB_URL" --no-owner --no-privileges \
  -t public.orders -t private.orders_snapshots | gzip > "$out"
echo "wrote $out"
