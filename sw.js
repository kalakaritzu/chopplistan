"use strict";

// Sparar appen i telefonen så att den går att öppna utan internet.
var SKAL = "skal-v1";
var BILDER = "bilder-v1";
var TYPSNITT = "typsnitt-v1";

self.addEventListener("install", function (e) {
  var filer = ["./", "style.css", "app.js", "config.js"].map(function (u) {
    return new Request(u, { cache: "reload" });
  });
  e.waitUntil(caches.open(SKAL).then(function (c) { return c.addAll(filer); })
    .then(function () { return self.skipWaiting(); }));
});

self.addEventListener("activate", function (e) {
  e.waitUntil(caches.keys().then(function (namn) {
    return Promise.all(namn.filter(function (n) { return [SKAL, BILDER, TYPSNITT].indexOf(n) < 0; })
      .map(function (n) { return caches.delete(n); }));
  }).then(function () { return self.clients.claim(); }));
});

// Appens egna filer: alltid det nyaste från nätet. Den sparade kopian används
// när nätet saknas eller inte har svarat inom några sekunder.
async function natetForst(e, nyckel) {
  var cache = await caches.open(SKAL);
  var natet = fetch(e.request).then(async function (svar) {
    if (svar.ok) await cache.put(nyckel, svar.clone());
    return svar;
  });
  e.waitUntil(natet.catch(function () {}));
  var sparad = await cache.match(nyckel);
  if (!sparad) return natet;
  return Promise.race([
    natet.then(function (svar) { return svar.ok ? svar : sparad; }),
    new Promise(function (klar) { setTimeout(function () { klar(sparad); }, 4000); })
  ]).catch(function () { return sparad; });
}

// Bilder och typsnitt ändras aldrig, så en sparad kopia duger. De äldsta rensas bort.
async function sparadForst(e, namn, max) {
  var cache = await caches.open(namn);
  var sparad = await cache.match(e.request.url);
  if (sparad) return sparad;
  var svar = await fetch(e.request);
  if (svar.ok) {
    await cache.put(e.request.url, svar.clone());
    var nycklar = await cache.keys();
    for (var i = 0; i < nycklar.length - max; i++) await cache.delete(nycklar[i]);
  }
  return svar;
}

self.addEventListener("fetch", function (e) {
  if (e.request.method !== "GET") return;
  var url = new URL(e.request.url);
  if (url.origin === self.location.origin) {
    var nyckel = e.request.mode === "navigate" ? new URL("./", self.location).href : url.origin + url.pathname;
    e.respondWith(natetForst(e, nyckel));
  } else if (url.pathname.indexOf("/storage/v1/object/public/") === 0) {
    e.respondWith(sparadForst(e, BILDER, 150));
  } else if (url.hostname === "fonts.googleapis.com" || url.hostname === "fonts.gstatic.com") {
    e.respondWith(sparadForst(e, TYPSNITT, 30));
  }
  // Allt annat, som recepten och sparande, går direkt till nätet.
});
