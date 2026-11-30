// Lifts room info and footprints out of a saved copy of theschool.nyc/floorplan.html
import fs from 'node:fs';
const src = fs.readFileSync(process.argv[2], 'utf8');
function grab(marker) {
  const i = src.indexOf(marker);
  if (i < 0) throw new Error('missing ' + marker);
  const start = src.indexOf('{', i);
  let depth = 0, inStr = null;
  for (let j = start; j < src.length; j++) {
    const c = src[j];
    if (inStr) { if (c === '\\') j++; else if (c === inStr) inStr = null; continue; }
    if (c === '"' || c === "'" || c === '`') { inStr = c; continue; }
    if (c === '{') depth++;
    if (c === '}' && --depth === 0) return src.slice(start, j + 1);
  }
}
const rooms = new Function('return (' + grab('const rooms =') + ')')();
const layouts = new Function('return (' + grab('const layouts =') + ')')();
const out = { source: 'theschool.nyc/floorplan.html', floors: [
  { id: '2', name: 'Second Floor', subtitle: 'The Cells' },
  { id: '1', name: 'First Floor', subtitle: 'The Commons' },
  { id: 'LL', name: 'Lower Level', subtitle: 'The Works' },
  { id: 'R', name: 'Roof', subtitle: 'The Crown' } ], rooms: {}, layouts };
for (const [id, r] of Object.entries(rooms)) { const { renders, ...rest } = r; out.rooms[id] = rest; }
fs.writeFileSync(process.argv[3], JSON.stringify(out, null, 1));
const sample = Object.entries(out.rooms)[0];
console.log(Object.keys(out.rooms).length, 'rooms;', Object.entries(layouts).map(([f, a]) => f + ':' + a.length).join(' '));
console.log(JSON.stringify(sample).slice(0, 500));
for (const f of Object.keys(layouts)) { const a = layouts[f]; const xs = a.filter(s=>s.w).map(s => s.x + s.w), ys = a.filter(s=>s.h).map(s => s.y + s.h); console.log(f, 'extent', Math.max(...xs), Math.max(...ys), 'types', [...new Set(a.map(s => s.type || (s.points ? 'poly' : 'room')))].join(',')); }
console.log(JSON.stringify(layouts.R).slice(0, 400));
console.log(Object.keys(out.rooms).join(' '));
