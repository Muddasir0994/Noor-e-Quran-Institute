// WhatsApp connection manager built on Baileys.
// Holds ONE session for the owner's personal number. Session files live in
// data/whatsapp/auth (snapshotted by ./backup). Chats and messages are kept
// in a small JSON store so the panel survives restarts.
import fs from 'fs';
import pino from 'pino';
import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} from '@whiskeysockets/baileys';
import { AUTH_DIR, MSG_FILE, WA_DATA_DIR, makeBackup, backupSoon } from './backup';

const MAX_PER_CHAT = 300;

export interface WaStatus { status: string; me: string | null; hasQr: boolean; lastError: string | null }
export interface ChatItem { id: string; name?: string; unreadCount?: number; lastTime?: number; lastText?: string }
export interface MsgItem { id: string; fromMe: boolean; text: string; ts: number; sender: string }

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

function loadStore(): void {
  try {
    const raw = JSON.parse(fs.readFileSync(MSG_FILE, 'utf8'));
    chats = new Map((raw.chats || []).map((c: ChatItem) => [c.id, c]));
    messages = new Map(Object.entries(raw.messages || {}));
  } catch { /* first run */ }
}
let saveTimer: NodeJS.Timeout | null = null;
function saveStore(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(WA_DATA_DIR, { recursive: true });
      fs.writeFileSync(MSG_FILE, JSON.stringify({ chats: [...chats.values()], messages: Object.fromEntries(messages) }));
    } catch (e: any) { console.error('[whatsapp] store save failed:', e.message); }
  }, 800);
  saveTimer.unref();
}

function textOf(msg: any): string {
  const m = msg.message || {};
  if (m.conversation) return m.conversation;
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text;
  if (m.imageMessage) return m.imageMessage.caption ? `[Photo] ${m.imageMessage.caption}` : '[Photo]';
  if (m.videoMessage) return m.videoMessage.caption ? `[Video] ${m.videoMessage.caption}` : '[Video]';
  if (m.audioMessage) return '[Voice message]';
  if (m.documentMessage) return `[Document] ${m.documentMessage.fileName || ''}`.trim();
  if (m.stickerMessage) return '[Sticker]';
  if (m.contactMessage) return `[Contact] ${m.contactMessage.displayName || ''}`.trim();
  if (m.locationMessage) return '[Location]';
  if (m.reactionMessage) return m.reactionMessage.text || '[Reaction]';
  return '[Message]';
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

function recordMessage(msg: any, notify: boolean): void {
  const jid = msg.key?.remoteJid;
  if (!jid || jid === 'status@broadcast' || !msg.message) return;
  const item: MsgItem = {
    id: msg.key.id,
    fromMe: !!msg.key.fromMe,
    text: textOf(msg),
    ts: msg.messageTimestamp ? Number(msg.messageTimestamp) * 1000 : Date.now(),
    sender: msg.key.participant || (msg.key.fromMe ? 'me' : jid),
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
}

export function listChats(): ChatItem[] {
  return [...chats.values()].sort((a, b) => (b.lastTime || 0) - (a.lastTime || 0)).slice(0, 300);
}
export function getMessages(jid: string): MsgItem[] {
  const chat = chats.get(jid);
  if (chat) { chat.unreadCount = 0; chats.set(jid, chat); saveStore(); }
  return messages.get(jid) || [];
}

// ---------- connection ----------
async function connect(): Promise<void> {
  setState({ status: 'connecting' });
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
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
    syncFullHistory: false,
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
      try { makeBackup('connected'); } catch { /* ignore */ }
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
  sock.ev.on('chats.set', ({ chats: list }: any) => { (list || []).forEach(upsertChat); saveStore(); emit('chats', listChats()); });
  sock.ev.on('chats.upsert', (list: any[]) => { (list || []).forEach(upsertChat); saveStore(); emit('chats', listChats()); });
  sock.ev.on('contacts.upsert', (list: any[]) => {
    for (const c of list || []) {
      if (!c.id) continue;
      const chat = chats.get(c.id);
      if (chat && (c.name || c.verifiedName)) chat.name = c.name || c.verifiedName;
    }
    saveStore();
  });
  sock.ev.on('messages.upsert', ({ messages: list, type }: any) => {
    for (const m of list || []) recordMessage(m, type === 'notify');
  });
}

export async function sendText(jid: string, text: string): Promise<void> {
  if (!sock || state.status !== 'connected') throw new Error('WhatsApp is not connected');
  const sent = await sock.sendMessage(jid, { text });
  if (sent) recordMessage(sent, false);
}

export async function logout(): Promise<void> {
  try { if (sock) await sock.logout(); } catch { /* ignore */ }
  fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  currentQr = null;
  setState({ status: 'logged_out', me: null });
  setTimeout(() => { connect().catch(() => { /* ignore */ }); }, 1000);
}

export function startWhatsApp(): void {
  loadStore();
  connect().catch(e => {
    console.error('[whatsapp] connect failed:', e.message);
    setState({ status: 'error', lastError: e.message });
  });
}
