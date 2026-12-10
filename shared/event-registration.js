import { isUtcTimestamp, requireValue } from './contracts.js';

function text(value, label, max) {
  requireValue(
    typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max,
    `Revise ${label}.`,
  );
  return value.trim();
}

export function validateEventRegistration(body) {
  const title = text(body.title, 'o título', 160);
  const description = text(body.description, 'a descrição', 5000);
  const category = text(body.category, 'a categoria', 80);
  requireValue(body.venue && typeof body.venue === 'object', 'Informe o local.');
  const venue = {
    name: text(body.venue.name, 'o nome do local', 160),
    city: text(body.venue.city, 'a cidade', 120),
    address: text(body.venue.address, 'o endereço', 300),
  };
  requireValue(
    Array.isArray(body.sessions) && body.sessions.length > 0 && body.sessions.length <= 10,
    'Informe de 1 a 10 sessões.',
  );
  const sessions = body.sessions.map((session) => {
    requireValue(
      isUtcTimestamp(session.startsAt) && Date.parse(session.startsAt) > Date.now(),
      'A sessão deve ter uma data futura em ISO UTC.',
    );
    requireValue(
      Number.isSafeInteger(session.priceCents) &&
        session.priceCents > 0 &&
        session.priceCents <= 10000000,
      'Informe o preço em centavos, entre 1 e 10000000.',
    );
    requireValue(
      Array.isArray(session.sections) &&
        session.sections.length > 0 &&
        session.sections.length <= 20,
      'Informe os setores.',
    );
    const sections = session.sections.map((section) => {
      const name = text(section.name, 'o nome do setor', 60);
      requireValue(
        Number.isInteger(section.rows) && section.rows > 0 && section.rows <= 100,
        'Informe de 1 a 100 fileiras.',
      );
      requireValue(
        Number.isInteger(section.seatsPerRow) &&
          section.seatsPerRow > 0 &&
          section.seatsPerRow <= 100,
        'Informe de 1 a 100 lugares por fileira.',
      );
      return { name, rows: section.rows, seatsPerRow: section.seatsPerRow };
    });
    requireValue(
      new Set(sections.map((section) => section.name)).size === sections.length,
      'Não repita setores na mesma sessão.',
    );
    requireValue(
      sections.reduce((sum, section) => sum + section.rows * section.seatsPerRow, 0) <= 1000,
      'Cada sessão permite até 1000 lugares.',
    );
    return {
      startsAt: new Date(session.startsAt).toISOString(),
      priceCents: session.priceCents,
      sections,
    };
  });
  return { title, description, category, venue, sessions };
}
