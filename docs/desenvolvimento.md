# Desenvolvimento independente e integração

Esta base implementa o frontend React, **simuladores de desenvolvimento** para os seis domínios e o Gateway. Catálogo, Reservas e Pedidos também têm armazenamento PostgreSQL em modo live. Ainda faltam garantias de produção para a compra distribuída. O backend anterior continua disponível em `/api/`; os contratos novos usam `/api/v1`.

## Início rápido

Requisitos: Node 22.13+ e pnpm 11.25. O lockfile é `pnpm-lock.yaml`.

```sh
npm install -g pnpm@11.25.0
pnpm install --frozen-lockfile
pnpm dev
```

Abra **http://localhost:5173**. O comando inicia Vite e Gateway (porta 3001). O frontend começa em mock no navegador e funciona mesmo sem Gateway. Para trabalhar só na interface: `pnpm dev:frontend`.

No menu **Laboratório**, selecione mock no navegador ou Gateway HTTP. Aplicar recarrega a página e reinicia os dados do navegador. A preferência fica em localStorage; os dados de negócio, não. O botão “Consultar exemplo” exercita cada contrato e mostra JSON. A seção de mensagens mostra comandos e eventos de compras realizadas na sessão.

As URLs de navegação são `/eventos`, `/eventos/:eventId`, `/eventos/:eventId/checkout`, `/ingressos`, `/pedidos/:orderId`, `/notificacoes` e `/laboratorio`. Veja [estrutura React e contrato com o Gateway](frontend-gateway.md) para o mapa de chamadas, cabeçalhos e responsabilidades. No build, o padrão é Gateway; no Vite de desenvolvimento, mock. Uma preferência explícita do Laboratório ou `VITE_DATA_MODE` altera esse padrão.

Para usar variáveis em arquivo no Node, o carregamento é explícito:

```sh
node --env-file=.env services/gateway/server.mjs
node --env-file=.env services/server.mjs orders
```

Copie `.env.example` para `.env` e ajuste. Vite lê variáveis `VITE_*` na pasta `frontend`; a seleção pelo Laboratório dispensa esse arquivo. `VITE_DATA_MODE` é apenas o padrão inicial, antes de uma preferência salva.

## Estrutura e responsabilidade

| Caminho | Papel |
|---|---|
| `frontend/src/` | Telas, componentes, API e design system |
| `frontend/src/pages/` | Painel, catálogo, ingressos, detalhes, notificações e laboratório separados |
| `frontend/src/routes/` | URLs, parâmetros, consultas e composição das telas |
| `frontend/src/services/` | Clientes por domínio, transporte e composição do catálogo |
| `frontend/src/hooks/useResource.js` | Consulta cancelável, carregamento, erro e recuperação |
| `frontend/src/components/layout/` | Menu lateral, busca e janela de ajuda |
| `frontend/src/components/checkout/` | Seleção de lugares, mapa, fila, resumo e resultado |
| `frontend/src/hooks/useCheckout.js` | Estado, reserva, pagamento e polling da compra |
| `frontend/src/styles/` | CSS por área, importado na ordem de `styles.css` |
| `mocks/fixtures/` | Dados determinísticos separados por domínio e cenários |
| `mocks/fixtures.js` | Entrada comum que reexporta os dados de cada domínio |
| `mocks/contracts/*.json` | Exemplos estáticos por serviço: requisição, resposta, erro e IDs |
| `mocks/services/<domínio>.js` | Simulador isolado e estado pertencente ao domínio |
| `mocks/network.js` | Rede em memória para frontend e testes |
| `shared/contracts.js` | Erros, UUID, envelopes, paginação e roteamento |
| `shared/http-contract.js` | Registro de métodos, caminhos, destinos, filtros e status HTTP |
| `shared/config.js` | Política de configuração comum |
| `shared/dependencies.js` | Adaptador mock/HTTP/Kafka por dependência |
| `services/server.mjs` | Processo independente de um domínio |
| `services/reservations/` | Esquema e adaptador PostgreSQL do inventário e das reservas |
| `services/orders/` | Esquema e adaptador PostgreSQL do pedido e da SAGA |
| `services/gateway/server.mjs` | Entrada única e roteamento da API |
| `services/kafka.mjs` | Transporte real de comandos/resultados para desenvolvimento |
| `scripts/mock-hub.mjs` | Rede compartilhada de mocks para vários processos |

| Serviço | Porta local | Proprietário dos dados | Dependências no fluxo |
|---|---:|---|---|
| Gateway | 3001 | Nenhum dado de negócio | Todos, via adaptadores |
| Catálogo | 3011 | Eventos, sessões e locais | Nenhuma neste simulador |
| Admissão | 3012 | Fila e tokens | Catálogo HTTP |
| Reservas | 3013 | Inventário e reservas | Admissão HTTP; recebe comandos |
| Pedidos | 3014 | Pedidos e SAGA | Admissão/Reservas HTTP; Reservas/Pagamentos/Notificações por comandos |
| Pagamentos | 3015 | Cobranças e estornos | Recebe comandos; nenhuma consulta a banco alheio |
| Notificações | 3016 | Confirmações e entrega | Recebe comandos; nenhuma consulta a banco alheio |
| Mock hub | 3090 | Estados simulados separados por domínio | Mesma matriz de dependências da execução |

Um domínio novo deve manter o mesmo par `handle`/`command` ou oferecer uma implementação compatível por HTTP/Kafka. O objeto `deps` é a fronteira de integração; não importar o estado de outro serviço.

## Onde editar manualmente

| Alteração | Arquivo ou diretório |
|---|---|
| Cores, raios e espaçamento base | `frontend/src/tokens.css` |
| Menu, perfil e navegação lateral | `frontend/src/components/layout/Sidebar.jsx` |
| Busca e ações do topo | `frontend/src/components/layout/Topbar.jsx` |
| Conteúdo de uma tela | `frontend/src/pages/<tela>.jsx` |
| Aparência de uma etapa da compra | `frontend/src/components/checkout/` |
| Sequência de admissão, reserva e pagamento | `frontend/src/hooks/useCheckout.js` |
| Estilos da compra ou de uma área | `frontend/src/styles/checkout.css` e demais arquivos da pasta |
| Comportamento em celular e tablet | `frontend/src/styles/responsive.css` |
| Eventos, locais, sessões e preços de exemplo | `mocks/fixtures/catalog.js` |
| Assentos e reservas de exemplo | `mocks/fixtures/reservations.js` |
| Pedidos, pagamentos ou notificações de exemplo | Arquivo do domínio em `mocks/fixtures/` |
| Cenários de teste | `mocks/fixtures/scenarios.js` |
| Exemplos de requisição e resposta gerados | `scripts/export-fixtures.mjs` |
| Regras de um serviço simulado | `mocks/services/<domínio>.js` |

O código usa instruções separadas, blocos explícitos e linhas em branco entre etapas. Prettier padroniza a apresentação de JavaScript, JSX, CSS, HTML, JSON e YAML; EditorConfig mantém indentação e quebras de linha entre editores.

```sh
pnpm format
pnpm format:check
```

O primeiro comando formata o código; o segundo apenas verifica. Dependências, arquivos de build e lockfile são excluídos. A geração das fixtures já aplica o mesmo padrão, sem exigir ajustes manuais nos JSONs.

`Checkout.jsx` compõe as etapas; `useCheckout.js` concentra estado e integração. Essa separação permite alterar o texto ou a apresentação de uma etapa sem procurar entre chamadas HTTP. A extração do CSS preserva a sequência das regras para manter a mesma cascata.

## Configuração de fontes

| Variável | Valores / significado |
|---|---|
| `DATA_MODE` | `mock` ou `live`; padrão dos adaptadores |
| `ADMISSIONS_DATABASE_URL` | Conexão PostgreSQL exclusiva de Admissão. O banco padrão é `admissions`. |
| `ADMISSIONS_MAX_ACTIVE` | Limite global de tokens ativos no checkout live. Padrão de 50. |
| `CATALOG_MODE`, `ADMISSIONS_MODE`, `RESERVATIONS_MODE`, `ORDERS_MODE`, `PAYMENTS_MODE`, `NOTIFICATIONS_MODE` | Sobrescrevem o padrão para cada dependência |
| `<SERVICE>_URL` | Base HTTP do serviço, sem `/api/v1` |
| `MOCK_BASE_URL` | Hub comum, sem `/api/v1`; omitir no próprio hub |
| `MOCK_SCENARIO` | Cenário do processo (padrão `happy-path`) |
| `DEPENDENCY_TIMEOUT_MS` | Timeout de HTTP/comando; usar pelo menos 10000 para pagamento tardio |
| `MESSAGING_MODE` | `mock` ou `kafka`; Kafka é necessário quando um comando aponta para domínio `live` |
| `KAFKA_BROKERS` | Lista separada por vírgulas |
| `SERVICE_NAME`, `PORT`, `HOST` | Domínio e bind do processo |

“Live” significa **comunicação real com o endpoint/broker configurado**. Catálogo, Admissão, Reservas, Pedidos, Pagamentos e Notificações usam PostgreSQL exclusivo quando seus próprios modos são `live`. Erro real retorna `503 DEPENDENCY_UNAVAILABLE`; nunca há fallback para um sucesso fictício.

### Um serviço por vez

```sh
pnpm dev:service catalog
pnpm dev:service reservations
```

Sem variáveis, o serviço usa mocks internos. Para vários processos participarem **da mesma compra**, use um hub: mocks internos de processos diferentes não compartilham tokens/reservas.

Exemplo completo em PowerShell para desenvolver **Pedidos**, com os demais domínios no mesmo hub:

Terminal 1:

```powershell
$env:ORDERS_MODE = 'live'
$env:ORDERS_URL = 'http://127.0.0.1:3014'
pnpm dev:mocks
```

Terminal 2:

```powershell
$env:MOCK_BASE_URL = 'http://127.0.0.1:3090'
pnpm dev:service orders
```

Terminal 3:

```powershell
$env:ORDERS_MODE = 'live'
$env:ORDERS_URL = 'http://127.0.0.1:3014'
$env:MOCK_BASE_URL = 'http://127.0.0.1:3090'
pnpm dev
```

Escolha **Gateway HTTP** no Laboratório. A admissão e a reserva serão criadas no hub, Pedidos as consultará por HTTP, e comandos mockados irão ao mesmo hub. Isso exercita o serviço de Pedidos sem Kafka, bancos ou outros processos de negócio.

Para substituir Reservas/Pagamentos/Notificações por processos reais, configure seus modos/URLs também no hub e use `MESSAGING_MODE=kafka` no produtor e consumidor. O produtor precisa receber o evento de resultado; serviços HTTP externos devem também implementar os comandos/eventos do contrato. Não alterar modos no meio de uma compra: reinicie a execução de teste com estado coerente.

### Docker

```sh
docker compose up --build -d
```

Abre em **http://localhost:8080**. Inicia frontend, Gateway, hub de mocks, backend anterior e infraestrutura existente. `docker compose --profile microservices up --build` adiciona os seis processos independentes. Cada variável `<SERVICE>_MODE` escolhe o destino; os URLs internos usam DNS do Compose.

Para todos os domínios com comunicação HTTP/Kafka real:

```sh
docker compose --profile microservices -f docker-compose.yml -f docker-compose.integration.yml up --build
```

Escolha Gateway HTTP na interface. Este perfil é de desenvolvimento, com **uma instância por domínio**. O broker precisa estar saudável antes dos consumidores iniciarem. O endpoint `/_mock/commands` só existe no hub e não é publicado no Nginx. As portas diretas dos serviços são ligadas apenas a `127.0.0.1`.

#### Catálogo com PostgreSQL e Redis

O modo `CATALOG_MODE=live` atende pelo banco exclusivo `catalog`. Na inicialização, o serviço aplica o [esquema](../services/catalog/schema.sql) e só começa a aceitar consultas depois que o banco responde. A listagem e os detalhes públicos incluem apenas eventos publicados e suas sessões. O inventário de assentos continua no serviço de Reservas.

Para testar o Catalog pelo Gateway no PowerShell usando os dados de demonstração:

```powershell
$env:CATALOG_MODE = 'live'
$env:CATALOG_SEED_DEMO = 'true'
docker compose --profile microservices up -d --build catalog nginx
docker compose restart nginx
Invoke-RestMethod http://localhost:3011/health
Invoke-RestMethod http://localhost:8080/api/v1/events
```

A carga de demonstração insere somente registros ausentes, sem sobrescrever dados existentes. Para usar um banco externo, informe `CATALOG_DATABASE_URL` com a conexão ao banco do Catalog. Em execução local fora do Compose, também é possível usar `PGHOST`, `PGPORT`, `PGUSER` e `PGPASSWORD`.

O Catálogo consulta o Redis antes do PostgreSQL ao listar eventos, abrir um evento, listar suas sessões ou abrir uma sessão. O cache guarda os dados da consulta ao banco. Busca, categoria e paginação são aplicadas a cada requisição sobre os dados da listagem. O detalhe do evento e a lista de sessões compartilham uma entrada.

No Compose, o padrão é `CATALOG_REDIS_URL=redis://redis:6379`. Defina a variável vazia para desativar o cache. Fora do Compose, informe a URL de um Redis acessível para habilitá-lo. `CATALOG_CACHE_TTL_SECONDS` controla a expiração de cada entrada (60 segundos por padrão). Alterações diretas no PostgreSQL podem aparecer após esse prazo. Falhas no Redis levam a uma consulta ao PostgreSQL.

#### Reservas com PostgreSQL

`RESERVATIONS_MODE=live` no processo de Reservas ativa `services/reservations/postgres.mjs` e aplica `services/reservations/schema.sql` ao banco exclusivo `reservation`. Defina `RESERVATIONS_SEED_DEMO=true` para inserir o mapa de demonstração somente onde ainda não existe assento. `RESERVATIONS_DATABASE_URL` permite apontar para outro banco. O perfil de integração já ativa o modo live e a carga de demonstração.

O inventário tem chave `(session_id, seat_id)`, preço em centavos e estados `AVAILABLE`, `HELD` e `SOLD`. A reserva guarda `HELD`, `CONFIRMED`, `RELEASED` ou `EXPIRED`, seus itens, prazo e vínculo opcional com o pedido. Aquisição bloqueia as linhas de assento em ordem estável e grava todos os itens na mesma transação; conflito aborta a compra inteira. Expiração é reconciliada dentro das consultas e comandos, com `expires_at` do PostgreSQL como fonte de verdade. Chave HTTP e resposta de criação são persistidas para repetição idempotente. Cancelar uma reserva confirmada marca `cancelledAt` e mantém os assentos vendidos.

O hold sem prazo explícito expira em 600 segundos (10 minutos); um prazo solicitado não pode ultrapassar esse limite. O processo de Reservas em modo live inicia uma reconciliação ao abrir o banco e repete a verificação a cada 5 segundos, mesmo sem tráfego HTTP ou Kafka. A transição `HELD` → `EXPIRED` e a liberação dos assentos ocorrem na mesma transação PostgreSQL. Consultas e comandos também verificam a expiração antes de responder, de modo que a validade não depende da próxima execução periódica. O simulador em memória aplica a mesma validade ao receber uma operação.

Na aquisição, a atualização de cada assento exige `AVAILABLE` e ausência de `reservation_id`. Se alguma atualização não adquirir exatamente uma linha, a transação retorna `409 SEAT_UNAVAILABLE` e desfaz toda a reserva. O teste PostgreSQL disputa dois assentos em ordem inversa por instâncias independentes do serviço e verifica que ambos pertencem ao único vencedor.

Ao repetir `reservation.hold` com o mesmo `reservationId`, Reservas compara os dados de criação da reserva (`username`, `items` e `expiresInSeconds`). Uma repetição igual devolve o estado atual da reserva; uma mudança nesses dados retorna `409 IDEMPOTENCY_KEY_REUSED`, sem alterar o hold existente. Os adaptadores mock e PostgreSQL aplicam a mesma regra.

Confirmação, liberação e expiração são transições locais no banco exclusivo de Reservas. A confirmação só aceita um hold ainda válido, vincula `orderId` quando informado e marca os assentos como `SOLD`. A liberação por compensação registra `releasedAt` e `releaseReason`, libera os assentos e mantém a repetição idempotente; se a reserva já expirou, a compensação devolve `EXPIRED` sem reabrir o hold. A expiração registra `expiredAt`. Comandos para outro pedido ou motivo incompatível são rejeitados, e confirmar e liberar a mesma reserva simultaneamente resulta em um único estado terminal. Pedidos continua responsável por decidir a compensação e solicitar estorno; Reservas não acessa o banco de Pedidos ou Pagamentos.

Com `MESSAGING_MODE=kafka`, Reservas aplica as tabelas de Inbox/Outbox ao próprio banco. O processamento de `reservation.hold`, `reservation.confirm`, `reservation.release` e `reservation.cancel` registra o resultado e o evento na mesma transação; a Inbox deduplica `messageId` após reinício. Holds criados por HTTP e transições HTTP também colocam eventos na Outbox. A rotina de expiração enfileira `reservation.expired` junto com a liberação dos assentos. Antes de um pedido ser vinculado, o evento contém `orderId: null` e usa `reservationId` como chave; quando há vínculo, usa `orderId`. O publisher confirma no broker antes de marcar a mensagem como publicada.

Se `reservation.release` chegar após o vencimento, a resposta conserva o estado `EXPIRED` e o evento correlacionado também é `reservation.expired`. A rotina guarda a correlação original do hold para o evento automático de expiração.

Autenticação e recuperação integral da SAGA após falhas ainda não estão implementadas. A vinculação do pedido ao hold criado por HTTP antes da confirmação também precisa ser alinhada com a orquestração de Pedidos; até lá, eventos de expiração anteriores à confirmação não carregam `orderId`. O serviço não deve ser tratado como pronto para produção. Os testes de concorrência e expiração no PostgreSQL usam `RESERVATIONS_TEST_DATABASE_URL` e são ignorados quando não há banco de teste configurado.

#### Pedidos com PostgreSQL

`ORDERS_MODE=live` no processo de Pedidos ativa `services/orders/postgres.mjs` e aplica `services/orders/schema.sql` ao banco exclusivo `orders`. Defina `ORDERS_SEED_DEMO=true` para inserir os pedidos de demonstração somente onde o `order_id` ainda não existe. `ORDERS_DATABASE_URL` permite apontar para outro banco. O perfil de integração já ativa o modo live e a carga de demonstração.

O pedido guarda `order.status` e `saga.status` em colunas distintas, com `saga_id` igual a `order_id`. A timeline registra cada status persistido. A criação exige admissão, reserva `HELD` vigente e os mesmos usuário e itens; o valor vem da reserva. A chave HTTP e a resposta `202` ficam gravadas para repetição idempotente. Cada transição faz `UPDATE` condicionado ao status atual; conflito responde `409 INVALID_STATE_TRANSITION`. `CONFIRMED` só existe com SAGA `COMPLETED`, pagamento e `confirmed_at`. `COMPENSATED` só acompanha `CANCELLED`. `REFUND_PENDING` só acompanha `COMPENSATING` ou `MANUAL_INTERVENTION`.

Com Pagamentos live e Kafka, Pedidos registra a cobrança na Outbox junto com o estado inicial da SAGA. O cancelamento enfileira o estorno na transação que grava REFUND_PENDING. O grupo orders-saga processa os resultados financeiros com Inbox, inclusive quando chegam após reinício. No modo Kafka, as transições para CONFIRMED e CANCELLED registram seus eventos na Outbox da mesma transação. Na abertura, Pedidos retoma cada SAGA `RUNNING` ou `COMPENSATING` a partir do passo gravado: não grava outra cobrança nem outro estorno se o comando já está na Outbox, e só confirma a reserva se ela ainda está `HELD`. `MANUAL_INTERVENTION` fica parado. O teste de PostgreSQL usa `ORDERS_TEST_DATABASE_URL` e é ignorado quando não há banco de teste configurado.

Os adaptadores PostgreSQL compartilham a abertura do banco e a transação em `services/shared/pg.mjs`. A organização dos módulos está em [services/README.md](../services/README.md). O backend anterior (`backend/`) mantém os módulos de estado, reservas, pagamentos e rotas, copiados por seu Dockerfile.

#### Pagamentos e Notificações com PostgreSQL

`PAYMENTS_MODE=live` e `NOTIFICATIONS_MODE=live` ativam os bancos exclusivos `payment` e `notification`. As conexões podem ser informadas por `PAYMENTS_DATABASE_URL` e `NOTIFICATIONS_DATABASE_URL`. O perfil de integração ativa Kafka. As opções `PAYMENTS_SEED_DEMO` e `NOTIFICATIONS_SEED_DEMO` inserem somente dados ausentes.

Pagamentos guarda a resposta HTTP idempotente e o comando aceito na mesma transação. O consumidor conclui a cobrança ou o estorno, registra a Inbox e grava o evento de resultado na Outbox. O publicador retoma mensagens pendentes na inicialização. Notificações registra a entrega na aplicação por pedido e modelo. Para os eventos mínimos de confirmação e cancelamento, consulta o destinatário em Pedidos via HTTP. O comando `notification.send` do protótipo inclui o destinatário em `username`. O filtro `username` da conta de demonstração continua disponível.

Os tópicos `etiquete.payments.retry`, `etiquete.notifications.retry` e `etiquete.orders.retry` recebem falhas transitórias. Após a terceira tentativa, o registro vai para a DLQ do domínio. Mensagens inválidas vão diretamente à DLQ. O registro contém a mensagem original, tópico, partição, offset, tentativas, instante e motivo. Para reprocessar após correção da causa, publique o envelope no tópico original com a chave do agregado, conservando o `messageId` e acrescentando `reprocessedAt`, `reprocessedBy` e `reprocessCount`. As DLQs são criadas com retenção de sete dias.

Os testes PostgreSQL usam `PAYMENTS_TEST_DATABASE_URL` e `NOTIFICATIONS_TEST_DATABASE_URL`. Para o teste ponta a ponta, informe também `ORDERS_TEST_DATABASE_URL`, `RESERVATIONS_TEST_DATABASE_URL` e `KAFKA_TEST_BROKERS`. Use bancos descartáveis e um broker exclusivo. O teste inicia o Gateway e os processos de Reservas, Pedidos, Pagamentos e Notificações. Usa o hub compartilhado para Admissão e Catálogo e exercita reentrega e reprocessamento.

## Cenários

| Cenário | Resultado observável |
|---|---|
| `happy-path` | Pedido PENDING → RESERVED → PAYMENT_PENDING → PAID → CONFIRMED |
| `queue` | WAITING por 8 segundos; polling libera a admissão |
| `seat-conflict` | 409; nenhuma aquisição parcial |
| `payment-declined` | Pagamento FAILED; reserva RELEASED; pedido CANCELLED |
| `reservation-expired` | TTL de 5 segundos; confirmação posterior retorna 410 |
| `late-payment` | Aprovação após expiração; estorno e CANCELLED, sem CONFIRMED |
| `refund-failed` | REFUND_PENDING / MANUAL_INTERVENTION |
| `notification-failed` | Compra confirmada, notificação FAILED |
| `unavailable` | 503 explícito |
| `empty` | Catálogo sem resultados |

O cenário é fixado no contexto da operação, para não mudar uma SAGA já iniciada. GET não avança o pagamento; tarefas assíncronas o fazem. Admissão e expiração são determinadas por tempo e reconciliadas nas consultas/operações. Recarregar a interface não altera dados de um Gateway já em execução; reiniciar o processo zera seu estado.

## Complementos aos contratos originais

O documento-base é proposta e contém pontos ainda incompatíveis entre si. A implementação assume reserva antes de pedido (seções 4.3, 4.4 e decisão 12); o passo 3 da seção 8 não deve ser interpretado como criar pedido antes da reserva.

- `GET /orders` e `GET /reservations`: extensões de listagem para painel/laboratório. Retornam paginação padrão e aceitam `username`. Não representam autenticação; o protótipo é uma conta de demonstração.
- Eventos retornam título, descrição, categoria, local, sessões, faixa etária, preço mínimo e metadados visuais. `amountCents` da reserva é calculado pelo inventário; o pedido não confia em preço enviado pelo cliente.
- A Admissão libera o próximo da fila FIFO conforme ele consulta sua posição e há capacidade. O token ocupa uma vaga por até 10 minutos e uma entrada em espera expira após 60 segundos sem consulta. O polling atual é de 1,2 segundo. Reenvie a mesma chave de idempotência para recuperar uma solicitação durante sua janela de retenção de 24 horas após o vencimento. Use uma nova chave para entrar novamente na fila.
- Instalações Compose com volume PostgreSQL existente precisam criar o banco de Admissão uma vez com `docker compose exec postgres createdb -U etiquete admissions`, ajustando o usuário para o valor de `POSTGRES_USER`. Volumes novos já recebem o banco na inicialização.
- `POST /admissions/validate` recebe `{ token }`. A resposta inclui `valid`, sessão e expiração. Para uma compra de múltiplas sessões, o token cobre a entrada no checkout e deve corresponder a uma das sessões. Validar essa política com a equipe.
- `reservation.cancel` / `reservation.cancelled`: extensão para marcar ingressos de uma reserva CONFIRMED como cancelados **após** refund. Mantém status terminal CONFIRMED, adiciona `cancelledAt`, e não libera inventário para revenda automática.
- Contratos Kafka de reservas passam a transportar o objeto completo com `items`; esse formato cobre múltiplas sessões. O documento-base ainda exemplifica alguns eventos com `sessionId`/`seatIds` planos. Alinhar essa extensão antes da integração com implementações externas.
- Simulador notifica por `notification.send`, já previsto no documento. O cliente nunca cria uma notificação via HTTP.
- Campos extras nas respostas são aditivos; erros preservam o envelope `error` e o `correlationId`.

## Validação e próximos limites

```sh
pnpm fixtures
pnpm test
pnpm build
docker compose config --quiet
docker compose --profile microservices -f docker-compose.yml -f docker-compose.integration.yml config --quiet
```

Os testes executam contratos, limite de ingressos, aquisição concorrente em um processo, idempotência, expiração, sucesso/compensação, cancelamento, falhas, configuração por domínio, Gateway HTTP e comunicação híbrida com hub.

Kafka real e Docker precisam de daemon/broker disponíveis. O adaptador de desenvolvimento usado por Reservas valida envelopes, publica com chave de agregado, deduplica comandos em memória e só confirma offsets após tratar/publicar o resultado. Mensagens inválidas vão a DLQ. Falhas de negócio respondem evento de erro. Nesse adaptador permanecem pendentes persistência transacional de Inbox/Outbox, três retries de negócio com backoff/DLQ de esgotamento, retenção de sete dias, recuperação após reinício ou isolamento de réplicas. Não usar essa base como implementação de produção.

Também permanecem para implementação: autenticação/autorização, proteção das operações internas de confirmar/liberar, rate limiting/circuit breaker persistente e observabilidade. O backend anterior permanece independente e não deve ser usado como prova de compatibilidade com `/api/v1`.
