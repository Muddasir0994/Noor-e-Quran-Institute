// Tiny key/value layer over a Supabase (PostgREST) table, used to persist the
// WhatsApp session, the message store and backups so they survive restarts
// on hosts with an ephemeral disk (e.g. Render free).
//
// Table (created once in the Supabase SQL editor):
//   create table if not exists public.wa_panel_store (
//     key text primary key,
//     value jsonb not null,
//     updated_at timestamptz not null default now()
//   );
//
// Configured through env: SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY.
// When not configured, isSupabaseConfigured() is false and callers fall back
// to local files.

const TABLE = 'wa_panel_store';

export function isSupabaseConfigured(): boolean {
  return !!(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
}

function baseUrl(): string {
  return (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
}

async function rest(pathAndQuery: string, init: RequestInit = {}): Promise<any> {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const res = await fetch(`${baseUrl()}/rest/v1/${pathAndQuery}`, {
    ...init,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Supabase ${res.status}: ${body.slice(0, 200)}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

export async function kvGet(key: string): Promise<any | null> {
  const rows = await rest(`${TABLE}?key=eq.${encodeURIComponent(key)}&select=value`);
  return Array.isArray(rows) && rows.length ? rows[0].value : null;
}

// WhatsApp message text can contain lone UTF-16 surrogates (broken emoji
// sequences). JSON.stringify passes them through raw, and Postgres jsonb
// rejects the body, so PostgREST answers 400 PGRST102 "Empty or invalid
// json" and the whole save fails (seen live 2026-12-01: one poisoned shard
// failed every save attempt all night). Replace lone surrogates with
// U+FFFD before anything is sent.
function sanitizeForJson(v: any): any {
  if (typeof v === 'string') {
    return v.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
  }
  if (Array.isArray(v)) return v.map(sanitizeForJson);
  if (v && typeof v === 'object') {
    const out: Record<string, any> = {};
    for (const [k, val] of Object.entries(v)) out[k] = sanitizeForJson(val);
    return out;
  }
  return v;
}

export async function kvSet(key: string, value: any): Promise<void> {
  try {
    await rest(TABLE, {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates' },
      body: JSON.stringify([{ key, value: sanitizeForJson(value), updated_at: new Date().toISOString() }]),
    });
  } catch (e: any) {
    throw new Error(`${e.message} (key=${key})`);
  }
}

export async function kvDelete(key: string): Promise<void> {
  await rest(`${TABLE}?key=eq.${encodeURIComponent(key)}`, { method: 'DELETE' });
}

export async function kvList(prefix: string): Promise<Array<{ key: string; value: any }>> {
  const rows = await rest(
    `${TABLE}?key=like.${encodeURIComponent(prefix + '*')}&select=key,value&order=key.asc`);
  return Array.isArray(rows) ? rows : [];
}

// Paged variant: keeps every response small even when a prefix covers a lot
// of data (the sharded message store is hundreds of rows).
export async function kvListPaged(prefix: string, offset: number, limit: number): Promise<Array<{ key: string; value: any }>> {
  const rows = await rest(
    `${TABLE}?key=like.${encodeURIComponent(prefix + '*')}&select=key,value&order=key.asc&limit=${limit}&offset=${offset}`);
  return Array.isArray(rows) ? rows : [];
}

// Keys only (no values): for listing names without pulling large payloads.
export async function kvListKeys(prefix: string): Promise<string[]> {
  const rows = await rest(
    `${TABLE}?key=like.${encodeURIComponent(prefix + '*')}&select=key&order=key.asc`);
  return Array.isArray(rows) ? rows.map((r: any) => r.key) : [];
}
