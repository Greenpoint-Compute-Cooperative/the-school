// Generates migrations/0002_rooms.sql from data/rooms.json (a saved copy of https://floorplan.theschool.nyc/rooms.json).
// Usage: npm run rooms:sql            (rewrite the migration; only for a fresh database)
//        npm run rooms:sql -- --upsert (print an upsert that keeps admin-set capacities, for an existing database)
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const data = JSON.parse(readFileSync(join(root, 'data', 'rooms.json'), 'utf8')) as {
  rooms: { id: string; name: string; floorName: string; oldName?: string; floor: string; sqft?: number | null; bookable: boolean }[];
};

const q = (v: unknown) => (v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
const upsert = process.argv.includes('--upsert');
const lines = data.rooms.map((r, i) => {
  const values = `(${[r.id, r.name, r.floorName, r.oldName ?? null, r.floor, r.sqft ?? null, r.bookable ? 1 : 0, i].map(q).join(', ')})`;
  const base = `INSERT INTO rooms (id, name, floor_name, old_name, floor, sqft, bookable, sort) VALUES ${values}`;
  return upsert
    ? `${base} ON CONFLICT(id) DO UPDATE SET name = excluded.name, floor_name = excluded.floor_name, old_name = excluded.old_name, floor = excluded.floor, sqft = excluded.sqft, bookable = excluded.bookable, sort = excluded.sort;`
    : `${base};`;
});
const sql = `-- Rooms of The School (29 Nassau Ave), generated from data/rooms.json by scripts/rooms-sql.ts.\n-- Capacity is unknown for now (NULL); admins set it with PUT /api/admin/rooms/:id.\n${lines.join('\n')}\n`;
if (upsert) process.stdout.write(sql);
else {
  writeFileSync(join(root, 'migrations', '0002_rooms.sql'), sql);
  console.log(`wrote migrations/0002_rooms.sql (${data.rooms.length} rooms)`);
}
