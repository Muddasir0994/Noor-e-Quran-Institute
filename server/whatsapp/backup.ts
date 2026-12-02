// Backup + state storage for the WhatsApp panel.
//
// A StateProvider abstracts where the live session and message store live:
// local files (default) or Supabase (registered by wa.ts when configured).
// Backups are snapshots of {auth files, message store}; they are written to
// the local backups folder AND, when Supabase is configured, to the
// wa_panel_store table, so they survive hosts with an ephemeral disk.
import fs from 'fs';
import path from 'path';
import { isSupabaseConfigured, kvGet, kvSet, kvDelete, kvList } from './store';
// Backup listing reads small 'backupmeta:' rows (v11) instead of pulling
// every backup's full payload just to show its name and date.

export const WA_DATA_DIR = process.env.WA_DATA_DIR || path.join(process.cwd(), 'data', 'whatsapp');
export const AUTH_DIR = path.join(WA_DATA_DIR, 'auth');
export const MSG_FILE = path.join(WA_DATA_DIR, 'messages.json');
export const BACKUP_DIR = path.join(WA_DATA_DIR, 'backups');
const KEEP = 10; // keep the last 10 snapshots

export interface StateProvider {
  snapshotAuth(): Promise<Record<string, string>>;
  restoreAuth(files: Record<string, string>): Promise<void>;
  readStore(): Promise<string | null>;
  writeStore(content: string | null): Promise<void>;
}

const fileProvider: StateProvider = {
  async snapshotAuth() {
    const out: Record<string, string> = {};
    if (fs.existsSync(AUTH_DIR)) {
      for (const name of fs.readdirSync(AUTH_DIR)) {
        const p = path.join(AUTH_DIR, name);
        if (fs.statSync(p).isFile()) out[name] = fs.readFileSync(p, 'utf8');
      }
    }
    return out;
  },
  async restoreAuth(files) {
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(AUTH_DIR, path.basename(name)), content);
    }
  },
  async readStore() {
    try { return fs.readFileSync(MSG_FILE, 'utf8'); } catch { return null; }
  },
  async writeStore(content) {
    fs.mkdirSync(WA_DATA_DIR, { recursive: true });
    if (content == null) { try { fs.unlinkSync(MSG_FILE); } catch { /* ignore */ } }
    else fs.writeFileSync(MSG_FILE, content);
  },
};

let provider: StateProvider = fileProvider;
export function registerStateProvider(p: StateProvider): void { provider = p; }
export function getStateProvider(): StateProvider { return provider; }

// ---------- backups ----------
export interface BackupInfo { name: string; createdAt: string | null; reason: string | null }
export interface BackupRecord { createdAt: string; reason: string; auth: Record<string, string>; messages: string | null }

// v11.9: timestamp of the last completed backup (see makeBackup guard).
// Starts at boot time so the first post-boot 'connected' backup is also
// skipped: right after a restart the store is at its largest and the
// flood is running, the worst moment for a whole-store read.
let lastBackupAt = Date.now();

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

function writeDiskBackup(name: string, rec: BackupRecord): void {
  const dir = path.join(BACKUP_DIR, name);
  fs.mkdirSync(path.join(dir, 'auth'), { recursive: true });
  for (const [file, content] of Object.entries(rec.auth)) {
    fs.writeFileSync(path.join(dir, 'auth', path.basename(file)), content);
  }
  if (rec.messages != null) fs.writeFileSync(path.join(dir, 'messages.json'), rec.messages);
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ createdAt: rec.createdAt, reason: rec.reason }, null, 2));
}

function readDiskBackup(name: string): BackupRecord | null {
  const dir = path.join(BACKUP_DIR, path.basename(name));
  if (!fs.existsSync(dir)) return null;
  const auth: Record<string, string> = {};
  const authDir = path.join(dir, 'auth');
  if (fs.existsSync(authDir)) {
    for (const f of fs.readdirSync(authDir)) auth[f] = fs.readFileSync(path.join(authDir, f), 'utf8');
  }
  let meta: any = {};
  try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')); } catch { /* ignore */ }
  let messages: string | null = null;
  try { messages = fs.readFileSync(path.join(dir, 'messages.json'), 'utf8'); } catch { /* ignore */ }
  return { createdAt: meta.createdAt || '', reason: meta.reason || '', auth, messages };
}

export async function makeBackup(reason: string = 'manual'): Promise<string | null> {
  // v11.11 (user order 2026-12-02): backups snapshot the message store, which
  // is no longer persisted. Disabled for every reason — the live session auth
  // is already persisted on every creds update, which is what keeps the
  // panel logged in. Old backups remain listed/downloadable/restorable.
  return null;
  // v11.9: 'connected'/'creds' backups each read the WHOLE store and write
  // it back as one giant row. During the 2026-12-01 crash loop that ran
  // every ~2 min and helped OOM the 512 MB instance. At most one such
  // backup per 30 min; manual/auto (6-hourly) backups are unaffected.
  if ((reason === 'connected' || reason === 'creds') && Date.now() - lastBackupAt < 30 * 60 * 1000) return null;
  const auth = await provider.snapshotAuth();
  const messages = await provider.readStore();
  if (!Object.keys(auth).length && messages == null) return null;
  const name = `${stamp()}_${reason}`;
  const rec: BackupRecord = { createdAt: new Date().toISOString(), reason, auth, messages };
  try { writeDiskBackup(name, rec); } catch (e: any) { console.error('[whatsapp] disk backup failed:', e.message); }
  if (isSupabaseConfigured()) {
    try { await kvSet(`backup:${name}`, rec); } catch (e: any) { console.error('[whatsapp] supabase backup failed:', e.message); }
    try { await kvSet(`backupmeta:${name}`, { createdAt: rec.createdAt, reason: rec.reason }); } catch { /* listing falls back */ }
  }
  await prune();
  lastBackupAt = Date.now();
  return name;
}

export async function listBackups(): Promise<BackupInfo[]> {
  const byName = new Map<string, BackupInfo>();
  if (fs.existsSync(BACKUP_DIR)) {
    for (const e of fs.readdirSync(BACKUP_DIR, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      let meta: any = {};
      try { meta = JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, e.name, 'meta.json'), 'utf8')); } catch { /* ignore */ }
      byName.set(e.name, { name: e.name, createdAt: meta.createdAt || null, reason: meta.reason || null });
    }
  }
  if (isSupabaseConfigured()) {
    try {
      const metas = await kvList('backupmeta:');
      if (metas.length) {
        for (const row of metas) {
          const name = row.key.slice('backupmeta:'.length);
          const v: any = row.value || {};
          if (!byName.has(name)) byName.set(name, { name, createdAt: v.createdAt || null, reason: v.reason || null });
        }
      } else {
        // Legacy backups (written before meta rows existed): one heavy pass.
        for (const row of await kvList('backup:')) {
          const name = row.key.slice('backup:'.length);
          const v: any = row.value || {};
          if (!byName.has(name)) byName.set(name, { name, createdAt: v.createdAt || null, reason: v.reason || null });
        }
      }
    } catch (e: any) { console.error('[whatsapp] supabase backup list failed:', e.message); }
  }
  return [...byName.values()].sort((a, b) => (a.name < b.name ? 1 : -1));
}

export async function getBackup(name: string): Promise<BackupRecord | null> {
  if (isSupabaseConfigured()) {
    try {
      const rec = await kvGet(`backup:${path.basename(name)}`);
      if (rec) return rec as BackupRecord;
    } catch { /* fall through to disk */ }
  }
  return readDiskBackup(name);
}

async function prune(): Promise<void> {
  const all = await listBackups();
  for (const old of all.slice(KEEP)) {
    fs.rmSync(path.join(BACKUP_DIR, old.name), { recursive: true, force: true });
    if (isSupabaseConfigured()) { try { await kvDelete(`backup:${old.name}`); await kvDelete(`backupmeta:${old.name}`); } catch { /* ignore */ } }
  }
}

// Restore replaces the live auth + message store with a snapshot.
// The WhatsApp connection must be restarted afterwards to use it.
export async function restoreBackup(name: string): Promise<void> {
  const rec = await getBackup(name);
  if (!rec) throw new Error('backup not found');
  await provider.restoreAuth(rec.auth);
  await provider.writeStore(rec.messages);
}

let credsTimer: NodeJS.Timeout | null = null;
// Debounced snapshot shortly after credentials change (new pairing, key rotation).
export function backupSoon(): void {
  if (credsTimer) return;
  credsTimer = setTimeout(() => {
    credsTimer = null;
    makeBackup('creds').catch(e => console.error('[whatsapp] creds backup failed:', e.message));
  }, 30 * 1000);
  credsTimer.unref();
}

export function startAutoBackup(): void {
  const timer = setInterval(() => {
    makeBackup('auto').catch(e => console.error('[whatsapp] auto backup failed:', e.message));
  }, 6 * 60 * 60 * 1000);
  timer.unref();
}
