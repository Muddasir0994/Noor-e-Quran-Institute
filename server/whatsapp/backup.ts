// Backup manager for the WhatsApp panel: rotating snapshots of the WhatsApp
// session (Baileys auth state) and the message store, so a lost or corrupt
// session can be rolled back without scanning a QR code again (as long as
// WhatsApp has not logged the session out server-side).
import fs from 'fs';
import path from 'path';

export const WA_DATA_DIR = process.env.WA_DATA_DIR || path.join(process.cwd(), 'data', 'whatsapp');
export const AUTH_DIR = path.join(WA_DATA_DIR, 'auth');
export const MSG_FILE = path.join(WA_DATA_DIR, 'messages.json');
export const BACKUP_DIR = path.join(WA_DATA_DIR, 'backups');
const KEEP = 10; // keep the last 10 snapshots

function copyDir(src: string, dst: string): void {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

export interface BackupInfo { name: string; createdAt: string | null; reason: string | null }

export function listBackups(): BackupInfo[] {
  if (!fs.existsSync(BACKUP_DIR)) return [];
  return fs.readdirSync(BACKUP_DIR, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => {
      let meta: any = {};
      try { meta = JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, e.name, 'meta.json'), 'utf8')); } catch { /* ignore */ }
      return { name: e.name, createdAt: meta.createdAt || null, reason: meta.reason || null };
    })
    .sort((a, b) => (a.name < b.name ? 1 : -1));
}

function prune(): void {
  for (const old of listBackups().slice(KEEP)) {
    fs.rmSync(path.join(BACKUP_DIR, old.name), { recursive: true, force: true });
  }
}

export function makeBackup(reason: string = 'manual'): string | null {
  if (!fs.existsSync(AUTH_DIR) && !fs.existsSync(MSG_FILE)) return null;
  const name = `${stamp()}_${reason}`;
  const dir = path.join(BACKUP_DIR, name);
  fs.mkdirSync(dir, { recursive: true });
  copyDir(AUTH_DIR, path.join(dir, 'auth'));
  if (fs.existsSync(MSG_FILE)) fs.copyFileSync(MSG_FILE, path.join(dir, 'messages.json'));
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ createdAt: new Date().toISOString(), reason }, null, 2));
  prune();
  return name;
}

// Restore replaces the live auth + messages with a snapshot.
// The WhatsApp connection must be restarted afterwards to use it.
export function restoreBackup(name: string): void {
  const dir = path.join(BACKUP_DIR, path.basename(name));
  if (!fs.existsSync(dir)) throw new Error('backup not found');
  const authSrc = path.join(dir, 'auth');
  if (fs.existsSync(authSrc)) {
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    copyDir(authSrc, AUTH_DIR);
  }
  const msgSrc = path.join(dir, 'messages.json');
  if (fs.existsSync(msgSrc)) fs.copyFileSync(msgSrc, MSG_FILE);
}

let credsTimer: NodeJS.Timeout | null = null;
// Debounced snapshot shortly after credentials change (new pairing, key rotation).
export function backupSoon(): void {
  if (credsTimer) return;
  credsTimer = setTimeout(() => {
    credsTimer = null;
    try { makeBackup('creds'); } catch (e: any) { console.error('[whatsapp] creds backup failed:', e.message); }
  }, 30 * 1000);
  credsTimer.unref();
}

export function startAutoBackup(): void {
  const timer = setInterval(() => {
    try { makeBackup('auto'); } catch (e: any) { console.error('[whatsapp] auto backup failed:', e.message); }
  }, 6 * 60 * 60 * 1000);
  timer.unref();
}
