# Avaliação concorrente do eTiquete

Integração do [esd-carga-tickets](https://github.com/rkulesza/esd-carga-tickets), commit `07ef200c101a72704803e37da8247a0d7e0d4152`. A massa oficial, `testes/cenarios.js`, os perfis e as invariantes foram preservados. `upstream.json` registra hashes; o runner recusa arquivos protegidos alterados. O README original está em `README.upstream.md`.

Adaptamos `testes/lib.js` para obter admissão, reservar e criar pedido pela API `/api/v1`, aguardar a SAGA e converter os identificadores oficiais para UUIDs determinísticos. Cada envio repetido continua chegando à API real com a mesma chave: o adaptador não deduplica reservas nem pagamentos. A única alteração no verificador Python é a URL de leitura do estado final. O carregador insere a massa nos bancos vazios; o observador usa conexões somente leitura para expor reservas, ingressos e cobranças reais. Ambos ficam exclusivamente na stack descartável, fora das imagens e rotas de produção.

## Executar

Requisitos no host: Docker com Compose e Node 22.13+. k6 0.54.0, Python e dependências Node são instalados na imagem de avaliação.

```sh
# Todos os seis cenários oficiais, perfil padrão
node kit-avaliacao/etiquete/run.mjs padrao

# Diagnóstico mais leve (preserva as durações e o número oficial de iterações)
node kit-avaliacao/etiquete/run.mjs leve

# Cenários específicos
node kit-avaliacao/etiquete/run.mjs padrao corrida idempotencia
# Equivalente: pnpm test:load padrao corrida idempotencia
```

O runner usa exclusivamente o projeto Docker `etiquete-carga`, com proxy em `127.0.0.1:8083`. Antes de cada cenário, remove os containers e volumes desse projeto e os recria: PostgreSQL e Kafka começam vazios, sem mensagens de uma execução anterior. Não use esse nome para dados permanentes. A stack normal `etiquete` ou `etiquete-check` não é apagada. Também há limpeza ao encerrar normalmente ou ocorrer falha; após encerramento forçado do processo, use `docker compose -p etiquete-carga -f docker-compose.yml -f docker-compose.load.yml down --volumes`.

## O que é medido

- `carga` e `pico`: taxas e durações oficiais, incluindo pagamento aprovado, recusado e atrasado.
- `corrida`: 5.000 intenções disputando 50 assentos.
- `idempotencia`: 400 compras com cinco reservas e cinco pedidos simultâneos, além da repetição de reserva prevista no kit.
- `expiracao`: 400 reservas não pagas, TTL de 20 segundos.
- `compensacao`: 400 pagamentos recusados, sem cobrança aprovada e com lugares liberados.

As compras passam pelo mesmo Nginx, Gateway, Admissão, Reservas, Pedidos, Pagamentos e Kafka da aplicação. Notificações também permanece em execução. Não há servidor de referência, mocks ou confirmação artificial de compra. O estado `CONFIRMED` só é contado após a SAGA concluir.

O perfil de avaliação permite 50.000 admissões e 3.000 requisições/s por IP no proxy para que o gerador único possa exercitar as disputas. O produto permite quatro ingressos por compra, mudança autorizada para suportar a massa oficial. O TTL é enviado como 20 segundos; o pagamento atrasado espera 3.000 ms. Os tópicos novos têm 12 partições, mantendo a chave por agregado. Tópicos existentes não são reparticionados automaticamente: isso poderia mudar a ordem durante a migração.

O controle por pedido `paymentSimulation` só funciona com `SIMULATED_PAYMENT_OVERRIDES=true` em Pedidos e Pagamentos e Bearer administrativo no Gateway. Valores: `approve`, `decline`, `delay`. A configuração normal não habilita esse controle. Todo pagamento continua simulado.

A latência `t_reservar` corresponde ao POST da reserva e `t_pagar` ao POST do pedido. `t_fluxo_compra` inclui admissão, reserva, pedido e espera pela conclusão. As requisições de admissão e polling entram na vazão HTTP. A massa tem 21.450 lugares físicos e 22.650 combinações sessão/lugar, pois E2 e E5 usam o mesmo teatro em datas diferentes. Os usuários oficiais são os identificadores acadêmicos do comprador.

## Evidências e aceite

Cada execução grava `resultados/<data-UTC>-<perfil>/` com metadados, CSV comparativo, resumo k6, log de vendas, snapshot dos bancos e resultado de cada invariante. Resultados completos são ignorados pelo Git; mantenha a execução ao comparar máquinas ou mudanças. O CI os publica como artefato.

Além do verificador oficial, `aceite.json` exige: zero violações, zero erros técnicos, zero pagamentos sem conclusão, nenhuma iteração descartada, todas as iterações dos quatro cenários de correção e os 50 lugares vendidos na corrida. Isso impede uma aprovação vazia obtida por rejeitar toda a carga. Rejeições controladas e conflitos permanecem visíveis no relatório. O runner retorna código diferente de zero se algum critério falhar.

O teste compara comportamentos na mesma máquina e perfil. Não transforma uma execução local em garantia de capacidade de produção, alta disponibilidade ou autenticação de compradores.
