// NexTrade Service Worker — PWA offline support
var CACHE = 'nextrade-v170';
var STATIC = [
  '/',
  '/index.html',
  '/home.html',
  '/bull-bear-bg.jpeg',
  '/main.js',
  '/stockpanel.js',
  '/scanner-engine.js',
  '/plan.js',
  '/drawing.js',
  '/features.js',
  '/signals.js',
  '/plan-overlay.js',
  '/manifest.json',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  'https://fonts.googleapis.com/css2?family=Heebo:wght@300;400;600;700;800;900&display=swap'
  // (the chart library from unpkg is NOT pre-cached: the page loads it with an integrity check, which needs a normal
  //  CORS response. The cache-first handler below stores it correctly on first use.)
];

// App files that should always be fetched from network first
var APP_FILES = ['/index.html', '/home.html', '/main.js', '/stockpanel.js', '/scanner-engine.js', '/plan.js', '/drawing.js', '/features.js', '/signals.js', '/plan-overlay.js', '/manifest.json'];

// Install: cache static assets
self.addEventListener('install', function(e) {
  e.waitUntil(
    caches.open(CACHE).then(function(cache) {
      return cache.addAll(STATIC.map(function(url) {
        return new Request(url, { mode: 'no-cors' });
      }));
    }).catch(function() {})
  );
  self.skipWaiting();
});

// Activate: clean ALL old caches
self.addEventListener('activate', function(e) {
  e.waitUntil(
    caches.keys().then(function(keys) {
      return Promise.all(
        keys.filter(function(k) { return k !== CACHE; })
            .map(function(k) { return caches.delete(k); })
      );
    })
  );
  self.clients.claim();
});

// Web push: a new entry signal from the server shows as a phone notification, even when the app is closed.
self.addEventListener('push', function(e) {
  var d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'NexTrade · איתות כניסה', {
    body: d.body || '',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: d.tag || 'nt-signal',
    renotify: true,
    dir: 'rtl',
    lang: 'he',
    data: { url: d.url || '/index.html?from=home&tab=signals' }
  }));
});
self.addEventListener('notificationclick', function(e) {
  e.notification.close();
  var target = (e.notification.data && e.notification.data.url) || '/index.html?from=home&tab=signals';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function(list) {
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if ('focus' in c) { c.postMessage({ type: 'nt-open-signals', tab: /[?&]tab=trades\b/.test(target) ? 'trades' : 'signals' }); return c.focus(); }
    }
    return self.clients.openWindow ? self.clients.openWindow(target) : null;
  }));
});

// Fetch strategy
self.addEventListener('fetch', function(e) {
  var url = e.request.url;

  // Always go network for API / external data
  if (url.indexOf('yahoo.com') !== -1 ||
      url.indexOf('twelvedata.com') !== -1 ||
      url.indexOf('onrender.com') !== -1 ||
      url.indexOf('/api/') !== -1 ||
      url.indexOf('jina.ai') !== -1) {
    e.respondWith(
      fetch(e.request).catch(function() {
        // Unreachable / suspended server (or CORS-less error page): answer with an honest 503, never a fake "OK".
        return new Response('{"error":"offline"}', { status: 503, headers: { 'Content-Type': 'application/json' } });
      })
    );
    return;
  }

  // NETWORK-FIRST for app files (html, js) — always get latest
  var isAppFile = APP_FILES.some(function(f) { return url.indexOf(f) !== -1; });
  if (isAppFile || e.request.mode === 'navigate') {
    e.respondWith(
      fetch(e.request).then(function(resp) {
        if (resp && resp.status === 200) {
          var clone = resp.clone();
          caches.open(CACHE).then(function(cache) { cache.put(e.request, clone); });
        }
        return resp;
      }).catch(function() {
        return caches.match(e.request) || caches.match('/index.html');
      })
    );
    return;
  }

  // Cache-first for static assets (fonts, icons, CDN libs)
  e.respondWith(
    caches.match(e.request).then(function(cached) {
      return cached || fetch(e.request).then(function(resp) {
        if (resp && resp.status === 200 && e.request.method === 'GET') {
          var clone = resp.clone();
          caches.open(CACHE).then(function(cache) { cache.put(e.request, clone); });
        }
        return resp;
      });
    }).catch(function() {
      if (e.request.mode === 'navigate') {
        return caches.match('/index.html');
      }
    })
  );
});
