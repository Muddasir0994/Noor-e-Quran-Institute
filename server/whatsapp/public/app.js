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

function renderStatus(s) {
  const el = $('status');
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
function avatarHtml(jid, name, cls) {
  const label = name || jid || '?';
  return `<span class="avatar ${cls || ''}" style="background:${avatarColor(label)}"><span class="av-ini">${escapeHtml(initials(label))}</span><img alt="" loading="lazy" src="${base}api/avatar?jid=${encodeURIComponent(jid)}" onerror="this.remove()"></span>`;
}

async function loadMe() {
  try {
    const r = await api('me');
    if (!r.ok) return;
    const me = await r.json();
    if (me.id) {
      myJid = `${me.id}@s.whatsapp.net`;
      $('mename').textContent = me.name || 'WhatsApp Panel';
      const av = $('meavatar');
      av.outerHTML = avatarHtml(myJid, me.name || me.id, 'me-avatar').replace('class="avatar', 'id="meavatar" class="avatar');
    }
  } catch (_) {}
}

function renderChats() {
  const q = $('search').value.trim().toLowerCase();
  const list = allChats.filter(c => !q || (c.name || '').toLowerCase().includes(q) || c.id.includes(q));
  $('chatlist').innerHTML = list.map(c => `
    <div class="chat ${c.id === currentJid ? 'active' : ''}" data-jid="${encodeURIComponent(c.id)}">
      ${avatarHtml(c.id, c.name || c.id)}
      <div class="chat-body">
        <div class="chat-top"><span class="chat-name">${escapeHtml(c.name || c.id)}</span><span class="chat-time ${c.unreadCount ? 'unread' : ''}">${fmtTime(c.lastTime)}</span></div>
        <div class="chat-sub"><span class="chat-last">${escapeHtml(c.lastText || '')}</span>${c.unreadCount ? `<span class="badge">${c.unreadCount}</span>` : ''}</div>
      </div>
    </div>`).join('') || '<p class="muted chatlist-empty">No chats yet. They appear here after connecting.</p>';
  for (const el of document.querySelectorAll('.chat')) {
    el.addEventListener('click', () => openChat(decodeURIComponent(el.dataset.jid)));
  }
}

function ticks(m) {
  if (!m.fromMe) return '';
  const s = m.status == null ? 2 : m.status;
  if (s >= 4) return '<span class="ticks read">&#10003;&#10003;</span>';
  if (s === 3) return '<span class="ticks">&#10003;&#10003;</span>';
  if (s === 2) return '<span class="ticks">&#10003;</span>';
  return '<span class="ticks">&#9719;</span>';
}
function bubble(m) {
  return `<div class="bubble ${m.fromMe ? 'me' : 'them'}"><span class="txt">${escapeHtml(m.text)}</span><span class="btime">${fmtClock(m.ts)}${ticks(m)}</span></div>`;
}
function renderMessages(msgs) {
  let html = '';
  let lastDay = '';
  for (const m of msgs) {
    const day = new Date(m.ts).toDateString();
    if (day !== lastDay) { html += `<div class="datechip">${escapeHtml(dayLabel(m.ts))}</div>`; lastDay = day; }
    html += bubble(m);
  }
  $('messages').innerHTML = html;
}

async function loadContacts() {
  try {
    const r = await api('contacts');
    if (r.ok) { allContacts = await r.json(); renderContacts(); }
  } catch (_) {}
}
function renderContacts() {
  const q = $('search').value.trim().toLowerCase();
  const list = allContacts.filter(c => !q || c.name.toLowerCase().includes(q) || c.id.includes(q));
  $('contactlist').innerHTML = list.map(c => `
    <div class="chat ${c.id === currentJid ? 'active' : ''}" data-jid="${encodeURIComponent(c.id)}">
      ${avatarHtml(c.id, c.name)}
      <div class="chat-body">
        <div class="chat-top"><span class="chat-name">${escapeHtml(c.name)}</span></div>
        <div class="chat-sub"><span class="chat-last">+${escapeHtml(c.id.split('@')[0])}</span></div>
      </div>
    </div>`).join('') || '<p class="muted chatlist-empty">No contacts yet. Contacts appear here after connecting.</p>';
  for (const el of $('contactlist').querySelectorAll('.chat')) {
    el.addEventListener('click', () => openChat(decodeURIComponent(el.dataset.jid)));
  }
}
async function loadStatuses() {
  try {
    const r = await api('statuses');
    if (r.ok) renderStatuses(await r.json());
  } catch (_) {}
}
function renderStatuses(groups) {
  const q = $('search').value.trim().toLowerCase();
  const list = (groups || []).filter(g => !q || g.name.toLowerCase().includes(q));
  $('statuslist').innerHTML = list.map(g => `
    <div class="chat" data-jid="${encodeURIComponent(g.sender)}">
      ${avatarHtml(g.sender, g.name)}
      <div class="chat-body">
        <div class="chat-top"><span class="chat-name">${escapeHtml(g.name)}</span><span class="chat-time">${fmtTime(g.lastTime)}</span></div>
        <div class="chat-sub"><span class="chat-last">${escapeHtml(g.items[g.items.length - 1].text)}${g.items.length > 1 ? ` · ${g.items.length} updates` : ''}</span><span class="status-dot"></span></div>
      </div>
    </div>`).join('') || '<p class="muted chatlist-empty">No status updates in the last 24 hours.</p>';
  for (const el of $('statuslist').querySelectorAll('.chat')) {
    el.addEventListener('click', () => openChat(decodeURIComponent(el.dataset.jid)));
  }
}
function setView(v) {
  $('tab-chats').classList.toggle('active', v === 'chats');
  $('tab-contacts').classList.toggle('active', v === 'contacts');
  $('tab-updates').classList.toggle('active', v === 'updates');
  $('chatlist').hidden = v !== 'chats';
  $('contactlist').hidden = v !== 'contacts';
  $('statuslist').hidden = v !== 'updates';
  if (v === 'contacts') loadContacts();
  if (v === 'updates') loadStatuses();
}
$('tab-chats').addEventListener('click', () => setView('chats'));
$('tab-contacts').addEventListener('click', () => setView('contacts'));
$('tab-updates').addEventListener('click', () => setView('updates'));

async function openChat(jid) {
  currentJid = jid;
  const chat = allChats.find(c => c.id === jid);
  const contact = allContacts.find(c => c.id === jid);
  const label = chat ? (chat.name || jid) : (contact ? contact.name : jid);
  $('chatname').textContent = label;
  $('chatavatar').outerHTML = avatarHtml(jid, label, 'head-avatar').replace('class="avatar', 'id="chatavatar" class="avatar');
  document.body.classList.add('in-chat');
  $('empty').hidden = true;
  $('chatview').hidden = false;
  await refreshMessages();
  renderChats();
}
async function refreshMessages() {
  if (!currentJid) return;
  const nearBottom = $('messages').scrollHeight - $('messages').scrollTop - $('messages').clientHeight < 140;
  const r = await api('messages/' + encodeURIComponent(currentJid));
  const msgs = await r.json();
  renderMessages(msgs);
  if (nearBottom) scrollBottom();
}
$('btn-back').addEventListener('click', () => { document.body.classList.remove('in-chat'); });
function scrollBottom() { const el = $('messages'); el.scrollTop = el.scrollHeight; }

$('composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = $('msginput').value.trim();
  if (!text || !currentJid) return;
  $('msginput').value = '';
  const r = await api('send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jid: currentJid, text }) });
  if (!r.ok) { const j = await r.json().catch(() => ({})); alert(j.error || 'Could not send'); $('msginput').value = text; }
});
$('search').addEventListener('input', () => { renderChats(); renderContacts(); loadStatuses(); });
$('btn-wa-logout').addEventListener('click', async () => {
  if (!confirm('Disconnect this WhatsApp number from the panel?')) return;
  await api('wa-logout', { method: 'POST' });
});

// ---- backups ----
async function loadBackups() {
  const r = await api('backups');
  const list = await r.json();
  $('backuplist').innerHTML = list.length ? list.map(b => `
    <div class="backup-row">
      <span>${escapeHtml(b.name)}${b.reason ? ` <span class="muted">(${escapeHtml(b.reason)})</span>` : ''}</span>
      <span>
        <a class="btnlike" href="${base}api/backups/${encodeURIComponent(b.name)}/download">Download</a>
        <button data-restore="${escapeHtml(b.name)}">Restore</button>
      </span>
    </div>`).join('') : '<p class="muted">No backups yet.</p>';
  for (const btn of document.querySelectorAll('[data-restore]')) {
    btn.addEventListener('click', async () => {
      if (!confirm('Restore this backup? The current session will be replaced and the service needs a restart to use it.')) return;
      const r = await api('backups/' + encodeURIComponent(btn.dataset.restore) + '/restore', { method: 'POST' });
      const j = await r.json().catch(() => ({}));
      alert(j.ok ? 'Restored. Restart the service to apply.' : (j.error || 'Restore failed'));
    });
  }
}
$('btn-backups').addEventListener('click', () => { $('backupmodal').hidden = false; loadBackups(); });
$('btn-close-backups').addEventListener('click', () => { $('backupmodal').hidden = true; });
$('btn-new-backup').addEventListener('click', async () => { await api('backups', { method: 'POST' }); loadBackups(); });

// ---- live events ----
socket.on('status', renderStatus);
socket.on('chats', (chats) => { allChats = chats; renderChats(); loadContacts(); });
socket.on('statuses', (groups) => renderStatuses(groups));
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
setInterval(() => { if (!$('qrbox').hidden) refreshQr(); }, 20000);
