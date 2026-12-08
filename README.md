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
| Redis | Cache do Catálogo em modo live. O uso na fila de espera continua planejado. |
| Kafka | Barramento de mensagens para comunicação assíncrona entre os serviços da SAGA. |
| Docker Compose | Execução e integração dos serviços e suas dependências em contêineres. |
| GitHub Actions | Automação de verificações, testes e builds. |

### Planejado

Não há serviço, teste ou dashboard correspondente no repositório. O Compose não sobe estes itens.

| Tecnologia | Descrição |
|---|---|
| Testcontainers | Testes de integração com dependências reais em contêineres. |
| Prometheus | Coleta e armazenamento de métricas dos serviços. |
| Grafana | Dashboards e visualização de métricas para monitoramento. |

## Execução local

### Frontend e mocks independentes

Com Node 22.13+ e pnpm 11.25:

```bash
npm install -g pnpm@11.25.0
pnpm install --frozen-lockfile
pnpm dev
```

Abra **http://localhost:5173**. O frontend React inclui painel, catálogo, agenda, seleção de até dois assentos entre sessões, fila, reserva com contador, pagamento simulado, acompanhamento, cancelamento e notificações. O **Laboratório** alterna entre mocks no navegador e `/api/v1` no Gateway e permite exercitar cenários de sucesso e falha.

Cada microsserviço pode executar sozinho (`pnpm dev:service orders`, por exemplo). Os adaptadores aceitam `mock`/`live` por dependência, sem fallback silencioso. Para uma compra entre vários processos, use o hub compartilhado (`pnpm dev:mocks`).

- [Guia completo de execução, modos e contratos complementares](docs/desenvolvimento.md)
- [Estrutura React, rotas e contrato inicial com o Gateway](docs/frontend-gateway.md)
- [Padrões de interface baseados na referência visual](docs/padroes-interface.md)
- [Regra arquitetural dos adaptadores](docs/adr/0003-mocks-e-adaptadores.md)
- [Exemplos estáticos por microsserviço](mocks/contracts/)
- [Regras obrigatórias de contribuição](AGENTS.md)

`pnpm format` padroniza a apresentação do código e `pnpm format:check` confere a formatação. `pnpm test` verifica os contratos e fluxos; `pnpm build` gera `frontend/dist`. Os seis domínios, incluindo Admissão, usam PostgreSQL no modo `live`. Pagamentos e Notificações processam mensagens com Inbox e Outbox transacionais. Autenticação e recuperação integral da SAGA continuam pendentes.

### Contêineres

Para iniciar os contêineres e suas dependências:

```bash
docker compose up -d
```

Para interromper e remover os contêineres, preservando os volumes:

```bash
docker compose down
```

O Compose sobe hoje:

| Serviço | Endereço |
|---|---|
| Frontend | http://localhost:8080/ |
| Backend | http://localhost:8080/api/ |
| API v1 / Gateway | http://localhost:8080/api/v1/events |
| Saúde do Nginx | http://localhost:8080/health |
| PostgreSQL | localhost:5432 |
| Kafka | localhost:9092 na máquina; kafka:9092 entre contêineres |

`frontend`, `backend`, `gateway` e `mock-hub` são imagens construídas no repositório. O backend anterior conserva suas rotas em `/api/`. O Kafka é o broker oficial da arquitetura e já sobe com o Compose. O perfil `microservices` adiciona os seis serviços independentes; `docker-compose.integration.yml` conecta esses processos por HTTP/Kafka. Veja os comandos e limites no guia de desenvolvimento.

As configurações de execução e credenciais de desenvolvimento devem ser consultadas no arquivo `.env.example`.

## Diagramas C4

Os três diagramas da entrega 2. A fonte editável é Mermaid; a figura abaixo é o PNG gerado a partir dela. No nível 1 há uma única caixa de sistema, cercada por pessoas. O pagamento simulado é contêiner interno da compra. O barramento é Kafka.

### Nível 1 — Pessoas e escopo da plataforma

Cliente e Equipe técnica usam o eTIQUETE. As setas levam rótulo.

![C4 nível 1: pessoas e escopo da plataforma](docs/c4/nivel-1.png)

Fonte: [`docs/c4/nivel-1.mmd`](docs/c4/nivel-1.mmd)

### Nível 2 — Vista principal da compra e coordenação distribuída

O desenho inclui os contêineres da compra: Aplicação Web, API Gateway, Admissão, Catálogo de Eventos, Reserva de Assentos, Pedidos / SAGA, Pagamento simulado e Notificações, cada um com o próprio PostgreSQL. O barramento Kafka leva reserva, orquestração da SAGA, cobrança e confirmação. O Redis atende ao cache do Catálogo no perfil `microservices`; seu uso na fila de espera está planejado.

![C4 nível 2: compra e coordenação distribuída](docs/c4/nivel-2-compra.png)

Fonte: [`docs/c4/nivel-2-compra.mmd`](docs/c4/nivel-2-compra.mmd)

### Nível 2 — Vista complementar dos mesmos contêineres de aplicação

A vista complementar mostra a observabilidade planejada: a Equipe técnica consulta o Grafana, e o Prometheus coleta `GET /metrics` do gateway, da admissão, do catálogo, da reserva, dos pedidos, do pagamento simulado e das notificações.

![C4 nível 2: observabilidade dos mesmos contêineres](docs/c4/nivel-2-complementar.png)

Fonte: [`docs/c4/nivel-2-complementar.mmd`](docs/c4/nivel-2-complementar.mmd)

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
