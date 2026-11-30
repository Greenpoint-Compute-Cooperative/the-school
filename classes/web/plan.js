// The building as a line drawing: one SVG per floor, one shape per room.
// Footprints come from data/building.json (lifted from theschool.nyc/floorplan.html).
const NS = 'http://www.w3.org/2000/svg';
const OUTLINE = '28.5,2.5 131,2.5 131,237.5 2.5,237.5 2.5,170.5 28.5,170.5';
const FLOOR_LABEL = { '2': '2nd Fl', '1': '1st Fl', LL: 'Lower Level' };
const SHORT = (name) => name.replace(/\s*\(.*\)/, '').replace('Class Room ', 'Room ').replace('Mechanical Room', 'Mech');

let buildingPromise;
export function loadBuilding() {
  buildingPromise ||= fetch('/data/building.json').then((r) => r.json());
  return buildingPromise;
}

function el(tag, attrs = {}, text) {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  if (text != null) n.textContent = text;
  return n;
}

/**
 * opts.live      Map/obj roomId -> number of classes (rooms drawn green)
 * opts.now       Set of roomIds with a class happening right now (pip pulses)
 * opts.selected  roomId drawn solid
 * opts.bookable  Set of roomIds that can be chosen (others dashed); default all in the plan
 * opts.floors    which floors to draw, default ['2','1','LL']
 * opts.onPick    (roomId, room) => void
 */
export async function renderPlan(host, opts = {}) {
  const b = await loadBuilding();
  const floors = opts.floors || ['2', '1', 'LL'];
  const live = opts.live || {};
  host.classList.add('plan');
  host.classList.toggle('one', floors.length === 1);
  host.replaceChildren();
  for (const f of floors) {
    const meta = b.floors.find((x) => x.id === f);
    const fig = document.createElement('figure');
    const svg = el('svg', { viewBox: '0 0 133.5 240', role: 'group', 'aria-label': meta.name });
    svg.append(el('polygon', { class: 'outline', points: OUTLINE }));
    for (const s of b.layouts[f]) {
      const room = b.rooms[s.id];
      if (!room) continue;
      const closed = opts.bookable ? !opts.bookable.has(s.id) : s.id === 'll-mech';
      const n = Number(live[s.id] || 0);
      const g = el('g', { class: s.id === opts.selected ? 'sel' : '' });
      const rect = el('rect', {
        x: s.x, y: s.y, width: s.w, height: s.h, 'data-room': s.id,
        class: ['room', closed && 'closed', n && 'live', s.id === opts.selected && 'sel'].filter(Boolean).join(' '),
      });
      if (!closed) {
        rect.setAttribute('tabindex', '0');
        rect.setAttribute('role', 'button');
        rect.setAttribute('aria-label', `${room.oldName}, ${meta.name}${n ? `, ${n} class${n > 1 ? 'es' : ''}` : ''}`);
        const pick = () => opts.onPick && opts.onPick(s.id, room);
        rect.addEventListener('click', pick);
        rect.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
      }
      const title = el('title', {}, `${room.oldName} · ${room.newName}${room.sqft ? ` · ${room.sqft} sq ft` : ''}`);
      rect.append(title);
      g.append(rect);
      const cx = s.x + s.w / 2, cy = s.y + s.h / 2;
      const small = s.w < 30 || s.h < 22;
      g.append(el('text', { x: cx, y: cy + (small ? 1.4 : -0.6) }, small ? SHORT(room.oldName).replace('Office', 'Off.') : SHORT(room.oldName)));
      if (!small) g.append(el('text', { class: 'sub', x: cx, y: cy + 4.6 }, n ? `${n} class${n > 1 ? 'es' : ''}` : room.dims || ''));
      if (n) g.append(el('circle', { class: 'pip' + (opts.now && opts.now.has(s.id) ? ' now' : ''), cx: s.x + 4.5, cy: s.y + 4.5, r: 1.5 }));
      svg.append(g);
    }
    const cap = document.createElement('figcaption');
    cap.innerHTML = `<span class="mono" style="color:var(--ink)">${FLOOR_LABEL[f] || meta.name}</span><span class="mono">${meta.subtitle}</span>`;
    fig.append(svg, cap);
    host.append(fig);
  }
  return b;
}

export async function roomInfo(id) {
  const b = await loadBuilding();
  const r = b.rooms[id];
  if (!r) return null;
  const floor = b.floors.find((x) => x.id === r.floor);
  return { id, ...r, floorName: floor ? floor.name : '' };
}
