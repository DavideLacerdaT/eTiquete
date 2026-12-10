export const ok = (body) => ({ status: 200, body: structuredClone(body) });
export const created = (body) => ({ status: 201, body: structuredClone(body) });
export const accepted = (body) => ({ status: 202, body: structuredClone(body) });
