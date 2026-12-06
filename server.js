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
            timeout: 60000,
            protocolTimeout: 90000,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-gpu',
                '--disable-crash-reporter',
                '--disable-breakpad',
                '--no-first-run',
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

// Si browser.close() no responde (Chrome quedó zombie), lo mata a la fuerza
// en vez de dejar un proceso huérfano consumiendo el límite del contenedor.
async function forceClose(b) {
    if (!b) return;
    try {
        await Promise.race([
            b.close(),
            sleep(10000).then(() => {
                throw new Error('browser.close() no respondió a tiempo');
            }),
        ]);
    } catch (e) {
        console.log(`[fotmob-bridge] no se pudo cerrar el navegador a tiempo, forzando: ${e.message}`);
        try {
            b.process()?.kill('SIGKILL');
        } catch {
            // nada más que hacer
        }
    }
}

function stopIdleBrowser() {
    if (browser && Date.now() - browserLastUse > BROWSER_IDLE_MS) {
        const b = browser;
        browser = null;
        forceClose(b);
    }
}

async function closeBrowser() {
    const b = browser;
    browser = null;
    await forceClose(b);
}

// El browser compartido quedó en mal estado (crash, protocolo colgado): se
// descarta para que el próximo pedido lance uno limpio.
async function discardBrowser(reason) {
    const b = browser;
    browser = null;
    if (!b) return;
    console.log(`[fotmob-bridge] descartando navegador: ${reason}`);
    await forceClose(b);
}

/** Carga pageUrl y devuelve el JSON de la primera respuesta 200 cuya URL cumpla matchFn. */
async function fetchViaPage(pageUrl, matchFn, timezone) {
    const b = await ensureBrowser();
    browserLastUse = Date.now();
    const page = await b.newPage();
    try {
        page.setDefaultTimeout(NAV_TIMEOUT_MS);
        await page.setUserAgent(
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        );
        // FotMob ya no lee el ?timezone= de la URL: arma su pedido a la API
        // según el timezone real del navegador (Intl). Sin esto, el reloj del
        // contenedor (UTC) nunca coincide con el que pedimos y el pedido
        // jamás matchea - queda colgado hasta el timeout, siempre.
        if (timezone) await page.emulateTimezone(timezone).catch(() => {});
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
        try {
            await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
        } catch (e) {
            // Si ni siquiera pudo navegar, probablemente el navegador/página
            // está en mal estado, no es solo que FotMob tardó.
            e.browserSuspect = true;
            throw e;
        }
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

// Si una carga queda colgada mucho más de lo que puede tardar en condiciones
// normales, se asume rota: se libera la key y se descarta el browser.
const STUCK_AFTER_MS = Math.max(NAV_TIMEOUT_MS * 2, 90000);

function looksLikeBrokenBrowser(e) {
    return Boolean(e?.browserSuspect) || /Protocol error|Target closed|Session closed|Connection closed/i.test(e?.message || '');
}

async function cached(key, ttl, loader) {
    const c = cache.get(key) || { at: 0, data: null, inflight: null, startedAt: 0, token: null };
    cache.set(key, c);
    const fresh = Date.now() - c.at < ttl;
    if (fresh) return c.data;
    if (!c.inflight) {
        const token = Symbol('load');
        c.token = token;
        c.startedAt = Date.now();
        c.inflight = loader()
            .then((data) => {
                if (c.token !== token) return data; // el watchdog ya la dio por colgada
                c.data = data;
                c.at = Date.now();
                return data;
            })
            .catch((e) => {
                console.log(`[fotmob-bridge] ${key}: ${e.message}`);
                if (c.token === token) {
                    // Reintentar pronto, no en cada pedido
                    c.at = Date.now() - ttl + 15000;
                    if (looksLikeBrokenBrowser(e)) discardBrowser(`${key}: ${e.message}`).catch(() => {});
                }
                throw e;
            })
            .finally(() => {
                if (c.token === token) c.inflight = null;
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
                // Con el navegador ya puesto en ese timezone (emulateTimezone),
                // FotMob a veces repite el parámetro y a veces no lo manda
                // porque coincide con su default para ese reloj: aceptar ambos.
                (timezone ? !u.includes('timezone=') || u.includes(`timezone=${encodeURIComponent(timezone)}`) : true),
            timezone,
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

function checkStuckLoads() {
    for (const [key, c] of cache) {
        if (c.inflight && Date.now() - c.startedAt > STUCK_AFTER_MS) {
            console.log(`[fotmob-bridge] ${key}: la carga anterior quedó colgada más de ${STUCK_AFTER_MS}ms, se libera`);
            c.token = null; // un resultado tardío de la carga vieja ya no pisa nada
            c.inflight = null;
            discardBrowser(`${key}: carga colgada`).catch(() => {});
        }
    }
}

setInterval(stopIdleBrowser, 60000);
setInterval(checkStuckLoads, 30000);

for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
        closeBrowser().finally(() => process.exit(0));
    });
}

server.listen(PORT, () => console.log(`[fotmob-bridge] escuchando en :${PORT}`));
