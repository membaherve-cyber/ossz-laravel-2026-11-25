/* OSSZ Collections service worker — offline shell.
 *
 * Every cached URL below is relative (or a same-origin asset), so the worker
 * works identically on localhost, osszcollection.com and any subfolder mount.
 */
const VERSION = 'ossz-v4';
// v4: type-safe caching — never store an HTTP-200 response whose content-type
// does not match the requested asset kind. During the 2026-11-29 WAF
// challenge episode, the host's bot-protection layer answered asset requests
// with a 200 HTML challenge page ("One moment, please..."); v3 cached it as
// /css/app.css and /js/app.js, so returning visitors kept seeing an unstyled,
// non-interactive page even after the WAF relented. v4 evicts every v3 cache
// and refuses to cache type-mismatched responses from now on.
// v3: switch static assets from cache-first to stale-while-revalidate.
// v2 used cache-first, which meant a returning visitor could keep a stale
// /js/app.js (or css) forever — the app appeared "wired to the old site"
// (dead clicks, broken nav) even though the server had moved on. SWR serves
// the cached copy instantly but always refreshes it in the background, so
// asset updates reach everyone within one load.
// v2 itself had bumped the version to evict caches left by the pre-cookie-fix
// worker; v3 repeats that eviction for any visitor stuck on v2.
const OFFLINE_URL = '/offline';

// The content-type each asset kind must carry before it may enter the cache.
// A response failing this check is still served to the caller (we do not
// break the page) but is NEVER stored, so a WAF/anti-bot interstitial can no
// longer poison the offline shell.
function contentTypeMatches(pathname, type) {
    const t = (type || '').toLowerCase();
    if (/\.(css)$/.test(pathname)) return t.includes('text/css');
    if (/\.(js|mjs)$/.test(pathname)) return t.includes('javascript');
    if (/\.(png|jpg|jpeg|webp|avif|gif|svg|ico)$/.test(pathname)) return t.includes('image/');
    if (/\.(woff2?)$/.test(pathname)) return t.includes('font/');
    return true; // unknown extension — do not restrict
}

// Static assets cached on install (stale-while-revalidate afterwards).
const PRECACHE = [
    OFFLINE_URL,
    '/css/app.css',
    '/js/app.js',
    '/icons/favicon-32.png',
    '/icons/apple-touch-icon.png',
    '/icons/icon-192.png',
    '/icons/icon-512.png',
    '/logo-ossz.png',
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(VERSION).then(async (cache) => {
            // Type-safe, failure-tolerant precache (v4). Unlike cache.addAll
            // (all-or-nothing, caches ANY 200), each asset is fetched
            // individually and stored only when the content-type matches.
            // An asset that is missing or answered by a WAF challenge page
            // is simply skipped — stale-while-revalidate fills it later
            // from a clean response, and install never wedges.
            await Promise.all(
                PRECACHE.map(async (url) => {
                    try {
                        const res = await fetch(url, { cache: 'no-cache' });
                        const pathname = new URL(url, self.location.origin).pathname;
                        if (res.ok && contentTypeMatches(pathname, res.headers.get('content-type'))) {
                            await cache.put(url, res);
                        }
                    } catch (e) {
                        // Skip this asset; the SWR fetch handler will retry
                        // it on the first real navigation.
                    }
                })
            );
            await self.skipWaiting();
        })
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (event) => {
    const request = event.request;
    if (request.method !== 'GET') return; // never cache POST forms/CSRF

    const url = new URL(request.url);
    if (url.origin !== self.location.origin) return; // same-origin only
    // Never cache admin or dynamic API responses.
    if (url.pathname.startsWith('/admin') || url.pathname.startsWith('/api')) return;

    // 1. Static assets: stale-while-revalidate.
    //    Serve the cached copy immediately, refresh it in the background so
    //    the NEXT load is guaranteed fresh (cache-first here is what wedged
    //    returning visitors on stale JS in v2).
    if (/\.(css|js|mjs|png|jpg|jpeg|webp|avif|gif|svg|ico|woff2?)$/.test(url.pathname)) {
        event.respondWith(
            caches.open(VERSION).then(async (cache) => {
                const hit = await cache.match(request);
                const network = fetch(request)
                    .then((fresh) => {
                        // Cache only when the response is OK **and** the
                        // content-type matches the asset kind (v4): a 200
                        // HTML WAF-challenge page must never displace the
                        // real stylesheet or script in the offline shell.
                        if (fresh.ok && contentTypeMatches(url.pathname, fresh.headers.get('content-type'))) {
                            cache.put(request, fresh.clone());
                        }
                        return fresh;
                    })
                    .catch(() => hit || Response.error());
                return hit || network;
            })
        );
        return;
    }

    // 2. Pages: network-first with offline fallback.
    event.respondWith(
        fetch(request)
            .then((response) => {
                if (response.ok && request.mode === 'navigate' &&
                    (response.headers.get('content-type') || '').toLowerCase().includes('text/html')) {
                    caches.open(VERSION).then((cache) => cache.put(request, response.clone()));
                }
                return response;
            })
            .catch(async () => {
                const hit = await caches.match(request);
                if (hit) return hit;
                if (request.mode === 'navigate') {
                    const offline = await caches.match(OFFLINE_URL);
                    if (offline) return offline;
                }
                return Response.error();
            })
    );
});
