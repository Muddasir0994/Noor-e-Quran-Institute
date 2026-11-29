'use strict';
// Panel frontend. Served under a base path (e.g. /whatsapp/); all API and
// socket paths are relative to that base so the same files work anywhere.
const base = location.pathname.endsWith('/') ? location.pathname : location.pathname + '/';
const api = (p) => fetch(base + 'api/' + p);
const $ = (id) => document.getElementById(id);

let currentJid = null;
let allChats = [];

const socket = io({ path: base + 'socket.io' });

function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
                 : d.toLocaleDateString([], { day: '2-digit', month: 'short' });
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

function renderChats() {
  const q = $('search').value.trim().toLowerCase();
  const list = allChats.filter(c => !q || (c.name || '').toLowerCase().includes(q) || c.id.includes(q));
  $('chatlist').innerHTML = list.map(c => `
    <div class="chat ${c.id === currentJid ? 'active' : ''}" data-jid="${encodeURIComponent(c.id)}">
      <div class="avatar" style="background:${avatarColor(c.name || c.id)}">${escapeHtml(initials(c.name || c.id))}</div>
      <div class="chat-body">
        <div class="chat-top"><span class="chat-name">${escapeHtml(c.name || c.id)}</span><span class="chat-time ${c.unreadCount ? 'unread' : ''}">${fmtTime(c.lastTime)}</span></div>
        <div class="chat-sub"><span class="chat-last">${escapeHtml(c.lastText || '')}</span>${c.unreadCount ? `<span class="badge">${c.unreadCount}</span>` : ''}</div>
      </div>
    </div>`).join('');
  for (const el of document.querySelectorAll('.chat')) {
    el.addEventListener('click', () => openChat(decodeURIComponent(el.dataset.jid)));
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

async function openChat(jid) {
  currentJid = jid;
  const chat = allChats.find(c => c.id === jid);
  const label = chat ? (chat.name || jid) : jid;
  $('chatname').textContent = label;
  const av = $('chatavatar');
  av.textContent = initials(label);
  av.style.background = avatarColor(label);
  document.body.classList.add('in-chat');
  $('empty').hidden = true;
  $('chatview').hidden = false;
  const r = await api('messages/' + encodeURIComponent(jid));
  const msgs = await r.json();
  $('messages').innerHTML = msgs.map(m => bubble(m)).join('');
  scrollBottom();
  renderChats();
}

function bubble(m) {
  return `<div class="bubble ${m.fromMe ? 'me' : 'them'}"><span class="txt">${escapeHtml(m.text)}</span><span class="btime">${fmtTime(m.ts)}${m.fromMe ? '<span class="ticks">&#10003;&#10003;</span>' : ''}</span></div>`;
}
$('btn-back').addEventListener('click', () => { document.body.classList.remove('in-chat'); });
function scrollBottom() { const el = $('messages'); el.scrollTop = el.scrollHeight; }

$('composer').addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = $('msginput').value.trim();
  if (!text || !currentJid) return;
  $('msginput').value = '';
  const r = await api('send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jid: currentJid, text }) });
  if (!r.ok) { const j = await r.json().catch(() => ({})); alert(j.error || 'Could not send'); }
});
$('search').addEventListener('input', renderChats);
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
socket.on('chats', (chats) => { allChats = chats; renderChats(); });
socket.on('message', ({ jid, message }) => {
  if (jid === currentJid) {
    $('messages').insertAdjacentHTML('beforeend', bubble(message));
    scrollBottom();
  }
});

(async () => {
  const r = await api('status');
  if (r.ok) renderStatus(await r.json());
  const rc = await api('chats');
  if (rc.ok) { allChats = await rc.json(); renderChats(); }
})();
setInterval(() => { if (!$('qrbox').hidden) refreshQr(); }, 20000);
