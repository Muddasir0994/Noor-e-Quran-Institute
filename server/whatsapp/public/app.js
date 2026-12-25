'use strict';
// Panel frontend. Served under a base path (e.g. /whatsapp/); all API and
// socket paths are relative to that base so the same files work anywhere.
const base = location.pathname.endsWith('/') ? location.pathname : location.pathname + '/';
const api = (p, opts) => fetch(base + 'api/' + p, opts);
const $ = (id) => document.getElementById(id);

let currentJid = null;
let allChats = [];
let allContacts = [];
let myJid = null;
let currentMessages = [];
let pendingQuote = null;
let sendBusy = false;
let statusImage = null;

const socket = io({ path: base + 'socket.io' });

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const yday = new Date(today); yday.setDate(today.getDate() - 1);
  if (d.toDateString() === yday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { day: '2-digit', month: 'short', year: 'numeric' });
}
function fmtClock(ts) {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return 'Today';
  const yday = new Date(today); yday.setDate(today.getDate() - 1);
  if (d.toDateString() === yday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
}
function searchValue() {
  const el = $('search');
  return el ? el.value.trim().toLowerCase() : '';
}
function numberLabel(jid) {
  return '+' + String(jid || '').split('@')[0];
}

function renderStatus(s) {
  const el = $('status');
  if (!el) return;
  const map = {
    connected: `Connected: ${s.me || ''}`,
    qr: 'Not connected. Scan the QR code below.',
    connecting: 'Connecting…',
    reconnecting: 'Reconnecting…',
    starting: 'Starting…',
    logged_out: 'Logged out. Scan the QR code to connect again.',
    error: 'Error: ' + (s.lastError || 'unknown'),
  };
  el.textContent = map[s.status] || s.status;
  $('btn-wa-logout').hidden = s.status !== 'connected';
  if (s.status === 'qr' || s.status === 'logged_out') { $('qrbox').hidden = false; if (s.status === 'qr') refreshQr(); } else $('qrbox').hidden = true;
  if (s.status === 'connected') loadMe();
}

async function refreshQr() {
  try {
    const r = await api('qr');
    const j = await r.json();
    if (j.qr) { $('qrimg').src = j.qr; $('qrbox').hidden = false; }
  } catch (_) {}
}

const AV_COLORS = ['#00a884', '#027eb5', '#ff7a59', '#8e6cc8', '#e91e63', '#009688', '#5c6bc0', '#795548', '#607d8b', '#f06292'];
function avatarColor(name) { let h = 0; for (const ch of String(name || '?')) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return AV_COLORS[h % AV_COLORS.length]; }
function initials(name) { const p = String(name || '?').trim().split(/\s+/); return (p[0] ? p[0][0] : '?') + (p.length > 1 ? p[p.length - 1][0] : ''); }
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}
// opts.size === 'large' asks the server for the full-size profile picture;
// opts.thumb overlays a status preview image on top of the avatar.
function avatarHtml(jid, name, cls, opts) {
  opts = opts || {};
  const label = name || jid || '?';
  const sizeQ = opts.size === 'large' ? '&size=large' : '';
  const thumb = opts.thumb
    ? `<img class="status-thumb" alt="" loading="lazy" src="${opts.thumb}" onerror="this.remove()">`
    : '';
  return `<span class="avatar ${cls || ''}" style="background:${avatarColor(label)}"><span class="av-ini">${escapeHtml(initials(label))}</span><img alt="" loading="lazy" src="${base}api/avatar?jid=${encodeURIComponent(jid)}${sizeQ}" onerror="this.remove()">${thumb}</span>`;
}
function swapAvatar(id, html) {
  const el = $(id);
  if (!el) return;
  const withId = html.replace('class="avatar', `id="${id}" class="avatar`);
  el.outerHTML = withId;
  if (!$(id)) el.id = id; // never leave the slot unreachable
}

async function loadMe() {
  try {
    const r = await api('me');
    if (!r.ok) return;
    const me = await r.json();
    if (me.id) {
      myJid = `${me.id}@s.whatsapp.net`;
      const nameEl = $('mename');
      if (nameEl) nameEl.textContent = me.name || 'WhatsApp Panel';
      swapAvatar('meavatar', avatarHtml(myJid, me.name || me.id, 'me-avatar'));
    }
  } catch (_) {}
}

function chatRow(c, opts) {
  opts = opts || {};
  const active = c.id === currentJid ? ' active' : '';
  return `<button type="button" class="chat${active}" data-jid="${encodeURIComponent(c.id)}">
      ${avatarHtml(c.id, c.name || c.id, '', opts.avatarOpts)}
      <span class="chat-body">
        <span class="chat-top"><span class="chat-name">${escapeHtml(c.name || c.id)}</span>${opts.time || ''}</span>
        <span class="chat-sub">${opts.sub || ''}</span>
      </span>
    </button>`;
}

// Design batch: friendly empty states (inline SVG mark + one line) and
// shimmer skeleton rows shown while a list is loading.
const EMPTY_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>`;
function emptyStateHtml(text) {
  return `<div class="empty-state">${EMPTY_SVG}<p>${escapeHtml(text)}</p></div>`;
}
function skeletonHtml(n) {
  let out = '';
  for (let i = 0; i < (n || 6); i++) {
    out += `<div class="skeleton-row" aria-hidden="true"><span class="skeleton-avatar"></span><span class="skeleton-lines"><span class="skeleton-line w70"></span><span class="skeleton-line w45"></span></span></div>`;
  }
  return out;
}

let chatFilter = 'all';
function renderChats() {
  const q = searchValue();
  let list = allChats.filter(c => !q || (c.name || '').toLowerCase().includes(q) || c.id.includes(q));
  if (chatFilter === 'unread') list = list.filter(c => (c.unreadCount || 0) > 0);
  if (chatFilter === 'groups') list = list.filter(c => String(c.id).endsWith('@g.us'));
  const box = $('chatlist');
  if (!box) return;
  box.innerHTML = list.map(c => chatRow(c, {
    time: `<span class="chat-time ${c.unreadCount ? 'unread' : ''}">${fmtTime(c.lastTime)}</span>`,
    sub: `<span class="chat-last">${escapeHtml(c.lastText || '')}</span>${c.unreadCount ? `<span class="badge">${c.unreadCount}</span>` : ''}`,
  })).join('') || emptyStateHtml('No chats yet. They appear here after connecting.');
  for (const el of box.querySelectorAll('.chat')) {
    el.addEventListener('click', () => openChat(decodeURIComponent(el.dataset.jid)));
  }
}

function ticks(m) {
  if (!m.fromMe) return '';
  const s = m.status == null ? 2 : m.status;
  if (s >= 4) return '<span class="ticks read" aria-label="read">&#10003;&#10003;</span>';
  if (s === 3) return '<span class="ticks" aria-label="delivered">&#10003;&#10003;</span>';
  if (s === 2) return '<span class="ticks" aria-label="sent">&#10003;</span>';
  return '<span class="ticks" aria-label="pending">&#9719;</span>';
}
function captionOf(m) {
  return String((m && m.text) || '').replace(/^\[(?:Photo|Video)\]\s*/, '').trim();
}
function mediaUrl(jid, id) {
  return `${base}api/media?jid=${encodeURIComponent(jid)}&id=${encodeURIComponent(id)}`;
}
function fmtSize(n) {
  const b = Number(n || 0);
  if (!b) return '';
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(b < 10240 ? 1 : 0) + ' KB';
  return (b / (1024 * 1024)).toFixed(1) + ' MB';
}

// One renderer per media kind: a photo, a playable video, an inline audio
// player (voice notes too) or a downloadable document row.
function mediaHtml(m, jid) {
  // Render the player whenever the message is known to carry media, even if
  // its bytes are not stored yet: requesting /api/media makes the server
  // download them on demand. Oversized items stay as text labels.
  if (!m.media && !m.mediaKind) return '';
  const kind0 = m.mediaKind || 'image';
  if (!m.media && m.fileSize) {
    const cap = kind0 === 'image' ? 3145728 : 16777216;
    if (m.fileSize > cap) return '';
  }
  const url = mediaUrl(jid, m.id);
  const caption = captionOf(m);
  const kind = m.mediaKind || 'image';
  if (kind === 'video') {
    return `<video class="bubble-video" src="${url}" controls preload="metadata" aria-label="${escapeHtml(caption || 'Video')}"></video>`;
  }
  if (kind === 'audio') {
    const isVoice = /^\[Voice message\]/.test(String(m.text || ''));
    return `<audio class="bubble-audio" src="${url}" controls preload="metadata" aria-label="${isVoice ? 'Voice message' : 'Audio message'}"></audio>`;
  }
  if (kind === 'document') {
    const name = m.fileName || 'Document';
    return `<a class="bubble-doc" href="${url}&download=1&name=${encodeURIComponent(name)}" download>
      <span class="doc-icon" aria-hidden="true">&#128196;</span>
      <span class="doc-meta"><span class="doc-name">${escapeHtml(name)}</span><span class="doc-size">${fmtSize(m.fileSize)}</span></span>
    </a>`;
  }
  return `<img class="bubble-img" src="${url}" alt="${escapeHtml(caption || 'Photo')}" loading="lazy" onerror="this.remove()">`;
}

const EMOJIS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];

function reactionsHtml(m) {
  const map = m.reactions || {};
  const counts = new Map();
  for (const emoji of Object.values(map)) counts.set(emoji, (counts.get(emoji) || 0) + 1);
  if (!counts.size) return '';
  const chips = [...counts.entries()].map(([emoji, n]) =>
    `<span class="reaction${map.me === emoji ? ' mine' : ''}" aria-label="${escapeHtml(emoji)} ${n}">${escapeHtml(emoji)}${n > 1 ? `<span class="reaction-count" aria-hidden="true">${n}</span>` : ''}</span>`).join('');
  return `<div class="reactions">${chips}</div>`;
}

function bubble(m, jid) {
  const hasMedia = !!m.media || !!m.mediaKind;
  const media = mediaHtml(m, jid);
  const shown = hasMedia
    ? (m.mediaKind === 'document' || m.mediaKind === 'audio' ? '' : captionOf(m))
    : m.text;
  const text = shown ? `<span class="txt">${escapeHtml(shown)}</span>` : '';
  const quoted = m.quotedText
    ? `<button type="button" class="quoted" data-action="jump" data-target="${escapeHtml(m.quotedId || '')}">
         <span class="quoted-who">${escapeHtml(m.quotedSender || 'Quoted message')}</span>
         <span class="quoted-text">${escapeHtml(m.quotedText)}</span>
       </button>`
    : '';
  return `<div class="msg ${m.fromMe ? 'me' : 'them'}" data-mid="${escapeHtml(m.id)}" data-fromme="${m.fromMe ? '1' : '0'}" data-text="${escapeHtml((m.text || '') + ' ' + (m.fileName || ''))}">
    <div class="bubble ${m.fromMe ? 'me' : 'them'}${hasMedia ? ' has-media' : ''}">${quoted}${media}${text}<span class="btime">${fmtClock(m.ts)}${ticks(m)}</span></div>
    ${reactionsHtml(m)}
    <div class="bubble-actions" role="group" aria-label="Message actions">
      <button type="button" data-action="reply" aria-label="Reply to this message" title="Reply">&#8617;</button>
      <button type="button" data-action="react" aria-label="React to this message" aria-expanded="false" title="React">&#9786;</button>
    </div>
    <div class="emoji-row" role="group" aria-label="Choose a reaction" hidden>
      ${EMOJIS.map(e => `<button type="button" data-emoji="${e}" aria-label="React with ${e}">${e}</button>`).join('')}
      <button type="button" class="remove" data-emoji="" aria-label="Remove your reaction">Remove</button>
    </div>
  </div>`;
}
function renderMessages(msgs) {
  currentMessages = msgs || [];
  const box = $('messages');
  if (!box) return;
  let html = '';
  let lastDay = '';
  let prev = null;
  const now = Date.now();
  for (const m of currentMessages) {
    const day = new Date(m.ts).toDateString();
    const newDay = day !== lastDay;
    if (newDay) { html += `<div class="datechip">${escapeHtml(dayLabel(m.ts))}</div>`; lastDay = day; }
    // Design batch: only genuinely new messages pop in; history renders flat.
    const fresh = m.ts && (now - Number(m.ts)) < 3000;
    // v9 grouping: same sender, same day, under 2 minutes apart renders as
    // one tight stack, like WhatsApp itself.
    const gap = prev ? Number(m.ts) - Number(prev.ts) : -1;
    const grouped = !newDay && !!prev && !!prev.fromMe === !!m.fromMe && gap >= 0 && gap < 120000;
    html += bubble(m, currentJid).replace('class="msg ', `class="msg ${fresh ? 'msg-new ' : ''}${grouped ? 'grouped ' : ''}`);
    prev = m;
  }
  box.innerHTML = html;
  applyChatSearch();
}

async function loadContacts() {
  try {
    const r = await api('contacts');
    if (r.ok) { allContacts = await r.json(); renderContacts(); }
  } catch (_) {}
}
function renderContacts() {
  const q = searchValue();
  const list = allContacts.filter(c => !q || (c.name || '').toLowerCase().includes(q) || c.id.includes(q));
  const box = $('contactlist');
  if (!box) return;
  box.innerHTML = list.map(c => chatRow(c, {
    sub: `<span class="chat-last">${escapeHtml(numberLabel(c.id))}</span>`,
  })).join('') || emptyStateHtml('No contacts yet. Contacts appear here after connecting.');
  for (const el of box.querySelectorAll('.chat')) {
    el.addEventListener('click', () => openChat(decodeURIComponent(el.dataset.jid)));
  }
}
async function loadStatuses() {
  try {
    const r = await api('statuses');
    if (r.ok) renderStatuses(await r.json());
  } catch (_) {}
}
function lastMediaItem(g) {
  const items = (g.items || []).filter(i => i.media);
  return items.length ? items[items.length - 1] : null;
}
function renderStatuses(groups) {
  const q = searchValue();
  const list = (groups || []).filter(g => !q || (g.name || '').toLowerCase().includes(q));
  const box = $('statuslist');
  if (!box) return;
  box.innerHTML = list.map(g => {
    const shot = lastMediaItem(g);
    const last = g.items[g.items.length - 1];
    const summary = `${(last.text || '').replace(/^\[Photo\]\s*/, '').trim() || 'Photo'}${g.items.length > 1 ? ` · ${g.items.length} updates` : ''}`;
    return `<button type="button" class="chat status-row" data-jid="${encodeURIComponent(g.sender)}" aria-haspopup="dialog">
      ${avatarHtml(g.sender, g.name, '', { thumb: shot ? mediaUrl('status:' + g.sender, shot.id) : null })}
      <span class="chat-body">
        <span class="chat-top"><span class="chat-name">${escapeHtml(g.name)}</span><span class="chat-time">${fmtTime(g.lastTime)}</span></span>
        <span class="chat-sub"><span class="chat-last">${escapeHtml(summary)}</span><span class="status-dot" aria-hidden="true"></span></span>
      </span>
    </button>`;
  }).join('') || emptyStateHtml('No status updates in the last 24 hours.');
  for (const el of box.querySelectorAll('.chat')) {
    const sender = decodeURIComponent(el.dataset.jid);
    el.addEventListener('click', () => openProfile(sender, el));
  }
}
function setView(v) {
  const views = { chats: 'tab-chats', contacts: 'tab-contacts', updates: 'tab-updates' };
  for (const [name, id] of Object.entries(views)) {
    const tab = $(id);
    if (!tab) continue;
    const on = name === v;
    tab.classList.toggle('active', on);
    tab.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  const lists = { chats: 'chatlist', contacts: 'contactlist', updates: 'statuslist' };
  for (const [name, id] of Object.entries(lists)) {
    const el = $(id);
    if (el) el.hidden = name !== v;
  }
  const statuspost = $('statuspost');
  if (statuspost) statuspost.hidden = v !== 'updates';
  if (v === 'contacts') loadContacts();
  if (v === 'updates') loadStatuses();
}
$('tab-chats').addEventListener('click', () => setView('chats'));
$('tab-contacts').addEventListener('click', () => setView('contacts'));
$('tab-updates').addEventListener('click', () => setView('updates'));

async function openChat(jid) {
  if (!jid) return;
  currentJid = jid;
  clearReply();
  showAttachError('');
  if ($('chatsearch') && !$('chatsearch').hidden) setChatSearch(false, true);
  const chat = allChats.find(c => c.id === jid);
  const contact = allContacts.find(c => c.id === jid);
  const label = (chat && chat.name) || (contact && contact.name) || numberLabel(jid);
  const nameEl = $('chatname');
  if (nameEl) nameEl.textContent = label;
  const profileBtn = $('btn-profile');
  if (profileBtn) profileBtn.setAttribute('aria-label', `Show profile for ${label}`);
  swapAvatar('chatavatar', avatarHtml(jid, label, 'head-avatar'));
  document.body.classList.add('in-chat');
  const empty = $('empty');
  if (empty) empty.hidden = true;
  const view = $('chatview');
  if (view) {
    view.hidden = false;
    // Design batch: slide the chat view in on every open.
    view.classList.remove('view-in');
    void view.offsetWidth;
    view.classList.add('view-in');
  }
  const composer = $('composer');
  if (composer) composer.hidden = false;
  await refreshMessages();
  renderChats();
  const input = $('msginput');
  if (input && window.matchMedia('(min-width: 641px)').matches) input.focus();
}
async function refreshMessages() {
  if (!currentJid) return;
  const box = $('messages');
  if (!box) return;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 140;
  const r = await api('messages/' + encodeURIComponent(currentJid));
  if (!r.ok) return;
  const msgs = await r.json();
  renderMessages(msgs);
  if (nearBottom) scrollBottom();
}
$('btn-back').addEventListener('click', () => {
  document.body.classList.remove('in-chat');
  const list = document.querySelector('#chatlist .chat');
  if (list) list.focus();
});
function scrollBottom() { const el = $('messages'); if (el) el.scrollTop = el.scrollHeight; }

// v9: floating scroll-to-latest button, appears once the reader is
// scrolled up away from the newest messages.
(() => {
  const boxEl = $('messages');
  const btnEl = $('btn-scrolldown');
  if (!boxEl || !btnEl) return;
  boxEl.addEventListener('scroll', () => {
    const dist = boxEl.scrollHeight - boxEl.scrollTop - boxEl.clientHeight;
    btnEl.hidden = dist < 300;
  }, { passive: true });
  btnEl.addEventListener('click', () => { scrollBottom(); btnEl.hidden = true; });
})();

// ---- sending: text with optional quote, media uploads, voice notes ----
function updateReplyBar() {
  const bar = $('replybar');
  if (!bar) return;
  bar.hidden = !pendingQuote;
  if (!pendingQuote) return;
  const who = $('reply-who');
  const body = $('reply-body');
  if (who) who.textContent = pendingQuote.sender || '';
  if (body) body.textContent = pendingQuote.text || '';
}
function clearReply() { pendingQuote = null; updateReplyBar(); }
function setReply(m) {
  const chat = allChats.find(c => c.id === currentJid);
  pendingQuote = {
    id: m.id,
    text: String(m.text || '').slice(0, 300),
    sender: m.fromMe ? 'You' : ((chat && chat.name) || numberLabel(currentJid)),
    fromMe: !!m.fromMe,
  };
  updateReplyBar();
  const input = $('msginput');
  if (input) input.focus();
}
function setSending(on, label) {
  sendBusy = !!on;
  const composer = $('composer');
  if (composer) composer.setAttribute('aria-busy', sendBusy ? 'true' : 'false');
  for (const id of ['btn-send', 'btn-attach', 'btn-mic']) {
    const el = $(id);
    if (el) el.disabled = sendBusy || (id === 'btn-mic' && !!recorder);
  }
  if (label) announce(label);
}
function showAttachError(text) {
  const el = $('attach-error');
  if (!el) return;
  el.textContent = text || '';
  el.hidden = !text;
}

$('composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('msginput');
  const text = input.value.trim();
  if (!text || !currentJid || sendBusy) return;
  const quote = pendingQuote ? { ...pendingQuote } : null;
  input.value = '';
  clearReply();
  setSending(true, 'Sending message');
  try {
    const body = { jid: currentJid, text };
    if (quote) {
      body.quotedId = quote.id;
      body.quotedText = quote.text;
      body.quotedSender = quote.sender;
      body.quotedFromMe = quote.fromMe;
    }
    const r = await api('send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Could not send the message. Try again.');
  } catch (err) {
    announce(err.message);
    input.value = text;
    if (quote) { pendingQuote = quote; updateReplyBar(); }
  } finally {
    setSending(false);
  }
});
$('btn-cancel-reply').addEventListener('click', () => { clearReply(); $('msginput').focus(); });

// ---- reactions and reply from a bubble ----
function closeEmojiRows() {
  for (const row of document.querySelectorAll('#messages .emoji-row')) row.hidden = true;
  for (const btn of document.querySelectorAll('#messages [data-action="react"]')) btn.setAttribute('aria-expanded', 'false');
}
async function sendReaction(m, emoji) {
  try {
    const r = await api('react', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jid: currentJid, id: m.id, emoji, fromMe: m.fromMe }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Could not send the reaction.');
    announce(emoji ? 'Reaction sent' : 'Reaction removed');
  } catch (err) { announce(err.message); }
}
$('messages').addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  const msgEl = btn.closest('.msg');
  if (!msgEl) return;
  const m = currentMessages.find(x => x.id === msgEl.dataset.mid);
  const action = btn.dataset.action;
  if (action === 'reply' && m) { setReply(m); return; }
  if (action === 'react') {
    const row = msgEl.querySelector('.emoji-row');
    if (!row) return;
    const willOpen = row.hidden;
    closeEmojiRows();
    if (willOpen) {
      row.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
      const first = row.querySelector('button');
      if (first) first.focus();
    }
    return;
  }
  if (btn.closest('.emoji-row') && m) {
    const emoji = btn.dataset.emoji || '';
    closeEmojiRows();
    const reactBtn = msgEl.querySelector('[data-action="react"]');
    if (reactBtn) reactBtn.focus();
    sendReaction(m, emoji);
    return;
  }
  if (action === 'jump' && m && m.quotedId) {
    const target = document.querySelector(`#messages .msg[data-mid="${CSS.escape(m.quotedId)}"]`);
    if (target) {
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      target.classList.add('flash');
      setTimeout(() => target.classList.remove('flash'), 1400);
    } else announce('The quoted message is not in this chat any more.');
  }
});
$('messages').addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !document.activeElement.closest) return;
  const row = document.activeElement.closest('.emoji-row');
  if (!row) return;
  const msgEl = row.closest('.msg');
  closeEmojiRows();
  const reactBtn = msgEl && msgEl.querySelector('[data-action="react"]');
  if (reactBtn) reactBtn.focus();
});

// ---- attachments ----
function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).replace(/^data:[^,]*,/, ''));
    fr.onerror = () => reject(fr.error || new Error('Could not read the file.'));
    fr.readAsDataURL(file);
  });
}
function kindForFile(file) {
  const t = String(file.type || '');
  if (t.startsWith('image/')) return 'image';
  if (t.startsWith('video/')) return 'video';
  if (t.startsWith('audio/')) return 'audio';
  return 'document';
}
$('btn-attach').addEventListener('click', () => $('attachinput').click());
$('attachinput').addEventListener('change', () => {
  const input = $('attachinput');
  const file = input.files && input.files[0];
  input.value = '';
  if (file) sendFile(file);
});
async function sendFile(file) {
  const MAX = 16 * 1024 * 1024;
  showAttachError('');
  if (!currentJid) return;
  if (file.size > MAX) { showAttachError('Files must be 16 MB or smaller.'); return; }
  const kind = kindForFile(file);
  const caption = ($('msginput').value || '').trim();
  setSending(true, 'Uploading ' + (file.name || 'file'));
  try {
    const b64 = await fileToBase64(file);
    const body = { jid: currentJid, kind, dataBase64: b64, fileName: file.name || undefined, caption: caption.slice(0, 1024), mime: file.type || undefined };
    const r = await api('send-media', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Could not send the file.');
    if (caption) $('msginput').value = '';
    announce((file.name || 'File') + ' sent');
  } catch (err) {
    showAttachError(err.message || 'Could not send the file.');
  } finally {
    setSending(false);
  }
}

// ---- voice notes ----
let recorder = null, recStream = null, recChunks = [], recTimer = null, recStart = 0, recCancel = false;
function recLabel() {
  const sec = Math.max(0, Math.floor((Date.now() - recStart) / 1000));
  const el = $('rec-time');
  if (el) el.textContent = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}
async function startRecording() {
  if (!currentJid || sendBusy) return;
  showAttachError('');
  if (!navigator.mediaDevices || !window.MediaRecorder) {
    showAttachError('Recording is not supported in this browser. Attach an audio file instead.');
    return;
  }
  try {
    recStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (_) {
    showAttachError('Microphone access is blocked. Allow it in the browser and try again.');
    return;
  }
  const types = ['audio/ogg;codecs=opus', 'audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
  const mimeType = types.find(t => MediaRecorder.isTypeSupported(t)) || '';
  recChunks = [];
  recCancel = false;
  recorder = new MediaRecorder(recStream, mimeType ? { mimeType } : undefined);
  recorder.ondataavailable = (ev) => { if (ev.data && ev.data.size) recChunks.push(ev.data); };
  recorder.onstop = finishRecording;
  recorder.start();
  recStart = Date.now();
  $('btn-mic').setAttribute('aria-pressed', 'true');
  $('btn-mic').disabled = true;
  $('recording').hidden = false;
  recLabel();
  recTimer = setInterval(() => {
    recLabel();
    if (Date.now() - recStart >= 120000) { announce('Recording stopped at 2 minutes'); stopRecording(false); }
  }, 250);
  announce('Recording. Press Send voice note when done.');
  $('btn-rec-send').focus();
}
function stopRecording(cancel) {
  recCancel = !!cancel;
  if (recTimer) { clearInterval(recTimer); recTimer = null; }
  if (recStream) { recStream.getTracks().forEach(t => t.stop()); recStream = null; }
  if (recorder && recorder.state !== 'inactive') recorder.stop();
}
async function finishRecording() {
  const blob = new Blob(recChunks, { type: (recorder && recorder.mimeType) || 'audio/webm' });
  recorder = null;
  recChunks = [];
  $('recording').hidden = true;
  $('btn-mic').setAttribute('aria-pressed', 'false');
  $('btn-mic').disabled = sendBusy;
  $('msginput').focus();
  if (recCancel) { announce('Recording cancelled'); return; }
  if (!blob.size) { showAttachError('Nothing was recorded. Try again.'); return; }
  const mime = blob.type || 'audio/webm';
  const MAX = 16 * 1024 * 1024;
  if (blob.size > MAX) { showAttachError('Voice messages must be 16 MB or smaller.'); return; }
  setSending(true, 'Uploading voice message');
  try {
    const b64 = await fileToBase64(blob);
    const r = await api('send-media', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jid: currentJid, kind: 'voice', dataBase64: b64, fileName: 'voice.ogg', mime }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Could not send the voice message.');
    announce('Voice message sent');
  } catch (err) {
    showAttachError(err.message || 'Could not send the voice message.');
  } finally {
    setSending(false);
  }
}
$('btn-mic').addEventListener('click', () => startRecording());
$('btn-rec-cancel').addEventListener('click', () => { stopRecording(true); $('btn-mic').focus(); });
$('btn-rec-send').addEventListener('click', () => stopRecording(false));

// ---- search inside the open chat ----
function setChatSearch(open, keepFocus) {
  const bar = $('chatsearch');
  const btn = $('btn-chat-search');
  if (!bar || !btn) return;
  bar.hidden = !open;
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) { $('msgsearch').focus(); return; }
  $('msgsearch').value = '';
  applyChatSearch();
  if (!keepFocus) btn.focus();
}
function applyChatSearch() {
  const input = $('msgsearch');
  const q = input ? input.value.trim().toLowerCase() : '';
  let n = 0;
  for (const el of document.querySelectorAll('#messages .msg')) {
    const hit = !!q && String(el.dataset.text || '').toLowerCase().includes(q);
    el.classList.toggle('search-dim', !!q && !hit);
    el.classList.toggle('search-hit', hit);
    if (hit) n++;
  }
  const count = $('searchcount');
  if (count) count.textContent = q ? `${n} match${n === 1 ? '' : 'es'}` : '';
}
$('btn-chat-search').addEventListener('click', () => setChatSearch($('chatsearch').hidden));
$('btn-close-search').addEventListener('click', () => setChatSearch(false));
$('msgsearch').addEventListener('input', applyChatSearch);
$('msgsearch').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setChatSearch(false); }
});

// ---- posting a status ----
function pickStatusImage(file) {
  statusImage = file || null;
  const pick = $('statuspick');
  const clear = $('btn-status-clear');
  if (pick) { pick.hidden = !statusImage; pick.textContent = statusImage ? `Attached: ${statusImage.name}` : ''; }
  if (clear) clear.hidden = !statusImage;
}
$('btn-status-image').addEventListener('click', () => $('statusfile').click());
$('statusfile').addEventListener('change', () => {
  const input = $('statusfile');
  const file = input.files && input.files[0];
  input.value = '';
  if (file) pickStatusImage(file);
});
$('btn-status-clear').addEventListener('click', () => pickStatusImage(null));
$('btn-status-post').addEventListener('click', async () => {
  const out = $('statuspost-msg');
  const text = ($('statustext').value || '').trim();
  if (!text && !statusImage) { if (out) out.textContent = 'Write something or add an image first.'; return; }
  if (out) out.textContent = 'Posting…';
  try {
    let dataBase64;
    let mime;
    if (statusImage) {
      if (statusImage.size > 5 * 1024 * 1024) throw new Error('Status images must be 5 MB or smaller.');
      if (statusImage.type && !/^image\//.test(statusImage.type)) throw new Error('A status can only carry an image.');
      dataBase64 = await fileToBase64(statusImage);
      mime = statusImage.type || 'image/jpeg';
    }
    const r = await api('status', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: statusImage ? '' : text, caption: statusImage ? text : '', dataBase64, mime }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'Could not post the status.');
    if (out) out.textContent = 'Status posted. It is visible for 24 hours.';
    $('statustext').value = '';
    pickStatusImage(null);
    announce('Status posted');
  } catch (err) {
    if (out) out.textContent = err.message || 'Could not post the status.';
  }
});

$('search').addEventListener('input', () => { renderChats(); renderContacts(); renderStatuses(lastStatuses); });
$('btn-wa-logout').addEventListener('click', async () => {
  if (!confirm('Disconnect this WhatsApp number from the panel?')) return;
  await api('wa-logout', { method: 'POST' });
});

// ---- profile panel ----
let profileOpener = null;
function announce(text) {
  const el = $('live');
  if (el) el.textContent = text || '';
}
function trapFocus(e, panel) {
  const nodes = panel.querySelectorAll('button:not([hidden]), a[href], input:not([hidden]), [tabindex]:not([tabindex="-1"])');
  if (!nodes.length) return;
  const first = nodes[0], last = nodes[nodes.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}
async function openProfile(jid, opener) {
  if (!jid) return;
  const panel = $('profilepanel');
  if (!panel) return;
  profileOpener = opener || document.activeElement;
  const label = numberLabel(jid);
  $('profile-name').textContent = label;
  $('profile-sub').textContent = '';
  $('profile-kind').textContent = '';
  $('profile-photo').innerHTML = avatarHtml(jid, label, 'profile-avatar', { size: 'large' });
  $('profile-about-label').textContent = 'About';
  $('profile-about').textContent = 'Loading…';
  panel.hidden = false;
  $('btn-close-profile').focus();
  try {
    const r = await api('profile?jid=' + encodeURIComponent(jid));
    if (!r.ok) throw new Error('profile');
    const p = await r.json();
    const name = p.name || label;
    $('profile-name').textContent = name;
    $('profile-kind').textContent = p.isGroup ? 'Group' : 'Contact';
    $('profile-sub').textContent = p.isGroup ? `${p.participants || 0} members` : numberLabel(p.jid || jid);
    $('profile-photo').innerHTML = avatarHtml(p.jid || jid, name, 'profile-avatar', { size: 'large' });
    $('profile-about-label').textContent = p.isGroup ? 'Description' : 'About';
    $('profile-about').textContent = (p.isGroup ? p.description : p.about) || (p.isGroup ? 'No description' : 'No about text');
  } catch (_) {
    $('profile-about').textContent = 'Could not load this profile.';
  }
}
function closeProfile() {
  const panel = $('profilepanel');
  if (!panel || panel.hidden) return;
  panel.hidden = true;
  if (profileOpener && typeof profileOpener.focus === 'function') profileOpener.focus();
  profileOpener = null;
}
$('profilepanel').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeProfile(); });
$('btn-close-profile').addEventListener('click', closeProfile);
$('btn-profile').addEventListener('click', () => openProfile(currentJid, $('btn-profile')));
document.addEventListener('keydown', (e) => {
  const panel = $('profilepanel');
  if (!panel || panel.hidden) return;
  if (e.key === 'Escape') { e.preventDefault(); closeProfile(); }
  else if (e.key === 'Tab') trapFocus(e, panel);
});

// ---- backups ----
async function loadBackups() {
  const r = await api('backups');
  const list = await r.json();
  const box = $('backuplist');
  if (!box) return;
  box.innerHTML = list.length ? list.map(b => `
    <div class="backup-row">
      <span>${escapeHtml(b.name)}${b.reason ? ` <span class="muted">(${escapeHtml(b.reason)})</span>` : ''}</span>
      <span>
        <a class="btnlike" href="${base}api/backups/${encodeURIComponent(b.name)}/download">Download</a>
        <button type="button" data-restore="${escapeHtml(b.name)}">Restore</button>
      </span>
    </div>`).join('') : '<p class="muted">No backups yet.</p>';
  for (const btn of document.querySelectorAll('[data-restore]')) {
    btn.addEventListener('click', async () => {
      if (!confirm('Restore this backup? The current session will be replaced and the service needs a restart to use it.')) return;
      const r = await api('backups/' + encodeURIComponent(btn.dataset.restore) + '/restore', { method: 'POST' });
      const j = await r.json().catch(() => ({}));
      announce(j.ok ? 'Backup restored. Restart the service to apply.' : (j.error || 'Restore failed'));
      if (j.ok) alert('Restored. Restart the service to apply.');
    });
  }
}
$('btn-backups').addEventListener('click', () => { $('backupmodal').hidden = false; loadBackups(); $('btn-close-backups').focus(); });
$('backupmodal').addEventListener('click', (e) => { if (e.target === e.currentTarget) closeBackupModal(); });
function closeBackupModal() {
  $('backupmodal').hidden = true;
  $('btn-backups').focus();
}
$('btn-close-backups').addEventListener('click', closeBackupModal);
$('btn-new-backup').addEventListener('click', async () => { await api('backups', { method: 'POST' }); loadBackups(); });
document.addEventListener('keydown', (e) => {
  const modal = $('backupmodal');
  if (!modal || modal.hidden) return;
  if (e.key === 'Escape') { e.preventDefault(); closeBackupModal(); }
  else if (e.key === 'Tab') trapFocus(e, modal);
});

// ---- live events ----
let lastStatuses = [];
socket.on('status', renderStatus);
socket.on('chats', (chats) => { allChats = chats; renderChats(); loadContacts(); });
socket.on('statuses', (groups) => { lastStatuses = groups; renderStatuses(groups); });
socket.on('message', ({ jid, update }) => {
  if (jid === currentJid) refreshMessages();
  else if (!update) { api('chats').then(r => r.json()).then(cs => { allChats = cs; renderChats(); }).catch(() => {}); }
});

(async () => {
  // Design batch: skeleton rows while the first chat list loads.
  const cl = $('chatlist');
  if (cl) cl.innerHTML = skeletonHtml(6);
  const r = await api('status');
  if (r.ok) renderStatus(await r.json());
  const rc = await api('chats');
  if (rc.ok) { allChats = await rc.json(); renderChats(); }
  loadMe();
  loadContacts();
})();
setInterval(() => { if ($('qrbox') && !$('qrbox').hidden) refreshQr(); }, 20000);

// ---- v10: filter chips + mobile bottom nav + new-chat FAB ----
function syncBottomNav() {
  const map = { 'tab-chats': 'nav-chats', 'tab-contacts': 'nav-contacts', 'tab-updates': 'nav-updates' };
  for (const [tabId, navId] of Object.entries(map)) {
    const tab = $(tabId); const nav = $(navId);
    if (tab && nav) nav.classList.toggle('active', tab.classList.contains('active'));
  }
}
for (const [chipId, f] of [['chip-all', 'all'], ['chip-unread', 'unread'], ['chip-groups', 'groups']]) {
  const el = $(chipId);
  if (el) el.addEventListener('click', () => {
    chatFilter = f;
    for (const [id2] of [['chip-all'], ['chip-unread'], ['chip-groups']]) {
      const e2 = $(id2);
      if (e2) { const on = id2 === chipId; e2.classList.toggle('active', on); e2.setAttribute('aria-pressed', on ? 'true' : 'false'); }
    }
    renderChats();
  });
}
for (const [navId, tabId] of [['nav-chats', 'tab-chats'], ['nav-contacts', 'tab-contacts'], ['nav-updates', 'tab-updates']]) {
  const nav = $(navId);
  if (nav) nav.addEventListener('click', () => { const t = $(tabId); if (t) t.click(); syncBottomNav(); });
}
{ const nb = $('nav-backups'); if (nb) nb.addEventListener('click', () => { const b = $('btn-backups'); if (b) b.click(); }); }
{ const fab = $('fab-new'); if (fab) fab.addEventListener('click', () => { const t = $('tab-contacts'); if (t) t.click(); syncBottomNav(); }); }
for (const t of ['tab-chats', 'tab-contacts', 'tab-updates']) { const el = $(t); if (el) el.addEventListener('click', syncBottomNav); }
syncBottomNav();

// Touch devices: long-press a message to reveal its reply/react actions,
// like WhatsApp. A tap anywhere else hides them again.
{ const box = $('messages');
  if (box) {
    let lpTimer = null;
    const clearLp = () => { if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; } };
    box.addEventListener('touchstart', (e) => {
      const m = e.target.closest('.msg');
      if (!m) return;
      clearLp();
      lpTimer = setTimeout(() => {
        for (const el of box.querySelectorAll('.msg.show-actions')) el.classList.remove('show-actions');
        m.classList.add('show-actions');
      }, 450);
    }, { passive: true });
    box.addEventListener('touchend', clearLp);
    box.addEventListener('touchmove', clearLp, { passive: true });
    box.addEventListener('click', (e) => {
      if (!e.target.closest('.bubble-actions') && !e.target.closest('.emoji-row')) {
        for (const el of box.querySelectorAll('.msg.show-actions')) el.classList.remove('show-actions');
      }
    });
  }
}

$('btn-pairing').addEventListener('click', async () => {
  const phone = $('pairphone').value.trim();
  const out = $('paircode');
  out.hidden = false; out.textContent = 'Code ban raha hai...';
  try {
    const r = await api('pairing-code', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ phone }) });
    const j = await r.json();
    out.textContent = j.ok ? ('Aap ka code: ' + j.code) : (j.error || 'Code nahi ban saka');
  } catch (e) { out.textContent = 'Code nahi ban saka, dobara koshish karein'; }
});


// Connection health line (2026-12-26): session, aakhri connection, reconnect.
async function refreshConnHealth() {
  try {
    const r = await fetch('health'); const h = await r.json();
    const el = document.getElementById('conn-health'); if (!el) return;
    const when = h.lastConnectedAt ? new Date(h.lastConnectedAt).toLocaleString() : 'abhi nahi';
    el.textContent = 'Session: ' + (h.sessionPersisted ? 'database mein mehfooz' : 'sirf server par') +
      ' | Aakhri connection: ' + when +
      (h.reconnectAttempts ? ' | Dobara koshish: ' + h.reconnectAttempts : '') +
      (h.alert ? ' | ' + h.alert : '');
  } catch { /* ignore */ }
}
refreshConnHealth(); setInterval(refreshConnHealth, 15000);
