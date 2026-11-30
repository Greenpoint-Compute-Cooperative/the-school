// Registers the test site's webhook address in the Stripe sandbox and stores its signing secret on the test Worker.
// Run from api/: node ../scripts/test-webhook.mjs https://<test-site>
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const base = process.argv[2];
const key = fs.readFileSync('.dev.vars', 'utf8').match(/^STRIPE_SECRET_KEY=(.+)$/m)?.[1].trim();
if (!base || !/^sk_test_/.test(key || '')) throw new Error('need a base URL and a sandbox key');
const url = base.replace(/\/+$/, '') + '/api/stripe/webhook';
const h = { authorization: `Bearer ${key}`, 'content-type': 'application/x-www-form-urlencoded' };
const list = await (await fetch('https://api.stripe.com/v1/webhook_endpoints?limit=100', { headers: h })).json();
for (const e of list.data || []) if (e.url === url) await fetch(`https://api.stripe.com/v1/webhook_endpoints/${e.id}`, { method: 'DELETE', headers: h });
const body = new URLSearchParams({ url, connect: 'false' });
['checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.expired', 'checkout.session.async_payment_failed', 'account.updated'].forEach((e, i) => body.set(`enabled_events[${i}]`, e));
const made = await (await fetch('https://api.stripe.com/v1/webhook_endpoints', { method: 'POST', headers: h, body })).json();
if (!made.secret) throw new Error('Stripe said: ' + JSON.stringify(made.error || made).slice(0, 300));
const f = path.join(os.tmpdir(), `wh-${process.pid}.json`);
fs.writeFileSync(f, JSON.stringify({ STRIPE_WEBHOOK_SECRET: made.secret }));
const r = spawnSync('npx', ['wrangler', 'secret', 'bulk', f, '--config', 'wrangler.test.jsonc'], { stdio: 'inherit', shell: process.platform === 'win32' });
fs.unlinkSync(f);
console.log('webhook', made.id, made.status, made.enabled_events.length, 'events');
process.exit(r.status ?? 1);
