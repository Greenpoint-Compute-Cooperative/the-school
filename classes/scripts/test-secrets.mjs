// Copies the sandbox Stripe key and admin emails from api/.dev.vars to the test Worker's secrets, without printing them.
// Run from api/: node ../scripts/test-secrets.mjs [EXTRA_NAME=value ...]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const vars = Object.fromEntries(fs.readFileSync('.dev.vars', 'utf8').split(/\r?\n/).filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]));
if (!/^sk_test_/.test(vars.STRIPE_SECRET_KEY || '')) throw new Error('refusing: STRIPE_SECRET_KEY is not a sandbox key');
const out = { STRIPE_SECRET_KEY: vars.STRIPE_SECRET_KEY, ADMIN_EMAILS: (vars.ADMIN_EMAILS || '').split(',').map((s) => s.trim()).filter((s) => s && !s.endsWith('@example.com')).join(',') };
for (const a of process.argv.slice(2)) out[a.slice(0, a.indexOf('='))] = a.slice(a.indexOf('=') + 1);
const f = path.join(os.tmpdir(), `secrets-${process.pid}.json`);
fs.writeFileSync(f, JSON.stringify(out));
const r = spawnSync('npx', ['wrangler', 'secret', 'bulk', f, '--config', 'wrangler.test.jsonc'], { stdio: 'inherit', shell: process.platform === 'win32' });
fs.unlinkSync(f);
process.exit(r.status ?? 1);
