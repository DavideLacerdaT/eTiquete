import { options as officialOptions } from '../testes/cenarios.js';

export { executar, handleSummary, teardown } from '../testes/cenarios.js';

const capacities = {
  carga: { preAllocatedVUs: 160, maxVUs: 320 },
  pico: { preAllocatedVUs: 600, maxVUs: 1200 },
};

const scenario = __ENV.CENARIO;

export const options = {
  ...officialOptions,
  scenarios: {
    [scenario]: {
      ...officialOptions.scenarios[scenario],
      ...capacities[scenario],
    },
  },
};
