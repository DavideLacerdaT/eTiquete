import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, relative } from 'node:path';
import { verifyKit } from './integrity.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const workspace = resolve(root, '..');
const manifest = await verifyKit(new URL('../', import.meta.url));
const [profile = 'padrao', ...requested] = process.argv.slice(2);
const all = ['carga', 'pico', 'corrida', 'idempotencia', 'expiracao', 'compensacao'];
const scenarios = requested.length ? requested : all;
if (
  !['leve', 'padrao', 'pesado'].includes(profile) ||
  scenarios.some((scenario) => !all.includes(scenario))
) {
  throw new Error('Uso: node kit-avaliacao/etiquete/run.mjs [leve|padrao|pesado] [cenários...]');
}
const runId = new Date().toISOString().replace(/[:.]/g, '-') + '-' + profile;
const output = resolve(root, 'resultados', runId);
await mkdir(resolve(output, 'grupo_07'), { recursive: true });
const inside = '/app/kit-avaliacao/' + relative(root, output).replaceAll('\\', '/');
const env = { ...process.env, NGINX_PORT: '8083' };
const stack = [
  'compose',
  '-p',
  'etiquete-carga',
  '-f',
  'docker-compose.yml',
  '-f',
  'docker-compose.load.yml',
];

function run(args, allowFailure = false) {
  return new Promise((resolveResult, reject) => {
    const child = spawn('docker', args, {
      cwd: workspace,
      env,
      stdio: 'inherit',
      windowsHide: true,
    });
    child.on('error', reject);
    const timeout = setTimeout(() => child.kill(), 20 * 60 * 1000).unref();
    child.on('exit', (code) => {
      clearTimeout(timeout);
      if (code !== 0 && !allowFailure) {
        reject(new Error('Comando Docker terminou com código ' + code));
      } else {
        resolveResult(code);
      }
    });
  });
}
const compose = (...args) => run([...stack, ...args]);
const evaluator = (...args) => [...stack, 'run', '--rm', '--no-deps', 'evaluator', ...args];
async function saveLogs(scenario) {
  const stream = createWriteStream(resolve(output, 'grupo_07', scenario + '.services.log'));
  await new Promise((resolveResult, reject) => {
    const child = spawn('docker', [...stack, 'logs', '--no-color'], {
      cwd: workspace,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.pipe(stream, { end: false });
    child.stderr.pipe(stream, { end: false });
    child.on('error', reject);
    child.on('close', () => stream.end(resolveResult));
  });
}
const dockerInfo = JSON.parse(
  (
    await promisify(execFile)('docker', ['info', '--format', '{{json .}}'], {
      windowsHide: true,
      timeout: 10000,
    })
  ).stdout,
);
const host = {
  cpus: dockerInfo.NCPU,
  memoryBytes: dockerInfo.MemTotal,
  serverVersion: dockerInfo.ServerVersion,
  os: dockerInfo.OperatingSystem,
};
const outcomes = [];
await writeFile(
  resolve(output, 'execucao.json'),
  JSON.stringify(
    {
      runId,
      profile,
      scenarios,
      upstream: manifest.commit,
      startedAt: new Date().toISOString(),
      host,
      settings: {
        gateway: 'nginx:80',
        partitions: 12,
        admissionCapacity: 50000,
        ratePerIp: 3000,
        ttlSeconds: 20,
        paymentDelayMs: 3000,
        maxTickets: 4,
      },
    },
    null,
    2,
  ),
);
try {
  await compose('config', '--quiet');
  await compose('build', 'catalog', 'frontend', 'observer');
  for (const scenario of scenarios) {
    console.log(`\n=== ${scenario} / ${profile}: bancos e broker descartáveis novos ===`);
    await compose('down', '--volumes', '--remove-orphans');
    await compose('up', '-d', '--wait', '--wait-timeout', '300');
    await run(evaluator('node', 'etiquete/load.mjs'));
    const useCiCapacity =
      process.env.EVALUATION_CI_CAPACITY === 'true' &&
      profile === 'leve' &&
      ['carga', 'pico'].includes(scenario);
    const scenarioScript = useCiCapacity ? 'etiquete/cenarios-ci.js' : 'testes/cenarios.js';
    const k6Exit = await run(
      evaluator(
        'k6',
        'run',
        '--quiet',
        '-e',
        'CENARIO=' + scenario,
        '-e',
        'PERFIL=' + profile,
        '-e',
        'ADAPTADOR=/app/kit-avaliacao/adaptadores/grupo_07.json',
        '-e',
        'DADOS=/app/kit-avaliacao/dados',
        '-e',
        'SAIDA=' + inside + '/grupo_07',
        '--console-output',
        inside + '/grupo_07/' + scenario + '.console.log',
        scenarioScript,
      ),
      true,
    );
    await run(
      evaluator('node', 'etiquete/snapshot.mjs', inside + '/grupo_07/' + scenario + '.estado.json'),
    );
    const verifierExit = await run(
      evaluator(
        'python3',
        'verificador/verificar.py',
        '--adaptador',
        'adaptadores/grupo_07.json',
        '--cenario',
        scenario,
        '--resultados',
        inside + '/grupo_07',
        '--dados',
        'dados',
      ),
      true,
    );
    const summary = JSON.parse(
      await readFile(resolve(output, 'grupo_07', scenario + '.resumo.json'), 'utf8'),
    );
    const verification = JSON.parse(
      await readFile(resolve(output, 'grupo_07', scenario + '.verificacao.json'), 'utf8'),
    );
    await saveLogs(scenario);
    const count = (name) => summary.metrics[name]?.values.count || 0;
    const failures = [];
    const requireCriterion = (condition, message) => {
      if (!condition) {
        failures.push(message);
      }
    };
    const expected = { corrida: 5000, idempotencia: 400, expiracao: 400, compensacao: 400 }[
      scenario
    ];
    const requireCount = (metric, target) => {
      const actual = count(metric);
      requireCriterion(actual === target, `${metric}: ${actual} (esperado: ${target})`);
    };

    requireCriterion(k6Exit === 0, `Código de saída do k6: ${k6Exit}`);
    requireCriterion(verifierExit === 0, `Código de saída do verificador: ${verifierExit}`);
    requireCriterion(verification.violacoes === 0, `Violações: ${verification.violacoes}`);
    requireCount('erro', 0);
    requireCount('pagamento_pendente_sem_fim', 0);
    requireCount('dropped_iterations', 0);

    if (expected) {
      requireCount('iterations', expected);
    }

    if (['idempotencia', 'expiracao', 'compensacao'].includes(scenario)) {
      requireCount('reserva_ok', 400);
    }

    if (scenario === 'idempotencia') {
      requireCount('pagamento_aprovado', 400);
    }

    if (scenario === 'compensacao') {
      requireCount('pagamento_recusado', 400);
    }

    if (scenario === 'corrida') {
      const sold = verification.desempenho.assentos_vendidos;
      requireCriterion(sold === 50, `Assentos vendidos: ${sold} (esperado: 50)`);
    }

    const passed = failures.length === 0;
    outcomes.push({
      scenario,
      passed,
      failures,
      k6Exit,
      verifierExit,
      iterations: count('iterations'),
      dropped: count('dropped_iterations'),
      pending: count('pagamento_pendente_sem_fim'),
      ...verification.desempenho,
      violations: verification.violacoes,
    });
    await writeFile(resolve(output, 'aceite.json'), JSON.stringify(outcomes, null, 2));
    for (const failure of failures) {
      console.error(`[${scenario}] ${failure}`);
    }
    console.log(`=== ${scenario}: ${passed ? 'APROVADO' : 'REVISAR'} ===`);
  }
  await run(evaluator('python3', 'verificador/consolidar.py', '--resultados', inside));
} catch (error) {
  await writeFile(
    resolve(output, 'falha.json'),
    JSON.stringify(
      {
        message: error.message,
        completedScenarios: outcomes.map((outcome) => outcome.scenario),
        occurredAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
  throw error;
} finally {
  try {
    await compose('down', '--volumes', '--remove-orphans');
  } catch (error) {
    console.error('Não foi possível limpar a stack descartável: ' + error.message);
    process.exitCode = 1;
  }
}
console.log('Resultados: ' + output);
if (outcomes.some((outcome) => !outcome.passed)) {
  process.exitCode = 1;
}
