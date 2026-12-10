# Serviços integrados

`server.mjs` monta o adaptador PostgreSQL de cada domínio, injeta HTTP e inicia seus consumidores/publicadores Kafka. O Gateway encaminha somente operações registradas em `shared/http-contract.js`; escritas internas da SAGA não são públicas.

| Domínio | Porta interna | Banco | Comunicação |
|---|---:|---|---|
| Catálogo | 3011 | catalog | Outbox de sessões; resultados de inventário |
| Admissão | 3012 | admissions | Catálogo HTTP |
| Reservas | 3013 | reservation | Admissão HTTP; inventário e comandos Kafka |
| Pedidos | 3014 | orders | Admissão/Reservas HTTP; SAGA Kafka |
| Pagamentos | 3015 | payment | Cobrança/estorno simulados, persistência e Kafka reais |
| Notificações | 3016 | notification | Pedidos HTTP; eventos Kafka; caixa de entrada persistida |

Não há seeds, mocks ou acesso ao banco de outro domínio. Os dublês para testes estão em `tests/support/`.

- `shared/pg.mjs`: transações e inicialização do schema.
- `shared/messages.mjs`: Inbox/Outbox transacionais e publicador.
- `shared/domain-kafka.mjs`: envelope, deduplicação, commit de offset, retry/DLQ e healthcheck.
- `catalog/registration.mjs`: cadastro idempotente e publicação após inventário.
- `reservations/inventory.mjs`: criação idempotente de assentos.
- `orders/saga.mjs`: eventos avançam a SAGA e gravam os próximos comandos na mesma transação.
- `payments/simulated.mjs`: única simulação de negócio permitida; sem rede financeira externa.

Veja [desenvolvimento](../docs/desenvolvimento.md), [contratos](../docs/contratos-etiquete.md) e [deploy](../docs/DEPLOY_AWS.md).
