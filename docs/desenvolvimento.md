# Desenvolvimento e integração

Todos os serviços executam com PostgreSQL e comunicação HTTP/Kafka. Não existem modos mock, hub de mocks nem carga automática de demonstração. O único comportamento simulado é o pagamento, por decisão do projeto: não há provedor externo nem cobrança real.

## Executar

```sh
cp .env.example .env
docker compose up -d --build --wait --wait-timeout 300
```

Abra http://localhost:8080. O catálogo começa vazio. Em **Cadastrar evento** (`/organizador/eventos/novo`), use a credencial `ADMIN_API_TOKEN` de seu ambiente. O exemplo local contém uma credencial de desenvolvimento; produção exige segredos próprios com 32 caracteres ou mais.

Para editar React com recarga automática: Node 22.13+ / pnpm 11.25, `pnpm install --frozen-lockfile` e `pnpm dev`. Vite encaminha `/api` ao proxy Docker na porta 8080 (ajustável por `VITE_GATEWAY_URL`). O navegador nunca escolhe um simulador.

O Compose inicia os seis domínios, Gateway, frontend, Nginx, PostgreSQL, Kafka e Redis. Só Nginx publica porta, por padrão em 127.0.0.1. Cada domínio recebe uma role e um banco próprio. As migrações aditivas executam sob trava transacional no início do processo. Não montar código no Compose de produção.

## Cadastro e compra

1. Catálogo recebe `POST /api/v1/events` com Bearer de organizador e Idempotency-Key. Persiste local, evento, sessões e comandos na Outbox; responde 202 / PROVISIONING.
2. `catalog.session.created` leva o inventário a Reservas. A Inbox, os assentos e `inventory.ready` são gravados na mesma transação.
3. Catálogo publica o evento somente depois de todos os inventários confirmados. `GET /event-registrations/:eventId` informa PROVISIONING, PUBLISHED ou FAILED. O cache usa uma revisão persistida para não reutilizar uma lista anterior à publicação.
4. Admissão consulta Catálogo por HTTP e controla fila/capacidade no próprio banco.
5. Reservas valida a admissão por HTTP e adquire no máximo quatro assentos atomicamente.
6. Pedidos valida admissão e reserva por HTTP. Pedido, timeline e `payment.charge` são commitados juntos.
7. Pagamentos simula a cobrança e persiste seu resultado com Inbox/Outbox. Pedidos envia `reservation.confirm` por Outbox. Só `reservation.confirmed` conclui a compra.
8. Notificações consome o resultado de Pedidos e entrega na caixa de entrada persistida da aplicação. Não há alegação de envio de e-mail/SMS.
9. Cancelamento solicita estorno simulado; só após o resultado são cancelados os ingressos. A política atual não recoloca ingressos cancelados à venda.

Comandos não usam RPC nem estado de SAGA mantido apenas na memória. Reentregas preservam idempotência e correlação. Retentativas transitórias têm três tentativas; falhas permanentes/esgotadas vão à DLQ do consumidor. Falhas de compensação mantêm intervenção manual.

## Configuração

| Variável | Uso |
|---|---|
| `<SERVICE>_URL` | Origem HTTP de cada serviço; Compose usa DNS interno |
| `<SERVICE>_DATABASE_URL` | Alternativa a PGHOST/PGUSER/PGPASSWORD para executar um domínio fora do Compose |
| `INTERNAL_API_TOKEN` | Autenticação HTTP entre Gateway e domínios |
| `ADMIN_API_TOKEN` | Cadastro, acompanhamento de cadastro e diagnóstico no Gateway |
| `KAFKA_BROKERS` | Brokers separados por vírgulas |
| `DEPENDENCY_TIMEOUT_MS` | Timeout HTTP e PostgreSQL |
| `ADMISSIONS_MAX_ACTIVE` | Capacidade global do checkout (padrão 50) |
| `CATALOG_REDIS_URL`, `CATALOG_CACHE_TTL_SECONDS` | Cache opcional, com fallback para o próprio PostgreSQL |
| `SIMULATED_PAYMENT_RESULT` | approve ou decline |
| `SIMULATED_PAYMENT_DELAY_MS` | 0 a 10000, para exercitar pagamento tardio |
| `SIMULATED_REFUND_RESULT` | approve ou fail |

`DATA_MODE=mock`, `<SERVICE>_MODE=mock`, `MOCK_BASE_URL`, `MOCK_SCENARIO` e `MESSAGING_MODE=mock` são recusados. As variáveis de modos não são necessárias.

## Verificação

```sh
pnpm fixtures
pnpm format
pnpm format:check
pnpm test
pnpm build
docker compose config --quiet
docker compose -f docker-compose.yml -f docker-compose.integration.yml config --quiet

docker compose -p etiquete-check -f docker-compose.yml -f docker-compose.integration.yml build catalog frontend checks
docker compose -p etiquete-check -f docker-compose.yml -f docker-compose.integration.yml up -d --wait --wait-timeout 300
docker compose -p etiquete-check -f docker-compose.yml -f docker-compose.integration.yml run --rm checks pnpm test
```

Os testes unitários usam dublês em `tests/support/`; eles não entram nas imagens entregues nem no navegador. `contracts/examples/` contém os exemplos gerados por `pnpm fixtures`. Testes PostgreSQL criam schemas exclusivos e os removem ao terminar. O teste ponta a ponta usa a API da stack descartável, cadastra seu próprio evento e não depende de sementes.

Sem variáveis `*_TEST_DATABASE_URL` e `INTEGRATION_BASE_URL`, os testes que dependem de infraestrutura ficam explicitamente ignorados. O CI configura essas variáveis e executa a stack completa.

Limpeza do projeto descartável: `docker compose -p etiquete-check -f docker-compose.yml -f docker-compose.integration.yml down --volumes`. Esse comando apaga os dados de teste; não o execute no projeto com dados a preservar.

## Operação e limites

### Kit oficial de concorrência

`node kit-avaliacao/etiquete/run.mjs padrao` executa os seis cenários do repositório `rkulesza/esd-carga-tickets` com bancos e Kafka novos a cada cenário. Os detalhes de adaptação, configuração e leitura dos resultados estão em [kit-avaliacao/README.md](../kit-avaliacao/README.md). O CI executa o perfil leve e exige o aceite antes da publicação de imagens.

Compras permitem até quatro ingressos, conforme autorização para compatibilidade com a massa oficial. `GET /sessions/:sessionId/seats` aceita `section` para consulta de um setor. A massa de teste é carregada somente na stack descartável; não existe seed na aplicação normal.

O campo opcional `paymentSimulation` em `POST /orders` exige credencial administrativa e `SIMULATED_PAYMENT_OVERRIDES=true` nos processos de Pedidos e Pagamentos. `approve` e `decline` respondem sem atraso artificial; `delay` usa `SIMULATED_PAYMENT_DELAY_MS`. O campo entra no fingerprint de idempotência do pedido e acompanha o comando persistido. A configuração normal não habilita essa substituição por pedido.

Novos tópicos usam 12 partições por padrão (`KAFKA_TOPIC_PARTITIONS` no processo), mantendo chave por pedido/agregado. A aplicação não aumenta partições de tópicos existentes automaticamente. A alteração exige planejamento de drenagem e ordem das mensagens; a avaliação sempre começa com broker vazio.

`docker compose logs -f gateway orders reservations payments` apresenta JSON com correlação, mensagem, tentativa e erro. HTTP registra status/duração; Inbox/Outbox conservam envelopes de negócio. `/health` dos domínios consulta PostgreSQL e, para consumidores, Kafka; o Gateway agrega os seis serviços.

Produção segue `docs/DEPLOY_AWS.md`: imagens fixadas por digest, bancos privados, backups e rollback. O bootstrap de roles só roda em volume novo. Para migrar volumes antigos com acesso compartilhado, faça backup e revise os proprietários/credenciais; não apague volumes automaticamente.

O nome do comprador continua sendo um identificador acadêmico, sem login nem autorização por proprietário. Antes de exposição pública com dados pessoais, implementar identidade e autorização de recursos, HTTPS e uma política de operação das DLQs. Kafka/PostgreSQL de nó único não fornecem alta disponibilidade. A integração e os healthchecks não eliminam esses limites.

## Reprocessamento operacional

Exporte o valor JSON da mensagem da DLQ após diagnosticar a causa. O arquivo conserva `topic`, `partition`, `offset`, `attempts`, `reason` e `raw`. Dentro da rede da stack, execute `node services/replay-dlq.mjs arquivo.json nome-do-operador` para revisar os metadados. Acrescente `--publish` somente depois da revisão: mantém messageId, payload e correlação, incrementa reprocessCount e registra auditoria em `etiquete.operations.events`. Reexporte a DLQ mais recente para uma nova tentativa; não republique em loop. O operador precisa de acesso administrativo ao ambiente Kafka. Não reprocessar eventos inválidos alterando o payload original para mascarar a causa.
