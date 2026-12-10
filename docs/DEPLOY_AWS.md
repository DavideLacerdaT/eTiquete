# Deploy do eTiquete na AWS EC2

Produção em **uma única EC2** (Ubuntu 24.04, amd64, 2 vCPUs, 8 GiB, EBS gp3 de 50 GiB, swap de 2 GiB) com Docker Compose. O GitHub Actions testa, constrói e publica. A EC2 **busca** a nova versão sozinha, por polling. Nenhuma credencial da AWS ou chave SSH fica no GitHub, e nenhuma porta de deploy fica aberta na EC2.

## 1. Arquitetura

```mermaid
flowchart LR
  Dev[Push / merge na main] --> CI

  subgraph GitHub
    CI[Workflow: CI e release de produção]
    CI -->|test: formatação, scripts, Compose,<br/>build e testes com PostgreSQL e Kafka| B[images: build linux/amd64 + cache GHA]
    B -->|push por SHA com GITHUB_TOKEN| GHCR[(GHCR<br/>services, frontend)]
    B -->|smoke test do Compose de produção<br/>com os digests publicados| R[release]
    R -->|manifest.json + etiquete-deploy.tar.gz| REL[(GitHub Release<br/>deploy-SHA, latest)]
  end

  subgraph EC2[EC2 /opt/etiquete]
    T[systemd timer 60 s] --> D[etiquete-deploy]
    D -->|1. HEAD releases/latest| REL
    D -->|2. valida autor, main, manifesto e checksum| D
    D -->|3. pull por digest| GHCR
    D -->|4. backup, up --wait e smoke test<br/>rollback se falhar| C[Docker Compose]
    C --- N[NGINX :80]
    N --> F[Frontend]
    N -->|/api/v1| G[Gateway]
    G --> S[Catálogo, Admissão, Reservas,<br/>Pedidos, Pagamentos, Notificações]
    S --> PG[(PostgreSQL<br/>6 bancos)]
    S <--> K[(Kafka KRaft)]
    S --> RD[(Redis cache)]
  end

  Usuario[Navegador] -->|HTTP 80| N
```

| Rede Docker | Serviços | Saída para Internet |
|---|---|---|
| `edge` | NGINX, frontend, Gateway | Sim (bridge comum) |
| `internal` (`internal: true`) | Gateway, seis domínios, PostgreSQL, Kafka, Redis | Não |

Só o NGINX publica porta (`HTTP_PORT`, padrão 80). PostgreSQL, Kafka e Redis não têm porta no host.

### Arquivos envolvidos

| Arquivo | Papel |
|---|---|
| [`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml) | CI de PRs e publicação de produção a partir da `main` |
| [`docker-compose.prod.yml`](../docker-compose.prod.yml) | Composição de produção, sem build nem bind mount de código |
| [`deploy/infra-images.env`](../deploy/infra-images.env) | Tags oficiais de PostgreSQL, Kafka, Redis e NGINX, fixadas por digest no manifesto |
| [`docker/nginx/production.conf`](../docker/nginx/production.conf) | Cabeçalhos adicionais do proxy |
| [`docker/postgres/production-roles.sh`](../docker/postgres/production-roles.sh) | Cria uma role por domínio, dona apenas do seu banco |
| [`scripts/deploy.sh`](../scripts/deploy.sh) | Deployer da EC2 (`/usr/local/bin/etiquete-deploy`) |
| [`scripts/backup.sh`](../scripts/backup.sh) | Backup lógico (`/usr/local/bin/etiquete-backup`) |
| [`scripts/setup-server.sh`](../scripts/setup-server.sh) | Preparação única da EC2 |
| [`deploy/systemd/`](../deploy/systemd/) | `etiquete-deploy.{service,timer}` e `etiquete-backup.{service,timer}` |
| [`.env.production.example`](../.env.production.example) | Modelo das variáveis. O arquivo real existe só na EC2 |

### Pipeline

| Evento | `test` | `images` | `release` |
|---|---|---|---|
| Pull request para `main` | sim | build com `load`, sem push; smoke test local | não |
| Push na `main` | sim | push no GHCR por SHA; smoke test com os digests publicados | sim, se o commit ainda for o topo da `main` |
| `workflow_dispatch` na `main` | sim | igual ao push | sim (idempotente: não recria a release) |
| `workflow_dispatch` em outra branch | sim | sem push | não |

Permissões: o workflow inteiro tem `contents: read`. Só `images` recebe `packages: write`, e só `release` recebe `contents: write`. As actions de terceiros são fixadas por SHA. O cache de camadas usa `type=gha`, com um escopo por imagem.

### Manifesto da release

Cada push bem-sucedido na `main` cria a release `deploy-<SHA completo>`, marcada como *latest*, com dois anexos:

```json
{
  "schemaVersion": 1,
  "repository": "DavideLacerdaT/eTiquete",
  "release": "deploy-<sha>",
  "commit": "<sha>",
  "publishedAt": "2026-12-08T18:00:00Z",
  "workflowRun": "https://github.com/DavideLacerdaT/eTiquete/actions/runs/<id>",
  "compose": { "file": "docker-compose.prod.yml", "bundle": "etiquete-deploy.tar.gz", "sha256": "<hex>" },
  "images": {
    "services": { "image": "ghcr.io/davidelacerdat/etiquete/services", "tag": "<sha>", "digest": "sha256:<hex>" },
    "frontend": { "...": "..." },
    "postgres": { "image": "postgres", "tag": "16-alpine", "digest": "sha256:<hex>" },
    "kafka": { "...": "..." }, "redis": { "...": "..." }, "nginx": { "...": "..." }
  }
}
```

`etiquete-deploy.tar.gz` contém apenas `docker-compose.prod.yml`, `docker/nginx/` e `docker/postgres/`. Todas as sete imagens mudam juntas, porque a EC2 nunca segue a tag `latest` de uma imagem.

### O que o deployer valida antes de mexer nos contêineres

1. O nome da tag segue `deploy-<40 hex>`.
2. A release foi criada por `github-actions[bot]`, não é rascunho nem pré-release, e o commit pertence à `main` (API `compare`).
3. O manifesto pertence ao repositório esperado e ao mesmo commit. As sete imagens são exatamente as permitidas, com tag e digest em formato estrito. As imagens da aplicação têm tag igual ao SHA.
4. O SHA-256 do pacote confere. O pacote não tem links, caminhos com `..` nem arquivos fora da lista.
5. O Compose expandido passa por uma política: nada de `privileged`, `network_mode/pid/ipc: host`, `cap_add`, `devices`, montagem do `docker.sock` ou de caminhos fora da release, portas fora do NGINX ou imagens fora do manifesto.

Nenhum valor do manifesto é executado. O próprio deployer pertence ao root em `/usr/local/bin` e não é atualizado por releases.

## 2. Pré-requisitos

**Na EC2** (já provisionada): Ubuntu 24.04 amd64, Docker Engine com Compose **2.24 ou superior** (`docker compose pull --policy`), `/opt/etiquete` disponível, Security Group com 80/443 abertos e 22 restrito ao seu IP. A EC2 precisa de saída HTTPS para `github.com`, `api.github.com`, `objects.githubusercontent.com`, `ghcr.io`, `pkg-containers.githubusercontent.com` e Docker Hub.

**No GitHub:**

- Actions habilitado no repositório, com permissão de workflow que permita `packages: write` e `contents: write` quando o job pede. Em *Settings → Actions → General → Workflow permissions* o padrão restritivo (*read*) funciona, porque o workflow declara as permissões por job. Se a organização ou o dono bloquear essa elevação, o push no GHCR ou a release falham com 403.
- **Visibilidade dos pacotes GHCR.** Hoje os pacotes ainda não existem: o GHCR respondeu 404 em 08/12/2026. O primeiro push na `main` os cria em `ghcr.io/davidelacerdat/etiquete/{services,frontend}`, ligados ao repositório. **Pacotes novos nascem privados, mesmo com o repositório público.** Só o dono (DavideLacerdaT) ou um admin do pacote pode torná-los públicos. Veja a seção 4.
- **Proteção da `main`** (pedir ao dono do repositório, que tem acesso de admin):
  - exigir pull request com revisão antes do merge;
  - exigir os checks `Testes, formatação e build` e `Imagens linux/amd64`;
  - bloquear force push e exclusão da `main`;
  - opcional: um *ruleset* de tags que restrinja a criação de `deploy-*` ao GitHub Actions.

**Limite de confiança:** quem tem permissão de escrita no repositório consegue publicar código na `main` ou rodar workflows. Por isso a proteção da branch é a principal barreira. Código de PR, inclusive de forks, roda apenas nos runners do GitHub, sem push e sem release. A EC2 só implanta releases cujo commit já está na `main`.

## 3. Primeiro deploy

### 3.1 Publicar a primeira release

Depois do merge destas mudanças na `main`, o workflow roda sozinho. Acompanhe em *Actions → CI e release de produção*. Ao fim, deve existir uma release `deploy-<sha>` com `manifest.json` e `etiquete-deploy.tar.gz`. Para disparar de novo sem commit, use *Run workflow* na `main`.

### 3.2 Preparar `/opt/etiquete` (uma vez, via SSH)

```bash
ssh ubuntu@<IP_DA_EC2>

# Clone somente leitura para obter scripts e units revisados (repositório público, sem credencial).
sudo git clone https://github.com/DavideLacerdaT/eTiquete.git /opt/etiquete-src
cd /opt/etiquete-src
git checkout --detach <SHA_REVISADO_DA_MAIN>

sudo bash scripts/setup-server.sh
```

O setup:

- instala `jq`, `curl`, `util-linux` (flock), `openssl` e `gzip`, se faltarem;
- cria o usuário de sistema `etiquete-deploy` (sem login), no grupo `docker`;
- cria `/opt/etiquete/{releases,state,backups,.docker}` com permissões 0750/0700;
- instala `/usr/local/bin/etiquete-deploy` e `/usr/local/bin/etiquete-backup` (root, 0755);
- instala as units em `/etc/systemd/system/` e executa `daemon-reload`;
- cria `/opt/etiquete/.env.production` (0600) a partir do modelo, com cada senha vazia preenchida por `openssl rand -hex 32`. Um arquivo existente é mantido.

O setup **não** habilita os timers.

### 3.3 Revisar as variáveis

```bash
sudo -u etiquete-deploy nano /opt/etiquete/.env.production   # ou: sudo nano ...
sudo stat -c '%U %a %n' /opt/etiquete/.env.production         # etiquete-deploy 600
```

| Variável | Descrição |
|---|---|
| `HTTP_PORT` | Porta do NGINX no host (80) |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | Superusuário de bootstrap. Somente o contêiner do PostgreSQL recebe esses valores |
| `CATALOG_PASSWORD` … `NOTIFICATIONS_PASSWORD` | Senha da role de cada domínio (`catalog_app`, …). Valores distintos |
| `DEPENDENCY_TIMEOUT_MS`, `ADMISSIONS_MAX_ACTIVE`, `CATALOG_CACHE_TTL_SECONDS` | Ajustes da aplicação |
| `KAFKA_*`, `REDIS_MAXMEMORY` | Retenção do Kafka, heap e memória do cache |

As senhas só são aplicadas na **primeira** inicialização do volume do PostgreSQL. Trocar o arquivo depois não altera as roles existentes (seção 7). **Guarde uma cópia de `.env.production` fora da EC2**, num gerenciador de senhas por exemplo. Sem ela, restaurar em outra máquina exige redefinir as senhas.

### 3.4 Acesso ao GHCR (somente se os pacotes forem privados)

Verifique, sem credencial:

```bash
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $(curl -s \
  'https://ghcr.io/token?scope=repository:davidelacerdat/etiquete/services:pull' | jq -r .token)" \
  https://ghcr.io/v2/davidelacerdat/etiquete/services/tags/list
# 200 = público; 401/403 = privado; 404 = ainda não publicado
```

- **Opção preferida:** o dono torna os dois pacotes públicos em *github.com/users/DavideLacerdaT/packages/container/etiquete%2Fservices/settings → Change visibility*, e repete para `frontend`. Pacotes públicos não consomem a cota de armazenamento.
- **Alternativa somente leitura:** um usuário com acesso de leitura ao pacote cria um *personal access token (classic)* apenas com o escopo `read:packages`, com validade definida. Colaboradores herdam acesso aos pacotes ligados ao repositório. O token fica **somente na EC2**:

  ```bash
  sudo -u etiquete-deploy env DOCKER_CONFIG=/opt/etiquete/.docker \
    docker login ghcr.io -u <usuario_github> --password-stdin
  # cole o token e pressione Ctrl-D
  sudo chmod 600 /opt/etiquete/.docker/config.json
  ```

  Revogue o token no GitHub ao encerrar o projeto. Pacotes privados consomem a cota de armazenamento do dono (500 MB no plano Free). Remova versões antigas pela página de cada pacote.

### 3.5 Habilitar o deploy automático

```bash
sudo systemctl enable --now etiquete-deploy.timer
sudo journalctl -u etiquete-deploy -f
```

Em até 10 s o timer roda a primeira verificação. O primeiro deploy cria os volumes, inicializa os seis bancos e as roles e sobe os 13 contêineres. Leva de 1 a 3 minutos, mais o download das imagens. Depois teste:

```bash
sudo -u etiquete-deploy etiquete-deploy --status
curl -s http://127.0.0.1/health
curl -s http://127.0.0.1/api/v1/events | jq '.pagination'
```

No navegador, abra `http://<IP_PUBLICO_DA_EC2>/`.

### 3.6 Habilitar o backup diário

```bash
sudo systemctl enable --now etiquete-backup.timer
systemctl list-timers 'etiquete-*'
```

## 4. Operação

### Deploy automático

A cada 60 s, o `etiquete-deploy.timer` executa o serviço oneshot. O script:

1. adquire `flock` em `/opt/etiquete/.deploy.lock`. Se outro deploy ou backup estiver em curso, sai sem fazer nada;
2. lê o redirecionamento de `github.com/<repo>/releases/latest`. Essa página não consome a cota da API: a API é chamada só duas vezes por release nova;
3. sai em silêncio se a release já estiver implantada, se ela estiver marcada como falha ou se houver uma versão fixada;
4. valida e extrai a release em `releases/deploy-<sha>/` e gera `release.env` com as sete imagens por digest;
5. executa `docker compose config`, aplica a política e faz o **pull antes de tocar em qualquer contêiner** (`--policy missing`);
6. faz um backup prévio dos seis bancos, se já houver produção rodando;
7. executa `docker compose up -d --wait --wait-timeout 480 --remove-orphans` e o smoke test (`/health`, `/api/v1/events` e a página);
8. em caso de sucesso, grava `state/current-tag` e `state/previous-tag`, aponta `current` para a release e limpa imagens antigas;
9. em caso de falha, marca `state/failed/<tag>`, reativa a versão anterior e sai com código 1. A unit fica `failed` e o motivo vai para o journal.

O nome do projeto Compose é sempre `etiquete`. Os volumes `etiquete_postgres_data` e `etiquete_kafka_data` sobrevivem a todas as versões. Nenhum caminho do script executa `down -v` ou remove volumes.

### Logs e estado

```bash
journalctl -u etiquete-deploy --since today          # decisões do deployer
journalctl -u etiquete-deploy -p err                 # só erros
systemctl status etiquete-deploy.timer etiquete-deploy.service
sudo -u etiquete-deploy etiquete-deploy --status     # versões atual/anterior, contêineres, histórico
cat /opt/etiquete/state/history.log

# docker compose na versão em produção (mesmos arquivos e variáveis do deploy):
sudo -u etiquete-deploy etiquete-deploy --compose ps
sudo -u etiquete-deploy etiquete-deploy --compose logs --tail 100 gateway orders
```

Para não repetir o prefixo: `alias etq='sudo -u etiquete-deploy etiquete-deploy'` e depois `etq --status`, `etq --compose logs -f orders`.

### Deploy manual

```bash
# Forçar agora a verificação normal (mesmo efeito do timer):
sudo systemctl start etiquete-deploy.service

# Tentar de novo a última release marcada como falha (após corrigir .env, login etc.):
sudo -u etiquete-deploy etiquete-deploy --retry
```

### Rollback

- **Automático:** acontece quando uma nova versão não fica saudável ou falha no smoke test.
- **Manual**, por exemplo quando um bug aparece depois do deploy:

  ```bash
  sudo -u etiquete-deploy etiquete-deploy --status            # veja "Anterior"
  sudo systemctl stop etiquete-deploy.timer                   # opcional durante a análise
  sudo -u etiquete-deploy etiquete-deploy --release deploy-<SHA_ANTERIOR>
  ```

  `--release` **fixa** a versão: o timer deixa de seguir a release *latest*, para não reinstalar a versão com bug. Depois que uma correção for publicada na `main`:

  ```bash
  sudo -u etiquete-deploy etiquete-deploy --resume
  sudo systemctl start etiquete-deploy.timer
  ```

As imagens da versão atual e da anterior são preservadas na limpeza. Para voltar a uma versão mais antiga, o script baixa as imagens de novo pelo digest, desde que elas ainda existam no GHCR.

### Migrations e limites do rollback

Não há ferramenta de migration separada. Cada domínio aplica seu `schema.sql` na inicialização, dentro de uma transação com lock consultivo (`services/shared/pg.mjs`). Os scripts são idempotentes (`CREATE … IF NOT EXISTS`).

**O rollback troca contêineres, mas não desfaz mudanças no banco.** Por isso:

- faça mudanças de schema **aditivas e compatíveis com a versão anterior** (*expand/contract*). Adicione colunas anuláveis ou com default e novas tabelas. Remova ou renomeie apenas numa release posterior, depois que nenhuma versão em uso depender do formato antigo;
- não escreva `DROP`/`ALTER … TYPE` destrutivos no `schema.sql` sem uma janela planejada;
- o deployer faz um backup lógico (`backups/<data>-pre-deploy-<sha>`) antes de cada atualização. Se uma mudança incompatível escapar, restaure esse backup (seção 6) e implante a versão anterior com `--release`.

### HTTPS (depois do primeiro teste por HTTP)

1. Aponte um domínio (registro A) para o IP público. Use um Elastic IP para o endereço não mudar ao parar e iniciar a instância. O Elastic IP associado é cobrado como qualquer IPv4 público.
2. Emita o certificado no host com `sudo apt install certbot` e `sudo certbot certonly --webroot -w /opt/etiquete/acme -d <dominio>`. Para isso, o NGINX precisa servir `/.well-known/acme-challenge/` desse diretório.
3. Numa mudança revisada na `main`:
   - publique `443:443` no serviço `nginx`;
   - monte `/etc/letsencrypt:/etc/letsencrypt:ro` e `/opt/etiquete/acme:/var/www/acme:ro`;
   - acrescente o `server` 443 com `ssl_certificate` e o redirecionamento 80 → 443;
   - em `scripts/deploy.sh` (`check_compose_policy`), permita exatamente essas duas origens de bind mount. Hoje a política recusa montagens fora da release. Como o deployer não se atualiza sozinho, reinstale-o com `scripts/setup-server.sh` a partir do commit revisado.
4. Renovação: `certbot renew` roda pelo timer do pacote. Configure um `--deploy-hook` que execute `docker exec etiquete-nginx-1 nginx -s reload`.

O frontend usa URLs relativas (`/api/v1`) e não precisa de rebuild para HTTPS. O polyfill de `crypto.randomUUID` em `shared/contracts.js` cobre o acesso inicial por HTTP, que não é contexto seguro.

## 5. Recursos, monitoramento e limpeza

Limites por contêiner (`deploy.resources.limits`):

| Componente | RAM | CPU |
|---|---:|---:|
| Gateway + 6 domínios | 256 MiB × 7 | 0,35 cada |
| Backend legado | 128 MiB | 0,25 |
| Frontend / NGINX | 64 MiB cada | 0,25 cada |
| PostgreSQL (`shared_buffers=256MB`, `max_connections=100`) | 1.024 MiB | 0,75 |
| Kafka (heap 256–512 MiB) | 1.280 MiB | 1,0 |
| Redis (64 MiB de dados, sem persistência) | 128 MiB | 0,25 |

Os tetos somam cerca de 4,5 GiB e deixam cerca de 3,5 GiB para o sistema, o Docker e o cache de disco. Os tetos de CPU passam de 2, mas são máximos por contêiner, e o kernel divide as 2 vCPUs. Num teste local com dados de demonstração, o consumo em repouso ficou perto de 0,8 GiB, com o Kafka em cerca de 340 MiB e cada domínio em cerca de 40 MiB. Logs: `json-file` com 10 MiB × 3 por contêiner.

Monitoramento sem custo adicional:

```bash
free -h; swapon --show
df -h / /var/lib/docker /opt/etiquete
docker stats --no-stream
docker system df
journalctl -u etiquete-deploy -p warning --since -1d
sudo docker events --filter event=oom --since 24h --until now   # OOM kills
```

O CloudWatch básico da EC2 (CPU, rede, status check a cada 5 min) já está incluído. Para alerta, crie um *Billing alarm* ou *AWS Budget* (gratuitos nos limites da conta) e, opcionalmente, um alarme de *StatusCheckFailed*. Memória e disco exigem o CloudWatch Agent: as métricas customizadas são pagas e foram deixadas de fora.

Limpeza:

- o deployer mantém as imagens da versão atual e da anterior e remove as demais imagens do projeto e as órfãs (`docker image prune`). Ele mantém as 3 releases mais recentes em `releases/`, além da atual e da anterior;
- os backups diários expiram após 14 dias. Os prévios ao deploy ficam nos 5 mais recentes;
- se faltar disco, use `docker builder prune -f` (não há build na EC2, mas o comando é seguro) e `docker image prune -f`. **Não** use `docker system prune --volumes` nem `docker volume prune`;
- o Kafka retém 7 dias ou 256 MiB por partição (`KAFKA_LOG_RETENTION_*`).

## 6. Backup e recuperação

`etiquete-backup` grava um diretório por execução em `/opt/etiquete/backups/<UTC>-<rótulo>/`. Cada diretório contém seis `pg_dump --format=custom` (um por banco), `globals.sql.gz` (roles), `release` (versão em produção) e `SHA256SUMS`. O script usa o mesmo lock do deploy.

```bash
sudo systemctl start etiquete-backup.service        # backup sob demanda
journalctl -u etiquete-backup -n 20
ls -lh /opt/etiquete/backups/
```

**Copie os backups para fora da EC2.** Um backup no mesmo EBS se perde junto com o volume. Exemplo a partir do seu computador, com a mesma chave SSH:

```bash
ssh ubuntu@<IP> 'sudo tar -C /opt/etiquete -cz backups' > etiquete-backups-$(date +%F).tar.gz
```

Snapshots EBS também servem, mas são cobrados por GB-mês.

Não entram no backup: o **Kafka** (mensagens em trânsito; Outbox/Inbox no PostgreSQL permitem reconstruir o fluxo pendente) e o **Redis** (cache que se repovoa).

### Restaurar um banco

```bash
etq() { sudo -u etiquete-deploy etiquete-deploy "$@"; }
dir=/opt/etiquete/backups/<diretorio>

sudo sh -c "cd $dir && sha256sum -c SHA256SUMS"
sudo systemctl stop etiquete-deploy.timer
etq --compose stop gateway catalog admissions reservations orders payments notifications

# Exemplo para Pedidos (role orders_app, banco orders). Demais pares: catalog_app/catalog,
# admissions_app/admissions, reservations_app/reservation, payments_app/payment,
# notifications_app/notification.
sudo cat "$dir/orders.dump" | etq --compose exec -T postgres sh -c \
  'pg_restore --clean --if-exists --no-owner --role=orders_app -U "$POSTGRES_USER" -d orders'

etq --compose up -d --wait
sudo systemctl start etiquete-deploy.timer
```

### Perda da instância

1. Crie uma EC2 equivalente com Docker e repita a seção 3.2.
2. Restaure o `.env.production` guardado fora da máquina **antes** do primeiro deploy, para que as roles nasçam com as mesmas senhas.
3. Habilite o timer. Ele implanta a release *latest*. Depois restaure os seis dumps como acima.

## 7. Troubleshooting

| Sintoma | Verificação |
|---|---|
| `Nenhuma release de deploy publicada ainda` | O workflow da `main` ainda não chegou ao job `release`, ou foi pulado porque a `main` avançou. Veja *Actions* |
| `Falha no pull` | Pacotes privados sem `docker login` (seção 3.4), token expirado, disco cheio ou rede. Teste com `sudo -u etiquete-deploy env DOCKER_CONFIG=/opt/etiquete/.docker docker pull <imagem do release.env>` |
| `não foi publicada pelo workflow` / `não pertence ao histórico da main` | A release foi criada à mão ou a partir de outra branch. Ela fica marcada como rejeitada. Publique pelo workflow da `main` |
| `Os health checks não ficaram saudáveis` | `etq --status`, depois `etq --compose logs <serviço>`. O `/health` dos domínios consulta o PostgreSQL. Verifique as senhas das roles (abaixo) e o Kafka. Corrija e rode `--retry` |
| Senha alterada no `.env.production` depois do primeiro deploy | As roles mantêm a senha antiga. Ajuste no banco: `etq --compose exec postgres sh -c 'psql -U "$POSTGRES_USER" -d postgres'` e `ALTER ROLE orders_app PASSWORD '...';`. Ou restaure o valor anterior |
| Kafka reiniciando ou lento | `docker stats` (limite de 1.280 MiB), `free -h`. Reduza `KAFKA_HEAP_OPTS` ou aumente o limite |
| Unit `etiquete-deploy` em `failed` | É o estado esperado depois de uma falha com rollback. `journalctl -u etiquete-deploy -n 100`. O próximo ciclo do timer volta ao normal |
| `permission denied … docker.sock` | `id etiquete-deploy` deve listar `docker`. Rode o setup de novo e `systemctl daemon-reload` |
| Disco cheio | Seção 5. Preserve volumes e as imagens de `current` e `previous` |
| API do GitHub com 403 por limite | 60 requisições/h por IP sem token. O deployer só usa a API ao encontrar uma release nova. Espere a janela ou investigue chamadas manuais |

## 8. Limitações e custos

**Limitações da instância única:**

- não há alta disponibilidade. Reinício, manutenção da AWS ou falha de disco derrubam tudo;
- o deploy recria só os contêineres cuja imagem ou configuração mudou, e há segundos de indisponibilidade nesses serviços. Não há blue/green;
- Kafka com um único broker e fator de replicação 1;
- PostgreSQL sem réplica nem PITR. O RPO é o último backup;
- o deploy só detecta falhas cobertas pelos health checks e pelo smoke test;
- o grupo `docker` equivale a root. Uma release maliciosa vinda de alguém com escrita na `main` poderia comprometer o host, dentro dos limites da política do deployer;
- autenticação de usuários e meio de pagamento real continuam fora do escopo atual (`docs/desenvolvimento.md`).

**Custos (estimativa em us-east-1; confira a [calculadora da AWS](https://calculator.aws/) e o seu plano):**

| Item | Observação |
|---|---|
| Horas da EC2 | Principal custo. Parar a instância encerra a cobrança de computação |
| EBS gp3 50 GiB | Cerca de US$ 0,08/GB-mês (≈ US$ 4/mês), cobrado mesmo com a instância parada |
| IPv4 público / Elastic IP | Cerca de US$ 0,005/h (≈ US$ 3,60/mês) |
| Tráfego de saída | 100 GB/mês gratuitos na conta. Acima disso, cobrança por GB |
| Snapshots EBS (opcional) | Por GB-mês armazenado |
| GitHub Actions / Releases | Gratuitos para repositório público |
| GHCR | Gratuito para pacotes públicos. Privados usam a cota de 500 MB do plano Free do dono |

Os créditos do Free Plan cobrem esses itens até se esgotarem ou expirarem. Configure um AWS Budget com alerta.

## Integração sem mocks e atualização deste deploy

O catálogo inicia vazio. Cadastre eventos em /organizador/eventos/novo com ADMIN_API_TOKEN. Configure ADMIN_API_TOKEN e INTERNAL_API_TOKEN com valores distintos de pelo menos 32 caracteres em .env.production; o setup preenche ambos em instalações novas. Instalações existentes preservam seu arquivo e precisam adicionar esses valores antes da atualização. O pagamento permanece simulado, sem integração financeira externa.

O manifesto agora contém somente services e frontend como imagens da aplicação. Reinstale scripts/deploy.sh no host antes de publicar a primeira release deste formato. O deployer atualizado também aceita manifestos antigos para permitir rollback. O deploy usa --remove-orphans para retirar o contêiner legado; seus endpoints /api/ não são mais encaminhados pelo proxy. Não remova volumes de dados.

Os schemas são aditivos, mas contas criadas por versões antigas não são migradas automaticamente: faça backup e confira roles/propriedade de bancos. O bootstrap de roles é exclusivo de volumes novos. Antes de acesso público com dados pessoais, ainda são necessários HTTPS, login e autorização por proprietário; a identificação por nome é acadêmica. Kafka/PostgreSQL estão em nó único, sem alta disponibilidade.
