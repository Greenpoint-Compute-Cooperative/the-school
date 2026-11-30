// Thin helpers over D1 so call sites stay short. Undefined binds become NULL, booleans become 0/1.

function clean(params: unknown[]): unknown[] {
  return params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? (p ? 1 : 0) : p));
}

export function stmt(db: D1Database, sql: string, ...params: unknown[]): D1PreparedStatement {
  const s = db.prepare(sql);
  return params.length ? s.bind(...clean(params)) : s;
}

export async function all<T = Record<string, any>>(db: D1Database, sql: string, ...params: unknown[]): Promise<T[]> {
  const r = await stmt(db, sql, ...params).all<T>();
  return r.results ?? [];
}

export async function first<T = Record<string, any>>(db: D1Database, sql: string, ...params: unknown[]): Promise<T | null> {
  return (await stmt(db, sql, ...params).first<T>()) ?? null;
}

/** Run a write; returns the number of rows changed. */
export async function run(db: D1Database, sql: string, ...params: unknown[]): Promise<number> {
  const r = await stmt(db, sql, ...params).run();
  return r.meta?.changes ?? 0;
}
