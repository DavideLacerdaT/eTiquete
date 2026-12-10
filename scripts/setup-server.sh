#!/usr/bin/env bash
# Preparação única da EC2 (Ubuntu 24.04, amd64, Docker já instalado). Idempotente.
# Executar como root a partir de um clone revisado do repositório:
#   sudo bash scripts/setup-server.sh
# Não habilita os timers: isso é feito explicitamente depois (docs/DEPLOY_AWS.md).
set -Eeuo pipefail

readonly BASE=/opt/etiquete
readonly SERVICE_USER=etiquete-deploy
SOURCE_DIR=$(cd -- "$(dirname -- "$0")/.." && pwd)
readonly SOURCE_DIR

log() {
  printf '[setup] %s\n' "$1"
}

if [[ $EUID -ne 0 ]]; then
  echo "Execute como root (sudo)." >&2
  exit 1
fi

# shellcheck source=/dev/null
source /etc/os-release

if [[ $ID != ubuntu || $(dpkg --print-architecture) != amd64 ]]; then
  echo "Requer Ubuntu amd64." >&2
  exit 1
fi

if ! docker compose version >/dev/null 2>&1; then
  echo "Docker Engine com o plugin Compose é obrigatório." >&2
  exit 1
fi

missing=()

for package in curl jq util-linux gzip tar openssl; do
  if ! dpkg -s "$package" >/dev/null 2>&1; then
    missing+=("$package")
  fi
done

if ((${#missing[@]} > 0)); then
  log "Instalando ${missing[*]}."
  apt-get update -q
  apt-get install -y -q "${missing[@]}"
fi

# Usuário de serviço sem login. Pertencer ao grupo docker equivale a root no host:
# este usuário existe apenas para o deploy e o backup.
if ! id "$SERVICE_USER" >/dev/null 2>&1; then
  log "Criando o usuário $SERVICE_USER."
  useradd --system --user-group --home-dir "$BASE" --no-create-home \
    --shell /usr/sbin/nologin "$SERVICE_USER"
fi

usermod -aG docker "$SERVICE_USER"

install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 0750 "$BASE" "$BASE/releases" "$BASE/state"
install -d -o "$SERVICE_USER" -g "$SERVICE_USER" -m 0700 "$BASE/backups" "$BASE/.docker" "$BASE/state/failed"

# Os executáveis pertencem ao root: uma release não consegue alterar o próprio deployer.
install -o root -g root -m 0755 "$SOURCE_DIR/scripts/deploy.sh" /usr/local/bin/etiquete-deploy
install -o root -g root -m 0755 "$SOURCE_DIR/scripts/backup.sh" /usr/local/bin/etiquete-backup

for unit in etiquete-deploy.service etiquete-deploy.timer etiquete-backup.service etiquete-backup.timer; do
  install -o root -g root -m 0644 "$SOURCE_DIR/deploy/systemd/$unit" "/etc/systemd/system/$unit"
done

systemctl daemon-reload

env_file="$BASE/.env.production"

if [[ ! -e "$env_file" ]]; then
  log "Criando $env_file com senhas aleatórias."
  temp=$(mktemp)

  while IFS= read -r line; do
    if [[ $line =~ ^[A-Z_]+_(PASSWORD|TOKEN)=$ ]]; then
      line="${line}$(openssl rand -hex 32)"
    fi

    printf '%s\n' "$line"
  done <"$SOURCE_DIR/.env.production.example" >"$temp"

  install -o "$SERVICE_USER" -g "$SERVICE_USER" -m 0600 "$temp" "$env_file"
  rm -f -- "$temp"
else
  log "$env_file já existe; mantido sem alterações."
  chown "$SERVICE_USER:$SERVICE_USER" "$env_file"
  chmod 0600 "$env_file"
fi

log "Pronto. Docker: $(docker compose version --short). Espaço e memória:"
df -h "$BASE" | tail -n 1
free -h | head -n 2
log "Próximo passo: revisar $env_file e habilitar os timers (docs/DEPLOY_AWS.md, seção 5)."
