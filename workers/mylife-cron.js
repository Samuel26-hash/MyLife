// Cloudflare Worker (optional, Alternative zu cron-job.org)
// Ruft alle 5 Minuten den Benachrichtigungs-Server von MyLife auf, damit
// Erinnerungen, Kursalarme und Stop-Loss-Warnungen auch bei geschlossener App kommen.
//
// Einrichtung: Workers & Pages → Create → Worker → diesen Code einfügen →
//   Settings → Variables: SITE_URL (z. B. https://mylife-41x.pages.dev) und CRON_SECRET (gleich wie im Pages-Projekt)
//   Settings → Triggers → Cron Triggers → „*/5 * * * *“
export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(fetch((env.SITE_URL || 'https://mylife-41x.pages.dev') + '/api/push', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'cron', secret: env.CRON_SECRET })
    }));
  },
  async fetch() { return new Response('MyLife-Cron läuft.'); }
};
