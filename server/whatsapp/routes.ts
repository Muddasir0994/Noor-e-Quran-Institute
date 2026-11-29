// Routes for the private WhatsApp panel, mounted by server.ts at /whatsapp.
// The panel has its OWN password lock (env WHATSAPP_PANEL_PASSWORD), fully
// separate from the site admin login. If the env var is not set, the panel
// stays disabled and only shows a "not configured" notice.
import path from 'path';
import crypto from 'crypto';
import express, { Router, Request, Response, NextFunction } from 'express';
import { Server as SocketIOServer } from 'socket.io';
import type { Server as HttpServer } from 'http';
import QRCode from 'qrcode';
import archiver from 'archiver';
import * as wa from './wa';
import { listBackups, makeBackup, restoreBackup, getBackup, startAutoBackup } from './backup';

const PUBLIC_DIR = path.join(process.cwd(), 'server', 'whatsapp', 'public');
const PASSWORD = process.env.WHATSAPP_PANEL_PASSWORD || '';

function sessionToken(): string {
  return crypto.createHmac('sha256', PASSWORD).update('wa-panel-session-v1').digest('hex');
}
function parseCookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
function authed(req: Request): boolean {
  if (!PASSWORD) return false;
  const cookie = parseCookies(req).wa_panel || '';
  const expected = sessionToken();
  return cookie.length === expected.length && crypto.timingSafeEqual(Buffer.from(cookie), Buffer.from(expected));
}

export const whatsappRouter: Router = express.Router();

whatsappRouter.use((req: Request, res: Response, next: NextFunction) => {
  if (!PASSWORD) {
    return res.status(503).type('html').send(
      '<!DOCTYPE html><html><body style="font-family:sans-serif;background:#111b21;color:#e9edef;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0">' +
      '<div style="text-align:center"><h2>WhatsApp Panel</h2><p>This panel is not configured yet.</p></div></body></html>');
  }
  next();
});

// The panel UI uses relative asset paths, so the bare /whatsapp URL must
// land on /whatsapp/ (with trailing slash) for them to resolve correctly.
whatsappRouter.use((req: Request, res: Response, next: NextFunction) => {
  if (req.path === '/' && req.originalUrl.split('?')[0] === '/whatsapp') {
    const qi = req.originalUrl.indexOf('?');
    return res.redirect('/whatsapp/' + (qi >= 0 ? req.originalUrl.slice(qi) : ''));
  }
  next();
});

// Login page + shared stylesheet are reachable without the cookie.
whatsappRouter.get('/login', (req: Request, res: Response) => res.sendFile(path.join(PUBLIC_DIR, 'login.html')));
whatsappRouter.get('/style.css', (req: Request, res: Response) => res.sendFile(path.join(PUBLIC_DIR, 'style.css')));
whatsappRouter.post('/login', (req: Request, res: Response) => {
  const pw = (req.body && req.body.password) || '';
  const ok = typeof pw === 'string' && pw.length === PASSWORD.length &&
    crypto.timingSafeEqual(Buffer.from(pw), Buffer.from(PASSWORD));
  if (!ok) return res.redirect('/whatsapp/login?e=1');
  res.setHeader('Set-Cookie', `wa_panel=${sessionToken()}; HttpOnly; Path=/whatsapp; Max-Age=${30 * 24 * 3600}; SameSite=Lax`);
  res.redirect('/whatsapp/');
});
whatsappRouter.get('/logout-panel', (req: Request, res: Response) => {
  res.setHeader('Set-Cookie', 'wa_panel=; HttpOnly; Path=/whatsapp; Max-Age=0');
  res.redirect('/whatsapp/login');
});

function guard(req: Request, res: Response, next: NextFunction): void {
  if (!authed(req)) {
    if (req.path.startsWith('/api/')) { res.status(401).json({ error: 'not logged in' }); return; }
    res.redirect('/whatsapp/login');
    return;
  }
  next();
}
whatsappRouter.use(guard);
whatsappRouter.use(express.static(PUBLIC_DIR));

whatsappRouter.get('/api/status', (req: Request, res: Response) => res.json(wa.getStatus()));
whatsappRouter.get('/api/qr', async (req: Request, res: Response) => {
  const qr = wa.getQr();
  if (!qr) return res.json({ qr: null });
  res.json({ qr: await QRCode.toDataURL(qr, { margin: 1, width: 320 }) });
});
whatsappRouter.get('/api/chats', (req: Request, res: Response) => res.json(wa.listChats()));
whatsappRouter.get('/api/me', (req: Request, res: Response) => res.json(wa.getMe()));
whatsappRouter.get('/api/contacts', (req: Request, res: Response) => res.json(wa.listContacts()));
whatsappRouter.get('/api/statuses', (req: Request, res: Response) => res.json(wa.listStatuses()));
whatsappRouter.get('/api/avatar', async (req: Request, res: Response) => {
  const jid = String(req.query.jid || '');
  if (!jid) return res.status(400).json({ error: 'jid required' });
  const size = req.query.size === 'large' ? 'image' : 'preview';
  const url = await wa.getAvatarUrl(jid, size);
  if (!url) return res.status(404).json({ error: 'no picture' });
  try {
    const up = await fetch(url);
    if (!up.ok) return res.status(404).json({ error: 'no picture' });
    const buf = Buffer.from(await up.arrayBuffer());
    res.setHeader('Content-Type', up.headers.get('content-type') || 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(buf);
  } catch { res.status(502).json({ error: 'fetch failed' }); }
});
// Stored image bytes for one message (or one image status, via the pseudo key
// `status:<senderJid>`). Private to the panel: nobody outside the session can
// pull pictures out of the message store.
whatsappRouter.get('/api/media', async (req: Request, res: Response) => {
  const jid = String(req.query.jid || '');
  const id = String(req.query.id || '');
  if (!jid || !id) return res.status(400).json({ error: 'jid and id are required' });
  try {
    const buf = await wa.getMedia(jid, id);
    if (!buf) return res.status(404).json({ error: 'media not found' });
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Content-Length', String(buf.length));
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.send(buf);
  } catch { res.status(500).json({ error: 'media read failed' }); }
});
// Contact / group profile, like clicking the header in WhatsApp Web.
whatsappRouter.get('/api/profile', async (req: Request, res: Response) => {
  const jid = String(req.query.jid || '');
  if (!jid) return res.status(400).json({ error: 'jid required' });
  try { res.json(await wa.getProfile(jid)); }
  catch (e: any) { res.status(500).json({ error: e.message || 'profile failed' }); }
});
whatsappRouter.get('/api/messages/:jid', (req: Request, res: Response) => res.json(wa.getMessages(req.params.jid)));
whatsappRouter.post('/api/send', async (req: Request, res: Response) => {
  try {
    const { jid, text } = req.body || {};
    if (!jid || !text) return res.status(400).json({ error: 'jid and text are required' });
    await wa.sendText(jid, String(text).slice(0, 4000));
    res.json({ ok: true });
  } catch (e: any) { res.status(500).json({ error: e.message }); }
});
whatsappRouter.post('/api/wa-logout', async (req: Request, res: Response) => { await wa.logout(); res.json({ ok: true }); });

// ---- backups ----
whatsappRouter.get('/api/backups', async (req: Request, res: Response) => res.json(await listBackups()));
whatsappRouter.post('/api/backups', async (req: Request, res: Response) => {
  const name = await makeBackup('manual');
  res.json({ ok: !!name, name });
});
whatsappRouter.get('/api/backups/:name/download', async (req: Request, res: Response) => {
  const rec = await getBackup(req.params.name);
  if (!rec) return res.status(404).json({ error: 'backup not found' });
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="whatsapp-panel-backup-${req.params.name}.zip"`);
  const zip = archiver('zip', { zlib: { level: 9 } });
  zip.on('error', () => res.end());
  zip.pipe(res);
  for (const [file, content] of Object.entries(rec.auth)) zip.append(content, { name: `auth/${file}` });
  if (rec.messages != null) zip.append(rec.messages, { name: 'messages.json' });
  zip.append(JSON.stringify({ createdAt: rec.createdAt, reason: rec.reason }, null, 2), { name: 'meta.json' });
  zip.finalize();
});
whatsappRouter.post('/api/backups/:name/restore', async (req: Request, res: Response) => {
  try {
    await restoreBackup(req.params.name);
    res.json({ ok: true, note: 'Session restored. Restart the service for it to take effect.' });
  } catch (e: any) { res.status(400).json({ error: e.message }); }
});

// Called once from server.ts after app.listen: attaches Socket.IO on the
// /whatsapp/socket.io path and starts the WhatsApp connection + backups.
export function initWhatsApp(httpServer: HttpServer): void {
  if (!PASSWORD) {
    console.log('[whatsapp] WHATSAPP_PANEL_PASSWORD not set; panel disabled.');
    return;
  }
  const io = new SocketIOServer(httpServer, { path: '/whatsapp/socket.io' });
  io.use((socket, next) => {
    const fakeReq = { headers: socket.handshake.headers } as Request;
    if (!authed(fakeReq)) return next(new Error('unauthorized'));
    next();
  });
  io.on('connection', (socket) => {
    socket.emit('status', wa.getStatus());
    socket.emit('chats', wa.listChats());
  });
  wa.onEvent((type, payload) => io.emit(type, payload));
  wa.startWhatsApp();
  startAutoBackup();
  console.log('[whatsapp] Panel live at /whatsapp');
}
