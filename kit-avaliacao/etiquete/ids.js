// A mesma representação UUID no carregador Node e no cliente k6.
export function formatId(hex) {
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export const locations = { E1: 'ARENA', E2: 'TEATRO', E3: 'CLUBE', E4: 'VIP', E5: 'TEATRO' };
