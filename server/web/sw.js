/* The dashboard's helper on each device, for phone notifications only (server/src/push.ts): it shows a notification when one comes in and
   opens the dashboard when it's tapped. It keeps no copy of the page or any data (no fetch handler), so updates are never held back. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('push', e => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Bobcat dashboard', {
    body: d.body || '', icon: '/icon-192.png', badge: '/icon-192.png', tag: d.tag || undefined, renotify: !!d.tag, data: { url: d.url || '/' },
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || '/', self.location.origin).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(ws => {
    const w = ws.find(x => new URL(x.url).origin === self.location.origin);
    if (w) { w.postMessage({ type: 'open', url }); return w.focus(); } // an open dashboard: bring it up and show what came in
    return self.clients.openWindow(url);
  }));
});
