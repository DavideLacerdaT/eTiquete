# Resultado parcial — 10 de dezembro de 2026

Execução real de quatro cenários do kit oficial no perfil **leve**, sem alterações da massa, das durações, das iterações ou das invariantes. Docker local com 8 CPUs lógicas e aproximadamente 11,6 GiB disponíveis para a VM. PostgreSQL e Kafka novos por cenário; pagamentos simulados. O eTiquete existente ficou em outro projeto Docker.

| Cenário | Intenções executadas | Resultado observado | Violações | Erros técnicos | p95 reserva |
|---|---:|---|---:|---:|---:|
| Corrida | 5.000 | 50 lugares vendidos em 43 compras; 4.957 conflitos esperados | 0 | 0 | 1.324,8 ms |
| Idempotência | 400 | 400 reservas e 400 cobranças apesar das repetições paralelas | 0 | 0 | 140,0 ms |
| Expiração | 400 | 400 reservas sem pagamento expiraram; lugares liberados | 0 | 0 | 194,1 ms |
| Compensação | 400 | 400 pagamentos recusados; nenhuma cobrança aprovada; lugares liberados | 0 | 0 | 96,9 ms |

Não houve iterações descartadas, pagamentos sem conclusão ou rejeições controladas nesses quatro cenários. O p95 do fluxo completo na corrida foi 8.231,9 ms. O kit não registra `t_fluxo_compra` no cenário especial de idempotência; o zero dessa coluna não significa compra instantânea.

`comparativo.csv` e os arquivos `*.resumo.json` / `*.verificacao.json` são cópias das saídas originais. `aceite.json` conserva a avaliação do runner. Logs de confirmação e snapshots completos estão em `kit-avaliacao/resultados/2026-12-10T13-53-57-740Z-leve/`, ignorados pelo Git.

## Pendente

**Carga sustentada, pico e perfil padrão não foram concluídos.** Ao iniciar a stack do perfil padrão, antes do k6, o armazenamento interno do Docker passou a somente leitura (`meta.db: read-only file system`) e PostgreSQL não iniciou. A unidade C: tinha aproximadamente 1 GB livre. Reiniciar Docker/WSL não recuperou o engine durante essa verificação. Isso é uma falha do ambiente, não um resultado medido de carga do produto.

É necessário recuperar o armazenamento do Docker e executar `node kit-avaliacao/etiquete/run.mjs padrao`. Esta evidência parcial não certifica os seis cenários nem a capacidade de produção.
