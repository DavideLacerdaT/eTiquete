import { readFile } from 'node:fs/promises';
import { database, id } from './database.mjs';

const data = JSON.parse(await readFile(new URL('../dados/carga.json', import.meta.url), 'utf8'));
const catalog = database('catalog');
const reservations = database('reservations');
try {
  for (const [pool, table] of [
    [catalog, 'events'],
    [reservations, 'seats'],
  ]) {
    const existing = await pool.query(`SELECT count(*)::integer AS count FROM ${table}`);
    if (existing.rows[0].count !== 0) {
      throw new Error('O carregador exige bancos vazios; recrie a stack de avaliação.');
    }
  }
  await catalog.query('BEGIN');
  await reservations.query('BEGIN');
  for (const venue of data.locais) {
    await catalog.query('INSERT INTO venues (venue_id, name, city, address) VALUES ($1,$2,$3,$4)', [
      id(venue.local_id),
      venue.nome,
      'Avaliação UFPB',
      'Massa oficial',
    ]);
  }
  let total = 0;
  for (const event of data.eventos) {
    const venue = data.locais.find((item) => item.local_id === event.local_id);
    const price = Math.min(...venue.setores.map((section) => section.preco));
    await catalog.query(
      'INSERT INTO events (event_id, venue_id, title, category, price_from_cents, published) VALUES ($1,$2,$3,$4,$5,true)',
      [id(event.evento_id), id(event.local_id), event.nome, 'Avaliação', price],
    );
    await catalog.query(
      'INSERT INTO sessions (session_id, event_id, venue_id, starts_at, price_cents, inventory_ready) VALUES ($1,$2,$3,$4,$5,true)',
      [
        id(event.evento_id + ':session'),
        id(event.evento_id),
        id(event.local_id),
        event.data,
        price,
      ],
    );
    const seats = venue.setores.flatMap((section) =>
      section.assentos.map((label) => {
        const parts = label.split('-');
        return {
          seatId: id(label),
          section: section.setor,
          row: parts.at(-2),
          number: parts.at(-1),
          priceCents: section.preco,
        };
      }),
    );
    await reservations.query(
      `INSERT INTO seats (session_id, seat_id, section, seat_row, seat_number, price_cents)
      SELECT $1, "seatId", section, "row", number, "priceCents"
      FROM jsonb_to_recordset($2::jsonb) AS s("seatId" uuid, section text, "row" text, number text, "priceCents" integer)`,
      [id(event.evento_id + ':session'), JSON.stringify(seats)],
    );
    total += seats.length;
  }
  await catalog.query('UPDATE catalog_revision SET revision = revision + 1');
  await reservations.query('COMMIT');
  await catalog.query('COMMIT');
  console.log(
    `Massa oficial: ${data.eventos.length} eventos, ${total} lugares por sessão; preços e IDs externos preservados.`,
  );
} finally {
  await Promise.all([catalog.end(), reservations.end()]);
}
