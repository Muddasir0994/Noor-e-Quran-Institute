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
  if (s.status === 'qr') refreshQr(); else $('qrbox').hidden = true;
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

function renderChats() {
  const q = searchValue();
  const list = allChats.filter(c => !q || (c.name || '').toLowerCase().includes(q) || c.id.includes(q));
  const box = $('chatlist');
  if (!box) return;
  box.innerHTML = list.map(c => chatRow(c, {
    time: `<span class="chat-time ${c.unreadCount ? 'unread' : ''}">${fmtTime(c.lastTime)}</span>`,
    sub: `<span class="chat-last">${escapeHtml(c.lastText || '')}</span>${c.unreadCount ? `<span class="badge">${c.unreadCount}</span>` : ''}`,
  })).join('') || '<p class="muted chatlist-empty">No chats yet. They appear here after connecting.</p>';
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
  return String((m && m.text) || '').replace(/^\[Photo\]\s*/, '').trim();
}
function mediaUrl(jid, id) {
  return `${base}api/media?jid=${encodeURIComponent(jid)}&id=${encodeURIComponent(id)}`;
}
function bubble(m, jid) {
  const caption = captionOf(m);
  const hasImg = !!m.media;
  const img = hasImg
    ? `<img class="bubble-img" src="${mediaUrl(jid, m.id)}" alt="${escapeHtml(caption || 'Photo')}" loading="lazy" onerror="this.remove()">`
    : '';
  const text = hasImg && !caption ? '' : `<span class="txt">${escapeHtml(hasImg ? caption : m.text)}</span>`;
  return `<div class="bubble ${m.fromMe ? 'me' : 'them'}${hasImg ? ' has-media' : ''}">${img}${text}<span class="btime">${fmtClock(m.ts)}${ticks(m)}</span></div>`;
}
function renderMessages(msgs) {
  const box = $('messages');
  if (!box) return;
  let html = '';
  let lastDay = '';
  for (const m of msgs || []) {
    const day = new Date(m.ts).toDateString();
    if (day !== lastDay) { html += `<div class="datechip">${escapeHtml(dayLabel(m.ts))}</div>`; lastDay = day; }
    html += bubble(m, currentJid);
  }
  box.innerHTML = html;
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
  })).join('') || '<p class="muted chatlist-empty">No contacts yet. Contacts appear here after connecting.</p>';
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
  }).join('') || '<p class="muted chatlist-empty">No status updates in the last 24 hours.</p>';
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
  if (v === 'contacts') loadContacts();
  if (v === 'updates') loadStatuses();
}
$('tab-chats').addEventListener('click', () => setView('chats'));
$('tab-contacts').addEventListener('click', () => setView('contacts'));
$('tab-updates').addEventListener('click', () => setView('updates'));

async function openChat(jid) {
  if (!jid) return;
  currentJid = jid;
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
  if (view) view.hidden = false;
  const composer = $('composer');
  if (composer) composer.hidden = false;
  await refreshMessages();
  renderChats();
  const input = $('msginput');
  if (input && window.matchMedia('(min-width: 721px)').matches) input.focus();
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

$('composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('msginput');
  const text = input.value.trim();
  if (!text || !currentJid) return;
  input.value = '';
  const r = await api('send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jid: currentJid, text }) });
  if (!r.ok) {
    const j = await r.json().catch(() => ({}));
    announce(j.error || 'Could not send the message. Try again.');
    input.value = text;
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
  const r = await api('status');
  if (r.ok) renderStatus(await r.json());
  const rc = await api('chats');
  if (rc.ok) { allChats = await rc.json(); renderChats(); }
  loadMe();
  loadContacts();
})();
setInterval(() => { if ($('qrbox') && !$('qrbox').hidden) refreshQr(); }, 20000);
