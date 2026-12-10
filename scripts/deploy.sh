#!/usr/bin/env bash
# Deploy por polling do eTiquete na EC2. Instalado como /usr/local/bin/etiquete-deploy
# por scripts/setup-server.sh e executado pelo etiquete-deploy.timer como etiquete-deploy.
#
#   etiquete-deploy                       implanta a última release estável, se for nova
#   etiquete-deploy --retry               tenta de novo a última release marcada como falha
#   etiquete-deploy --release deploy-SHA  implanta uma release específica e fixa essa versão
#                                         (rollback manual); o timer deixa de atualizar
#   etiquete-deploy --resume              remove a fixação e volta a seguir a última release
#   etiquete-deploy --status              mostra versões registradas e contêineres
#   etiquete-deploy --compose ARGS...     docker compose na versão atual (ps, logs, exec...)
#
# O manifesto só fornece dados (SHA, tags e digests). Nenhum valor dele é executado:
# tudo é validado contra o repositório e as imagens esperados abaixo.
set -Eeuo pipefail
umask 027

readonly REPOSITORY='DavideLacerdaT/eTiquete'
readonly IMAGE_PREFIX='ghcr.io/davidelacerdat/etiquete'
readonly RELEASE_AUTHOR='github-actions[bot]'
readonly BUNDLE_NAME='etiquete-deploy.tar.gz'
readonly PROJECT=${ETIQUETE_PROJECT:-etiquete}
readonly BASE=${ETIQUETE_BASE:-/opt/etiquete}
readonly WAIT_TIMEOUT=${DEPLOY_WAIT_TIMEOUT:-480}
readonly KEEP_RELEASES=${DEPLOY_KEEP_RELEASES:-3}
readonly BACKUP_COMMAND=${ETIQUETE_BACKUP_COMMAND:-/usr/local/bin/etiquete-backup}
readonly STATE="$BASE/state"
readonly RELEASES="$BASE/releases"
readonly ENV_FILE="$BASE/.env.production"

# Nome no manifesto -> variável do Compose e imagem esperada.
declare -A IMAGE_VARIABLES=(
  [services]=SERVICES_IMAGE
  [frontend]=FRONTEND_IMAGE
  [backend]=BACKEND_IMAGE
  [postgres]=POSTGRES_IMAGE
  [kafka]=KAFKA_IMAGE
  [redis]=REDIS_IMAGE
  [nginx]=NGINX_IMAGE
)

declare -A EXPECTED_IMAGES=(
  [services]="$IMAGE_PREFIX/services"
  [frontend]="$IMAGE_PREFIX/frontend"
  [backend]="$IMAGE_PREFIX/backend"
  [postgres]=postgres
  [kafka]=apache/kafka
  [redis]=redis
  [nginx]=nginx
)

export DOCKER_CONFIG=${DOCKER_CONFIG:-$BASE/.docker}

# Diretório temporário do download em curso e release sendo avaliada.
work_dir=''
attempt_tag=''

trap 'if [[ -n "$work_dir" ]]; then rm -rf -- "$work_dir"; fi' EXIT

# Variáveis de imagem herdadas do shell teriam precedência sobre release.env.
for variable in "${IMAGE_VARIABLES[@]}"; do
  unset "$variable"
done

log() {
  printf '%s [%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$2" >&2
}

die() {
  log ERRO "$1"
  exit "${2:-1}"
}

# Release inválida: registrada como falha para não ser baixada novamente a cada minuto.
reject() {
  if [[ -n "$attempt_tag" ]]; then
    touch "$STATE/failed/$attempt_tag"
    printf '%s REJEITADA %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$attempt_tag" >>"$STATE/history.log"
  fi

  die "$1"
}

fetch() {
  curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 \
    --connect-timeout 10 --max-time 120 --retry 2 --retry-delay 3 \
    --user-agent 'etiquete-deploy' "$@"
}

github_api() {
  fetch --header 'Accept: application/vnd.github+json' \
    --header 'X-GitHub-Api-Version: 2022-11-28' "https://api.github.com/repos/$REPOSITORY/$1"
}

compose() {
  local dir=$1

  shift

  docker compose -p "$PROJECT" --project-directory "$dir" \
    --env-file "$ENV_FILE" --env-file "$dir/release.env" \
    -f "$dir/docker-compose.prod.yml" "$@"
}

read_state() {
  if [[ -f "$STATE/$1" ]]; then
    cat "$STATE/$1"
  fi
}

write_state() {
  printf '%s\n' "$2" >"$STATE/$1.tmp"
  mv -f "$STATE/$1.tmp" "$STATE/$1"
}

valid_tag() {
  [[ $1 =~ ^deploy-[0-9a-f]{40}$ ]]
}

# A página /releases/latest redireciona para a tag; não consome a cota da API.
latest_tag() {
  local location

  location=$(curl --silent --show-error --proto '=https' --tlsv1.2 --connect-timeout 10 \
    --max-time 30 --user-agent 'etiquete-deploy' --output /dev/null \
    --write-out '%{redirect_url}' "https://github.com/$REPOSITORY/releases/latest") || return 1

  printf '%s\n' "${location##*/releases/tag/}"
}

# Somente releases criadas pelo workflow (GITHUB_TOKEN) e de commits já presentes na main.
verify_release_origin() {
  local tag=$1
  local sha=${tag#deploy-}
  local release
  local comparison

  release=$(github_api "releases/tags/$tag") || die "Não foi possível consultar a release $tag."

  if ! jq -e --arg author "$RELEASE_AUTHOR" --arg tag "$tag" '
    .tag_name == $tag and .draft == false and .prerelease == false and .author.login == $author
  ' >/dev/null <<<"$release"; then
    reject "A release $tag não foi publicada pelo workflow ou não é estável."
  fi

  comparison=$(github_api "compare/$sha...main") || die "Não foi possível comparar $sha com a main."

  if ! jq -e --arg sha "$sha" '
    (.status == "ahead" or .status == "identical") and .merge_base_commit.sha == $sha
  ' >/dev/null <<<"$comparison"; then
    reject "O commit $sha não pertence ao histórico da main."
  fi
}

# Escreve release.env com as sete imagens fixadas por digest.
validate_manifest() {
  local manifest=$1
  local tag=$2
  local output=$3
  local sha=${tag#deploy-}
  local name
  local image
  local image_tag
  local digest

  if ! jq -e --arg repo "$REPOSITORY" --arg sha "$sha" --arg tag "$tag" --arg bundle "$BUNDLE_NAME" '
    .schemaVersion == 1
    and .repository == $repo
    and .commit == $sha
    and .release == $tag
    and (.publishedAt | type == "string")
    and .compose.file == "docker-compose.prod.yml"
    and .compose.bundle == $bundle
    and (.compose.sha256 | test("^[0-9a-f]{64}$"))
    and ((.images | keys | sort) == ["frontend", "kafka", "nginx", "postgres", "redis", "services"]
      or (.images | keys | sort) == ["backend", "frontend", "kafka", "nginx", "postgres", "redis", "services"])
  ' "$manifest" >/dev/null; then
    reject "Manifesto de $tag inválido ou de outro repositório."
  fi

  : >"$output"

  for name in "${!IMAGE_VARIABLES[@]}"; do
    # Compatibilidade com rollback para releases antigas; novas releases não contêm backend.
    if [[ "$name" == backend ]] && ! jq -e '.images.backend' "$manifest" >/dev/null; then
      continue
    fi
    image=$(jq -r --arg name "$name" '.images[$name].image' "$manifest")
    image_tag=$(jq -r --arg name "$name" '.images[$name].tag' "$manifest")
    digest=$(jq -r --arg name "$name" '.images[$name].digest' "$manifest")

    if [[ "$image" != "${EXPECTED_IMAGES[$name]}" ]]; then
      reject "Imagem não permitida para $name no manifesto."
    fi

    if [[ ! $image_tag =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ || ! $digest =~ ^sha256:[0-9a-f]{64}$ ]]; then
      reject "Tag ou digest inválido para $name."
    fi

    if [[ $image == "$IMAGE_PREFIX/"* && $image_tag != "$sha" ]]; then
      reject "A imagem $name não corresponde ao commit $sha."
    fi

    printf '%s=%s:%s@%s\n' "${IMAGE_VARIABLES[$name]}" "$image" "$image_tag" "$digest" >>"$output"
  done
}

# O pacote só pode conter o Compose e os arquivos de configuração montados por ele.
validate_bundle() {
  local bundle=$1
  local entry
  local types

  # Sem pipe para grep -q: com pipefail, o SIGPIPE do tar inverteria o resultado.
  types=$(tar -tvzf "$bundle" | cut -c1) || reject "Pacote corrompido."

  if grep -qv '^[-d]$' <<<"$types"; then
    reject "O pacote contém links ou arquivos especiais."
  fi

  while IFS= read -r entry; do
    case "$entry" in
      *..*)
        reject "Caminho inválido no pacote: $entry"
        ;;
      docker-compose.prod.yml | docker/ | docker/nginx/ | docker/nginx/*.conf) ;;
      docker/postgres/ | docker/postgres/init/ | docker/postgres/init/*.sql | docker/postgres/*.sh) ;;
      *)
        reject "Arquivo inesperado no pacote: $entry"
        ;;
    esac
  done < <(tar -tzf "$bundle")
}

# Recusa composições que escalariam privilégios no host ou publicariam portas internas.
check_compose_policy() {
  local dir=$1
  local allowed

  allowed=$(cut -d= -f2- "$dir/release.env" | jq -R . | jq -s .)

  if ! compose "$dir" config --format json | jq -e --arg dir "$dir/" --argjson allowed "$allowed" '
    [.services | to_entries[] | .key as $name | .value |
      select(
        .privileged == true
        or .network_mode == "host" or .pid == "host" or .ipc == "host"
        or ((.cap_add // []) | length > 0)
        or ((.devices // []) | length > 0)
        or ((.image as $image | $allowed | index($image)) == null)
        or ($name != "nginx" and ((.ports // []) | length > 0))
        or any((.volumes // [])[]; .type == "bind" and ((.source | startswith($dir)) | not))
      )
    ] | length == 0
  ' >/dev/null; then
    reject "O Compose da release viola a política de produção (privilégios, portas, montagens ou imagens)."
  fi
}

prepare_release() {
  local tag=$1
  local dir="$RELEASES/$tag"
  local work
  local expected
  local actual

  if [[ -f "$dir/.verified" ]]; then
    return 0
  fi

  log INFO "Verificando a origem de $tag."
  verify_release_origin "$tag"

  work=$(mktemp -d "$RELEASES/.download.XXXXXXXX")
  work_dir=$work

  fetch --output "$work/manifest.json" \
    "https://github.com/$REPOSITORY/releases/download/$tag/manifest.json"
  fetch --output "$work/$BUNDLE_NAME" \
    "https://github.com/$REPOSITORY/releases/download/$tag/$BUNDLE_NAME"

  validate_manifest "$work/manifest.json" "$tag" "$work/release.env"

  expected=$(jq -r '.compose.sha256' "$work/manifest.json")
  actual=$(sha256sum "$work/$BUNDLE_NAME" | cut -d' ' -f1)

  if [[ "$expected" != "$actual" ]]; then
    reject "Checksum do pacote de $tag não confere."
  fi

  validate_bundle "$work/$BUNDLE_NAME"

  # Os contêineres leem os arquivos montados com outros UIDs.
  (umask 022 && tar -xzf "$work/$BUNDLE_NAME" -C "$work" --no-same-owner)
  rm -f -- "$work/$BUNDLE_NAME"
  chmod 0755 "$work"

  rm -rf -- "$dir"
  mv -T "$work" "$dir"
  work_dir=''
  touch "$dir/.verified"
  log INFO "Release $tag validada em $dir."
}

smoke_test() {
  local port=$1
  local url="http://127.0.0.1:$port"
  local request=(curl --fail --silent --show-error --max-time 15 --retry 5 --retry-delay 3 --retry-connrefused)

  "${request[@]}" "$url/health" | jq -e '.status == "ok"' >/dev/null || return 1

  "${request[@]}" "$url/api/v1/events" |
    jq -e '(.items | type == "array") and (.pagination.totalItems | type == "number")' \
      >/dev/null || return 1

  local page

  page=$("${request[@]}" "$url/") || return 1
  [[ "$page" == *'<div id="root"></div>'* ]] || return 1
}

activate() {
  local dir=$1
  local binding

  if ! compose "$dir" up -d --wait --wait-timeout "$WAIT_TIMEOUT" --remove-orphans; then
    log ERRO "Os health checks não ficaram saudáveis em ${WAIT_TIMEOUT}s."
    compose "$dir" ps --all --format 'table {{.Service}}\t{{.Status}}' >&2 || true
    return 1
  fi

  binding=$(compose "$dir" port nginx 80) || return 1

  if ! smoke_test "${binding##*:}"; then
    log ERRO "Smoke test falhou em http://127.0.0.1:${binding##*:}."
    return 1
  fi
}

# Mantém as imagens da versão atual e da anterior (rollback); remove as demais do projeto.
cleanup() {
  local keep
  local repository
  local digest
  local dir
  local count=0

  keep=$(cat "$RELEASES/$(read_state current-tag)/release.env" \
    "$RELEASES/$(read_state previous-tag)/release.env" 2>/dev/null | sed 's/.*@//' || true)

  while read -r repository digest; do
    if [[ $digest == '<none>' ]] || grep -qxF "$digest" <<<"$keep"; then
      continue
    fi

    case "$repository" in
      "$IMAGE_PREFIX"/* | postgres | apache/kafka | redis | nginx)
        docker image rm "$repository@$digest" >/dev/null 2>&1 || true
        ;;
    esac
  done < <(docker image ls --digests --format '{{.Repository}} {{.Digest}}')

  docker image prune --force >/dev/null || true

  while IFS= read -r dir; do
    count=$((count + 1))

    if ((count <= KEEP_RELEASES)); then
      continue
    fi

    if [[ "$(basename "$dir")" == "$(read_state current-tag)" ]]; then
      continue
    fi

    if [[ "$(basename "$dir")" == "$(read_state previous-tag)" ]]; then
      continue
    fi

    rm -rf -- "$dir"
  done < <(find "$RELEASES" -mindepth 1 -maxdepth 1 -type d -name 'deploy-*' -printf '%T@ %p\n' |
    sort -rn | cut -d' ' -f2-)
}

show_status() {
  local current

  current=$(read_state current-tag)
  printf 'Atual:    %s\nAnterior: %s\n' "${current:-nenhuma}" "$(read_state previous-tag)"

  if [[ -f "$STATE/pinned" ]]; then
    printf 'Fixada:   %s (atualização automática pausada; use --resume)\n' "$(read_state pinned)"
  fi

  if [[ -n "$current" && -d "$RELEASES/$current" ]]; then
    compose "$RELEASES/$current" ps --format 'table {{.Service}}\t{{.Status}}'
  fi

  if [[ -f "$STATE/history.log" ]]; then
    printf '\nÚltimos registros:\n'
    tail -n 10 "$STATE/history.log"
  fi
}

deploy() {
  local tag=$1
  local current
  local free_kib
  local postgres_container

  current=$(read_state current-tag)
  attempt_tag=$tag

  prepare_release "$tag"

  local dir="$RELEASES/$tag"

  compose "$dir" config --quiet || die "docker compose config falhou para $tag."
  check_compose_policy "$dir"

  free_kib=$(df --output=avail -k "$BASE" | tail -n 1)

  if ((free_kib < 3 * 1024 * 1024)); then
    log AVISO "Menos de 3 GiB livres em $BASE. Considere limpar imagens e backups."
  fi

  # Baixar tudo antes de tocar nos contêineres em execução.
  log INFO "Baixando imagens de $tag."
  compose "$dir" pull --quiet --policy missing || die "Falha no pull. Verifique a visibilidade dos pacotes GHCR e o login."

  postgres_container=$(docker ps --quiet --filter "label=com.docker.compose.project=$PROJECT" \
    --filter 'label=com.docker.compose.service=postgres')

  if [[ -n "$current" && -n "$postgres_container" ]]; then
    log INFO "Backup do PostgreSQL antes da atualização."
    ETIQUETE_LOCK_HELD=1 "$BACKUP_COMMAND" "pre-deploy-${tag:7:12}" ||
      die "Backup prévio falhou; deploy cancelado sem alterar os contêineres."
  fi

  log INFO "Atualizando contêineres para $tag."

  if activate "$dir"; then
    if [[ -n "$current" && "$current" != "$tag" ]]; then
      write_state previous-tag "$current"
    fi

    write_state current-tag "$tag"
    rm -f -- "$STATE/failed/$tag"
    ln -sfn "releases/$tag" "$BASE/.current.tmp"
    mv -Tf "$BASE/.current.tmp" "$BASE/current"
    printf '%s OK %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$tag" >>"$STATE/history.log"
    log INFO "Deploy concluído: $tag."
    cleanup || log AVISO "Limpeza de imagens antigas não concluída."
    return 0
  fi

  touch "$STATE/failed/$tag"
  printf '%s FALHA %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$tag" >>"$STATE/history.log"
  log ERRO "Falha ao ativar $tag; ela não será tentada de novo automaticamente."

  if [[ -n "$current" && "$current" != "$tag" && -f "$RELEASES/$current/.verified" ]]; then
    log INFO "Rollback para $current."

    if activate "$RELEASES/$current"; then
      printf '%s ROLLBACK %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$current" >>"$STATE/history.log"
      log INFO "Rollback concluído; $current continua em produção."
    else
      log ERRO "Rollback falhou. Intervenção manual necessária (docs/DEPLOY_AWS.md)."
    fi
  fi

  return 1
}

main() {
  local mode=auto
  local tag=''

  if [[ "${1:-}" == --compose ]]; then
    shift
    tag=$(read_state current-tag)
    [[ -n "$tag" ]] || die "Nenhuma versão implantada." 66
    compose "$RELEASES/$tag" "$@"
    return
  fi

  case "${1:-}" in
    '') ;;
    --retry)
      mode=retry
      ;;
    --resume)
      mode=resume
      ;;
    --status)
      mode=status
      ;;
    --release)
      mode=release
      tag=${2:-}
      ;;
    *)
      die "Uso: etiquete-deploy [--retry | --resume | --status | --release deploy-<SHA> | --compose ARGS]" 64
      ;;
  esac

  local tool

  for tool in docker curl jq flock tar sha256sum; do
    command -v "$tool" >/dev/null || die "Comando ausente: $tool" 69
  done

  [[ -d "$BASE" ]] || die "$BASE não existe. Execute scripts/setup-server.sh." 66
  mkdir -p "$STATE/failed" "$RELEASES"

  if [[ "$mode" == status ]]; then
    show_status
    return 0
  fi

  [[ -s "$ENV_FILE" ]] || die "Configure $ENV_FILE antes do primeiro deploy." 66

  exec 9>"$BASE/.deploy.lock"

  if ! flock -n 9; then
    log INFO "Outro deploy ou backup está em andamento; nada a fazer agora."
    return 0
  fi

  # Após um rollback manual o timer não pode reinstalar a versão problemática.
  if [[ "$mode" == auto && -f "$STATE/pinned" ]]; then
    return 0
  fi

  if [[ "$mode" == resume ]]; then
    rm -f -- "$STATE/pinned"
    log INFO "Fixação removida; seguindo a última release."
    mode=auto
  fi

  if [[ "$mode" != release ]]; then
    tag=$(latest_tag) || die "Não foi possível consultar a última release no GitHub."
  fi

  if ! valid_tag "$tag"; then
    if [[ "$mode" == release ]]; then
      die "Informe uma release no formato deploy-<SHA de 40 caracteres>." 64
    fi

    log INFO "Nenhuma release de deploy publicada ainda."
    return 0
  fi

  if [[ "$mode" == release ]]; then
    write_state pinned "$tag"
    log INFO "Versão fixada em $tag até etiquete-deploy --resume."
  fi

  if [[ "$mode" == auto && "$tag" == "$(read_state current-tag)" ]]; then
    return 0
  fi

  if [[ "$mode" == auto && -f "$STATE/failed/$tag" ]]; then
    return 0
  fi

  log INFO "Nova versão: $tag (atual: $(read_state current-tag || true))."
  deploy "$tag"
}

# Permite carregar as funções em testes sem executar o deploy.
if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
