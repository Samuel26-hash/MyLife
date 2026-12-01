// Cloudflare Pages Function – erreichbar unter /api/push   (V15.12)
// Benachrichtigungs-Server für MyLife: Push-Mitteilungen (auch bei geschlossener App)
// und E-Mails für wichtige Erinnerungen, Kursalarme, Stop-Loss und starke Kursverluste.
//
// Einstellungen in Cloudflare (Pages-Projekt → Settings → Variables and Secrets):
//   VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY  → in der App unter Benachrichtigungen → Einrichtung erzeugen
//   E-Mail, eine der zwei Varianten:
//     RESEND_API_KEY (+ optional MAIL_FROM)                         → resend.com, am einfachsten
//     EMAILJS_SERVICE, EMAILJS_TEMPLATE, EMAILJS_PUBLIC, EMAILJS_PRIVATE  → wie beim Login
//   CRON_SECRET  → beliebiges langes Passwort, damit nur dein Zeitplan den Versand auslösen darf
// Speicher: KV-Bindung MYLIFE_PUSH, sonst wird die vorhandene Bindung MYLIFE benutzt.
//
// Damit Erinnerungen auch kommen, wenn keine App offen ist, muss alle 5 Minuten
//   https://DEINE-SEITE/api/push?action=cron&secret=CRON_SECRET
// aufgerufen werden (z. B. kostenlos mit cron-job.org oder dem Worker workers/mylife-cron.js).

import { onRequestGet as marketApi } from './market.js';

const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
});
const enc = new TextEncoder();
const kvOf = env => env.MYLIFE_PUSH || env.MYLIFE || null;
const okId = s => typeof s === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(s);

// ---------------------------------------------------------------- Hilfen
function b64uEnc(buf) { const b = new Uint8Array(buf); let s = ''; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function b64uDec(s) { s = String(s || '').replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Uint8Array.from(atob(s), c => c.charCodeAt(0)); }
function concat(...arrs) { const n = arrs.reduce((a, b) => a + b.length, 0), out = new Uint8Array(n); let o = 0; for (const a of arrs) { out.set(a, o); o += a.length; } return out; }
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
}

// ---------------------------------------------------------------- Web Push (RFC 8291 + VAPID RFC 8292)
export async function encryptPayload(sub, payload, fixed) {
  const uaPub = b64uDec(sub.keys.p256dh), auth = b64uDec(sub.keys.auth);
  const as = fixed && fixed.asKeys ? fixed.asKeys : await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, as.privateKey, 256));
  const ikm = await hkdf(auth, ecdh, concat(enc.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = fixed && fixed.salt ? fixed.salt : crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(payload, new Uint8Array([2]))));
  const head = new Uint8Array(21 + asPub.length);
  head.set(salt, 0); new DataView(head.buffer).setUint32(16, 4096); head[20] = asPub.length; head.set(asPub, 21);
  return concat(head, ct);
}
let vapidKeyCache = null;
async function vapidKey(env) {
  if (vapidKeyCache && vapidKeyCache.pub === env.VAPID_PUBLIC_KEY) return vapidKeyCache.key;
  const pub = b64uDec(env.VAPID_PUBLIC_KEY);
  if (pub.length !== 65) throw new Error('VAPID_PUBLIC_KEY ist ungültig');
  const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', d: String(env.VAPID_PRIVATE_KEY).trim(), x: b64uEnc(pub.slice(1, 33)), y: b64uEnc(pub.slice(33, 65)), ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  vapidKeyCache = { pub: env.VAPID_PUBLIC_KEY, key };
  return key;
}
async function vapidJwt(env, endpoint, subject) {
  const aud = new URL(endpoint).origin;
  const h = b64uEnc(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const c = b64uEnc(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: env.VAPID_SUBJECT || subject || 'mailto:mylife@example.com' })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, await vapidKey(env), enc.encode(h + '.' + c));
  return h + '.' + c + '.' + b64uEnc(sig);
}
async function sendPush(env, sub, msg, subject) {
  if (!sub || !sub.endpoint || !sub.keys) return { ok: false, error: 'kein Push-Abo' };
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) return { ok: false, error: 'VAPID-Schlüssel fehlen' };
  const body = await encryptPayload(sub, enc.encode(JSON.stringify(msg)));
  const r = await fetch(sub.endpoint, {
    method: 'POST',
    headers: { Authorization: `vapid t=${await vapidJwt(env, sub.endpoint, subject)}, k=${env.VAPID_PUBLIC_KEY}`, TTL: '86400', Urgency: 'high', 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream' },
    body
  });
  if (r.ok) return { ok: true };
  return { ok: false, gone: r.status === 404 || r.status === 410, error: 'Push ' + r.status + ' ' + (await r.text().catch(() => '')).slice(0, 120) };
}

// ---------------------------------------------------------------- E-Mail
const mailMode = env => env.RESEND_API_KEY ? 'resend' : (env.EMAILJS_SERVICE && env.EMAILJS_TEMPLATE && env.EMAILJS_PUBLIC && env.EMAILJS_PRIVATE) ? 'emailjs' : null;
const escH = s => String(s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// E-Mail im Look der App: dunkelblau, Logo, blauer Knopf. Tabellen-Layout, damit es in Gmail, Outlook und Apple Mail gleich aussieht.
export function mailHtml(title, body, url, site) {
  const logo = (site || 'https://mylife-41x.pages.dev') + '/icon-192.png';
  return `<!DOCTYPE html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark light"><meta name="supported-color-schemes" content="dark light"><title>${escH(title)}</title></head>
<body style="margin:0;padding:0;background:#020617;-webkit-text-size-adjust:100%">
<div style="display:none;max-height:0;overflow:hidden;color:#020617">${escH(body).slice(0, 110)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#020617"><tr><td align="center" style="padding:28px 14px">
 <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:520px">
  <tr><td style="padding:0 4px 16px 4px">
   <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
    <td style="vertical-align:middle"><img src="${logo}" width="40" height="40" alt="MyLife" style="display:block;border-radius:11px;border:0"></td>
    <td style="vertical-align:middle;padding-left:12px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif"><div style="font-size:20px;font-weight:900;color:#ffffff;letter-spacing:-.3px">My<span style="color:#60a5fa">Life</span></div><div style="font-size:12px;color:#94a3b8">Dein persönliches Life-Dashboard</div></td>
   </tr></table></td></tr>
  <tr><td style="background:#0f172a;border:1px solid #1e293b;border-radius:20px;overflow:hidden">
   <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
    <tr><td style="height:4px;line-height:4px;font-size:0;background:#2563eb;background-image:linear-gradient(90deg,#2563eb,#7c3aed)">&nbsp;</td></tr>
    <tr><td style="padding:26px 24px 8px 24px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif">
     <div style="font-size:11px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase;color:#60a5fa">🔔 Benachrichtigung</div>
     <div style="font-size:22px;line-height:1.3;font-weight:800;color:#ffffff;margin-top:6px">${escH(title)}</div>
    </td></tr>
    ${body ? `<tr><td style="padding:6px 24px 4px 24px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#cbd5e1">${escH(body)}</td></tr>` : ''}
    <tr><td style="padding:20px 24px 26px 24px">
     <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td style="border-radius:12px;background:#2563eb">
      <a href="${escH(url || site || '#')}" style="display:inline-block;padding:12px 22px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:14px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:12px">In MyLife öffnen →</a>
     </td></tr></table></td></tr>
   </table></td></tr>
  <tr><td style="padding:16px 8px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:11px;line-height:1.5;color:#64748b;text-align:center">
   Du bekommst diese E-Mail, weil du sie in MyLife unter <b style="color:#94a3b8">Benachrichtigungen</b> eingeschaltet hast.<br>Created by Lenny Luvuezo</td></tr>
 </table></td></tr></table></body></html>`;
}
async function sendMail(env, to, name, title, body, url, site) {
  const mode = mailMode(env);
  if (!mode) return { ok: false, error: 'E-Mail ist auf Cloudflare nicht eingerichtet (RESEND_API_KEY oder EMAILJS_…)' };
  const html = mailHtml(title, body, url, site);
  if (mode === 'resend') {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST', headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.MAIL_FROM || 'MyLife <onboarding@resend.dev>', to: [to], subject: title, text: `${title}\n\n${body}\n\n${url || ''}`, html })
    });
    if (r.ok) return { ok: true, via: 'Resend' };
    return { ok: false, error: 'Resend ' + r.status + ': ' + (await r.text().catch(() => '')).slice(0, 160) };
  }
  const r = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      service_id: env.EMAILJS_SERVICE, template_id: env.EMAILJS_NOTIFY_TEMPLATE || env.EMAILJS_TEMPLATE,
      user_id: env.EMAILJS_PUBLIC, accessToken: env.EMAILJS_PRIVATE,
      // eigene Vorlage (EMAILJS_NOTIFY_TEMPLATE) mit {{{html}}} im Inhalt → volles MyLife-Design
      template_params: { to_email: to, to_name: name || 'du', app_name: 'MyLife', purpose: title, code: body, title, message: body, url: url || '', html, subject: title }
    })
  });
  if (r.ok) return { ok: true, via: 'EmailJS' };
  const t = (await r.text().catch(() => '')).slice(0, 160);
  return { ok: false, error: 'EmailJS ' + r.status + ': ' + t + (/non-browser/i.test(t) ? ' → In EmailJS unter Account → Security „Allow EmailJS API for non-browser applications“ einschalten.' : '') };
}

// ---------------------------------------------------------------- Gerät speichern / laden
async function loadDev(kv, id) { const v = await kv.get('push:' + id); return v ? JSON.parse(v) : null; }
async function saveDev(kv, d) { d.updatedAt = Date.now(); await kv.put(d.kind === 'user' ? d.key : 'push:' + d.id, JSON.stringify(d), { expirationTtl: 60 * 60 * 24 * 90 }); }
// V16: Zeitplan pro Person (alle Geräte desselben Kontos teilen ihn) – so zählt immer der neueste Stand,
// und was du auf dem Handy erledigt hast, wird nicht mehr vom Computer gemailt.
async function sha(s) { return [...new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)))].map(b => b.toString(16).padStart(2, '0')).join(''); }
async function loadUser(kv, ukey) {
  const key = 'pushu:' + (await sha('mylife:' + ukey)).slice(0, 40);
  const v = await kv.get(key); return v ? JSON.parse(v) : { kind: 'user', key, devices: {}, sent: {}, items: [], createdAt: Date.now() };
}
function cleanSent(d) { const lim = Date.now() - 3 * 86400000; for (const k in d.sent) if (d.sent[k] < lim) delete d.sent[k]; }

// Eine Mitteilung über alle Kanäle schicken
async function deliver(env, kv, d, msg, prio, forceMail, mailOnly) {
  const out = {};
  if (!mailOnly) {
    if (d.kind === 'user') {
      // an alle Geräte dieser Person
      const res = [];
      for (const id of Object.keys(d.devices || {})) {
        const dev = await loadDev(kv, id); if (!dev) { delete d.devices[id]; continue; }
        if (!dev.sub) continue;
        const r = await sendPush(env, dev.sub, msg, d.site || dev.site).catch(e => ({ ok: false, error: e.message }));
        res.push(r); if (r.gone) { dev.sub = null; await saveDev(kv, dev); }
      }
      if (res.length) out.push = res.find(r => r.ok) || res[0];
    } else if (d.sub) {
      const r = await sendPush(env, d.sub, msg, d.site).catch(e => ({ ok: false, error: e.message }));
      out.push = r;
      if (r.gone) { d.sub = null; }
    }
  }
  if (d.email && (forceMail || (prio || 0) >= (d.emailMin || 8))) out.mail = await sendMail(env, d.email, d.name, msg.title, msg.body, d.site ? d.site + '/' + String(msg.url || '').replace(/^\.?\//, '') : '', d.site).catch(e => ({ ok: false, error: e.message }));
  d.last = Object.assign({ at: Date.now(), title: msg.title }, out);
  return out;
}

// ---------------------------------------------------------------- Kurse (für Kursalarme)
async function quote(sym, origin) {
  const r = await marketApi({ request: new Request(origin + '/api/market?action=chart&range=1d&symbol=' + encodeURIComponent(sym)), env: {} });
  const j = await r.json(); if (!j.ok) throw new Error(j.error || 'kein Kurs'); return j;
}
const fmtP = v => v == null ? '–' : (+v).toLocaleString('de-CH', { maximumFractionDigits: v >= 100 ? 2 : 4 });

// ---------------------------------------------------------------- Zeitplan abarbeiten (alle 5 Min.)
async function processDev(env, kv, d, origin, qc) {
  const now = Date.now(); d.sent = d.sent || {}; let n = 0;
  // 1) fällige Erinnerungen (höchstens 6 h verspätet nachholen)
  for (const it of (d.items || [])) {
    if (it.at > now || it.at < now - 6 * 3600000 || d.sent[it.tag]) continue;
    d.sent[it.tag] = now; n++;
    await deliver(env, kv, d, { title: it.title, body: it.body || '', tag: it.tag, url: it.url ? './' + it.url : './' }, it.prio);
  }
  // 2) Kursalarme, Stop-Loss, starke Verluste
  const today = new Date(now).toISOString().slice(0, 10), P = d.prio || {};
  const syms = [...new Set([...(d.alerts || []).map(a => a.symbol), ...(d.stops || []).map(s => s.symbol), ...(d.drops || []).map(s => s.symbol)])].slice(0, 15);
  for (const s of syms) {
    let q = qc[s];
    if (q === undefined) { try { q = qc[s] = await quote(s, origin); } catch (e) { q = qc[s] = null; } }
    if (!q || !(q.price > 0)) continue;
    for (const a of (d.alerts || []).filter(a => a.symbol === s)) {
      const tag = 'alert:' + a.id; if (d.sent[tag]) continue;
      if (a.cond === 'below' ? q.price <= a.price : q.price >= a.price) {
        d.sent[tag] = now; n++;
        await deliver(env, kv, d, { title: `Kursalarm ${s} 🔔`, body: `${s} ist ${a.cond === 'below' ? 'unter' : 'über'} ${fmtP(a.price)} (jetzt ${fmtP(q.price)} ${q.currency || ''}).${a.note ? ' ' + a.note : ''}`, tag, url: './?go=stocks' }, P.inv_target);
      }
    }
    for (const p of (d.stops || []).filter(p => p.symbol === s)) {
      const tag = `stop:${p.id}:${today}`; if (d.sent[tag]) continue;
      const dir = p.dir === 'short' ? -1 : 1, dist = dir * (q.price - p.stop) / q.price * 100;
      if (dist <= (p.pct || 1)) {
        d.sent[tag] = now; n++;
        await deliver(env, kv, d, { title: `${s}: nahe am Stop-Loss 🛑`, body: dist <= 0 ? `Der Kurs (${fmtP(q.price)}) hat deinen Stop (${fmtP(p.stop)}) erreicht.` : `Nur noch ${dist.toFixed(2)} % bis zum Stop (${fmtP(p.stop)}). Kurs: ${fmtP(q.price)}.`, tag, url: './?go=stocks' }, P.inv_stop);
      }
    }
    for (const x of (d.drops || []).filter(x => x.symbol === s)) {
      const tag = `drop:${s}:${today}`; if (d.sent[tag]) continue;
      if (q.dayChangePct != null && q.dayChangePct <= -(x.pct || 3)) {
        d.sent[tag] = now; n++;
        await deliver(env, kv, d, { title: `${s} fällt stark 📉`, body: `Heute ${q.dayChangePct.toFixed(2)} % – Kurs ${fmtP(q.price)} ${q.currency || ''}. Prüf deine Position und deinen Stop.`, tag, url: './?go=stocks' }, P.inv_drop);
      }
    }
  }
  return n;
}
async function runCron(env, kv, origin) {
  let devs = 0, sent = 0; const qc = {}, t0 = Date.now(), userMails = new Set();
  for (const prefix of ['pushu:', 'push:']) {
  let cursor;
  do {
    const L = await kv.list({ prefix, cursor });
    for (const k of L.keys) {
      if (Date.now() - t0 > 25000) break;
      const d = JSON.parse(await kv.get(k.name) || 'null'); if (!d) continue;
      if (d.kind === 'user' && d.email) userMails.add(String(d.email).toLowerCase());
      if (d.kind !== 'user' && (d.user || (!d.sub && !d.email))) continue;   // Geräte mit Konto laufen über den Personen-Zeitplan
      // V16.2: alter Geräte-Zeitplan (z. B. Computer, der die neue Version noch nie geöffnet hat) mit derselben
      // E-Mail wie ein Personen-Zeitplan → stilllegen, sonst kommen Mails für längst Erledigtes
      if (d.kind !== 'user' && d.email && userMails.has(String(d.email).toLowerCase())) {
        if ((d.items || []).length || d.email) { d.items = []; d.alerts = []; d.stops = []; d.drops = []; d.email = ''; await saveDev(kv, d); }
        continue;
      }
      devs++;
      const n = await processDev(env, kv, d, origin, qc).catch(() => 0);
      if (n) { sent += n; cleanSent(d); await saveDev(kv, d); }
    }
    cursor = L.list_complete ? null : L.cursor;
  } while (cursor && Date.now() - t0 < 25000);
  }
  await kv.put('push-cron-last', JSON.stringify({ at: Date.now(), devs, sent }));
  return { devs, sent };
}

// ---------------------------------------------------------------- Endpunkte
export async function onRequestGet({ request, env, waitUntil }) {
  const u = new URL(request.url), kv = kvOf(env);
  if (u.searchParams.get('action') === 'cron') {
    if (!kv) return json({ ok: false, error: 'no_kv' });
    if (!env.CRON_SECRET || u.searchParams.get('secret') !== env.CRON_SECRET) return json({ ok: false, error: 'falsches oder fehlendes secret (CRON_SECRET)' }, 403);
    return json(Object.assign({ ok: true }, await runCron(env, kv, u.origin)));
  }
  // Status-Seite: zeigt, was eingerichtet ist (ohne geheime Werte)
  const last = kv ? JSON.parse(await kv.get('push-cron-last') || 'null') : null;
  return json({
    ok: true, kv: !!kv, kvName: env.MYLIFE_PUSH ? 'MYLIFE_PUSH' : env.MYLIFE ? 'MYLIFE' : null,
    push: !!(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY), mail: mailMode(env), cronSecret: !!env.CRON_SECRET,
    // V16.2: kommt die Mail im MyLife-Design? (Resend immer; EmailJS nur mit eigener Vorlage, die {{{html}}} enthält)
    mailDesign: mailMode(env) === 'resend' || (mailMode(env) === 'emailjs' && !!env.EMAILJS_NOTIFY_TEMPLATE),
    cronLastRun: last ? new Date(last.at).toISOString() : null, cronMinutesAgo: last ? Math.round((Date.now() - last.at) / 60000) : null
  });
}
export async function onRequestPost({ request, env, waitUntil }) {
  const kv = kvOf(env); if (!kv) return json({ ok: false, error: 'no_kv' });
  let b; try { b = await request.json(); } catch (e) { return json({ ok: false, error: 'bad_json' }, 400); }
  const a = b.action, origin = new URL(request.url).origin;
  if (a === 'key') return env.VAPID_PUBLIC_KEY ? json({ ok: true, publicKey: env.VAPID_PUBLIC_KEY }) : json({ ok: false, error: 'no_vapid' });
  if (a === 'cron') {
    if (!env.CRON_SECRET || b.secret !== env.CRON_SECRET) return json({ ok: false, error: 'forbidden' }, 403);
    return json(Object.assign({ ok: true }, await runCron(env, kv, origin)));
  }
  if (!okId(b.device) || !okId(b.key)) return json({ ok: false, error: 'bad_device' }, 400);
  let d = await loadDev(kv, b.device);
  if (d && d.key !== b.key) return json({ ok: false, error: 'forbidden' }, 403);
  if (!d) d = { id: b.device, key: b.key, sent: {}, createdAt: Date.now() };
  d.site = origin;
  let U = null;
  if (typeof b.ukey === 'string' && /^[A-Za-z0-9_-]{16,80}$/.test(b.ukey)) {
    U = await loadUser(kv, b.ukey); U.site = origin; U.devices = U.devices || {}; U.devices[d.id] = Date.now(); d.user = U.key;
  }
  if (a === 'subscribe') {
    if (!b.sub || !b.sub.endpoint || !b.sub.keys) return json({ ok: false, error: 'bad_sub' }, 400);
    d.sub = { endpoint: b.sub.endpoint, keys: { p256dh: b.sub.keys.p256dh, auth: b.sub.keys.auth } };
    await saveDev(kv, d); if (U) await saveDev(kv, U); return json({ ok: true });
  }
  if (a === 'unsubscribe') { d.sub = null; await saveDev(kv, d); return json({ ok: true }); }
  if (a === 'sync') {
    const T = U || d, now = Date.now();
    const items = Array.isArray(b.items) ? b.items.slice(0, 150).filter(x => x && x.tag && x.at).map(x => ({ tag: String(x.tag).slice(0, 80), at: +x.at, title: String(x.title || '').slice(0, 120), body: String(x.body || '').slice(0, 300), prio: +x.prio || 5, url: String(x.url || '').slice(0, 60) })) : [];
    T.sent = T.sent || {};
    // Was vorher geplant war und jetzt fehlt, wurde erledigt oder abgeschaltet → nicht mehr senden
    const newTags = new Set(items.map(x => x.tag));
    (T.items || []).forEach(x => { if (!newTags.has(x.tag) && x.at > now - 6 * 3600000 && x.at < now + 3 * 86400000 && !T.sent[x.tag]) T.sent[x.tag] = now; });
    T.items = items.filter(x => !T.sent[x.tag]);
    T.alerts = Array.isArray(b.alerts) ? b.alerts.slice(0, 50) : [];
    T.stops = Array.isArray(b.stops) ? b.stops.slice(0, 50) : [];
    T.drops = Array.isArray(b.drops) ? b.drops.slice(0, 30) : [];
    T.prio = b.prio || {};
    T.email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.email || '') ? String(b.email).trim() : '';
    T.emailMin = +b.emailMin || 8; T.name = String(b.name || '').slice(0, 60); T.tz = String(b.tz || '').slice(0, 60);
    (b.done || []).forEach(t => { T.sent[t] = now; });
    cleanSent(T);
    if (U) { d.items = []; d.alerts = []; d.stops = []; d.drops = []; d.email = T.email; d.emailMin = T.emailMin; }
    // Fällige Erinnerungen gleich mitnehmen (falls der Zeitplan-Aufruf gerade nicht läuft)
    const n = await processDev(env, kv, T, origin, {}).catch(() => 0);
    await saveDev(kv, d); if (U) await saveDev(kv, U);
    return json({ ok: true, items: T.items.length, sentNow: n, push: !!d.sub, mail: T.email ? mailMode(env) : null, shared: !!U });
  }
  if (a === 'send' || a === 'test') {
    if (a === 'send' && b.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.email)) { d.email = String(b.email).trim(); if (b.emailMin) d.emailMin = +b.emailMin; }
    if (a === 'test' && b.email !== undefined) d.email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.email || '') ? String(b.email).trim() : d.email;
    const msg = a === 'test'
      ? { title: 'MyLife Test ✅', body: 'Wenn du das liest, funktionieren deine Benachrichtigungen.', tag: 'test', url: './' }
      : { title: String(b.title || 'MyLife').slice(0, 120), body: String(b.body || '').slice(0, 300), url: './' };
    // mailOnly: die App hat die Mitteilung schon selbst angezeigt → nur noch die E-Mail schicken
    const T = a === 'send' && U ? U : d;
    if (a === 'send' && U && b.email && !T.email) { T.email = d.email; T.emailMin = d.emailMin; }
    if (b.tag) { T.sent = T.sent || {}; if (T.sent[b.tag] && b.mailOnly) { return json({ ok: true, skipped: 'schon gesendet' }); } T.sent[b.tag] = Date.now(); }
    const out = await deliver(env, kv, T, msg, +b.prio || 5, a === 'test', !!b.mailOnly && a !== 'test');
    await saveDev(kv, d); if (U) await saveDev(kv, U);
    if (a === 'test') {
      const problems = [];
      if (!d.sub) problems.push('Push auf diesem Gerät ist nicht eingeschaltet');
      else if (out.push && !out.push.ok) problems.push(out.push.error);
      if (d.email && out.mail && !out.mail.ok) problems.push(out.mail.error);
      if (!d.email) problems.push('keine E-Mail-Adresse eingetragen');
      return json({ ok: problems.length < 2 || !!(out.push && out.push.ok) || !!(out.mail && out.mail.ok), result: out, problems });
    }
    return json({ ok: true, result: out });
  }
  return json({ ok: false, error: 'Unbekannte Aktion' }, 400);
}
