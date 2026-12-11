# Trade-offs do eTiquete

| Decisão tomada | Benefício | Custo ou limite |
|---|---|---|
| Banco exclusivo por serviço | Cada domínio controla seus dados e pode evoluir seu esquema. | A compra não cabe em uma única transação entre serviços. |
| SAGA orquestrada por Pedidos, com Kafka | Permite compensar falhas de reserva e pagamento. | A conclusão pode levar tempo e exige acompanhar estados e compensações. |
| Inbox, Outbox, idempotência e retry/DLQ | Recupera mensagens e evita efeitos duplicados. | Aumenta a complexidade do processamento e da operação. |
| Integração real por HTTP, Kafka e PostgreSQL | Exercita o fluxo completo entre serviços. | Requer mais infraestrutura para desenvolver e testar. |
| Frontend acessa somente o Gateway | Centraliza o contrato HTTP e oculta os endereços internos. | Adiciona uma camada a todas as chamadas do navegador. |
| Fila de admissão e reserva temporária | Controla a entrada no checkout e reduz disputas por assentos. | O cliente pode esperar ou perder a reserva quando o prazo termina. |
| Redis para cache do Catálogo; fila no PostgreSQL | Acelera consultas e mantém o estado da fila persistido. | Exige controle de validade do cache; Redis na fila ainda está planejado. |
| Pagamento simulado e notificações na aplicação | Permite demonstrar a compra sem serviços externos. | Não comprova cobrança real nem entrega externa de mensagens. |
| Estado do checkout mantido apenas enquanto a tela está aberta | Evita persistir localmente uma compra incompleta. | Recarregar a página não recupera a seleção ou a tentativa em andamento. |
| Produção em uma EC2 com Docker Compose | Simplifica a implantação e reduz custos. | Não há alta disponibilidade; a falha da instância pode interromper tudo. |
| Credencial de organizador, sem login de comprador | Atende ao cadastro e diagnóstico da demonstração. | O comprador ainda não tem identidade autenticada. |
