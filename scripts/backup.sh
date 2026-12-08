#!/usr/bin/env bash
# Backup lógico dos seis bancos do eTiquete. Instalado como /usr/local/bin/etiquete-backup.
#
#   etiquete-backup [rótulo]
#
# Executado pelo etiquete-backup.timer (diário) e pelo deploy antes de cada atualização.
# Gera um diretório por execução em /opt/etiquete/backups com dumps em formato custom,
# roles globais e SHA256SUMS. Kafka e Redis não entram: veja docs/DEPLOY_AWS.md.
set -Eeuo pipefail
umask 077

readonly PROJECT=${ETIQUETE_PROJECT:-etiquete}
readonly BASE=${ETIQUETE_BASE:-/opt/etiquete}
readonly DESTINATION=${BACKUP_DIR:-$BASE/backups}
readonly RETENTION_DAYS=${BACKUP_RETENTION_DAYS:-14}
readonly KEEP_PRE_DEPLOY=${BACKUP_KEEP_PRE_DEPLOY:-5}
readonly DATABASES=(catalog admissions reservation orders payment notification)

label=${1:-diario}
work_dir=''

trap 'if [[ -n "$work_dir" ]]; then rm -rf -- "$work_dir"; fi' EXIT

log() {
  printf '%s [%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" >&2
}

if [[ ! $label =~ ^[a-z0-9-]{1,40}$ ]]; then
  log ERRO "Rótulo inválido."
  exit 64
fi

if [[ ! $RETENTION_DAYS =~ ^[1-9][0-9]*$ || ! $KEEP_PRE_DEPLOY =~ ^[1-9][0-9]*$ ]]; then
  log ERRO "Retenção inválida."
  exit 64
fi

# O deploy chama este script já segurando o lock.
if [[ "${ETIQUETE_LOCK_HELD:-}" != 1 ]]; then
  exec 9>"$BASE/.deploy.lock"

  if ! flock -w 900 9; then
    log ERRO "Deploy em andamento há mais de 15 minutos; backup adiado."
    exit 75
  fi
fi

container=$(docker ps --quiet --filter "label=com.docker.compose.project=$PROJECT" \
  --filter 'label=com.docker.compose.service=postgres' | head -n 1)

if [[ -z "$container" ]]; then
  log ERRO "Contêiner do PostgreSQL não está em execução."
  exit 69
fi

mkdir -p "$DESTINATION"
timestamp=$(date -u +%Y%m%dT%H%M%SZ)
work_dir=$(mktemp -d "$DESTINATION/.incompleto.XXXXXXXX")

# As credenciais ficam no ambiente do contêiner; nada é passado pela linha de comando.
for database in "${DATABASES[@]}"; do
  docker exec "$container" sh -ec 'pg_dump --format=custom -U "$POSTGRES_USER" -d "$1"' sh "$database" \
    >"$work_dir/$database.dump"
done

docker exec "$container" sh -ec 'pg_dumpall --globals-only -U "$POSTGRES_USER"' |
  gzip >"$work_dir/globals.sql.gz"

if [[ -f "$BASE/state/current-tag" ]]; then
  cp "$BASE/state/current-tag" "$work_dir/release"
fi

(cd "$work_dir" && sha256sum -- * >SHA256SUMS)

mv -T "$work_dir" "$DESTINATION/$timestamp-$label"
work_dir=''
log INFO "Backup concluído: $DESTINATION/$timestamp-$label ($(du -sh "$DESTINATION/$timestamp-$label" | cut -f1))."

# Diários expiram por idade; os prévios ao deploy por quantidade.
find "$DESTINATION" -mindepth 1 -maxdepth 1 -type d -name '*-diario' -mtime "+$RETENTION_DAYS" \
  -exec rm -rf -- {} +

find "$DESTINATION" -mindepth 1 -maxdepth 1 -type d -name '*-pre-deploy-*' -printf '%f\n' |
  sort -r | tail -n "+$((KEEP_PRE_DEPLOY + 1))" | while IFS= read -r old; do
  rm -rf -- "${DESTINATION:?}/$old"
done

find "$DESTINATION" -mindepth 1 -maxdepth 1 -type d -name '.incompleto.*' -mmin +120 -exec rm -rf -- {} +

df -h "$DESTINATION" | tail -n 1 | awk '{print "Espaço livre no volume de backups: " $4 " (" $5 " em uso)"}' >&2
