// Sandbox check: a teacher starts Stripe onboarding, then we try a booking.
// Usage: node scripts/stripe-try.mjs [onboard|status|book] [email]
const B = process.env.BASE_URL || 'http://localhost:8791';
const step = process.argv[2] || 'onboard';
const email = process.argv[3] || 'otto.brassbell@example.com';
const j = async (p, o = {}) => { const r = await fetch(B + p, { ...o, signal: AbortSignal.timeout(30000) }); return { s: r.status, d: await r.json().catch(() => null) }; };
async function login(e) {
  const { d } = await j('/api/auth/request-link', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: e }) });
  const r = await fetch(d.dev_link, { redirect: 'manual' });
  return r.headers.get('set-cookie').split(';')[0];
}
const cookie = await login(email);
if (step === 'onboard') console.log(JSON.stringify(await j('/api/me/stripe/onboard', { method: 'POST', headers: { cookie } }), null, 1));
if (step === 'status') console.log(JSON.stringify(await j('/api/me/stripe/status', { headers: { cookie } }), null, 1));
if (step === 'book') {
  const b = await j('/api/bookings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session_id: process.argv[4] || 'ses_sample_coding_2', name: 'Sandbox Buyer', email: 'buyer@example.com', quantity: 1 }) });
  console.log(JSON.stringify(b, null, 1));
}
