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
  fetchLatestWaWebVersion,
  BufferJSON,
  downloadMediaMessage,
} from '@whiskeysockets/baileys';
import { AUTH_DIR, WA_DATA_DIR, makeBackup, backupSoon, registerStateProvider, getStateProvider } from './backup';
import { isSupabaseConfigured, kvGet, kvSet, kvDelete, kvList, kvListPaged } from './store';

const MAX_PER_CHAT = 120; // v11.9: was 300 — 300 chats x 300 msgs held in
// memory plus a whole-store JSON stringify on every save OOMed the 512 MB
// free instance (~67 s after each connect, 2026-12-01). 120 is plenty for
// a panel view (WhatsApp Web pages ~50 at a time).

export interface WaStatus {
  status: string; me: string | null; hasQr: boolean; lastError: string | null;
  statusSince: number; lastConnectedAt: number | null; lastDisconnectCode: number | null;
  reconnectAttempts: number; nextReconnectAt: number | null; sessionPersisted: boolean;
  bootAt: number; alert: string | null;
}
export interface ChatItem { id: string; name?: string; unreadCount?: number; lastTime?: number; lastText?: string }
export interface MsgItem {
  id: string; fromMe: boolean; text: string; ts: number; sender: string; status?: number;
  media?: boolean;
  mediaKind?: 'image' | 'video' | 'audio' | 'document';
  mime?: string;
  fileName?: string;
  fileSize?: number;
  mediaRaw?: any;
  reactions?: Record<string, string>;
  quotedId?: string;
  quotedText?: string;
  quotedSender?: string;
}
export interface ProfileInfo {
  jid: string;
  name: string;
  about: string | null;
  isGroup: boolean;
  participants?: number;
  description?: string | null;
}

// ---------- media ----------
// Media bytes are kept OUT of the message store JSON: each item is its own
// record under the key `media:<chatJid>:<messageId>`. That is a row in
// wa_panel_store when Supabase is configured, otherwise a file under
// data/whatsapp/media. The value is a JSON string { mime, name, data } with
// data in base64. Records written before MIME types were stored are plain
// base64 strings and read back as image/jpeg, so old media keeps working.
// The message record carries `media: true` plus kind, mime and file details.
export type MediaKind = 'image' | 'video' | 'audio' | 'document';
export interface StoredMedia { data: Buffer; mime: string; name?: string }
interface MediaRef { kind: MediaKind; mime: string; fileName?: string; fileSize?: number }

const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
export const MAX_MEDIA_BYTES = 16 * 1024 * 1024;
const CAPS: Record<MediaKind, number> = {
  image: MAX_IMAGE_BYTES, video: MAX_MEDIA_BYTES, audio: MAX_MEDIA_BYTES, document: MAX_MEDIA_BYTES,
};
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

async function writeMediaRaw(chatJid: string, id: string, raw: string): Promise<void> {
  const key = mediaKey(chatJid, id);
  if (isSupabaseConfigured()) { await kvSet(key, raw); return; }
  await fs.promises.mkdir(MEDIA_DIR, { recursive: true });
  await fs.promises.writeFile(mediaPath(key), raw);
}

interface MediaPayload { mime: string; name?: string; data: string }
async function readMediaPayload(chatJid: string, id: string): Promise<MediaPayload | null> {
  const raw = await readMediaRaw(chatJid, id);
  if (!raw) return null;
  if (raw.trimStart().startsWith('{')) {
    try {
      const j = JSON.parse(raw);
      if (j && typeof j.data === 'string' && j.data) {
        return {
          mime: typeof j.mime === 'string' && j.mime ? j.mime : 'image/jpeg',
          name: typeof j.name === 'string' && j.name ? j.name : undefined,
          data: j.data,
        };
      }
    } catch { /* not our JSON envelope: treat the raw value as base64 */ }
  }
  return { mime: 'image/jpeg', data: raw };
}

export async function getMedia(chatJid: string, messageId: string): Promise<StoredMedia | null> {
  const rec = await readMediaPayload(chatJid, messageId);
  if (!rec) return null;
  const buf = Buffer.from(rec.data, 'base64');
  if (!buf.length) return null;
  return { data: buf, mime: rec.mime, name: rec.name };
}

// On-demand media: serve stored bytes when present, otherwise download the
// message's media NOW from the download fields kept on its record, store the
// bytes and serve them. This is what makes older photos, videos and voice
// notes in a chat actually open when tapped, not just the ones that happened
// to download in the background when they first arrived.
export async function ensureMedia(chatJid: string, messageId: string): Promise<StoredMedia | null> {
  const existing = await getMedia(chatJid, messageId);
  if (existing) return existing;
  if (!sock || state.status !== 'connected') return null;
  const rec = (messages.get(chatJid) || []).find(x => x.id === messageId);
  if (!rec || !rec.mediaRaw) return null;
  try {
    const ref = await storeMedia({ chatJid, msg: reviveMediaRaw(rec.mediaRaw) });
    if (!ref) return null;
    applyStoredMedia(chatJid, messageId, ref);
    return getMedia(chatJid, messageId);
  } catch { return null; }
}

// Message wrappers Baileys puts around the real content (view-once, edited,
// document with caption, ephemeral).
function unwrapContent(msg: any): any {
  let m = msg?.message || msg || {};
  for (const wrap of ['ephemeralMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension', 'editedMessage', 'documentWithCaptionMessage']) {
    if (m?.[wrap]?.message) m = m[wrap].message;
  }
  return m || {};
}

function imageOf(msg: any): any | null {
  return unwrapContent(msg).imageMessage || null;
}

const baseType = (v: any, fallback: string): string => {
  const s = String(v || '').split(';')[0].trim().toLowerCase();
  return s || fallback;
};

// What kind of media a message carries, with its real MIME type and the
// declared size (used to skip anything over the cap before downloading).
function mediaRefOf(msg: any): MediaRef | null {
  const m = unwrapContent(msg);
  if (m.imageMessage) {
    return { kind: 'image', mime: baseType(m.imageMessage.mimetype, 'image/jpeg'), fileSize: Number(m.imageMessage.fileLength) || undefined };
  }
  if (m.videoMessage) {
    return { kind: 'video', mime: baseType(m.videoMessage.mimetype, 'video/mp4'), fileSize: Number(m.videoMessage.fileLength) || undefined };
  }
  if (m.audioMessage) {
    const ptt = !!m.audioMessage.ptt;
    return { kind: 'audio', mime: baseType(m.audioMessage.mimetype, ptt ? 'audio/ogg' : 'audio/mpeg'), fileSize: Number(m.audioMessage.fileLength) || undefined };
  }
  if (m.documentMessage) {
    return {
      kind: 'document',
      mime: baseType(m.documentMessage.mimetype, 'application/octet-stream'),
      fileName: m.documentMessage.fileName ? String(m.documentMessage.fileName) : undefined,
      fileSize: Number(m.documentMessage.fileLength) || undefined,
    };
  }
  return null;
}

const MEDIA_CONTENT_KEYS = ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage'] as const;

// JSON-safe copy of one proto field: primitives pass through, binary fields
// (mediaKey, hashes) become { $b64 } so the message store's JSON round trip
// cannot destroy them, Long-like values collapse to numbers.
function slimValue(v: any): any {
  if (v === null || v === undefined) return undefined;
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v;
  if (v instanceof Uint8Array) return { $b64: Buffer.from(v).toString('base64') };
  if (typeof v.toJSON === 'function') {
    const j = v.toJSON();
    return (typeof j === 'number' || typeof j === 'string') ? j : undefined;
  }
  return undefined;
}

// The minimal fields Baileys needs to (re)download a media message later,
// kept on the message record so media can be fetched on demand long after
// the message arrived. Thumbnails are dropped to keep the record small.
function extractMediaRaw(msg: any): any | null {
  const m = unwrapContent(msg);
  for (const k of MEDIA_CONTENT_KEYS) {
    const c = m?.[k];
    if (!c) continue;
    const content: any = {};
    for (const [f, v] of Object.entries(c)) {
      if (f === 'jpegThumbnail') continue;
      const s = slimValue(v);
      if (s !== undefined) content[f] = s;
    }
    return {
      type: k,
      content,
      key: { id: msg.key?.id, remoteJid: msg.key?.remoteJid, fromMe: !!msg.key?.fromMe, participant: msg.key?.participant },
    };
  }
  return null;
}

// Rebuild a downloadable Baileys message from a stored mediaRaw record.
function reviveMediaRaw(raw: any): any {
  const content: any = {};
  for (const [f, v] of Object.entries(raw?.content || {})) {
    content[f] = (v && typeof v === 'object' && typeof (v as any).$b64 === 'string')
      ? Buffer.from((v as any).$b64, 'base64')
      : v;
  }
  return { key: raw?.key || {}, message: { [raw?.type || 'imageMessage']: content } };
}

const mediaAttempts = new Map<string, number>();
const mediaActive = new Set<string>();
const mediaQueue: Array<{ chatJid: string; msg: any; onStored: (ref: MediaRef | null) => void }> = [];
let mediaBusy = 0;
const MEDIA_CONCURRENCY = 2;
const MEDIA_MAX_ATTEMPTS = 3;

async function storeMedia(job: { chatJid: string; msg: any }): Promise<MediaRef | null> {
  const id = String(job.msg.key?.id || '');
  const ref = mediaRefOf(job.msg);
  if (!id || !ref) return null;
  const cap = CAPS[ref.kind];
  if (ref.fileSize && ref.fileSize > cap) return null;
  if (!sock || state.status !== 'connected') return null;
  if (await readMediaRaw(job.chatJid, id)) return { ...ref, fileSize: ref.fileSize }; // already stored
  const downloaded: any = await downloadMediaMessage(job.msg, 'buffer', {}, {
    logger: pino({ level: 'silent' }),
    reuploadRequest: sock.updateMediaMessage,
  });
  const bytes = Buffer.isBuffer(downloaded) ? downloaded : Buffer.from(downloaded || []);
  if (!bytes.length || bytes.length > cap) return null;
  await writeMediaRaw(job.chatJid, id, JSON.stringify({ mime: ref.mime, name: ref.fileName || null, data: bytes.toString('base64') }));
  return { ...ref, fileSize: bytes.length };
}

function pumpMedia(): void {
  while (mediaBusy < MEDIA_CONCURRENCY && mediaQueue.length) {
    const job = mediaQueue.shift()!;
    mediaBusy++;
    storeMedia(job)
      .then(ref => job.onStored(ref))
      .catch(() => job.onStored(null))
      .finally(() => { mediaBusy--; pumpMedia(); });
  }
}

// Download media in the background, with retries: a failed download (socket
// busy during history sync, a transient CDN error) is retried up to
// MEDIA_MAX_ATTEMPTS times with a growing delay instead of being dropped
// forever, which is what left most history media as text labels. `onStored`
// fires once: with the ref on success, or null for non-media, oversized
// items and exhausted attempts.
function queueMedia(chatJid: string, msg: any, onStored: (ref: MediaRef | null) => void): void {
  const id = msg?.key?.id;
  if (!id || !mediaRefOf(msg)) { onStored(null); return; }
  const key = mediaKey(chatJid, id);
  if (mediaActive.has(key)) return;
  mediaActive.add(key);
  const attempt = (mediaAttempts.get(key) || 0) + 1;
  mediaAttempts.set(key, attempt);
  if (mediaAttempts.size > 6000) mediaAttempts.clear();
  mediaQueue.push({
    chatJid, msg,
    onStored: (ref) => {
      if (ref) { mediaActive.delete(key); onStored(ref); return; }
      if (attempt < MEDIA_MAX_ATTEMPTS) {
        setTimeout(() => { mediaActive.delete(key); queueMedia(chatJid, msg, onStored); }, 20000 * attempt);
        return;
      }
      mediaActive.delete(key);
      onStored(null);
    },
  });
  pumpMedia();
}

// Flip a stored message record to media-available once its bytes are in.
function applyStoredMedia(jid: string, id: string, stored: MediaRef): void {
  const rec = (messages.get(jid) || []).find(x => x.id === id);
  if (!rec) return;
  rec.media = true;
  rec.mediaKind = stored.kind;
  rec.mime = stored.mime;
  if (stored.fileName) rec.fileName = stored.fileName;
  if (stored.fileSize) rec.fileSize = stored.fileSize;
  saveStore();
  emit('message', { jid, message: rec, update: true });
}

// After (re)connecting, backfill media bytes for recorded messages that
// carry their download fields but never got stored (sync races, restarts).
function sweepMediaBackfill(): void {
  const pending: Array<{ jid: string; item: MsgItem }> = [];
  for (const [jid, arr] of messages) {
    for (const item of arr) {
      if (item.mediaRaw && !item.media) pending.push({ jid, item });
    }
  }
  pending.sort((a, b) => b.item.ts - a.item.ts);
  // v11.9: was 100 — and the call site now delays this 60 s past connect
  // so the backfill downloads do not compete with the post-connect flood.
  for (const { jid, item } of pending.slice(0, 50)) {
    queueMedia(jid, reviveMediaRaw(item.mediaRaw), (stored) => {
      if (stored) applyStoredMedia(jid, item.id, stored);
    });
  }
}

let sock: any = null;
let state: WaStatus = { status: 'starting', me: null, hasQr: false, lastError: null } as WaStatus;
let currentQr: string | null = null;
// When the current status began; the watchdog uses it to spot a socket that
// has been stuck in a non-connected state for too long (silent death seen
// live 2026-12-01: socket went quiet ~04:48 with no close event, no error
// and no reconnect for 7 hours).
let statusSince = Date.now();
// When the panel last entered a not-open stretch (reset only by a real
// connection open, or by reaching the qr / logged_out states). A socket
// flipping between connecting and reconnecting resets statusSince on every
// flip, so the watchdog also needs this steadier clock (v11.5).
let notOpenSince: number | null = null;
// Connection v2 (2026-12-26): health tafseel, backoff reconnect, logout alert.
const bootAt = Date.now();
let lastConnectedAt: number | null = null;
let lastDisconnectCode: number | null = null;
let reconnectAttempts = 0;
let nextReconnectAt: number | null = null;

const listeners = new Set<(type: string, payload: any) => void>();
export function onEvent(fn: (type: string, payload: any) => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
function emit(type: string, payload: any): void {
  for (const fn of listeners) { try { fn(type, payload); } catch { /* ignore */ } }
}
function setState(patch: Partial<WaStatus>): void { // patch sirf bunyadi fields
  if (patch.status && patch.status !== state.status) statusSince = Date.now();
  if (patch.status) {
    if (patch.status === 'connected' || patch.status === 'qr' || patch.status === 'logged_out') {
      notOpenSince = null;
    } else if (notOpenSince === null) {
      notOpenSince = Date.now();
    }
  }
  state = { ...state, ...patch, hasQr: !!currentQr };
  emit('status', getStatus());
}
export function getStatus(): WaStatus {
  return {
    ...state, hasQr: !!currentQr, statusSince, lastConnectedAt, lastDisconnectCode,
    reconnectAttempts, nextReconnectAt, bootAt,
    sessionPersisted: isSupabaseConfigured(),
    alert: state.status === 'logged_out'
      ? 'WhatsApp logout ho gaya hai. QR scan karein ya pairing code lein, login aap ka step hai.'
      : state.status === 'error' ? state.lastError : null,
  };
}
export function getQr(): string | null { return currentQr; }

// Pairing code login (user order 2026-12-25): QR ki jagah code se login.
export async function requestPairingCode(phone: string): Promise<string> {
  const digits = String(phone || '').replace(/[^0-9]/g, '');
  if (digits.length < 10 || digits.length > 15) throw new Error('Number mulk ke code ke sath likhein, masalan 923001234567');
  if (!sock) throw new Error('Panel abhi tayar nahi, thodi dair baad koshish karein');
  if (state.status === 'connected') throw new Error('WhatsApp pehle se connected hai');
  const code = await sock.requestPairingCode(digits);
  return String(code);
}

// ---------- persistent chat/message store ----------
let chats = new Map<string, ChatItem>();
let messages = new Map<string, MsgItem[]>();
let contacts = new Map<string, { name?: string; notify?: string }>();
let lidToPn = new Map<string, string>();
export interface StatusItem { id: string; text: string; ts: number; media?: boolean }
let statuses = new Map<string, StatusItem[]>();
let statusNames = new Map<string, string>();

async function loadStore(): Promise<void> {
  // v11.11 (user order 2026-12-02): chat history persistence is OFF. The user
  // only needs messages to keep sending and the session to stay alive, so the
  // store starts empty and rebuilds from live events after connect. Only the
  // WhatsApp session (auth/creds) is persisted, separately, and that is what
  // keeps the panel logged in across restarts.
  return;
  try {
    const raw = await getStateProvider().readStore();
    if (!raw) return;
    const parsed = JSON.parse(raw);
    chats = new Map((parsed.chats || []).map((c: ChatItem) => [c.id, c]));
    messages = new Map(Object.entries(parsed.messages || {}));
    // v11.9: trim the loaded store to the new cap — the saved store still
    // holds up to 300/chat from before, and holding all of it plus a
    // whole-store stringify on every save is what OOMed the instance.
    for (const [jid, arr] of messages) {
      if (Array.isArray(arr) && arr.length > MAX_PER_CHAT) {
        arr.sort((a, b) => a.ts - b.ts);
        messages.set(jid, arr.slice(-MAX_PER_CHAT));
      }
    }
    contacts = new Map(Object.entries(parsed.contacts || {}));
    lidToPn = new Map(Object.entries(parsed.lidToPn || {}));
    statuses = new Map(Object.entries(parsed.statuses || {}));
    statusNames = new Map(Object.entries(parsed.statusNames || {}));
  } catch { /* first run */ }
}
let saveTimer: NodeJS.Timeout | null = null;
function saveStore(): void {
  // v11.11: no-op — see loadStore. The whole-store stringify + shard writes
  // on every message were the main memory churn on the 512 MB instance.
  return;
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
  }, 5000); // v11.9: was 800ms — during the post-connect message flood a
  // whole-store stringify every 800ms kept the heap pinned at its limit.
  // 5s still persists promptly while letting bursts coalesce.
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

function textOfContent(m: any): string {
  if (!m) return '';
  if (m.protocolMessage || m.reactionMessage || m.pollCreationMessage || m.pollUpdateMessage) return '';
  if (m.conversation) return m.conversation;
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text;
  if (m.imageMessage) return m.imageMessage.caption ? `[Photo] ${m.imageMessage.caption}` : '[Photo]';
  if (m.videoMessage) return m.videoMessage.caption ? `[Video] ${m.videoMessage.caption}` : '[Video]';
  if (m.audioMessage) return m.audioMessage.ptt === false ? '[Audio]' : '[Voice message]';
  if (m.documentMessage) return `[Document] ${m.documentMessage.fileName || ''}`.trim();
  if (m.stickerMessage) return '[Sticker]';
  if (m.contactMessage) return `[Contact] ${m.contactMessage.displayName || ''}`.trim();
  if (m.locationMessage) return '[Location]';
  if (m.liveLocationMessage) return '[Location]';
  return '';
}

function textOf(msg: any): string {
  return textOfContent(unwrapContent(msg));
}

// The quoted message a reply points at: its id, a short text and who wrote
// it. Empty when the message is not a reply.
function quoteOf(content: any): { quotedId?: string; quotedText?: string; quotedSender?: string } | null {
  const ci = content?.extendedTextMessage?.contextInfo || content?.imageMessage?.contextInfo
    || content?.videoMessage?.contextInfo || content?.audioMessage?.contextInfo
    || content?.documentMessage?.contextInfo || content?.stickerMessage?.contextInfo;
  if (!ci || !ci.quotedMessage) return null;
  const quotedText = textOfContent(ci.quotedMessage).slice(0, 500) || '[Message]';
  const senderJid = ci.participant ? toPn(String(ci.participant)) : '';
  const quotedSender = senderJid ? personName(senderJid) : undefined;
  return { quotedId: ci.stanzaId ? String(ci.stanzaId) : undefined, quotedText, quotedSender };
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
    queueMedia(`status:${sender}`, msg, (ref) => {
      if (!ref) return;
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

// Apply a reaction (or remove it when the emoji is empty) to the message it
// targets. Used for reactions arriving live and for our own /api/react.
function applyReaction(jid: string, react: any): MsgItem | null {
  const targetId = react?.key?.id ? String(react.key.id) : '';
  if (!targetId) return null;
  const fromMe = !!react?.key?.fromMe;
  const sender = fromMe ? 'me' : String(react?.key?.participantAlt || react?.key?.participant || toPn(jid));
  const emoji = String(react?.text || '').trim().slice(0, 16);
  const candidates = new Set<string>([jid, toPn(jid)]);
  if (react?.key?.remoteJid) { candidates.add(String(react.key.remoteJid)); candidates.add(toPn(String(react.key.remoteJid))); }
  for (const key of candidates) {
    const rec = (messages.get(key) || []).find(x => x.id === targetId);
    if (!rec) continue;
    const next: Record<string, string> = { ...(rec.reactions || {}) };
    if (emoji) next[sender] = emoji; else delete next[sender];
    rec.reactions = Object.keys(next).length ? next : undefined;
    saveStore();
    emit('message', { jid: key, message: rec, update: true });
    return rec;
  }
  return null;
}

// Change fields on a stored message and tell the panel to re-render it.
function patchMessage(jid: string, id: string, patch: Partial<MsgItem>): MsgItem | null {
  const rec = (messages.get(jid) || []).find(x => x.id === id);
  if (!rec) return null;
  Object.assign(rec, patch);
  saveStore();
  emit('message', { jid, message: rec, update: true });
  return rec;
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
  const content = unwrapContent(msg);
  if (content.reactionMessage) { applyReaction(jid, content.reactionMessage); return; }
  const text = textOfContent(content);
  if (!text) return;
  const ref = mediaRefOf(msg);
  const quote = quoteOf(content);
  const item: MsgItem = {
    id: msg.key.id,
    fromMe: !!msg.key.fromMe,
    text,
    ts: msg.messageTimestamp ? Number(msg.messageTimestamp) * 1000 : Date.now(),
    sender: msg.key.participantAlt || msg.key.participant || (msg.key.fromMe ? 'me' : jid),
    status: (msg as any).status != null ? Number((msg as any).status) : undefined,
  };
  if (ref) {
    item.mediaKind = ref.kind;
    item.mime = ref.mime;
    if (ref.fileName) item.fileName = ref.fileName;
    if (ref.fileSize) item.fileSize = ref.fileSize;
    const raw = extractMediaRaw(msg);
    if (raw) item.mediaRaw = raw;
  }
  if (quote) {
    if (quote.quotedId) item.quotedId = quote.quotedId;
    if (quote.quotedText) item.quotedText = quote.quotedText;
    if (quote.quotedSender) item.quotedSender = quote.quotedSender;
  }
  const arr = messages.get(jid) || [];
  const existingRec = arr.find(x => x.id === item.id);
  if (!existingRec) {
    arr.push(item);
    arr.sort((a, b) => a.ts - b.ts);
    while (arr.length > MAX_PER_CHAT) arr.shift();
    messages.set(jid, arr);
  } else if (item.mediaRaw && !existingRec.mediaRaw) {
    // Re-delivery of a message recorded before media download fields were
    // kept: adopt them so its media can still be fetched on demand.
    existingRec.mediaRaw = item.mediaRaw;
    if (!existingRec.mediaKind && item.mediaKind) existingRec.mediaKind = item.mediaKind;
    if (!existingRec.mime && item.mime) existingRec.mime = item.mime;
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
  // Store the bytes in the background, then tell the open panel to re-render
  // so the bubble swaps to the media without a reload.
  const mediaJid: string = jid;
  if (ref) {
    queueMedia(mediaJid, msg, (stored) => {
      if (stored) applyStoredMedia(mediaJid, item.id, stored);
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

// Resolve a WhatsApp Channel (newsletter) invite code to its metadata:
// jid, name, owner and this account's role (OWNER/ADMIN/SUBSCRIBER/GUEST).
// Channels never appear in the synced chat list unless followed, so this is
// how the panel reaches a channel the user owns (v11.2, for channel posts).
export async function getNewsletterByInvite(code: string): Promise<any> {
  if (!sock || state.status !== 'connected') throw new Error('not connected');
  const md = await sock.newsletterMetadata('invite', String(code).trim());
  if (!md) throw new Error('channel not found');
  return md;
}

// Rename a channel this account owns/admins (v11.3, for the user's channel
// rebrand). WhatsApp rejects the call when the account lacks admin rights.
export async function renameNewsletter(jid: string, name: string): Promise<void> {
  if (!sock || state.status !== 'connected') throw new Error('not connected');
  await sock.newsletterUpdateName(jid, name);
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

// v11 sharded-store write caches (see the provider below): the last JSON
// written per chat shard and for the meta row, so unchanged chats are never
// rewritten.
const storeShardCache = new Map<string, string>();
let storeMetaCache: string | null = null;
let legacyStoreDropped = false;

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
    // Sharded store (v11): the store used to be ONE giant jsonb row
    // ('store:messages') rewritten in full on every change. At 300 chats x
    // 300 messages that multi-MB write, repeated constantly, kept knocking
    // the free Supabase project over (Cloudflare 522, panel stuck in error).
    // Now: one row per chat ('store:msg:<jid>') plus one meta row
    // ('store:meta'). Writes skip chats whose content did not change, so a
    // busy minute costs a few KB instead of the whole store. Reads page
    // through the shards. The legacy row is read once as the migration
    // source and deleted after the first successful sharded write.
    async readStore() {
      const byJid: Record<string, any> = {};
      let offset = 0;
      const PAGE = 40;
      for (;;) {
        const rows = await kvListPaged('store:msg:', offset, PAGE);
        for (const row of rows) byJid[row.key.slice('store:msg:'.length)] = (row.value && row.value.messages) || [];
        if (rows.length < PAGE) break;
        offset += PAGE;
      }
      const meta = await kvGet('store:meta');
      if (!meta && Object.keys(byJid).length === 0) {
        const legacy = await kvGet('store:messages');
        return legacy == null ? null : JSON.stringify(legacy);
      }
      for (const [jid, arr] of Object.entries(byJid)) storeShardCache.set(jid, JSON.stringify(arr));
      if (meta) storeMetaCache = JSON.stringify(meta);
      return JSON.stringify({ ...(meta || {}), messages: byJid });
    },
    async writeStore(content) {
      if (content == null) {
        let offset = 0;
        const keys: string[] = [];
        for (;;) {
          const rows = await kvListPaged('store:msg:', offset, 100);
          keys.push(...rows.map(r => r.key));
          if (rows.length < 100) break;
          offset += 100;
        }
        for (const k of keys) await kvDelete(k);
        await kvDelete('store:meta');
        await kvDelete('store:messages');
        storeShardCache.clear();
        storeMetaCache = null;
        return;
      }
      const parsed = JSON.parse(content);
      const byJid: Record<string, any> = parsed.messages || {};
      const meta: Record<string, any> = { ...parsed };
      delete meta.messages;
      const writes: Array<Promise<void>> = [];
      const metaJson = JSON.stringify(meta);
      if (metaJson !== storeMetaCache) {
        writes.push(kvSet('store:meta', meta).then(() => { storeMetaCache = metaJson; })
          .catch((e: any) => { console.error('[whatsapp] store save failed for store:meta:', e.message); }));
      }
      const seen = new Set<string>();
      for (const [jid, arr] of Object.entries(byJid)) {
        seen.add(jid);
        const j = JSON.stringify(arr);
        if (storeShardCache.get(jid) !== j) {
          // Per-shard catch: one bad shard must not fail the whole save, and
          // the log line names the shard so a poisoned one is identifiable.
          // The cache only advances on success, so a failed shard retries on
          // the next save.
          writes.push(kvSet(`store:msg:${jid}`, { messages: arr }).then(() => { storeShardCache.set(jid, j); })
            .catch((e: any) => { console.error(`[whatsapp] store save failed for store:msg:${jid}:`, e.message); }));
        }
      }
      for (const jid of [...storeShardCache.keys()]) {
        if (!seen.has(jid)) writes.push(kvDelete(`store:msg:${jid}`).then(() => { storeShardCache.delete(jid); })
          .catch((e: any) => { console.error(`[whatsapp] store delete failed for store:msg:${jid}:`, e.message); }));
      }
      await Promise.all(writes);
      if (!legacyStoreDropped) {
        legacyStoreDropped = true;
        kvDelete('store:messages').catch(() => { /* already gone */ });
      }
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
  // WhatsApp Web version (v11.7): fetchLatestBaileysVersion reads a version
  // file in the Baileys repo that went STALE — it still reports
  // [2,3000,1043857760] while WhatsApp's live sw.js reports
  // [2,3000,1056665813]. The server answers every registration/login
  // attempt on the old version with <failure reason="405">, so no socket
  // could connect at all, fresh creds or not (proven live 2026-12-01:
  // a scratch socket with the old version got 405 in ~4s, with the live
  // version it got a QR immediately — same machine, same code). Read the
  // live version from web.whatsapp.com/sw.js instead, and fall back to
  // the last known-good version rather than Baileys' stale bundled one.
  // v11.10: fetchLatestWaWebVersion() returns the STALE bundled Baileys
  // version [2,3000,1043857760] (with isLatest:false) whenever its sw.js
  // fetch fails — and v11.7 accepted it blindly. That is exactly what
  // happened 2026-12-01 20:49:31: the boot used 1043857760, WhatsApp
  // answered 405, and the v11.6 auto-repair then DELETED all 74 auth rows
  // as "logged out". So: accept the fetched version ONLY when Baileys says
  // it is latest AND it is newer than the fallback floor; otherwise keep
  // the fallback. Never again let a failed fetch silently downgrade the
  // version and wipe a good session.
  let version: any = [2, 3000, 1056665813];
  try {
    const latest: any = await Promise.race([
      fetchLatestWaWebVersion(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('version fetch timeout')), 10000)),
    ]);
    if (latest && latest.isLatest && Array.isArray(latest.version) && latest.version[2] > version[2]) {
      version = latest.version;
    } else {
      console.log('[whatsapp] WA version fetch not latest, keeping fallback:', JSON.stringify(version));
    }
  } catch { /* keep the fallback version */ }
  console.log('[whatsapp] WA version:', JSON.stringify(version));

  sock = makeWASocket({
    version,
    auth: authState,
    logger: pino({ level: 'silent' }),
    browser: ['WhatsApp Panel', 'Chrome', '1.0.0'],
    syncFullHistory: false, // v11.8: was true — on a fresh pairing Baileys
    // then pulls the FULL history of every chat into memory. On the free
    // 512 MB Render instance (Node heap ~256 MB) that OOMs ~40 s after
    // connect and loops forever (proven live 2026-12-01 20:17-20:27 PKT:
    // 5 crashes, "FATAL ERROR: JavaScript heap out of memory", SIGABRT).
    // History already lives in the Supabase store (300 chats), and new
    // messages arrive live, so a full re-pull is not needed.
    markOnlineOnConnect: false,
    connectTimeoutMs: 60000,
  });

  const mySock = sock;
  // Stale-socket guard (v11.6): a dead socket must never save creds again.
  // Without this, a socket ended by logout()/watchdog could still fire
  // creds.update afterwards and write its dead creds.json straight back
  // into the store after the session was cleared (the v11.5 logout fix
  // ended the socket first, but an in-flight creds.update could still
  // land — seen live 2026-12-01: two logouts, still no QR).
  mySock.ev.on('creds.update', async () => { if (sock !== mySock) return; await saveCreds(); backupSoon(); });
  mySock.ev.on('connection.update', (update: any) => {
    // Ignore events from a socket that has already been replaced (watchdog
    // restart or a reboot): a stale close event must not trigger a second
    // boot on top of the fresh socket.
    if (sock !== mySock) return;
    const { connection, lastDisconnect, qr } = update;
    if (qr) { currentQr = qr; autoRepairDone = false; setState({ status: 'qr' }); }
    if (connection === 'open') {
      currentQr = null;
      autoRepairDone = false;
      console.log('[whatsapp] connection open as', mySock.user ? String(mySock.user.id).split(':')[0] : '?');
      lastConnectedAt = Date.now(); reconnectAttempts = 0; nextReconnectAt = null; lastDisconnectCode = null;
      setState({ status: 'connected', me: mySock.user ? String(mySock.user.id).split(':')[0] : null, lastError: null });
      makeBackup('connected').catch(() => { /* ignore */ });
      ensureGroupNames().catch(() => { /* ignore */ });
      // v11.9: was an immediate sweepMediaBackfill() — its downloads
      // competed with the post-connect message flood for heap. Wait 60 s
      // so the flood settles first.
      const backfillTimer = setTimeout(() => sweepMediaBackfill(), 60000);
      backfillTimer.unref();
    }
    if (connection === 'connecting') setState({ status: 'connecting' });
    if (connection === 'close') {
      currentQr = null;
      const code = lastDisconnect?.error?.output?.statusCode;
      // Baileys 6.7.24: DisconnectReason.loggedOut is 401, but WhatsApp
      // kills a dead session with 405, which is not in the enum at all.
      // Treating 405 as a reconnectable drop spun a 15-second 405 loop
      // for hours (seen live 2026-12-01, ~200 closes) and no QR was ever
      // emitted, because Baileys only emits a QR when there are no creds
      // to present — this socket always had the dead ones.
      const loggedOut = code === DisconnectReason.loggedOut || code === 405;
      lastDisconnectCode = typeof code === 'number' ? code : null;
      console.log('[whatsapp] connection closed, code:', code, loggedOut ? '(logged out)' : '(will reconnect)');
      if (loggedOut) {
        setState({
          status: 'logged_out',
          lastError: 'WhatsApp logged this session out. Scan the QR code again.',
        });
        if (!autoRepairDone) {
          // Clear the dead session once and boot a fresh socket so a QR
          // is emitted. If the fresh socket is killed again, the clear
          // is not sticking: stop looping and say so plainly.
          autoRepairDone = true;
          setTimeout(() => { void repairLoggedOutSession(); }, 2000);
        } else {
          setState({ status: 'error', lastError: 'Session clear nahi ho raha. Panel se logout dabakar dobara QR lein.' });
        }
      } else {
        reconnectAttempts += 1;
        const delay = Math.min(60000, 3000 * Math.pow(2, Math.min(reconnectAttempts - 1, 4)));
        nextReconnectAt = Date.now() + delay;
        console.log('[whatsapp] reconnect attempt', reconnectAttempts, 'in', delay, 'ms');
        setState({ status: 'reconnecting', lastError: null });
        setTimeout(() => { nextReconnectAt = null; void bootWithRetry(); }, delay);
      }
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
      if (!u.key?.id) continue;
      let jid: string | undefined = u.key.remoteJid;
      if (!jid) continue;
      const alt = u.key.remoteJidAlt;
      if (jid.endsWith('@lid') && alt && String(alt).endsWith('@s.whatsapp.net')) jid = String(alt);
      // Reactions can arrive as an update rather than a new message.
      const react = u.update?.message ? unwrapContent(u.update.message).reactionMessage : null;
      if (react) { applyReaction(jid, react); continue; }
      if (u.update?.status == null) continue;
      const arr = messages.get(jid);
      const item = arr?.find(x => x.id === u.key.id);
      if (item) { item.status = Number(u.update.status); saveStore(); emit('message', { jid, message: item, update: true }); }
    }
  });
}

export interface QuoteRef { id: string; text?: string; sender?: string; fromMe?: boolean }

// A minimal WAMessage for Baileys' `quoted` option: the server only reads the
// key (stanza id, sender) and message (preview text) from it.
function quotedMessage(jid: string, quote: QuoteRef): any {
  return {
    key: { remoteJid: jid, id: quote.id, fromMe: !!quote.fromMe },
    message: { conversation: quote.text || '' },
    messageTimestamp: Math.floor(Date.now() / 1000),
  };
}

const chatTarget = (jid: string): string => (jid.endsWith('@lid') ? (lidToPn.get(jid) || jid) : jid);

export async function sendText(jid: string, text: string, quote?: QuoteRef): Promise<void> {
  if (!sock || state.status !== 'connected') throw new Error('WhatsApp is not connected');
  const target = chatTarget(jid);
  const opts = quote && quote.id ? { quoted: quotedMessage(target, quote) } : undefined;
  const sent = await sock.sendMessage(target, { text }, opts);
  if (!sent) return;
  recordMessage(sent, false);
  if (quote && quote.id && sent.key?.id) {
    patchMessage(String(sent.key.remoteJid || target), String(sent.key.id), {
      quotedId: quote.id,
      quotedText: quote.text || '[Message]',
      quotedSender: quote.sender,
    });
  }
}

export interface CreateGroupResult { jid: string; inviteCode: string | null; inviteLink: string | null }

// Create a WhatsApp group with no added participants, optionally set its
// description, fetch the invite link, and send a first message.
export async function createGroup(name: string, description?: string, firstMessage?: string): Promise<CreateGroupResult> {
  if (!sock || state.status !== 'connected') throw new Error('WhatsApp is not connected');
  const meta: any = await sock.groupCreate(String(name).slice(0, 100), []);
  const jid = String(meta?.id || '');
  if (!jid) throw new Error('Group create returned no jid');
  if (description) {
    try { await sock.groupUpdateDescription(jid, String(description).slice(0, 512)); } catch { /* description is best effort */ }
  }
  let inviteCode: string | null = null;
  try { inviteCode = (await sock.groupInviteCode(jid)) || null; } catch { inviteCode = null; }
  if (firstMessage) await sendText(jid, String(firstMessage).slice(0, 4000));
  return { jid, inviteCode, inviteLink: inviteCode ? `https://chat.whatsapp.com/${inviteCode}` : null };
}

// Resolve a group invite code (chat.whatsapp.com/<code>) to group metadata,
// so daily posts can target a group whose jid was not stored.
export async function getGroupByInvite(code: string): Promise<any> {
  if (!sock || state.status !== 'connected') throw new Error('WhatsApp is not connected');
  const meta: any = await sock.groupGetInviteInfo(String(code).trim());
  if (!meta?.id) throw new Error('group not found');
  return { id: String(meta.id), subject: meta.subject || null, size: meta.size || null };
}

export interface SendMediaInput {
  kind: 'image' | 'video' | 'document' | 'audio' | 'voice';
  data: Buffer;
  fileName?: string;
  caption?: string;
  mime?: string;
}

const MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf', doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt: 'text/plain', csv: 'text/csv', zip: 'application/zip',
  mp3: 'audio/mpeg', ogg: 'audio/ogg', m4a: 'audio/mp4', wav: 'audio/wav',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  mp4: 'video/mp4', mov: 'video/quicktime', '3gp': 'video/3gpp',
};

function mimeFor(name: string | undefined, hinted: string | undefined): string | undefined {
  if (hinted) return hinted;
  const ext = String(name || '').split('.').pop()?.toLowerCase() || '';
  return MIME_BY_EXT[ext];
}

// Upload a file from the panel and send it as WhatsApp media. The bytes are
// written to the media store under the sent message id up front, so the
// outgoing bubble renders the photo/audio/document it just sent instead of a
// text placeholder.
export async function sendMedia(jid: string, input: SendMediaInput): Promise<void> {
  if (!sock || state.status !== 'connected') throw new Error('WhatsApp is not connected');
  if (!input.data.length) throw new Error('That file is empty.');
  if (input.data.length > MAX_MEDIA_BYTES) throw new Error('Files must be 16 MB or smaller.');
  const target = chatTarget(jid);
  const caption = (input.caption || '').trim().slice(0, 1024);
  const fileName = (input.fileName || '').replace(/[\r\n"]/g, '').trim().slice(0, 180) || undefined;
  const mime = mimeFor(fileName, input.mime);
  let content: any;
  let recordKind: MediaKind;
  let label: string;
  switch (input.kind) {
    case 'image':
      content = { image: input.data, caption: caption || undefined };
      recordKind = 'image';
      label = caption ? `[Photo] ${caption}` : '[Photo]';
      break;
    case 'video':
      content = { video: input.data, caption: caption || undefined, mimetype: mime || 'video/mp4' };
      recordKind = 'video';
      label = caption ? `[Video] ${caption}` : '[Video]';
      break;
    case 'document':
      content = { document: input.data, fileName: fileName || 'file', caption: caption || undefined, mimetype: mime || 'application/octet-stream' };
      recordKind = 'document';
      label = `[Document] ${fileName || ''}`.trim();
      break;
    case 'voice':
      content = { audio: input.data, mimetype: mime || 'audio/ogg; codecs=opus', ptt: true };
      recordKind = 'audio';
      label = '[Voice message]';
      break;
    default:
      content = { audio: input.data, mimetype: mime || 'audio/mpeg', ptt: false };
      recordKind = 'audio';
      label = '[Audio]';
  }
  const sent = await sock.sendMessage(target, content);
  if (!sent?.key?.id) return;
  recordMessage(sent, false);
  const recJid = String(sent.key.remoteJid || target);
  const id = String(sent.key.id);
  const storedMime = baseType(mime, recordKind === 'document' ? 'application/octet-stream' : recordKind === 'video' ? 'video/mp4' : recordKind === 'audio' ? (input.kind === 'voice' ? 'audio/ogg' : 'audio/mpeg') : 'image/jpeg');
  try {
    await writeMediaRaw(recJid, id, JSON.stringify({ mime: storedMime, name: fileName || null, data: input.data.toString('base64') }));
  } catch (e: any) {
    console.error('[whatsapp] storing sent media failed:', e.message);
  }
  patchMessage(recJid, id, { text: label, media: true, mediaKind: recordKind, mime: storedMime, fileName, fileSize: input.data.length });
}

export async function sendReaction(jid: string, messageId: string, emoji: string, fromMe: boolean): Promise<void> {
  if (!sock || state.status !== 'connected') throw new Error('WhatsApp is not connected');
  const target = chatTarget(jid);
  const clean = emoji.trim().slice(0, 16);
  await sock.sendMessage(target, { react: { text: clean, key: { remoteJid: target, id: messageId, fromMe } } });
  const rec = (messages.get(jid) || []).find(x => x.id === messageId);
  if (!rec) return;
  const next: Record<string, string> = { ...(rec.reactions || {}) };
  if (clean) next.me = clean; else delete next.me;
  patchMessage(jid, messageId, { reactions: Object.keys(next).length ? next : undefined });
}

export interface StatusInput { text?: string; data?: Buffer; mime?: string; caption?: string }

function statusRecipients(): string[] {
  const out = new Set<string>();
  for (const c of listContacts()) {
    const pn = toPn(c.id);
    if (pn.endsWith('@s.whatsapp.net')) out.add(pn);
    if (out.size >= 500) break;
  }
  return [...out];
}

// Post to the owner's own status (visible for 24h to their contacts).
export async function sendStatus(input: StatusInput): Promise<void> {
  if (!sock || state.status !== 'connected') throw new Error('WhatsApp is not connected');
  const text = (input.text || '').trim().slice(0, 700);
  const caption = (input.caption || '').trim().slice(0, 300);
  const recipients = statusRecipients();
  const opts = recipients.length ? { statusJidList: recipients } : {};
  if (input.data && input.data.length) {
    if (!/^image\//i.test(input.mime || '')) throw new Error('A status can carry text or one image.');
    if (input.data.length > 5 * 1024 * 1024) throw new Error('Status images must be 5 MB or smaller.');
    await sock.sendMessage('status@broadcast', { image: input.data, caption: caption || undefined }, opts);
    return;
  }
  if (!text) throw new Error('Write something or add an image.');
  await sock.sendMessage('status@broadcast', { text }, opts);
}

export async function logout(): Promise<void> {
  // End the old socket FIRST (v11.5): a still-cycling dead socket keeps
  // firing creds.update, and its saveCreds writes the dead creds straight
  // back into the store after restoreAuth({}) has cleared them — the fresh
  // boot then loads the same dead session and no QR ever appears (seen
  // live 2026-12-01: wa-logout returned ok but the 405 loop continued).
  const old = sock;
  sock = null;
  try { old?.end(new Error('logout')); } catch { /* ignore */ }
  try { old?.ws?.close(); } catch { /* ignore */ }
  try {
    const before = await getStateProvider().snapshotAuth();
    await getStateProvider().restoreAuth({});
    const after = await getStateProvider().snapshotAuth();
    console.log(`[whatsapp] logout: cleared ${Object.keys(before || {}).length} auth rows, ${Object.keys(after || {}).length} remain`);
  } catch (e: any) { console.error('[whatsapp] logout: session clear failed:', e.message); }
  currentQr = null;
  setState({ status: 'logged_out', me: null });
  setTimeout(() => { void bootWithRetry(); }, 1000);
}

// Auto-repair after WhatsApp kills the session (v11.6): clear the dead
// session (verified: zero auth rows must remain) and boot a fresh socket
// so Baileys emits a QR for re-pairing.
let autoRepairDone = false;
async function repairLoggedOutSession(): Promise<void> {
  try {
    const before = await getStateProvider().snapshotAuth();
    await getStateProvider().restoreAuth({});
    const after = await getStateProvider().snapshotAuth();
    console.log(`[whatsapp] logged-out repair: cleared ${Object.keys(before || {}).length} auth rows, ${Object.keys(after || {}).length} remain`);
  } catch (e: any) {
    console.error('[whatsapp] logged-out repair failed:', e.message);
  }
  currentQr = null;
  setState({ status: 'logged_out', me: null });
  void bootWithRetry();
}

// Boot (and reboot) with retries: a brief storage/database outage must not
// strand the panel in its error state (seen live 2026-11-30: a transient
// Supabase 522 left the panel dead until a manual redeploy). loadStore +
// connect retry until the socket exists; later drops are handled by the
// connection.update close handler, which routes through here too.
// loadStore is idempotent, so re-entry is safe.
// Backoff (v11.1): 30s, 60s, 120s, 240s, then every 300s. Hammering a
// database that is already IO-throttled (the 2026-11-30 disk-IO-budget
// incident) only keeps it exhausted; backing off lets it recover, and the
// boot lands on its own when it does.
let bootInProgress = false;
export async function bootWithRetry(): Promise<void> {
  if (bootInProgress) return;
  bootInProgress = true;
  try {
    let delay = 30000;
    for (;;) {
      try {
        await loadStore();
        await connect();
        return;
      } catch (e: any) {
        console.error(`[whatsapp] start failed, retrying in ${Math.round(delay / 1000)}s:`, e.message);
        setState({ status: 'error', lastError: e.message });
        await new Promise(r => setTimeout(r, delay));
        delay = Math.min(delay * 2, 300000);
      }
    }
  } finally {
    bootInProgress = false;
  }
}

// Watchdog (v11.4): a Baileys socket can die silently — no close event, no
// error, the process stays alive and the panel reports "connecting" forever
// (seen live 2026-12-01: silent from ~04:48, still down 7 hours later
// because nothing noticed). Every minute, check for a socket stuck in a
// non-connected state for over 4 minutes, or a "connected" state whose
// websocket is no longer open (3 consecutive checks), and force a fresh
// boot. QR and logged-out states are left alone: only the user can fix
// those, by scanning.
let wsBadChecks = 0;
function forceSocketRestart(reason: string): void {
  console.log('[whatsapp] watchdog: forcing socket restart —', reason);
  const old = sock;
  sock = null;
  wsBadChecks = 0;
  try { old?.end(new Error('watchdog restart')); } catch { /* ignore */ }
  try { old?.ws?.close(); } catch { /* ignore */ }
  setState({ status: 'reconnecting' });
  void bootWithRetry();
}
function watchdogTick(): void {
  const st = state.status;
  if (st === 'connecting' || st === 'reconnecting') {
    if (Date.now() - statusSince > 240000) {
      forceSocketRestart(`stuck in "${st}" for over 4 minutes`);
    } else if (notOpenSince !== null && Date.now() - notOpenSince > 300000) {
      forceSocketRestart('no open connection for over 5 minutes (flip loop)');
    }
    return;
  }
  if (st === 'connected') {
    const rs = sock?.ws?.readyState;
    if (sock && rs !== undefined && rs !== 1) {
      wsBadChecks += 1;
      if (wsBadChecks >= 3) forceSocketRestart('websocket no longer open while status is connected');
    } else {
      wsBadChecks = 0;
    }
  }
}

export function startWhatsApp(): void {
  if (isSupabaseConfigured()) {
    registerSupabaseProvider();
    console.log('[whatsapp] Storage: Supabase (session + messages + backups persist across restarts)');
  } else {
    console.log('[whatsapp] Storage: local files (set SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY for persistent storage)');
  }
  void bootWithRetry();
  const wd = setInterval(watchdogTick, 60000);
  wd.unref();
}
