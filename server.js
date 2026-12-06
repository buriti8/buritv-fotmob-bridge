/**
 * BuriTV · puente para la agenda de FotMob
 *
 * La API de FotMob exige un header anti-bot ("x-mas") que solo calcula su
 * propio JS, así que un GET directo a la API da 401. Pero sus páginas
 * (Next.js) ya traen los mismos datos renderizados en el HTML, en
 * <script id="__NEXT_DATA__">: este servicio baja esa página con un GET
 * normal y devuelve el JSON de adentro. Antes abría las páginas en Chromium
 * headless, que solo al arrancar ya pasaba los 512 MB del plan gratis de
 * Render y lo reiniciaba por falta de memoria.
 *
 * Rutas:
 *   GET /health                                     → { ok: true }
 *   GET /api/data/tvguide?country=co[&timezone=…]   → la guía, igual que la API de FotMob
 *       (los días vienen agrupados por fecha UTC; timezone se acepta pero no cambia nada)
 *   GET /api/data/matches?ids=1,2,3                 → { leagues: [{ matches: [{ id, status, home, away }] }] }
 *       estado de esos partidos (en vivo, minuto, marcador), de la página de cada uno
 *
 * Todas salvo /health exigen el header "X-Bridge-Key" == process.env.BRIDGE_KEY.
 * Cachea cada cosa por su TTL; si FotMob falla, devuelve lo último bueno.
 */
import http from 'node:http';

const PORT = Number(process.env.PORT || 10000);
const BRIDGE_KEY = process.env.BRIDGE_KEY || '';
const ORIGIN = 'https://www.fotmob.com/es-419';
const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const TVGUIDE_TTL_MS = 30 * 60 * 1000;
const MATCH_TTL_MS = 50 * 1000;
const FETCH_TIMEOUT_MS = 20000;
const MAX_IDS = 30;
const CONCURRENCY = 4;
// Entradas de partidos viejos que ya nadie pide
const PRUNE_AFTER_MS = 6 * 60 * 60 * 1000;

/** Baja una página de FotMob y devuelve su props.pageProps. */
async function pageProps(url) {
    const res = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: 'text/html', 'Accept-Language': 'es-419,es;q=0.9' },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} en ${url}`);
    const html = await res.text();
    const tag = html.indexOf('<script id="__NEXT_DATA__"');
    if (tag < 0) throw new Error(`sin __NEXT_DATA__ en ${url}`);
    const start = html.indexOf('>', tag) + 1;
    const end = html.indexOf('</script>', start);
    return JSON.parse(html.slice(start, end))?.props?.pageProps || {};
}

// ── Caché: un pedido en vuelo por clave; si falla, se sirve lo anterior ──
const cache = new Map(); // key → { at, data, inflight }

function cached(key, ttl, loader) {
    let c = cache.get(key);
    if (!c) cache.set(key, (c = { at: 0, data: null, inflight: null }));
    if (c.data && Date.now() - c.at < ttl) return Promise.resolve(c.data);
    if (!c.inflight) {
        c.inflight = loader()
            .then((data) => {
                c.data = data;
                c.at = Date.now();
                return data;
            })
            .finally(() => {
                c.inflight = null;
            });
    }
    if (!c.data) return c.inflight;
    return c.inflight.catch((e) => {
        console.log(`[fotmob-bridge] ${key}: ${e.message} (se sirve lo anterior)`);
        return c.data;
    });
}

function tvguide(country) {
    return cached(`tvguide:${country}`, TVGUIDE_TTL_MS, async () => {
        const pp = await pageProps(`${ORIGIN}/tv-guide/${country}`);
        const guide = pp.fallback?.[`tvguide-groups:${country}`];
        if (!guide) throw new Error(`tv-guide/${country}: la página no trajo la guía`);
        return guide;
    });
}

function matchStatus(id) {
    return cached(`match:${id}`, MATCH_TTL_MS, async () => {
        const header = (await pageProps(`${ORIGIN}/match/${id}`)).header;
        if (!header?.status) throw new Error(`match/${id}: la página no trajo el estado`);
        const [home, away] = header.teams || [];
        return {
            id: Number(id),
            status: header.status,
            home: { name: home?.name, score: home?.score },
            away: { name: away?.name, score: away?.score },
        };
    });
}

async function matches(ids) {
    const found = [];
    let next = 0;
    const worker = async () => {
        while (next < ids.length) {
            const id = ids[next++];
            try {
                found.push(await matchStatus(id));
            } catch (e) {
                console.log(`[fotmob-bridge] ${e.message}`);
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, worker));
    if (!found.length) throw new Error('no se pudo leer ningún partido');
    return { leagues: [{ matches: found }] };
}

function pruneCache() {
    const old = Date.now() - PRUNE_AFTER_MS;
    for (const [key, c] of cache) {
        if (key.startsWith('match:') && !c.inflight && c.at < old) cache.delete(key);
    }
}

// ── HTTP ───────────────────────────────────────────────────────────────
function json(res, status, obj) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');

    if (url.pathname === '/health') return json(res, 200, { ok: true });

    if (BRIDGE_KEY && req.headers['x-bridge-key'] !== BRIDGE_KEY) {
        return json(res, 401, { error: 'unauthorized' });
    }

    try {
        if (url.pathname === '/api/data/tvguide') {
            const country = (url.searchParams.get('country') || 'co').toLowerCase();
            if (!/^[a-z]{2}$/.test(country)) return json(res, 400, { error: 'bad country' });
            return json(res, 200, await tvguide(country));
        }
        if (url.pathname === '/api/data/matches') {
            const ids = [...new Set((url.searchParams.get('ids') || '').split(','))]
                .filter((id) => /^\d+$/.test(id))
                .slice(0, MAX_IDS);
            if (!ids.length) return json(res, 400, { error: 'ids required' });
            return json(res, 200, await matches(ids));
        }
        return json(res, 404, { error: 'not found' });
    } catch (e) {
        console.log(`[fotmob-bridge] ${req.url}: ${e.message}`);
        return json(res, 502, { error: 'fotmob fetch failed' });
    }
});

setInterval(pruneCache, 60 * 60 * 1000);

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));

server.listen(PORT, () => console.log(`[fotmob-bridge] escuchando en :${PORT}`));
