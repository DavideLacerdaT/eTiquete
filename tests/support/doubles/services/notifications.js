import {
  notificationContent,
  notificationIntent,
} from '../../../../shared/notification-contract.js';
import { notifications } from '../fixtures.js';
import { notFound, paginate, uuid } from '../../../../shared/contracts.js';
import { createStore, ok } from '../core.js';

export function createNotifications({ deps } = {}) {
  const store = createStore(notifications, 'notificationId');

  return {
    async command(type, body, context) {
      if (type !== 'notification.send') {
        return notFound();
      }

      const payload = await notificationIntent(type, body, context, deps);
      const content = notificationContent(payload);

      const old = store
        .list()
        .find((n) => n.orderId === payload.orderId && n.template === payload.template);

      if (old?.status === 'SENT') {
        return structuredClone(old);
      }

      const failed = context.scenario === 'notification-failed';

      return store.put({
        notificationId: old?.notificationId || uuid(),
        orderId: payload.orderId,
        username: old?.username || payload.username,
        template: payload.template,
        ...content,
        status: failed ? 'FAILED' : 'SENT',
        failureCode: failed ? 'DELIVERY_FAILED' : null,
        createdAt: old?.createdAt || new Date().toISOString(),
        sentAt: failed ? null : new Date().toISOString(),
      });
    },
    async handle(method, parts, body, context, query) {
      if (method === 'GET' && parts.length === 1) {
        return ok(
          paginate(
            store
              .list()
              .filter((n) => !query.get('username') || n.username === query.get('username'))
              .reverse(),
            query,
          ),
        );
      }

      if (method === 'GET' && parts.length === 2) {
        return ok(store.get(parts[1]));
      }

      return notFound();
    },
  };
}
