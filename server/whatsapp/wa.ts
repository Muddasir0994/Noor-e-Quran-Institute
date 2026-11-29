// WhatsApp connection manager built on Baileys.
// Holds ONE session for the owner's personal number. Session files live in
// data/whatsapp/auth (snapshotted by ./backup). Chats and messages are kept
// in a small JSON store so the panel survives restarts.
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import pino from 'pino';
import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  BufferJSON,
  downloadMediaMessage,
} from '@whiskeysockets/baileys';
import { AUTH_DIR, WA_DATA_DIR, makeBackup, backupSoon, registerStateProvider, getStateProvider } from './backup';
import { isSupabaseConfigured, kvGet, kvSet, kvDelete, kvList } from './store';

const MAX_PER_CHAT = 300;

export interface WaStatus { status: string; me: string | null; hasQr: boolean; lastError: string | null }
export interface ChatItem { id: string; name?: string; unreadCount?: number; lastTime?: number; lastText?: string }
export interface MsgItem { id: string; fromMe: boolean; text: string; ts: number; sender: string; status?: number; media?: boolean }
export interface ProfileInfo {
  jid: string;
  name: string;
  about: string | null;
  isGroup: boolean;
  participants?: number;
  description?: string | null;
}

// ---------- image media ----------
// Image bytes are kept OUT of the message store JSON: each picture is its own
// record under the key `media:<chatJid>:<messageId>` holding base64. That is a
// row in wa_panel_store when Supabase is configured, otherwise a file under
// data/whatsapp/media. The message record only carries `media: true`.
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const MEDIA_DIR = path.join(WA_DATA_DIR, 'media');
const mediaKey = (chatJid: string, id: string): string => `media:${chatJid}:${id}`;
const mediaPath = (key: string): string =>
  path.join(MEDIA_DIR, `${crypto.createHash('sha1').update(key).digest('hex')}.b64`);

async function readMediaRaw(chatJid: string, id: string): Promise<string | null> {
  const key = mediaKey(chatJid, id);
  try {
    if (isSupabaseConfigured()) {
      const v = await kvGet(key);
      return typeof v === 'string' && v ? v : null;
    }
    return fs.readFileSync(mediaPath(key), 'utf8') || null;
  } catch { return null; }
}

async function writeMediaRaw(chatJid: string, id: string, b64: string): Promise<void> {
  const key = mediaKey(chatJid, id);
  if (isSupabaseConfigured()) { await kvSet(key, b64); return; }
  await fs.promises.mkdir(MEDIA_DIR, { recursive: true });
  await fs.promises.writeFile(mediaPath(key), b64);
}

export async function getMedia(chatJid: string, messageId: string): Promise<Buffer | null> {
  const b64 = await readMediaRaw(chatJid, messageId);
  if (!b64) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.length ? buf : null;
}

function imageOf(msg: any): any | null {
  let m = msg?.message || {};
  for (const wrap of ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension', 'editedMessage', 'documentWithCaptionMessage']) {
    if (m[wrap]?.message) m = m[wrap].message;
  }
  return m.imageMessage || null;
}

const mediaTried = new Set<string>();
const mediaQueue: Array<{ chatJid: string; msg: any; onStored: (ok: boolean) => void }> = [];
let mediaBusy = 0;
const MEDIA_CONCURRENCY = 2;

async function storeImage(job: { chatJid: string; msg: any }): Promise<boolean> {
  const id = String(job.msg.key.id);
  const img = imageOf(job.msg);
  const declared = Number(img?.fileLength || 0);
  if (declared && declared > MAX_IMAGE_BYTES) return false;
  if (!sock || state.status !== 'connected') return false;
  if (await readMediaRaw(job.chatJid, id)) return true; // already stored
  const downloaded: any = await downloadMediaMessage(job.msg, 'buffer', {}, {
    logger: pino({ level: 'silent' }),
    reuploadRequest: sock.updateMediaMessage,
  });
  const bytes = Buffer.isBuffer(downloaded) ? downloaded : Buffer.from(downloaded || []);
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) return false;
  await writeMediaRaw(job.chatJid, id, bytes.toString('base64'));
  return true;
}

function pumpMedia(): void {
  while (mediaBusy < MEDIA_CONCURRENCY && mediaQueue.length) {
    const job = mediaQueue.shift()!;
    mediaBusy++;
    storeImage(job)
      .then(ok => job.onStored(ok))
      .catch(() => job.onStored(false))
      .finally(() => { mediaBusy--; pumpMedia(); });
  }
}

// Download an image in the background at most once per (chat, message).
// `stored` is called with false for non-images, oversized pictures and
// failures, so callers can just flip their media flag when it is true.
function queueMedia(chatJid: string, msg: any, onStored: (ok: boolean) => void): void {
  const id = msg?.key?.id;
  if (!id || !imageOf(msg)) { onStored(false); return; }
  const key = mediaKey(chatJid, id);
  if (mediaTried.has(key)) return;
  mediaTried.add(key);
  if (mediaTried.size > 4000) mediaTried.clear();
  mediaQueue.push({ chatJid, msg, onStored });
  pumpMedia();
}

let sock: any = null;
let state: WaStatus = { status: 'starting', me: null, hasQr: false, lastError: null };
let currentQr: string | null = null;

const listeners = new Set<(type: string, payload: any) => void>();
export function onEvent(fn: (type: string, payload: any) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
function emit(type: string, payload: any): void {
  for (const fn of listeners) { try { fn(type, payload); } catch { /* ignore */ } }
}
function setState(patch: Partial<WaStatus>): void {
  state = { ...state, ...patch, hasQr: !!currentQr };
  emit('status', getStatus());
}
export function getStatus(): WaStatus { return { ...state, hasQr: !!currentQr }; }
export function getQr(): string | null { return currentQr; }

// ---------- persistent chat/message store ----------
let chats = new Map<string, ChatItem>();
let messages = new Map<string, MsgItem[]>();
let contacts = new Map<string, { name?: string; notify?: string }>();
let lidToPn = new Map<string, string>();
export interface StatusItem { id: string; text: string; ts: number; media?: boolean }
let statuses = new Map<string, StatusItem[]>();
let statusNames = new Map<string, string>();

async function loadStore(): Promise<void> {
  try {
    const raw = await getStateProvider().readStore();
    if (!raw) return;
    const parsed = JSON.parse(raw);
    chats = new Map((parsed.chats || []).map((c: ChatItem) => [c.id, c]));
    messages = new Map(Object.entries(parsed.messages || {}));
    contacts = new Map(Object.entries(parsed.contacts || {}));
    lidToPn = new Map(Object.entries(parsed.lidToPn || {}));
    statuses = new Map(Object.entries(parsed.statuses || {}));
    statusNames = new Map(Object.entries(parsed.statusNames || {}));
  } catch { /* first run */ }
}
let saveTimer: NodeJS.Timeout | null = null;
function saveStore(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const content = JSON.stringify({
      chats: [...chats.values()],
      messages: Object.fromEntries(messages),
      contacts: Object.fromEntries(contacts),
      lidToPn: Object.fromEntries(lidToPn),
      statuses: Object.fromEntries(statuses),
      statusNames: Object.fromEntries(statusNames),
    });
    getStateProvider().writeStore(content).catch((e: any) => console.error('[whatsapp] store save failed:', e.message));
  }, 800);
  saveTimer.unref();
}

function upsertContact(c: any): void {
  if (!c || !c.id) return;
  const pn = c.phoneNumber ? String(c.phoneNumber) : null;
  if (String(c.id).endsWith('@lid') && pn) lidToPn.set(String(c.id), pn.includes('@') ? pn : `${pn}@s.whatsapp.net`);
  if (c.lid && pn) lidToPn.set(String(c.lid), pn.includes('@') ? pn : `${pn}@s.whatsapp.net`);
  const key = pn ? (pn.includes('@') ? pn : `${pn}@s.whatsapp.net`) : String(c.id);
  const prev = contacts.get(key) || {};
  const next = { name: c.name || c.verifiedName || prev.name, notify: c.notify || prev.notify };
  if (next.name || next.notify) contacts.set(key, next);
}

function resolveName(c: ChatItem): string {
  const numPart = String(c.id).split('@')[0];
  const contact = contacts.get(c.id) || (lidToPn.get(c.id) ? contacts.get(lidToPn.get(c.id)!) : undefined);
  if (contact?.name) return contact.name;
  if (c.name && c.name !== numPart) return c.name;
  if (contact?.notify) return contact.notify;
  return numPart;
}

function textOf(msg: any): string {
  let m = msg.message || {};
  for (const wrap of ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'editedMessage', 'documentWithCaptionMessage']) {
    if (m[wrap]?.message) m = m[wrap].message;
  }
  if (m.protocolMessage || m.reactionMessage || m.pollCreationMessage || m.pollUpdateMessage) return '';
  if (m.conversation) return m.conversation;
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text;
  if (m.imageMessage) return m.imageMessage.caption ? `[Photo] ${m.imageMessage.caption}` : '[Photo]';
  if (m.videoMessage) return m.videoMessage.caption ? `[Video] ${m.videoMessage.caption}` : '[Video]';
  if (m.audioMessage) return '[Voice message]';
  if (m.documentMessage) return `[Document] ${m.documentMessage.fileName || ''}`.trim();
  if (m.stickerMessage) return '[Sticker]';
  if (m.contactMessage) return `[Contact] ${m.contactMessage.displayName || ''}`.trim();
  if (m.locationMessage) return '[Location]';
  if (m.liveLocationMessage) return '[Location]';
  return '';
}

function upsertChat(c: any): void {
  if (!c.id) return;
  const prev: ChatItem = chats.get(c.id) || { id: c.id };
  chats.set(c.id, {
    ...prev,
    name: c.name || c.verifiedName || prev.name || String(c.id).split('@')[0],
    unreadCount: c.unreadCount != null ? c.unreadCount : (prev.unreadCount || 0),
    lastTime: c.conversationTimestamp ? Number(c.conversationTimestamp) * 1000 : (prev.lastTime || 0),
    lastText: prev.lastText || '',
  });
}

function recordStatus(msg: any): void {
  const sender: string | undefined = msg.key?.participantAlt || msg.key?.participant;
  if (!sender || !msg.message) return;
  const text = textOf(msg);
  if (!text) return;
  const item: StatusItem = {
    id: msg.key.id,
    text,
    ts: msg.messageTimestamp ? Number(msg.messageTimestamp) * 1000 : Date.now(),
  };
  const arr = statuses.get(sender) || [];
  if (!arr.some(x => x.id === item.id)) {
    arr.push(item);
    arr.sort((a, b) => a.ts - b.ts);
    while (arr.length > 20) arr.shift();
    statuses.set(sender, arr);
  }
  if (msg.pushName) statusNames.set(sender, msg.pushName);
  saveStore();
  emit('statuses', listStatuses());
  // Image statuses keep their bytes under the pseudo chat key
  // `status:<sender>` so /api/media serves them with the same endpoint; the
  // item only flips to media:true once the download actually succeeded.
  if (imageOf(msg)) {
    queueMedia(`status:${sender}`, msg, (ok) => {
      if (!ok) return;
      const live = (statuses.get(sender) || []).find(x => x.id === item.id);
      if (!live) return;
      live.media = true;
      saveStore();
      emit('statuses', listStatuses());
    });
  }
}

export function listStatuses(): { sender: string; name: string; items: StatusItem[]; lastTime: number }[] {
  const cutoff = Date.now() - 24 * 3600 * 1000;
  const out: { sender: string; name: string; items: StatusItem[]; lastTime: number }[] = [];
  for (const [sender, items] of statuses) {
    const fresh = items.filter(i => i.ts >= cutoff);
    if (!fresh.length) continue;
    const contact = contacts.get(sender) || (lidToPn.get(sender) ? contacts.get(lidToPn.get(sender)!) : undefined);
    const name = contact?.name || statusNames.get(sender) || contact?.notify || sender.split('@')[0];
    out.push({ sender, name, items: fresh, lastTime: fresh[fresh.length - 1].ts });
  }
  return out.sort((a, b) => b.lastTime - a.lastTime).slice(0, 100);
}

function recordMessage(msg: any, notify: boolean): void {
  let jid: string | undefined = msg.key?.remoteJid;
  if (!jid || !msg.message) return;
  if (jid === 'status@broadcast') { recordStatus(msg); return; }
  const alt = msg.key?.remoteJidAlt;
  if (jid.endsWith('@lid') && alt && String(alt).endsWith('@s.whatsapp.net')) {
    lidToPn.set(jid, String(alt));
    jid = String(alt);
  }
  const text = textOf(msg);
  if (!text) return;
  const item: MsgItem = {
    id: msg.key.id,
    fromMe: !!msg.key.fromMe,
    text,
    ts: msg.messageTimestamp ? Number(msg.messageTimestamp) * 1000 : Date.now(),
    sender: msg.key.participantAlt || msg.key.participant || (msg.key.fromMe ? 'me' : jid),
    status: (msg as any).status != null ? Number((msg as any).status) : undefined,
  };
  const arr = messages.get(jid) || [];
  if (!arr.some(x => x.id === item.id)) {
    arr.push(item);
    arr.sort((a, b) => a.ts - b.ts);
    while (arr.length > MAX_PER_CHAT) arr.shift();
    messages.set(jid, arr);
  }
  const chat: ChatItem = chats.get(jid) || {
    id: jid,
    name: (msg.pushName && !item.fromMe) ? msg.pushName : String(jid).split('@')[0],
    unreadCount: 0,
  };
  chat.lastTime = Math.max(chat.lastTime || 0, item.ts);
  chat.lastText = item.text.slice(0, 120);
  if (notify && !item.fromMe) chat.unreadCount = (chat.unreadCount || 0) + 1;
  chats.set(jid, chat);
  saveStore();
  emit('message', { jid, message: item });
  emit('chats', listChats());
  // Store the picture bytes in the background, then tell the open panel to
  // re-render so the bubble swaps to the image without a reload.
  const mediaJid: string = jid;
  if (imageOf(msg)) {
    queueMedia(mediaJid, msg, (ok) => {
      if (!ok) return;
      const rec = (messages.get(mediaJid) || []).find(x => x.id === item.id);
      if (!rec) return;
      rec.media = true;
      saveStore();
      emit('message', { jid: mediaJid, message: rec, update: true });
    });
  }
}

export function listChats(): ChatItem[] {
  return [...chats.values()]
    .filter(c => !(c.id.endsWith('@lid') && lidToPn.has(c.id)))
    .sort((a, b) => (b.lastTime || 0) - (a.lastTime || 0))
    .slice(0, 300)
    .map(c => ({ ...c, name: resolveName(c) }));
}

const isDirectJid = (id: string): boolean =>
  id.endsWith('@s.whatsapp.net') || id.endsWith('@lid') || id.endsWith('@c.us');
// A @lid chat is the same person as its @s.whatsapp.net number once Baileys
// has told us the pairing; canonicalise so one person never appears twice.
const toPn = (id: string): string => (id.endsWith('@lid') ? (lidToPn.get(id) || id) : id);

// Best display name for a person: saved contact name, then push name, then
// chat name, then the number.
function personName(pn: string): string {
  const contact = contacts.get(pn);
  if (contact?.name) return contact.name;
  if (contact?.notify) return contact.notify;
  const chatName = chats.get(pn)?.name;
  if (chatName && chatName !== pn.split('@')[0]) return chatName;
  const statusName = statusNames.get(pn);
  if (statusName) return statusName;
  return pn.split('@')[0];
}

// Every person we know: address-book contacts and anyone we have a 1-to-1
// chat with. Groups, broadcasts and newsletters are not people, so they are
// left out; @lid entries are folded into their phone number when known.
export function listContacts(): { id: string; name: string }[] {
  // Cluster every identifier that belongs to one person: a phone-number jid
  // and its @lid form are the same person once Baileys reports the pairing,
  // and a person's name may be recorded under either form, so the best name
  // is gathered across the whole cluster.
  const clusters = new Map<string, Set<string>>();
  const addId = (id: string) => {
    if (!isDirectJid(id)) return;
    const pn = toPn(id);
    let set = clusters.get(pn);
    if (!set) { set = new Set(); clusters.set(pn, set); }
    set.add(id);
    set.add(pn);
  };
  for (const id of contacts.keys()) addId(id);
  for (const c of chats.values()) addId(c.id);

  const out: { id: string; name: string }[] = [];
  for (const [pn, ids] of clusters) {
    let saved = '', push = '', chatName = '', statusName = '';
    let hasMessages = false;
    for (const id of ids) {
      const ct = contacts.get(id);
      if (ct?.name && !saved) saved = ct.name;
      if (ct?.notify && !push) push = ct.notify;
      const ch = chats.get(id);
      if (ch?.name && ch.name !== id.split('@')[0] && !chatName) chatName = ch.name;
      if ((messages.get(id)?.length ?? 0) > 0) hasMessages = true;
      if (!statusName && statusNames.get(id)) statusName = statusNames.get(id)!;
    }
    const name = saved || push || chatName || statusName;
    // A cluster with no name anywhere and not a single exchanged message is
    // an empty shell (history sync creates chat records for group
    // participants and channel viewers), not a contact: skip it.
    if (!name && !hasMessages) continue;
    out.push({ id: pn, name: name || pn.split('@')[0] });
  }
  // Named people first (alphabetical); number-only entries last, so the cap
  // can never cut the real contacts.
  const isNumber = (n: string) => /^[+\d][\d\s-]*$/.test(n);
  return out
    .sort((a, b) => (isNumber(a.name) ? 1 : 0) - (isNumber(b.name) ? 1 : 0) || a.name.localeCompare(b.name))
    .slice(0, 1000);
}

export function getMe(): { id: string | null; name: string | null } {
  return { id: state.me, name: sock?.user?.name || null };
}

const avatarCache = new Map<string, { url: string | null; at: number }>();
export async function getAvatarUrl(jid: string, size: 'preview' | 'image' = 'preview'): Promise<string | null> {
  if (!sock || state.status !== 'connected') return null;
  const target = toPn(jid);
  const key = `${target}:${size}`;
  const hit = avatarCache.get(key);
  if (hit && Date.now() - hit.at < (hit.url ? 3600000 : 600000)) return hit.url;
  let url: string | null = null;
  try { url = (await sock.profilePictureUrl(target, size)) || null; } catch { url = null; }
  avatarCache.set(key, { url, at: Date.now() });
  return url;
}

// What WhatsApp Web shows when the chat header is clicked: name, about text,
// and for groups the member count and description.
export async function getProfile(jid: string): Promise<ProfileInfo> {
  const target = isDirectJid(jid) ? toPn(jid) : jid;
  const isGroup = target.endsWith('@g.us');
  const info: ProfileInfo = {
    jid: target,
    name: isGroup ? (chats.get(target)?.name || target.split('@')[0]) : personName(target),
    about: null,
    isGroup,
  };
  if (!sock || state.status !== 'connected') return info;
  if (isGroup) {
    try {
      const meta = await sock.groupMetadata(target);
      if (meta) {
        info.participants = meta.participants?.length || 0;
        info.description = (meta as any).desc || null;
        if (meta.subject) info.name = meta.subject;
      }
    } catch { /* group metadata may be unavailable */ }
  } else {
    try {
      const res: any = await sock.fetchStatus(target);
      const about = res && typeof res.status === 'string' ? res.status.trim() : '';
      info.about = about || null;
    } catch { info.about = null; }
  }
  return info;
}

let groupFetchBusy = false;
async function ensureGroupNames(): Promise<void> {
  if (!sock || groupFetchBusy) return;
  const missing = [...chats.values()].filter(c => c.id.endsWith('@g.us') && (!c.name || c.name === c.id.split('@')[0])).slice(0, 12);
  if (!missing.length) return;
  groupFetchBusy = true;
  try {
    for (const c of missing) {
      try {
        const meta = await sock.groupMetadata(c.id);
        if (meta?.subject) { const chat = chats.get(c.id); if (chat) { chat.name = meta.subject; chats.set(c.id, chat); } }
      } catch { /* group may be gone */ }
    }
    saveStore();
    emit('chats', listChats());
  } finally { groupFetchBusy = false; }
}
export function getMessages(jid: string): MsgItem[] {
  const chat = chats.get(jid);
  if (chat) { chat.unreadCount = 0; chats.set(jid, chat); saveStore(); }
  return messages.get(jid) || [];
}

// ---------- Supabase-backed auth state ----------
// Mirrors Baileys' file auth state, but every "file" (creds.json, session
// keys, ...) is one row in wa_panel_store under 'auth:file:<name>', holding
// the BufferJSON-serialized string. An in-memory cache warmed at connect
// keeps per-message key lookups off the network.
const fixName = (s: string): string => s.replace(/\//g, '__').replace(/:/g, '-');
const keyFile = (type: string, id: string): string => `${fixName(`${type}-${id}`)}.json`;

async function useSupabaseAuthState(): Promise<{ state: any; saveCreds: () => Promise<void> }> {
  const cache = new Map<string, string>();
  for (const row of await kvList('auth:file:')) {
    cache.set(row.key.slice('auth:file:'.length), row.value);
  }
  const readData = (file: string): any => {
    const raw = cache.get(file);
    return raw ? JSON.parse(raw, BufferJSON.reviver) : null;
  };
  const writeData = async (file: string, data: any): Promise<void> => {
    const raw = JSON.stringify(data, BufferJSON.replacer);
    cache.set(file, raw);
    await kvSet(`auth:file:${file}`, raw);
  };
  const removeData = async (file: string): Promise<void> => {
    cache.delete(file);
    await kvDelete(`auth:file:${file}`);
  };
  let creds = readData('creds.json');
  if (!creds) {
    // No saved session yet: let Baileys' own file auth state mint a fresh,
    // correctly-shaped creds object once, then keep it in Supabase.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-creds-'));
    try {
      const tmp = await useMultiFileAuthState(tmpDir);
      creds = tmp.state.creds;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
  return {
    state: {
      creds,
      keys: {
        get: async (type: string, ids: string[]) => {
          const data: Record<string, any> = {};
          for (const id of ids) {
            const v = readData(keyFile(type, id));
            if (v) data[id] = v;
          }
          return data;
        },
        set: async (data: any) => {
          const tasks: Promise<void>[] = [];
          for (const type of Object.keys(data || {})) {
            for (const id of Object.keys(data[type] || {})) {
              const value = data[type][id];
              tasks.push(value ? writeData(keyFile(type, id), value) : removeData(keyFile(type, id)));
            }
          }
          await Promise.all(tasks);
        },
      },
    },
    saveCreds: () => writeData('creds.json', creds),
  };
}

function registerSupabaseProvider(): void {
  registerStateProvider({
    async snapshotAuth() {
      const out: Record<string, string> = {};
      for (const row of await kvList('auth:file:')) out[row.key.slice('auth:file:'.length)] = row.value;
      return out;
    },
    async restoreAuth(files) {
      for (const row of await kvList('auth:file:')) await kvDelete(row.key);
      for (const [name, content] of Object.entries(files)) await kvSet(`auth:file:${name}`, content);
    },
    async readStore() {
      const v = await kvGet('store:messages');
      return v == null ? null : JSON.stringify(v);
    },
    async writeStore(content) {
      if (content == null) await kvDelete('store:messages');
      else await kvSet('store:messages', JSON.parse(content));
    },
  });
}

// ---------- connection ----------
async function connect(): Promise<void> {
  setState({ status: 'connecting' });
  let authState: any;
  let saveCreds: () => Promise<void>;
  if (isSupabaseConfigured()) {
    ({ state: authState, saveCreds } = await useSupabaseAuthState());
  } else {
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    ({ state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR));
  }
  let version: any = undefined;
  try {
    const latest: any = await Promise.race([
      fetchLatestBaileysVersion(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('version fetch timeout')), 10000)),
    ]);
    version = latest.version;
  } catch { version = undefined; }

  sock = makeWASocket({
    version,
    auth: authState,
    logger: pino({ level: 'silent' }),
    browser: ['WhatsApp Panel', 'Chrome', '1.0.0'],
    syncFullHistory: true,
    markOnlineOnConnect: false,
    connectTimeoutMs: 60000,
  });

  sock.ev.on('creds.update', async () => { await saveCreds(); backupSoon(); });
  sock.ev.on('connection.update', (update: any) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) { currentQr = qr; setState({ status: 'qr' }); }
    if (connection === 'open') {
      currentQr = null;
      setState({ status: 'connected', me: sock.user ? String(sock.user.id).split(':')[0] : null, lastError: null });
      makeBackup('connected').catch(() => { /* ignore */ });
      ensureGroupNames().catch(() => { /* ignore */ });
    }
    if (connection === 'connecting') setState({ status: 'connecting' });
    if (connection === 'close') {
      currentQr = null;
      const code = lastDisconnect?.error?.output?.statusCode;
      const loggedOut = code === DisconnectReason.loggedOut;
      setState({
        status: loggedOut ? 'logged_out' : 'reconnecting',
        lastError: loggedOut ? 'WhatsApp logged this session out. Scan the QR code again.' : null,
      });
      if (!loggedOut) setTimeout(() => { connect().catch(e => console.error('[whatsapp] reconnect failed:', e.message)); }, 3000);
    }
  });
  sock.ev.on('messaging-history.set', ({ chats: hChats, contacts: hContacts, messages: hMessages }: any) => {
    (hChats || []).forEach(upsertChat);
    (hContacts || []).forEach(upsertContact);
    for (const m of hMessages || []) recordMessage(m, false);
    saveStore();
    emit('chats', listChats());
    ensureGroupNames().catch(() => { /* ignore */ });
  });
  sock.ev.on('chats.set', ({ chats: list }: any) => { (list || []).forEach(upsertChat); saveStore(); emit('chats', listChats()); ensureGroupNames().catch(() => { /* ignore */ }); });
  sock.ev.on('chats.upsert', (list: any[]) => { (list || []).forEach(upsertChat); saveStore(); emit('chats', listChats()); });
  sock.ev.on('chats.update', (list: any[]) => { (list || []).forEach(upsertChat); saveStore(); emit('chats', listChats()); });
  const onContacts = (list: any[]) => { (list || []).forEach(upsertContact); saveStore(); emit('chats', listChats()); };
  sock.ev.on('contacts.upsert', onContacts);
  sock.ev.on('contacts.update', onContacts);
  sock.ev.on('groups.update', (list: any[]) => {
    for (const g of list || []) {
      if (g.id && g.subject) { const chat: ChatItem = chats.get(g.id) || { id: g.id }; chat.name = g.subject; chats.set(g.id, chat); }
    }
    saveStore();
    emit('chats', listChats());
  });
  sock.ev.on('messages.upsert', ({ messages: list, type }: any) => {
    for (const m of list || []) recordMessage(m, type === 'notify');
  });
  sock.ev.on('messages.update', (list: any[]) => {
    for (const u of list || []) {
      if (!u.key?.id || u.update?.status == null) continue;
      let jid: string | undefined = u.key.remoteJid;
      if (!jid) continue;
      const alt = u.key.remoteJidAlt;
      if (jid.endsWith('@lid') && alt && String(alt).endsWith('@s.whatsapp.net')) jid = String(alt);
      const arr = messages.get(jid);
      const item = arr?.find(x => x.id === u.key.id);
      if (item) { item.status = Number(u.update.status); saveStore(); emit('message', { jid, message: item, update: true }); }
    }
  });
}

export async function sendText(jid: string, text: string): Promise<void> {
  if (!sock || state.status !== 'connected') throw new Error('WhatsApp is not connected');
  const target = jid.endsWith('@lid') ? (lidToPn.get(jid) || jid) : jid;
  const sent = await sock.sendMessage(target, { text });
  if (sent) recordMessage(sent, false);
}

export async function logout(): Promise<void> {
  try { if (sock) await sock.logout(); } catch { /* ignore */ }
  try { await getStateProvider().restoreAuth({}); } catch { /* ignore */ }
  currentQr = null;
  setState({ status: 'logged_out', me: null });
  setTimeout(() => { connect().catch(() => { /* ignore */ }); }, 1000);
}

export function startWhatsApp(): void {
  (async () => {
    if (isSupabaseConfigured()) {
      registerSupabaseProvider();
      console.log('[whatsapp] Storage: Supabase (session + messages + backups persist across restarts)');
    } else {
      console.log('[whatsapp] Storage: local files (set SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY for persistent storage)');
    }
    await loadStore();
    await connect();
  })().catch(e => {
    console.error('[whatsapp] connect failed:', e.message);
    setState({ status: 'error', lastError: e.message });
  });
}
