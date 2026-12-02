# Serviços de desenvolvimento

Os simuladores ficam em `mocks/services/`; cada arquivo possui seu próprio estado e expõe um handler. Catálogo, Reservas, Pedidos, Pagamentos e Notificações também possuem adaptadores PostgreSQL em `services/`. `server.mjs` é o bootstrap HTTP comum. Preserve as portas/contratos e injete `deps` nas regras de negócio.

| Serviço | Implementação / coleção estática | Trabalho independente |
|---|---|---|
| Gateway | `gateway/server.mjs` / `mocks/contracts/gateway.json` | Roteamento, limites, autenticação e circuit breaker |
| Catálogo | `services/catalog/` (PostgreSQL com cache Redis em modo live) ou `mocks/services/catalog.js` / `mocks/contracts/catalog.json` | Cache-Aside |
| Admissão | `mocks/services/admissions.js` / `mocks/contracts/admissions.json` | Fila, capacidade e tokens com TTL |
| Reservas | `services/reservations/` (PostgreSQL em modo live) ou `mocks/services/reservations.js` / `mocks/contracts/reservations.json` | Inbox/Outbox, recuperação e autenticação |
| Pedidos | `services/orders/` (PostgreSQL em modo live) ou `mocks/services/orders.js` / `mocks/contracts/orders.json` | SAGA persistente, recuperação e compensações |
| Pagamentos | `services/payments/` (PostgreSQL em modo live) ou `mocks/services/payments.js` / `mocks/contracts/payments.json` | Idempotência durável de cobrança/estorno |
| Notificações | `services/notifications/` (PostgreSQL em modo live) ou `mocks/services/notifications.js` / `mocks/contracts/notifications.json` | Persistência antes do envio, retry de entrega |

Os comandos `pnpm dev:service <domínio>` usam nomes em inglês: `catalog`, `admissions`, `reservations`, `orders`, `payments`, `notifications`. Consulte [o guia](../docs/desenvolvimento.md) para rodar com os outros domínios mockados e preservar uma compra entre processos.

Regras de integração: [ADR 0003](../docs/adr/0003-mocks-e-adaptadores.md). Interface: [padrões compartilhados](../docs/padroes-interface.md). Não há banco compartilhado nem chamada de UI diretamente a um serviço interno.

## Estrutura dos adaptadores PostgreSQL

Cada `postgres.mjs` é uma fachada: abre o banco, monta os módulos do serviço e roteia as requisições. A regra de negócio fica em módulos próprios, e o que é comum aos serviços persistentes fica em `shared/pg.mjs`.

| Arquivo | Responsabilidade |
|---|---|
| `shared/pg.mjs` | `transaction` (BEGIN, COMMIT ou ROLLBACK), `iso` e `openDatabase`, que abre o pool, trava com `pg_advisory_xact_lock`, aplica o `schema.sql` e faz o seed opcional |
| `reservations/repository.mjs` | Leitura, expiração e seed de reservas |
| `reservations/hold.mjs` | Criar a reserva: validação, admissão, trava dos assentos e idempotência |
| `reservations/states.mjs` | Ciclo de vida da reserva (confirmar, liberar, cancelar confirmada) como tabela de ações |
| `reservations/commands.mjs` | Comandos Kafka (`reservation.hold`, `confirm`, `release`, `cancel`) |
| `orders/states.mjs` | Status do pedido, rótulos, passos e transições permitidas |
| `orders/repository.mjs` | Leitura, linha do tempo, idempotência e seed de pedidos |
| `orders/transitions.mjs` | Transição de status com trava de linha, e marcação de intervenção manual |
| `orders/saga.mjs` | Compra, compensação e cancelamento, cada um como lista de passos (comandos) |
| `orders/commands.mjs` | Criar e cancelar pedido, com idempotência; iniciam a SAGA em segundo plano |

Ao mexer na SAGA, preserve a ordem dos passos e o `WHERE status = <origem>` de `transition`: eles garantem que a compensação não avance um pedido duas vezes. Os testes `tests/orders-postgres.test.mjs` e `tests/reservations-postgres.test.mjs` só rodam com `ORDERS_TEST_DATABASE_URL` e `RESERVATIONS_TEST_DATABASE_URL` apontando para bancos descartáveis.
