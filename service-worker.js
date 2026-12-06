/* 📡 이평선 레이더 서비스 워커
 * - 앱 껍데기(index/style/app/manifest/icons)는 오프라인에서도 뜨도록 미리 캐시
 * - data/radar.json 은 네트워크 우선(최신 데이터), 실패 시 캐시로 대체
 * - Yahoo 시세·프록시 등 외부 요청은 건드리지 않고 그대로 통과
 */
'use strict';

const VERSION = 'radar-20261206i';
const SHELL_CACHE = `${VERSION}-shell`;
const DATA_CACHE = `${VERSION}-data`;

const SHELL = [
  './',
  'index.html',
  'style.css',
  'app.js',
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-512-maskable.png',
  'apple-touch-icon.png',
];

const DATA = ['data/radar.json'];

async function precache(cacheName, paths) {
  const cache = await caches.open(cacheName);
  await Promise.all(paths.map(async (path) => {
    try {
      const res = await fetch(new Request(path, { cache: 'reload' }));
      if (res && res.ok) await cache.put(path, res.clone());
    } catch (err) {
      /* 한 파일이 실패해도 설치 자체는 계속 */
    }
  }));
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    await precache(SHELL_CACHE, SHELL);
    await precache(DATA_CACHE, DATA); // 오프라인에서도 마지막 기준 데이터를 보여 주기 위해
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => !k.startsWith(VERSION)).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

function isSameOrigin(url) {
  return url.origin === self.location.origin;
}

async function networkFirst(request, fallbackPath) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const res = await fetch(request);
    if (res && res.ok) {
      cache.put(request, res.clone()).catch(() => {});
      return res;
    }
    throw new Error(`HTTP ${res && res.status}`);
  } catch (err) {
    const hit = await cache.match(request, { ignoreSearch: true });
    if (hit) return hit;
    if (fallbackPath) {
      const shell = await cache.match(fallbackPath, { ignoreSearch: true });
      if (shell) return shell;
    }
    throw err;
  }
}

async function networkFirstData(request) {
  const cache = await caches.open(DATA_CACHE);
  try {
    const res = await fetch(request);
    if (res && res.ok) {
      cache.put(request, res.clone()).catch(() => {});
      return res;
    }
    throw new Error(`HTTP ${res && res.status}`);
  } catch (err) {
    const hit = await cache.match(request, { ignoreSearch: true });
    if (hit) return hit;
    throw err;
  }
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(SHELL_CACHE);
  const hit = await cache.match(request, { ignoreSearch: true });
  const network = fetch(request)
    .then((res) => {
      if (res && res.ok) cache.put(request, res.clone()).catch(() => {});
      return res;
    })
    .catch(() => null);
  if (hit) return hit;
  const res = await network;
  if (res) return res;
  const shell = await cache.match('index.html', { ignoreSearch: true });
  if (shell) return shell;
  throw new Error('offline');
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch (err) {
    return;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (!isSameOrigin(url)) return; // Yahoo·CORS 프록시는 그대로 통과

  if (url.pathname.endsWith('/data/radar.json')) {
    event.respondWith(networkFirstData(req));
    return;
  }
  if (req.mode === 'navigate') {
    event.respondWith(networkFirst(req, 'index.html'));
    return;
  }
  event.respondWith(staleWhileRevalidate(req));
});
