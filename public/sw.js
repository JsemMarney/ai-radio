// Miss Radio — service worker pro instalaci jako aplikace (PWA).
// Nic nekešuje kromě ikon a loga (stale-while-revalidate → verzi cache není třeba ručně zvedat):
// stránky (network-first), /api i audio stream jdou vždy živě ze sítě.
const CACHE = "miss-radio-v9";
// Stanice, na jejichž upozornění je tohle zařízení přihlášené: [{ id, param }] (param = null u výchozí).
// Push je bez obsahu, takže při probuzení SW sám zjistí, na které z nich právě běží kvíz.
const META = "miss-radio-meta";
const META_KEY = "/__meta/push-stations";

async function readStations() {
  try {
    const hit = await (await caches.open(META)).match(META_KEY);
    const list = hit ? await hit.json() : [];
    return Array.isArray(list) ? list.filter((x) => x && typeof x.id === "string") : [];
  } catch {
    return [];
  }
}

async function writeStations(list) {
  const c = await caches.open(META);
  await c.put(META_KEY, new Response(JSON.stringify(list), { headers: { "Content-Type": "application/json" } }));
}

self.addEventListener("message", (event) => {
  const d = event.data;
  if (!d || d.type !== "push-station" || typeof d.id !== "string" || !/^[a-z0-9-]{1,24}$/.test(d.id)) return;
  const param = typeof d.param === "string" && /^[a-z0-9-]{1,24}$/.test(d.param) ? d.param : null;
  event.waitUntil(
    (async () => {
      const rest = (await readStations()).filter((x) => x.id !== d.id);
      await writeStations(d.on === false ? rest : [...rest, { id: d.id, param }]);
    })(),
  );
});

const SHELL = [
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/maskable-192.png",
  "/icons/maskable-512.png",
  "/icons/apple-touch-icon-120.png",
  "/icons/apple-touch-icon-152.png",
  "/icons/apple-touch-icon-167.png",
  "/icons/apple-touch-icon-180.png",
  "/icons/icon-32.png",
  "/icons/icon-16.png",
  "/brand/logo.svg",
];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => Promise.allSettled(SHELL.map((u) => c.add(u)))).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== META).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

const OFFLINE = `<!doctype html><html lang="cs"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline</title><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#120b0a;color:#f4ece2;font-family:system-ui,sans-serif;text-align:center"><div><img src="/icons/icon-192.png" width="96" height="96" alt=""><h1 style="font-size:1.4rem">Jsi offline</h1><p style="opacity:.7">Rádio začne hrát, až bude zase internet.</p><button onclick="location.reload()" style="margin-top:1rem;padding:.7rem 1.4rem;border:0;border-radius:999px;background:#e5322d;color:#fff;font-weight:600">Zkusit znovu</button></div></body></html>`;

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Stránky: ze sítě, bez internetu offline obrazovka.
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req).catch(() => new Response(OFFLINE, { headers: { "Content-Type": "text/html; charset=utf-8" } })),
    );
    return;
  }
  if (SHELL.includes(url.pathname)) {
    // Stale-while-revalidate: hned z cache, na pozadí se obnoví (změněná ikona se objeví při dalším načtení).
    event.respondWith(
      caches.open(CACHE).then(async (cache) => {
        const hit = await cache.match(req);
        const refresh = fetch(req)
          .then((res) => {
            if (res && res.ok && res.type === "basic") cache.put(req, res.clone()).catch(() => {});
            return res;
          })
          .catch(() => null);
        if (hit) {
          event.waitUntil(refresh);
          return hit;
        }
        return (await refresh) || Response.error();
      }),
    );
  }
});

// Upozornění „Kvíz právě začal“: push je bez obsahu, text se vezme z aktuálního stavu rádia.
// Při víc stanicích se zeptá každé přihlášené (?station=) a upozorní na tu, kde kvíz běží.
self.addEventListener("push", (event) => {
  event.waitUntil(
    (async () => {
      const stored = await readStations();
      const targets = stored.length ? stored : [{ id: null, param: null }];
      let body = "Tipni si do konce písničky!";
      let picked = targets[0];
      let found = false;
      for (const t of targets) {
        try {
          const url = t.id ? `/api/radio/status?station=${encodeURIComponent(t.id)}` : "/api/radio/status";
          const res = await fetch(url, { cache: "no-store" });
          const q = (await res.json()).quiz;
          if (!q) continue;
          picked = t;
          found = true;
          if (q.kind === "artist") body = `Kdo zpívá písničku ${q.title}? Tipni si do konce písničky!`;
          else body = `Z kterého roku je ${q.artist}, ${q.title}? Tipni si do konce písničky!`;
          break;
        } catch {
          // offline — obecný text
        }
      }
      if (!found && targets.length > 1) picked = targets[0];
      await self.registration.showNotification("Hudební kvíz právě začal!", {
        body,
        icon: "/icons/icon-192.png",
        badge: "/icons/icon-192.png",
        tag: picked.id ? `miss-radio-quiz-${picked.id}` : "miss-radio-quiz",
        data: { url: picked.param ? `/player?station=${encodeURIComponent(picked.param)}` : "/player" },
      });
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/player";
  event.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const w of wins) {
        const wu = new URL(w.url);
        const want = new URL(url, self.location.origin);
        if (wu.pathname.startsWith("/player") && wu.searchParams.get("station") === want.searchParams.get("station") && "focus" in w) return w.focus();
      }
      return self.clients.openWindow(url);
    })(),
  );
});
