import { fail, isUuid, notFound, requireValue, uuid } from './contracts.js';
import { accepted, ok } from '../mocks/core.js';

export const defaultCapacity = 50;
const tokenTtlMs = 600_000;
const waitingIdleMs = 60_000;
const retentionMs = 86_400_000;

function present(record, now) {
  const { admissionTokenId, eventId, sessionId, token, deadline } = record;
  const admission = { admissionTokenId, eventId, sessionId };

  if (deadline <= now) {
    return { ...admission, status: 'EXPIRED' };
  }

  if (token) {
    return { ...admission, status: 'ADMITTED', token, expiresAt: new Date(deadline).toISOString() };
  }

  return { ...admission, status: 'WAITING' };
}

export function createAdmissionHandler({ deps, run, capacity = defaultCapacity }) {
  async function advance(store, record, now) {
    const view = present(record, now);

    if (view.status !== 'WAITING') {
      return view;
    }

    const position = await store.position(record, now);
    const { active, nextExpiry } = await store.active(now);

    if (position === 1 && active < capacity && record.readyAt <= now) {
      const admitted = { ...record, token: uuid(), deadline: now + tokenTtlMs };
      await store.update(admitted);
      return present(admitted, now);
    }

    await store.update({ ...record, deadline: now + waitingIdleMs });

    const nextSlot = active >= capacity ? nextExpiry : now;
    const estimatedWaitSeconds = Math.max(
      1,
      Math.ceil((Math.max(record.readyAt, nextSlot) - now) / 1000),
    );

    return { ...view, position, estimatedWaitSeconds };
  }

  return {
    async handle(method, parts, body, context) {
      if (method === 'POST' && parts.length === 2 && parts[1] === 'validate') {
        if (!isUuid(body.token)) {
          fail(403, 'ADMISSION_REQUIRED', 'Entre na fila novamente para continuar.');
        }

        return run(async (store, now) => {
          const record = await store.find('token', body.token.toLowerCase());

          if (!record || record.deadline <= now) {
            fail(403, 'ADMISSION_REQUIRED', 'Entre na fila novamente para continuar.');
          }

          return ok({ valid: true, ...present(record, now) });
        });
      }

      if (method === 'POST' && parts.length === 1) {
        requireValue(
          isUuid(body.eventId) && isUuid(body.sessionId),
          'Evento e sessão são obrigatórios.',
        );

        const key = context.idempotencyKey || null;
        requireValue(!key || key.length <= 255, 'Idempotency-Key deve ter até 255 caracteres.');

        const eventId = body.eventId.toLowerCase();
        const sessionId = body.sessionId.toLowerCase();
        const session = (
          await deps.request('catalog', 'GET', `/sessions/${sessionId}`, undefined, context)
        ).body;

        requireValue(session.eventId === eventId, 'A sessão não pertence ao evento.');

        return run(async (store, now) => {
          await store.prune(now - retentionMs);
          const previous = key && (await store.find('key', key));

          if (previous) {
            if (previous.eventId !== eventId || previous.sessionId !== sessionId) {
              fail(409, 'IDEMPOTENCY_KEY_REUSED', 'Esta chave já foi usada com outro conteúdo.');
            }

            return accepted(await advance(store, previous, now));
          }

          const record = await store.insert({
            admissionTokenId: uuid(),
            eventId,
            sessionId,
            key,
            token: null,
            readyAt: now + (context.scenario === 'queue' ? 8000 : 0),
            deadline: now + waitingIdleMs,
          });

          return accepted(await advance(store, record, now));
        });
      }

      if (method === 'GET' && parts.length === 2 && isUuid(parts[1])) {
        return run(async (store, now) => {
          const record = await store.find('admissionTokenId', parts[1].toLowerCase());
          return ok(await advance(store, record || notFound(), now));
        });
      }

      return notFound();
    },
  };
}
