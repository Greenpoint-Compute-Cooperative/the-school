// Shared helpers for every page: API client, page frame, small renderers.
export const $ = (sel, root = document) => root.querySelector(sel);
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const money = (cents) => (cents ? '$' + (cents % 100 ? (cents / 100).toFixed(2) : cents / 100) : 'Free');
export const dollars = (cents) => '$' + (cents % 100 ? (cents / 100).toFixed(2) : cents / 100);
export const qs = new URLSearchParams(location.search);

export async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch('/api' + path, {
    method, credentials: 'same-origin',
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) {
    const err = new Error(data?.error?.message || `Something went wrong (${res.status}).`);
    err.code = data?.error?.code; err.status = res.status; err.details = data?.error?.details;
    throw err;
  }
  return data;
}

// "2026-12-01T19:00:00-05:00" -> pieces, read straight off the New York wall clock (no timezone maths in the browser).
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const dayKey = (local) => local.slice(0, 10);
export function clock(local) {
  const h = +local.slice(11, 13), m = local.slice(14, 16);
  return `${((h + 11) % 12) + 1}${m === '00' ? '' : ':' + m} ${h < 12 ? 'AM' : 'PM'}`;
}
export function dayParts(key) {
  const [y, mo, d] = key.split('-').map(Number);
  const wd = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
  return { weekday: DAYS[wd], month: MONTHS[mo - 1], day: d, label: `${DAYS[wd]}, ${MONTHS[mo - 1]} ${d}` };
}
export function nyToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
}
export function addDays(key, n) {
  const [y, mo, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d + n)).toISOString().slice(0, 10);
}
export const initials = (name) => (name || '?').split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
export const sample = (x) => (x?.is_sample ? '<span class="sample-flag">Sample</span>' : '');
export const kindLabel = { one_time: 'One evening', series: 'Series', recurring: 'Weekly' };

export function avatar(p, cls = '') {
  return p?.photo_url
    ? `<img class="avatar ${cls}" src="${esc(p.photo_url)}" alt="">`
    : `<span class="avatar ${cls}" aria-hidden="true">${esc(initials(p?.display_name))}</span>`;
}

export function seats(n, soldOut) {
  if (soldOut || n === 0) return '<span class="chip warn">Full</span>';
  if (n != null && n <= 5) return `<span class="chip warn">${n} left</span>`;
  return n != null ? `<span class="chip">${n} seats</span>` : '';
}

export function classCard(c) {
  const n = c.next_session;
  return `<a class="class-card" href="/classes/${esc(c.slug)}/">
    <div class="stack">
      <div class="row between"><span class="label">${esc(c.program?.name || '')}</span>${sample(c)}</div>
      <h3>${esc(c.title)}</h3>
      <p class="soft">${esc(c.summary || '')}</p>
    </div>
    <div class="stack">
      <div class="row"><span class="chip">${kindLabel[c.kind] || ''}</span>${c.room ? `<span class="chip">${esc(c.room.name)} · ${esc(c.room.floor_label)}</span>` : ''}${seats(c.seats_left, c.sold_out)}</div>
      <div class="row between" style="align-items:end">
        <div><div class="label">${n ? esc(n.local) : 'Dates to come'}</div><div class="soft" style="font-size:14px">with ${esc(c.instructor?.display_name || '')}</div></div>
        <div class="price">${money(c.price_cents)}${c.price_cents ? `<small> ${c.pricing === 'whole_series' ? 'series' : 'each'}</small>` : ''}</div>
      </div>
    </div></a>`;
}

// One row in a day's list. `s` is a session from /api/sessions.
export function slotRow(s) {
  const c = s.class;
  return `<a class="slot" href="/classes/${esc(c.slug)}/">
    <time><b>${clock(s.starts_local)}</b>to ${clock(s.ends_local)}</time>
    <div><div class="t">${esc(c.title)} ${sample(c)}</div>
      <div class="soft" style="font-size:14px">${esc(c.instructor?.display_name || '')} · ${esc(s.room?.name || 'Room to come')}${s.room ? ', ' + esc(s.room.floor_label.toLowerCase()) : ''} · ${esc(c.program?.name || '')}</div></div>
    <div class="row"><span class="chip ${c.price_cents ? '' : 'green'}">${money(c.price_cents)}</span>${seats(s.seats_left)}</div></a>`;
}

const NAV = [['/#programs', 'Programs'], ['/classes/', 'Classes'], ['/calendar/', 'Calendar'], ['/teachers/', 'Teachers'], ['/requests/', 'Ask for a class'], ['/teach/', 'Teach']];
export function frame() {
  const path = location.pathname;
  const head = document.createElement('header');
  head.className = 'nav';
  head.innerHTML = `<a class="brand" href="/"><i></i>The School <span class="mono" style="font-weight:500">Classes</span></a>
    <nav aria-label="Main">${NAV.map(([h, t]) => `<a href="${h}" ${path.startsWith(h) ? 'aria-current="page"' : ''}>${t}</a>`).join('')}
    <a class="cta" href="/account/" id="nav-account">Sign in</a></nav>`;
  const wrap = $('.wrap');
  wrap.prepend(head);
  const foot = document.createElement('footer');
  foot.className = 'card foot';
  foot.innerHTML = `<div class="stack"><b>The School</b><span class="soft">29 Nassau Ave, Brooklyn, NY</span></div>
    <div class="row mono"><a href="https://theschool.nyc">theschool.nyc</a><a href="/api/calendar.ics">Calendar feed</a><a href="/agents/">For agents</a><a href="/account/">Account</a></div>`;
  wrap.append(foot);
  api('/me').then((me) => { if (me.user) $('#nav-account').textContent = me.can_review ? 'Account · Review' : 'Account'; }).catch(() => {});
}

// Wire a <form>: collect fields, call fn(values), show errors beside the submit button.
export function onSubmit(form, fn) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = form.querySelector('[type=submit]');
    let msg = form.querySelector('.form-msg');
    if (!msg) { msg = document.createElement('p'); msg.className = 'form-msg'; btn.after(msg); }
    msg.textContent = ''; msg.className = 'form-msg';
    btn.disabled = true;
    try {
      const v = Object.fromEntries(new FormData(form).entries());
      for (const k of Object.keys(v)) if (v[k] === '') delete v[k];
      const out = await fn(v);
      if (typeof out === 'string') { msg.textContent = out; msg.className = 'form-msg note'; }
    } catch (err) { msg.textContent = err.message; msg.className = 'form-msg error'; }
    btn.disabled = false;
  });
}
