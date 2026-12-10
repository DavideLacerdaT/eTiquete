import { timingSafeEqual } from 'node:crypto';
import { fail } from '../../shared/contracts.js';
export function requireToken(actual, expected) {
  if (!expected) {
    fail(503, 'AUTH_NOT_CONFIGURED', 'A credencial de acesso não foi configurada.');
  }
  const a = Buffer.from(typeof actual === 'string' ? actual : '');
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    fail(401, 'UNAUTHENTICATED', 'Credencial ausente ou inválida.');
  }
}
