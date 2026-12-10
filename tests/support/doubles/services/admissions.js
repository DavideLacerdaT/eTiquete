import { createAdmissionHandler } from '../../../../shared/admissions.js';

export function createAdmissions({ deps, now = Date.now, capacity }) {
  const records = new Map();
  let sequence = 0;
  let pending = Promise.resolve();

  const store = {
    find: (field, value) => [...records.values()].find((record) => record[field] === value),
    insert(record) {
      const inserted = { ...record, sequence: ++sequence };
      records.set(record.admissionTokenId, inserted);
      return inserted;
    },
    update(record) {
      records.set(record.admissionTokenId, record);
    },
    position(record, time) {
      return [...records.values()].filter(
        (entry) => !entry.token && entry.deadline > time && entry.sequence <= record.sequence,
      ).length;
    },
    active(time) {
      const active = [...records.values()].filter((entry) => entry.token && entry.deadline > time);
      return {
        active: active.length,
        nextExpiry: active.reduce((next, entry) => Math.min(next, entry.deadline), Infinity),
      };
    },
    prune(cutoff) {
      for (const [id, record] of records) {
        if (record.deadline <= cutoff) {
          records.delete(id);
        }
      }
    },
  };

  const handler = createAdmissionHandler({
    deps,
    capacity,
    run(action) {
      const result = pending.then(() => action(store, now()));
      pending = result.catch(() => {});
      return result;
    },
  });
  return {
    handle(method, parts, body, context) {
      const insert = store.insert;
      store.insert = (record) =>
        insert.call(store, {
          ...record,
          readyAt: record.readyAt + (context.scenario === 'queue' ? 8000 : 0),
        });
      const result = handler.handle(method, parts, body, context);
      result
        .finally(() => {
          store.insert = insert;
        })
        .catch(() => {});
      return result;
    },
  };
}
