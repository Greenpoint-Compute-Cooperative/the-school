import { badRequest } from './errors.ts';

export type Obj = Record<string, unknown>;

export function asObject(v: unknown): Obj {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw badRequest('invalid_body', 'Expected a JSON object.');
  return v as Obj;
}

const present = (v: unknown) => v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '');

interface StrOpts {
  min?: number;
  max?: number;
}

export function optStr(o: Obj, k: string, opts: StrOpts = {}): string | undefined {
  const v = o[k];
  if (!present(v)) return undefined;
  if (typeof v !== 'string') throw badRequest('invalid_field', `${k} must be text.`, { field: k });
  const s = v.trim();
  const max = opts.max ?? 2000;
  if (s.length > max) throw badRequest('invalid_field', `${k} is too long (max ${max} characters).`, { field: k });
  if (opts.min && s.length < opts.min) throw badRequest('invalid_field', `${k} is too short (min ${opts.min} characters).`, { field: k });
  return s;
}

export function reqStr(o: Obj, k: string, opts: StrOpts = {}): string {
  const s = optStr(o, k, opts);
  if (s === undefined) throw badRequest('missing_field', `${k} is required.`, { field: k });
  return s;
}

export function optInt(o: Obj, k: string, min: number, max: number): number | undefined {
  const v = o[k];
  if (!present(v)) return undefined;
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) {
    throw badRequest('invalid_field', `${k} must be a whole number from ${min} to ${max}.`, { field: k });
  }
  return n;
}

export function reqInt(o: Obj, k: string, min: number, max: number): number {
  const n = optInt(o, k, min, max);
  if (n === undefined) throw badRequest('missing_field', `${k} is required.`, { field: k });
  return n;
}

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]+$/;

export function normEmail(v: unknown, k = 'email'): string {
  if (typeof v !== 'string' || !EMAIL_RE.test(v.trim()) || v.trim().length > 254) {
    throw badRequest('invalid_email', `${k} must be a valid email address.`, { field: k });
  }
  return v.trim().toLowerCase();
}

export function reqEmail(o: Obj, k = 'email'): string {
  if (!present(o[k])) throw badRequest('missing_field', `${k} is required.`, { field: k });
  return normEmail(o[k], k);
}

export function optUrl(o: Obj, k: string): string | null | undefined {
  const v = o[k];
  if (v === null) return null;
  if (!present(v)) return undefined;
  return checkUrl(v, k);
}

export function checkUrl(v: unknown, k: string): string {
  if (typeof v !== 'string' || v.length > 500) throw badRequest('invalid_url', `${k} must be a URL.`, { field: k });
  let u: URL;
  try {
    u = new URL(v.trim());
  } catch {
    throw badRequest('invalid_url', `${k} must be a full http(s) URL.`, { field: k });
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw badRequest('invalid_url', `${k} must start with http:// or https://.`, { field: k });
  return u.toString();
}

export function optUrlList(o: Obj, k: string, maxItems = 8): string[] | undefined {
  const v = o[k];
  if (!present(v)) return undefined;
  const list = typeof v === 'string' ? v.split(/[\s,]+/).filter(Boolean) : v;
  if (!Array.isArray(list) || list.length > maxItems) throw badRequest('invalid_field', `${k} must be a list of at most ${maxItems} URLs.`, { field: k });
  return list.map((x, i) => checkUrl(x, `${k}[${i}]`));
}

export function optTags(o: Obj, k: string): string[] | undefined {
  const v = o[k];
  if (!present(v)) return undefined;
  const list = typeof v === 'string' ? v.split(',') : v;
  if (!Array.isArray(list) || list.length > 10) throw badRequest('invalid_field', `${k} must be a list of at most 10 tags.`, { field: k });
  const out = list.map((t) => {
    if (typeof t !== 'string') throw badRequest('invalid_field', `${k} must contain text tags.`, { field: k });
    return t.trim().toLowerCase().slice(0, 30);
  });
  return [...new Set(out.filter(Boolean))];
}

export function oneOf<T extends string>(o: Obj, k: string, values: readonly T[], fallback?: T): T {
  const v = o[k];
  if (!present(v)) {
    if (fallback !== undefined) return fallback;
    throw badRequest('missing_field', `${k} is required (one of ${values.join(', ')}).`, { field: k });
  }
  if (typeof v !== 'string' || !values.includes(v as T)) throw badRequest('invalid_field', `${k} must be one of ${values.join(', ')}.`, { field: k });
  return v as T;
}

export function optTime(v: unknown, k: string): Date | undefined {
  if (!present(v)) return undefined;
  const ms = Date.parse(String(v));
  if (Number.isNaN(ms)) throw badRequest('invalid_time', `${k} must be an ISO date or time.`, { field: k });
  return new Date(ms);
}
