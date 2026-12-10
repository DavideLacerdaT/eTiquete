import { writeFile } from 'node:fs/promises';
const result = {};
for (const event of ['E1', 'E2', 'E3', 'E4', 'E5']) {
  const response = await fetch('http://observer:8090/_teste/vendas?evento_id=' + event, {
    headers: { 'X-Chave-Teste': process.env.EVALUATION_TOKEN },
  });
  if (!response.ok) {
    throw new Error('Inspeção falhou: ' + response.status);
  }
  result[event] = await response.json();
}
await writeFile(process.argv[2], JSON.stringify(result, null, 2) + '\n');
