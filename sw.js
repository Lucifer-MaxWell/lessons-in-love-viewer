const SW_VERSION = "lil-sw-v44";
const SHELL_CACHE = "lil-shell-v41";
const DATA_CACHE = "lil-data-v6";
const MEDIA_CACHE = "lil-media-v1";
const MAX_MEDIA_ENTRIES = 600;

const ALLOWED_CACHES = new Set([SHELL_CACHE, DATA_CACHE, MEDIA_CACHE]);

function isHtmlRequest(request, url) {
  if (request.mode === "navigate") return true;
  if (url.origin !== self.location.origin) return false;
  return (
    url.pathname.endsWith("/") ||
    url.pathname.endsWith(".html") ||
    url.pathname.endsWith("/index") ||
    url.pathname.endsWith("/viewer") ||
    url.pathname.endsWith("/renpy_save_engine.js")
  );
}

function isVersionedDataRequest(url) {
  if (url.origin !== self.location.origin) return false;
  return url.pathname.includes("/viewer_data/") && url.searchParams.has("v");
}

function isViewerDataRequest(url) {
  if (url.origin !== self.location.origin) return false;
  return url.pathname.includes("/viewer_data/");
}

function isGuiAssetRequest(url) {
  if (url.origin !== self.location.origin) return false;
  return url.pathname.includes("/assets/gui/");
}

function isAppBundleAsset(url) {
  if (url.origin !== self.location.origin) return false;
  if (!url.pathname.includes("/assets/") || url.pathname.includes("/assets/gui/")) return false;
  return url.pathname.endsWith(".js") || url.pathname.endsWith(".css");
}

function isExternalImageRequest(url) {
  return (
    url.hostname === "anchorfly.github.io" &&
    url.pathname.startsWith("/lessons-in-love-pic/pic/")
  );
}

function isExternalAudioRequest(url) {
  return (
    url.hostname === "lucifer-maxwell.github.io" &&
    (url.pathname.startsWith("/lessons-in-love-audio/audio/") ||
      url.pathname.startsWith("/lessons-in-love-audio-lite/audio/"))
  );
}

function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader || typeof rangeHeader !== "string") return null;
  if (!Number.isFinite(totalSize) || totalSize <= 0) return null;
  const trimmed = rangeHeader.trim();
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match) return null;

  const startRaw = match[1];
  const endRaw = match[2];
  if (!startRaw && !endRaw) return null;

  let start;
  let end;

  if (!startRaw) {
    const suffixLen = Number(endRaw);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) return null;
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = Number(startRaw);
    end = endRaw ? Number(endRaw) : totalSize - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    if (start < 0 || start >= totalSize || end < start) return null;
    end = Math.min(end, totalSize - 1);
  }

  return { start, end };
}

async function buildRangeResponse(fullResponse, rangeHeader) {
  const buf = await fullResponse.arrayBuffer();
  const total = buf.byteLength;
  const headers = new Headers(fullResponse.headers);
  headers.set("Accept-Ranges", "bytes");

  if (!rangeHeader) {
    headers.set("Content-Length", String(total));
    return new Response(buf, {
      status: 200,
      statusText: "OK",
      headers,
    });
  }

  const parsed = parseByteRange(rangeHeader, total);
  if (!parsed) {
    headers.set("Content-Range", `bytes */${total}`);
    headers.delete("Content-Length");
    return new Response(null, {
      status: 416,
      statusText: "Range Not Satisfiable",
      headers,
    });
  }

  const chunk = buf.slice(parsed.start, parsed.end + 1);
  headers.set("Content-Range", `bytes ${parsed.start}-${parsed.end}/${total}`);
  headers.set("Content-Length", String(chunk.byteLength));
  return new Response(chunk, {
    status: 206,
    statusText: "Partial Content",
    headers,
  });
}

async function trimCache(cacheName, maxEntries) {
  const cache = await caches.open(cacheName);
  const keys = await cache.keys();
  const excess = keys.length - maxEntries;
  if (excess <= 0) return;
  for (let i = 0; i < excess; i++) {
    await cache.delete(keys[i]);
  }
}

async function handleHtmlShell(request) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const networkRes = await fetch(request);
    if (networkRes && networkRes.ok && networkRes.status === 200) {
      await cache.put(request, networkRes.clone());
    }
    return networkRes;
  } catch (err) {
    const cached =
      (await cache.match(request, { ignoreSearch: true })) ||
      (await cache.match("./index.html")) ||
      (await cache.match("./viewer.html"));
    if (cached) return cached;
    throw err;
  }
}

async function handleNetworkFirst(request, cacheName, event) {
  const cache = await caches.open(cacheName);
  try {
    const networkRes = await fetch(request, { cache: "no-cache" });
    if (networkRes && networkRes.ok && networkRes.status === 200) {
      const bgWrite = cache.put(request, networkRes.clone()).catch(() => {});
      if (event && typeof event.waitUntil === "function") {
        event.waitUntil(bgWrite);
      }
    }
    return networkRes;
  } catch (err) {
    const cached = await cache.match(request);
    if (cached) return cached;
    throw err;
  }
}

async function handleCacheFirstBg(request, cacheName, event) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  if (cached) return cached;

  const networkRes = await fetch(request);
  if (networkRes && networkRes.ok && networkRes.status === 200) {
    const bgWrite = cache.put(request, networkRes.clone()).catch(() => {});
    if (event && typeof event.waitUntil === "function") {
      event.waitUntil(bgWrite);
    }
  }
  return networkRes;
}

async function handleCacheFirst(request, cacheName, maxEntries) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  if (cached) return cached;

  const networkRes = await fetch(request);
  if (networkRes && networkRes.ok && networkRes.status === 200) {
    await cache.put(request, networkRes.clone());
    if (maxEntries > 0) {
      trimCache(cacheName, maxEntries).catch(() => {});
    }
  }
  return networkRes;
}

async function handleExternalImage(request, url, event) {
  const cache = await caches.open(MEDIA_CACHE);
  const cacheKey = new Request(url.href, { mode: "cors" });
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  try {
    const networkRes = await fetch(cacheKey);
    if (networkRes && networkRes.ok && networkRes.status === 200) {
      const bgWrite = cache
        .put(cacheKey, networkRes.clone())
        .then(() => trimCache(MEDIA_CACHE, MAX_MEDIA_ENTRIES))
        .catch(() => {});
      if (event && typeof event.waitUntil === "function") {
        event.waitUntil(bgWrite);
      }
      return networkRes;
    }
    return networkRes;
  } catch (err) {
    return fetch(request);
  }
}

async function handleExternalAudio(request, url, event) {
  const cache = await caches.open(MEDIA_CACHE);
  const cacheKey = new Request(url.href, { mode: "cors" });
  const rangeHeader = request.headers.get("range");
  const cached = await cache.match(cacheKey);

  if (cached) {
    if (rangeHeader) {
      return buildRangeResponse(cached.clone(), rangeHeader);
    }
    return cached;
  }

  try {
    const networkRes = await fetch(cacheKey);
    if (networkRes && networkRes.ok && networkRes.status === 200) {
      if (rangeHeader) {
        const forRange = networkRes.clone();
        const bgWrite = cache
          .put(cacheKey, networkRes)
          .then(() => trimCache(MEDIA_CACHE, MAX_MEDIA_ENTRIES))
          .catch(() => {});
        if (event && typeof event.waitUntil === "function") {
          event.waitUntil(bgWrite);
        }
        return buildRangeResponse(forRange, rangeHeader);
      }
      const bgWrite = cache
        .put(cacheKey, networkRes.clone())
        .then(() => trimCache(MEDIA_CACHE, MAX_MEDIA_ENTRIES))
        .catch(() => {});
      if (event && typeof event.waitUntil === "function") {
        event.waitUntil(bgWrite);
      }
      return networkRes;
    }
    return networkRes;
  } catch (err) {
    return fetch(request);
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => !ALLOWED_CACHES.has(key))
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.protocol !== "http:" && url.protocol !== "https:") return;

  if (isHtmlRequest(request, url)) {
    event.respondWith(handleHtmlShell(request));
    return;
  }

  if (isVersionedDataRequest(url)) {
    event.respondWith(handleCacheFirstBg(request, DATA_CACHE, event));
    return;
  }

  if (isViewerDataRequest(url)) {
    event.respondWith(handleNetworkFirst(request, DATA_CACHE, event));
    return;
  }

  if (isGuiAssetRequest(url)) {
    event.respondWith(handleCacheFirst(request, DATA_CACHE, 0));
    return;
  }

  if (isAppBundleAsset(url)) {
    event.respondWith(handleCacheFirstBg(request, SHELL_CACHE, event));
    return;
  }

  if (isExternalImageRequest(url)) {
    event.respondWith(handleExternalImage(request, url, event));
    return;
  }

  if (isExternalAudioRequest(url)) {
    event.respondWith(handleExternalAudio(request, url, event));
  }
});

self.addEventListener("message", (event) => {
  const data = event.data || {};
  const port = event.ports && event.ports[0];

  const reply = (payload) => {
    if (port) {
      port.postMessage(payload);
    } else if (event.source && typeof event.source.postMessage === "function") {
      event.source.postMessage(payload);
    }
  };

  if (data.type === "GET_CACHE_STATS") {
    event.waitUntil(
      (async () => {
        try {
          const [mediaCache, dataKeys, shellKeys] = await Promise.all([
            caches.open(MEDIA_CACHE),
            caches.open(DATA_CACHE).then((c) => c.keys()),
            caches.open(SHELL_CACHE).then((c) => c.keys()),
          ]);
          const mediaReqs = await mediaCache.keys();
          let imageCount = 0;
          let audioCount = 0;
          let imageBytes = 0;
          let audioBytes = 0;
          await Promise.all(
            mediaReqs.map(async (req) => {
              let sz = 0;
              try {
                const res = await mediaCache.match(req);
                if (res) {
                  const cl = Number(res.headers.get("content-length") || 0);
                  sz = cl > 0 ? cl : (await res.clone().blob()).size;
                }
              } catch (_) {}
              const u = new URL(req.url);
              if (isExternalAudioRequest(u)) {
                audioCount++;
                audioBytes += sz;
              } else {
                imageCount++;
                imageBytes += sz;
              }
            })
          );
          reply({
            type: "CACHE_STATS",
            version: SW_VERSION,
            mediaCount: mediaReqs.length,
            imageCount,
            audioCount,
            imageBytes,
            audioBytes,
            totalMediaBytes: imageBytes + audioBytes,
            dataCount: dataKeys.length,
            shellCount: shellKeys.length,
            totalCount: mediaReqs.length + dataKeys.length + shellKeys.length,
          });
        } catch (err) {
          reply({ type: "CACHE_STATS", error: String(err && err.message ? err.message : err) });
        }
      })()
    );
  } else if (data.type === "CLEAR_MEDIA_CACHE") {
    const scope = data.scope || "all";
    event.waitUntil(
      (async () => {
        try {
          if (scope === "all") {
            const deleted = await caches.delete(MEDIA_CACHE);
            reply({ type: "CACHE_CLEARED", ok: true, scope, deleted: Boolean(deleted) });
            return;
          }
          const cache = await caches.open(MEDIA_CACHE);
          const keys = await cache.keys();
          let removed = 0;
          for (const req of keys) {
            const u = new URL(req.url);
            const isAud = isExternalAudioRequest(u);
            if ((scope === "audio" && isAud) || (scope === "images" && !isAud)) {
              if (await cache.delete(req)) removed++;
            }
          }
          reply({ type: "CACHE_CLEARED", ok: true, scope, removed });
        } catch (err) {
          reply({ type: "CACHE_CLEARED", ok: false, scope, error: String(err && err.message ? err.message : err) });
        }
      })()
    );
  }
});
