# ADR 0004 — Integração real como única execução

Status: adotado. Substitui as escolhas de modos mock/live da ADR 0003.

A pedido do responsável pelo projeto, retirar hub, simuladores de domínio, seeds automáticos e backend legado. Manter somente o pagamento simulado, explicitamente solicitado. Dublês de teste ficam isolados em tests/support e fora das imagens.

Cada domínio persiste em seu próprio PostgreSQL, acessado por role exclusiva. Comunicação síncrona usa adaptadores HTTP com token interno; comandos e resultados da SAGA usam Kafka com Inbox/Outbox, retries e DLQ. Nenhuma falha real vira sucesso simulado.

Eventos de catálogo passam por provisionamento: publicação depende de confirmação de inventário de todas as sessões. A SAGA de Pedidos espera os resultados persistidos de Pagamentos e Reservas. A caixa de entrada da aplicação é o canal efetivo de Notificações.

Cadastro e diagnóstico exigem credencial de organizador. O nome acadêmico de comprador ainda não substitui autenticação de usuários. A composição de produção fornece isolamento e release por digest, mas não certifica operação pública com dados pessoais.
