importScripts("https://cdn.onesignal.com/sdks/web/v16/OneSignalSDK.sw.js");
/* Zahl auf dem App-Symbol hochzählen, wenn eine Nachricht kommt (die Seite setzt sie beim Lesen zurück) */
self.addEventListener("push", e => {
  e.waitUntil((async () => {
    try {
      if (!self.navigator || !self.navigator.setAppBadge) return;
      const c = await caches.open("badge-v1"), r = await c.match("/badge-n");
      const n = (r ? parseInt(await r.text(), 10) || 0 : 0) + 1;
      await c.put("/badge-n", new Response(String(n)));
      await self.navigator.setAppBadge(n);
    } catch (err) {}
  })());
});
