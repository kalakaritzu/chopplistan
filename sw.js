"use strict";

// Tar bort den tidigare sparfunktionen från telefoner som redan har den.
self.addEventListener("install", function () { self.skipWaiting(); });

self.addEventListener("activate", function (e) {
  e.waitUntil(caches.keys().then(function (namn) {
    return Promise.all(namn.map(function (n) { return caches.delete(n); }));
  }).then(function () { return self.registration.unregister(); }));
});
