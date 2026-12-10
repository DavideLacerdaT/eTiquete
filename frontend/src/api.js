import { createApiClient, createHttpTransport } from './services/http-client.js';
import { createCatalogService } from './services/catalog.js';
import { createAdmissionsService } from './services/admissions.js';
import { createReservationsService } from './services/reservations.js';
import { createOrdersService } from './services/orders.js';
import { createPaymentsService } from './services/payments.js';
import { createNotificationsService } from './services/notifications.js';

export { newContext } from './services/http-client.js';
const request = createApiClient(createHttpTransport());
export const catalog = createCatalogService(request);
export const admissions = createAdmissionsService(request);
export const reservations = createReservationsService(request);
export const orders = createOrdersService(request);
export const payments = createPaymentsService(request);
export const notifications = createNotificationsService(request);
export const gateway = { services: (options = {}) => request('getGatewayServices', options) };
export let customer = 'visitante';
try {
  customer = localStorage.getItem('etiquete.customer') || customer;
} catch {
  // O navegador pode bloquear armazenamento.
}
export function setCustomer(username) {
  customer = username;
  try {
    localStorage.setItem('etiquete.customer', username);
  } catch {
    // A sessão atual continua utilizável sem armazenamento.
  }
}
