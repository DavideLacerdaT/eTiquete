#!/usr/bin/env bash
set -Eeuo pipefail

# Chamado pelo entrypoint oficial após a criação dos seis bancos em um volume novo.
for domain in catalog admissions reservations orders payments notifications; do
  database=$domain
  case "$domain" in
    reservations) database=reservation ;;
    payments) database=payment ;;
    notifications) database=notification ;;
  esac

  password_var=${domain^^}_PASSWORD
  APP_PASSWORD=${!password_var} psql -X -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" \
    --dbname "$database" -v role="${domain}_app" -v db="$database" <<'SQL'
\getenv password APP_PASSWORD
BEGIN;
CREATE ROLE :"role" LOGIN PASSWORD :'password';
ALTER DATABASE :"db" OWNER TO :"role";
REVOKE ALL ON DATABASE :"db" FROM PUBLIC;
COMMIT;
SQL
done
