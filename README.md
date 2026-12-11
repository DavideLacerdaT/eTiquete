# eTiquete

Este sistema está sendo desenvolvido como projeto final da disciplina de Engenharia de Sistemas Distribuídos. O E-Tiquete é uma plataforma de venda e reserva de ingressos baseada em uma arquitetura de microsserviços, com foco em confiabilidade, concorrência e desempenho.

## Sobre o projeto

O eTiquete busca evitar problemas comuns em vendas de ingressos de alta demanda, como venda duplicada de assentos, cobranças em duplicidade e reservas abandonadas.

A plataforma permite consultar eventos, selecionar e reservar assentos temporariamente, realizar pagamentos simulados e acompanhar a confirmação da compra. Também conta com um mecanismo de fila de espera e controle de admissão ao checkout, limitando a quantidade de usuários que acessam simultaneamente o processo de compra.

Em caso de falha no pagamento ou expiração da reserva, o sistema executa ações compensatórias para liberar os assentos e, quando necessário, estornar pagamentos.

**Serviços e componentes:** Aplicação Web, API Gateway, Admissão, Catálogo de Eventos, Reserva de Assentos, Pedidos (orquestrador da SAGA), Pagamento Simulado, Notificações e barramento Kafka.

## Objetivos

- Evitar a venda duplicada de assentos.
- Garantir a idempotência das operações de pagamento.
- Liberar reservas expiradas automaticamente.
- Controlar o acesso simultâneo ao checkout por meio de fila de espera.
- Manter a disponibilidade dos serviços diante de falhas.
- Monitorar o desempenho sob alta concorrência.
- Garantir a entrega confiável de eventos entre os serviços.

## Tecnologias

### Em uso

Estão no repositório e sobem no Compose ou no workflow.

| Tecnologia | Descrição |
|---|---|
| Node.js + React | Desenvolvimento dos microsserviços e da interface web. |
| PostgreSQL | Banco de dados relacional, com persistência exclusiva por serviço. |
| Redis | Cache do Catálogo. O uso na fila de espera continua planejado. |
| Kafka | Barramento de mensagens para comunicação assíncrona entre os serviços da SAGA. |
| Docker Compose | Execução e integração dos serviços e suas dependências em contêineres. |
| GitHub Actions | Automação de verificações, testes e builds. |
| Prometheus | Coleta de métricas HTTP do Gateway e dos seis microsserviços. |
| Grafana | Painel de disponibilidade da coleta, tráfego, erros HTTP 5xx e latência p95. |

### Planejado

Não há serviço, teste ou dashboard correspondente no repositório. O Compose não sobe estes itens.

| Tecnologia | Descrição |
|---|---|
| Testcontainers | Testes de integração com dependências reais em contêineres. |

## Execução local

### Serviços integrados

```sh
cp .env.example .env
docker compose up -d --build --wait --wait-timeout 300
```

Abra **http://localhost:8080**. O catálogo começa vazio. Acesse **Cadastrar evento** com a credencial `ADMIN_API_TOKEN` do ambiente para criar o evento, suas sessões e seus lugares. A publicação ocorre depois da confirmação de inventário por Kafka.

O navegador usa somente `/api/v1` no Gateway. Todos os domínios usam PostgreSQL e comunicação HTTP/Kafka, com Inbox/Outbox, retry/DLQ e idempotência. O pagamento permanece **simulado**, sem cobrança externa. As notificações são entregues na caixa de entrada da aplicação.

O Nginx publica a aplicação em localhost por padrão. PostgreSQL, Kafka, Redis e os seis domínios ficam na rede privada; cada domínio tem role e banco próprios. O backend legado, hub, seeds e modos mock foram removidos da execução.

Para editar React com recarga automática: Node 22.13+, pnpm 11.25, `pnpm install --frozen-lockfile` e `pnpm dev`, mantendo a stack Docker em execução.

- [Desenvolvimento e testes com a stack completa](docs/desenvolvimento.md)
- [Contratos e cadastro de eventos](docs/contratos-etiquete.md)
- [Estrutura React e Gateway](docs/frontend-gateway.md)
- [Padrões de interface](docs/padroes-interface.md)
- [Decisão de integração real](docs/adr/0004-integracao-real.md)
- [Exemplos HTTP e Kafka](contracts/examples/)
- [Deploy, backups e rollback](docs/DEPLOY_AWS.md)

Execute `pnpm fixtures`, `pnpm format`, `pnpm format:check`, `pnpm test` e `pnpm build`. O Compose de integração configura os testes com infraestrutura real; sem essas variáveis eles aparecem explicitamente como ignorados. Os dublês em `tests/support/` existem exclusivamente para testes e não entram nas imagens.

Para parar preservando dados: `docker compose down`. Não remova volumes que queira manter. Antes de exposição pública, implementar login/autorização por comprador e HTTPS; o nome de usuário atual é apenas uma identificação acadêmica. A stack de nó único não oferece alta disponibilidade.

### Monitoramento local

```sh
docker compose --profile monitoring up -d --build --wait --wait-timeout 300
```

Abra o [painel do Grafana](http://localhost:3000/d/etiquete-http) com o login local inicial `admin` / `admin`. Os [alvos do Prometheus](http://localhost:9090/targets) são coletados a cada 15 segundos. Configure portas e credenciais em `.env` com base em `.env.example`.

Para rodar esta cópia junto a outra instância, escolha um nome de projeto com `-p` e defina portas livres para `NGINX_PORT`, `PROMETHEUS_PORT` e `GRAFANA_PORT`. O nome de projeto separa os contêineres, redes e volumes.

## Diagramas C4

Os três diagramas da entrega 2. A fonte editável é Mermaid; a figura abaixo é o PNG gerado a partir dela. No nível 1 há uma única caixa de sistema, cercada por pessoas. O pagamento simulado é contêiner interno da compra. O barramento é Kafka.

### Nível 1 — Pessoas e escopo da plataforma

Cliente e Equipe técnica usam o eTIQUETE. As setas levam rótulo.

![C4 nível 1: pessoas e escopo da plataforma](docs/c4/inicial/nivel-1.png)

Fonte: [`docs/c4/inicial/nivel-1.mmd`](docs/c4/inicial/nivel-1.mmd)

### Nível 2 — Vista principal da compra e coordenação distribuída

O desenho inclui os contêineres da compra: Aplicação Web, API Gateway, Admissão, Catálogo de Eventos, Reserva de Assentos, Pedidos / SAGA, Pagamento simulado e Notificações, cada um com o próprio PostgreSQL. O barramento Kafka leva reserva, orquestração da SAGA, cobrança e confirmação. O Redis atende ao cache do Catálogo ; seu uso na fila de espera está planejado.

![C4 nível 2: compra e coordenação distribuída](docs/c4/inicial/nivel-2-compra.png)

Fonte: [`docs/c4/Entrega inicial/nivel-2-compra.mmd`](docs/c4/inicial/nivel-2-compra.mmd)

### Nível 2 — Vista complementar dos mesmos contêineres de aplicação

A vista complementar mostra a observabilidade disponível no perfil local `monitoring`. A Equipe técnica consulta o Grafana, e o Prometheus coleta `GET /metrics` do gateway, da admissão, do catálogo, da reserva, dos pedidos, do pagamento simulado e das notificações.

![C4 nível 2: observabilidade dos mesmos contêineres](docs/c4/inicial/nivel-2-complementar.png)

Fonte: [`docs/c4/Entrega inicial/nivel-2-complementar.mmd`](docs/c4/inicial/nivel-2-complementar.mmd)

## Padrões arquiteturais

O projeto adota os seguintes padrões para garantir a confiabilidade e a coordenação das operações distribuídas:

- **SAGA (orquestração):** coordenação das etapas da compra pelo serviço de Pedidos, com ações compensatórias em caso de falhas.
- **Transactional Outbox:** registro das alterações e mensagens a publicar na mesma transação do banco de dados.
- **Retry e dead letter topic (DLT):** novas tentativas de processamento e encaminhamento de mensagens que esgotaram as tentativas para um tópico de mensagens não entregues.
- **Circuit Breaker:** interrupção temporária de chamadas a serviços com falhas recorrentes.
- **API Gateway:** ponto de entrada para as requisições dos clientes e encaminhamento aos serviços responsáveis.
- **Cache-Aside:** utilização de cache para reduzir consultas repetidas ao banco de dados.
- **Database-per-service:** isolamento dos dados, com banco ou esquema exclusivo para cada microsserviço.

As decisões aceitas, com a alternativa descartada e o motivo, estão em:

- [ADR 0001 — Banco exclusivo por serviço](docs/adr/0001-banco-exclusivo-por-servico.md)
- [ADR 0002 — SAGA orquestrada com Kafka](docs/adr/0002-saga-orquestrada-kafka.md)

## Equipe

Herick José de Freitas (interface e gateway), Davi de Lacerda Teixeira (catálogo, cache e admissão), João Victor Fernandes da Silveira (reservas), Rafael de França Silva (pedidos e SAGA) e Enilson Lima da Costa Júnior (pagamento e notificações). A parte de cada um e a entrega prática estão em [docs/equipe.md](docs/equipe.md).

## Status

Em desenvolvimento.

## Deploy na AWS

A produção usa uma única EC2 (Ubuntu 24.04, amd64, 2 vCPUs, 8 GiB) com Docker Compose. O NGINX é a única porta pública. Gateway, os seis domínios, PostgreSQL, Kafka e Redis ficam numa rede Docker interna.

O workflow [`deploy.yml`](.github/workflows/deploy.yml) testa todo PR. Na `main`, ele publica as imagens `linux/amd64` no GHCR por SHA, testa o Compose de produção com essas imagens e cria uma GitHub Release com um manifesto de digests. Na EC2, um timer do systemd consulta a release a cada 60 segundos e implanta todos os serviços juntos, com backup prévio, health checks e rollback automático. Não há credenciais da AWS nem chaves SSH no GitHub.

Consulte o [guia de deploy, operação e recuperação](docs/DEPLOY_AWS.md), o [Compose de produção](docker-compose.prod.yml) e o [modelo de ambiente](.env.production.example).

## Declaração de uso de IA

O grupo usou o Cursor, com o agente de código, para organizar a entrega a partir do relatório em [`entregas/Etiquete_entrega_2.pdf`](entregas/Etiquete_entrega_2.pdf).

**Ferramenta:** Cursor (agente de código).

**Trecho:** decisão sugerida para o [ADR 0002](docs/adr/0002-saga-orquestrada-kafka.md): o serviço de Pedidos orquestra a SAGA, e o Kafka leva as mensagens entre pedidos, reservas, pagamento e notificações, com tópico durável, confirmação, retry e dead letter topic (DLT).

**O que o grupo alterou:** Kafka ficou como único broker, e RabbitMQ só como alternativa descartada. Redis, Prometheus, Grafana e Testcontainers foram marcados como planejados, porque não sobem no Compose. No C4 nível 1, o pagamento simulado permaneceu dentro do sistema, como no PDF. A linha do Rafael em [`docs/equipe.md`](docs/equipe.md) cita Kafka e DLT. Nomes e entregas práticas foram conferidos com a página 4.

**Avaliação:** a ferramenta passou o relatório para arquivos abertos no repositório. O desenho automático do Mermaid embaralhou setas do nível 2, e uma versão da stack descreveu Redis, Prometheus, Grafana e Testcontainers como se já existissem. O grupo reviu os rótulos, alinhou o broker ao Compose e deixou como planejado o que ainda não está no repositório.
