// Cloudflare Pages Middleware für alle /api/…-Funktionen (V15.10)
// Erlaubt Aufrufe von deinen anderen MyLife-Adressen. Das braucht die Netz-Umleitung,
// wenn ein Netz (z. B. Schul-WLAN) eine Adresse sperrt. Angemeldet wird über den
// Token im Anfrage-Text, nicht über Cookies – darum ist das sicher.
const ALLOWED = /^https:\/\/([a-z0-9-]+\.)?(mylife-41x\.pages\.dev|mylifech\.bid|mylifeinfo\.website)$/;
const cors = origin => ({
  'Access-Control-Allow-Origin': origin && ALLOWED.test(origin) ? origin : '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
  'Vary': 'Origin'
});
export async function onRequest({ request, next }) {
  const origin = request.headers.get('Origin');
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(origin) });
  const res = await next();
  if (!origin) return res;
  const out = new Response(res.body, res);
  Object.entries(cors(origin)).forEach(([k, v]) => out.headers.set(k, v));
  return out;
}
