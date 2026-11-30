// Dev check: pages respond, and print trimmed shapes of the signed-in endpoints.
const B = process.argv[2] || 'http://127.0.0.1:8791';
const t = (v) => Array.isArray(v) ? (v.length ? [t(v[0]), '…x' + v.length] : [])
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, t(x)]))
  : typeof v === 'string' && v.length > 40 ? v.slice(0, 40) + '…' : v;
const j = async (p, o = {}) => { const r = await fetch(B + p, { ...o, signal: AbortSignal.timeout(15000) }); return { s: r.status, d: await r.json().catch(() => null), r }; };
async function login(email) {
  const { d } = await j('/api/auth/request-link', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email }) });
  const r = await fetch(d.dev_link, { redirect: 'manual' });
  return r.headers.get('set-cookie').split(';')[0];
}
for (const p of ['/', '/classes/', '/classes/sample-coding/', '/teachers/otto-brassbell/', '/calendar/', '/teach/', '/requests/', '/agents/', '/booking/', '/account/', '/account/review/', '/app.js', '/data/building.json']) {
  const r = await fetch(B + p, { signal: AbortSignal.timeout(15000) });
  console.log(r.status, p, (await r.text()).length);
}
const otto = await login('otto.brassbell@example.com'), admin = await login('admin@example.com');
const show = async (label, p, cookie) => console.log(label, JSON.stringify(t((await j(p, { headers: { cookie } })).d)));
await show('ME-CLASSES', '/api/me/classes', otto);
await show('STRIPE', '/api/me/stripe/status', otto);
await show('MY-BOOKINGS', '/api/me/bookings', otto);
await show('ROSTER', '/api/me/classes/cls_sample_coding/roster', otto);
await show('ADMIN-ME', '/api/me', admin);
await show('APPS', '/api/admin/applications', admin);
await show('ADMIN-CLASSES', '/api/admin/classes?status=all', admin);
await show('SUMMARY', '/api/admin/summary', admin);
await show('ADMIN-PROGRAMS', '/api/admin/programs', admin);
const b = await j('/api/bookings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session_id: 'ses_sample_coding_2', name: 'Test Person', email: 't@example.com', quantity: 1 }) });
console.log('BOOK', b.s, JSON.stringify(t(b.d)));
if (b.d?.booking_id) {
  await show('BOOKING', `/api/bookings/${b.d.booking_id}?token=${b.d.token}`);
  await j(`/api/bookings/${b.d.booking_id}/cancel?token=${b.d.token}`, { method: 'POST' });
}
