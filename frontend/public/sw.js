// The service worker both pages register: it shows a Web Push notice for a session that needs you, shows the
// dashboard's own notice where `new Notification()` throws (Chrome on Android, attention.ts), and opens the page a notice is
// about when it is tapped. No fetch handler and no cache: nothing works offline, and every page needs the server.

// Take over at once, as Uptime Kuma's worker does (louislam/uptime-kuma@e6ea950 public/serviceWorker.js:1-16), without its
// cache clearing: this worker keeps none.
self.addEventListener("install", () => {
  self.skipWaiting();
});
self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

// Every push shows its notice at once: Safari revokes a subscription whose push shows none (binwiederhier/ntfy@a098f52
// web/public/sw.js:53-57). The payload is the server's { title, body, tag, url }; one tag replaces a session's last notice.
self.addEventListener("push", (event) => {
  const { title, body, tag, url } = event.data.json();
  const icon = new URL("icon-192.png", self.registration.scope).href;
  event.waitUntil(self.registration.showNotification(title, { body, tag, data: { url }, icon }));
});

// A tap opens the notice's page: the open window on that page is focused and sent to it, else a new window opens, as ntfy's
// worker does (sw.js:372-383, 408-418). A window it cannot send (WindowClient.navigate refused) gets a new one instead.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  let target;
  try {
    target = new URL(event.notification.data?.url || "./", self.registration.scope);
  } catch {
    return;
  }
  if (target.origin !== self.location.origin || !target.href.startsWith(self.registration.scope)) return;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window" });
      const open = windows.find((client) => new URL(client.url).pathname === target.pathname);
      if (open) {
        await open.focus();
        if (await open.navigate(target.href).catch(() => null)) return;
      }
      await self.clients.openWindow(target.href);
    })(),
  );
});
