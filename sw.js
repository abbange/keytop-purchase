// 키탑 업무 — 서비스 워커 (푸시 알림 + 앱 설치용). 페이지는 캐시하지 않고 항상 최신본을 받습니다.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {}); // 네트워크 그대로 사용

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { title: '키탑', body: e.data && e.data.text() }; }
  const tab = d.tab || 'todo';
  e.waitUntil((async () => {
    await self.registration.showNotification(d.title || '키탑', {
      body: d.body || '',
      icon: 'icon-192.png',
      badge: 'icon-192.png',
      tag: d.tag || undefined,
      data: { url: './#' + tab }
    });
    if (typeof d.badge === 'number' && self.navigator && 'setAppBadge' in self.navigator) {
      try { d.badge ? await self.navigator.setAppBadge(d.badge) : await self.navigator.clearAppBadge(); } catch (_) {}
    }
  })());
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || './', self.registration.scope).href;
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) {
      if (c.url.startsWith(self.registration.scope)) { await c.focus(); c.postMessage({ type: 'open', url }); return; }
    }
    await self.clients.openWindow(url);
  })());
});
