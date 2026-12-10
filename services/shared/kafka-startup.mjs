import { setTimeout as sleep } from 'node:timers/promises';

export async function retryKafkaStartup(operation, { attempts = 30, delayMs = 500 } = {}) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!error.retriable || attempt === attempts) {
        throw error;
      }
      await sleep(delayMs);
    }
  }
}
