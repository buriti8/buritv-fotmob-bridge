/**
 * BuriTV · puente para la agenda de FotMob
 *
 * FotMob exige un header anti-bot ("x-mas") que solo calcula su propio JS al
 * cargar una página real; un GET directo a su API da 401. Este servicio abre
 * esas páginas en un Chromium headless (Puppeteer), deja que FotMob haga su
 * propio pedido autenticado, y devuelve ese JSON tal cual - con la misma
 * forma de URL que la API real, para que quien lo consuma (BuriTV) casi no
 * tenga que cambiar nada.
 *
 * Rutas:
 *   GET /health                                          → { ok: true }
 *   GET /api/data/tvguide?country=co[&timezone=...]      → JSON de FotMob
 *   GET /api/data/matches?date=...&timezone=...          → JSON de FotMob
 *
 * Todas salvo /health exigen el header "X-Bridge-Key" == process.env.BRIDGE_KEY.
 * Cachea cada variante por su propio TTL para no relanzar el navegador en
 * cada pedido; si falla, devuelve lo último bueno.
 */
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PORT = Number(process.env.PORT || 10000);
const BRIDGE_KEY = process.env.BRIDGE_KEY || '';
const CHROMIUM_PATH = process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium-browser';

const TVGUIDE_TTL_MS = 30 * 60 * 1000;
const MATCHES_TTL_MS = 60 * 1000;
const NAV_TIMEOUT_MS = 45000;
const BROWSER_IDLE_MS = 10 * 60 * 1000;

// ── Navegador compartido, perezoso, se cierra solo tras inactividad ──────
let browser = null;
let browserLastUse = 0;
// Dos pedidos concurrentes no deben lanzar Chromium cada uno por su cuenta:
// chocan por el mismo --user-data-dir (SingletonLock) y uno muere.
let launching = null;

async function ensureBrowser() {
    if (browser && browser.connected) return browser;
    if (launching) return launching;
    launching = (async () => {
        const puppeteer = (await import('puppeteer-core')).default;
        const b = await puppeteer.launch({
            executablePath: CHROMIUM_PATH,
            headless: true,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                `--user-data-dir=${join(tmpdir(), 'buritv-fotmob-bridge-chromium')}`,
            ],
        });
        b.on('disconnected', () => {
            if (browser === b) browser = null;
        });
        browser = b;
        return b;
    })();
    try {
        return await launching;
    } finally {
        launching = null;
    }
}

function stopIdleBrowser() {
    if (browser && Date.now() - browserLastUse > BROWSER_IDLE_MS) {
        const b = browser;
        browser = null;
        b.close().catch(() => {});
    }
}

async function closeBrowser() {
    const b = browser;
    browser = null;
    if (b) await b.close().catch(() => {});
}

/** Carga pageUrl y devuelve el JSON de la primera respuesta 200 cuya URL cumpla matchFn. */
async function fetchViaPage(pageUrl, matchFn) {
    const b = await ensureBrowser();
    browserLastUse = Date.now();
    const page = await b.newPage();
    try {
        await page.setUserAgent(
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        );
        await page.setRequestInterception(true);
        page.on('request', (req) => {
            const t = req.resourceType();
            if (t === 'image' || t === 'stylesheet' || t === 'font' || t === 'media') req.abort();
            else req.continue();
        });
        const seen = [];
        page.on('response', (res) => {
            if (res.url().includes('/api/data/')) seen.push(`${res.status()} ${res.url()}`);
        });
        const responsePromise = page.waitForResponse(
            (res) => res.status() === 200 && matchFn(res.url()),
            { timeout: NAV_TIMEOUT_MS },
        );
        await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
        try {
            const res = await responsePromise;
            return await res.json();
        } catch (e) {
            const title = await page.title().catch(() => '?');
            console.log(`[fotmob-bridge] debug title="${title}" url=${page.url()} apiSeen=${JSON.stringify(seen)}`);
            throw e;
        }
    } finally {
        await page.close().catch(() => {});
    }
}

// ── Caché por variante (tvguide con/sin timezone, matches) ───────────────
const cache = new Map(); // key → { at, data, inflight }
// Render corta la conexión a los ~30s; hay que responder antes de eso aunque
// el navegador siga cargando - el pedido sigue atrás y llena la caché para
// la próxima consulta (nowPlaying.js ya tolera un 503 ocasional).
const RESPOND_BY_MS = 20000;

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function cached(key, ttl, loader) {
    const c = cache.get(key) || { at: 0, data: null, inflight: null };
    cache.set(key, c);
    const fresh = Date.now() - c.at < ttl;
    if (fresh) return c.data;
    if (!c.inflight) {
        c.inflight = loader()
            .then((data) => {
                c.data = data;
                c.at = Date.now();
                return data;
            })
            .catch((e) => {
                console.log(`[fotmob-bridge] ${key}: ${e.message}`);
                // Reintentar pronto, no en cada pedido
                c.at = Date.now() - ttl + 15000;
                throw e;
            })
            .finally(() => {
                c.inflight = null;
            });
        c.inflight.catch(() => {}); // ya se loguea arriba; que no quede sin manejar
    }
    if (c.data) return c.data; // ya hay algo bueno: se sirve ya, se actualiza atrás
    // Primera vez: hay que esperar, pero no más de lo que Render deja antes de cortar
    const timedOut = Symbol('timeout');
    const result = await Promise.race([c.inflight, sleep(RESPOND_BY_MS).then(() => timedOut)]);
    if (result === timedOut) {
        const e = new Error('todavía cargando, reintentá en un rato');
        e.stillLoading = true;
        throw e;
    }
    return result;
}

function tvguide(country, timezone) {
    const key = `tvguide:${country}:${timezone || ''}`;
    const pageUrl = timezone
        ? `https://www.fotmob.com/es-419/tv-guide/${country}?timezone=${encodeURIComponent(timezone)}`
        : `https://www.fotmob.com/es-419/tv-guide/${country}`;
    return cached(key, TVGUIDE_TTL_MS, () =>
        fetchViaPage(
            pageUrl,
            (u) =>
                u.includes('/api/data/tvguide') &&
                u.includes(`country=${country}`) &&
                // Sin timezone pedido, FotMob igual responde con "timezone=UTC"
                // (su default), no sin el parámetro: aceptarlo también.
                (timezone ? u.includes(`timezone=${encodeURIComponent(timezone)}`) : true),
        ),
    );
}

function matches() {
    const key = 'matches';
    return cached(key, MATCHES_TTL_MS, () =>
        fetchViaPage('https://www.fotmob.com/es-419/', (u) => u.includes('/api/data/matches?date=')),
    );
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
            const country = url.searchParams.get('country') || 'co';
            const timezone = url.searchParams.get('timezone') || null;
            return json(res, 200, await tvguide(country, timezone));
        }
        if (url.pathname === '/api/data/matches') {
            return json(res, 200, await matches());
        }
        return json(res, 404, { error: 'not found' });
    } catch (e) {
        if (e.stillLoading) return json(res, 503, { error: 'still loading' });
        console.log(`[fotmob-bridge] ${req.url}: ${e.message}`);
        return json(res, 502, { error: 'fotmob fetch failed' });
    }
});

setInterval(stopIdleBrowser, 60000);

for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
        closeBrowser().finally(() => process.exit(0));
    });
}

server.listen(PORT, () => console.log(`[fotmob-bridge] escuchando en :${PORT}`));
