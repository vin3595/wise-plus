// App-shell service worker: the app opens even with no internet.
// API calls always go to the network; offline billing keeps its own copy (src/offline.ts).
const CACHE = "emb-shell-v8";   // v8: drops an old saved "/" that made the update bar think a new version was out
const SHARE = "emb-share";   // files shared into the app from the Android share sheet, until /share picks them up   // new name: phones drop the old Wise icons
const SHELL = ["/", "/index.html", "/icon.svg", "/icon-192.png", "/icon-512.png", "/apple-touch-icon.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== SHARE).map((k) => caches.delete(k))))
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method === "POST" && url.pathname === "/share-target") {
    event.respondWith((async () => {
      const form = await event.request.formData();
      const files = form.getAll("files").filter((f) => f && typeof f !== "string");
      await caches.delete(SHARE);
      const c = await caches.open(SHARE);
      await Promise.all(files.slice(0, 30).map((f, i) => c.put(`/shared/${i}`, new Response(f, {
        headers: { "Content-Type": f.type || "application/octet-stream", "X-Name": encodeURIComponent(f.name || `shared-${i}`) } }))));
      return Response.redirect(`/share?n=${Math.min(files.length, 30)}`, 303);
    })());
    return;
  }
  if (event.request.method !== "GET" || url.pathname.startsWith("/api/")) return;
  if (url.searchParams.has("_build")) return;   // the update check: always the live site, never a saved copy
  if (event.request.mode === "navigate") {
    // Keep the newest page so the app opens with no internet, matching the files it needs.
    event.respondWith(fetch(event.request).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put("/index.html", copy)); }
      return res;
    }).catch(() => caches.match("/index.html")));
    return;
  }
  event.respondWith(
    caches.match(event.request).then(
      (hit) =>
        hit ||
        fetch(event.request).then((res) => {
          if (res.ok && url.origin === location.origin) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(event.request, copy));
          }
          return res;
        })
    )
  );
});

// Phone notifications (QR orders, alerts, day close, tonight's summary).
self.addEventListener("push", (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch { d = { body: event.data ? event.data.text() : "" }; }
  event.waitUntil(self.registration.showNotification(d.title || "Ease My Bill", {
    body: d.body || "", tag: d.tag || undefined, data: { url: d.url || "/" },
    icon: "/icon-192.png", badge: "/icon-192.png",
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/";
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const w of wins) {
      if (new URL(w.url).origin === location.origin) { await w.focus(); w.navigate(url).catch(() => {}); return; }
    }
    await self.clients.openWindow(url);
  })());
});
