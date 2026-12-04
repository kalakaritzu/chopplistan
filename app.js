"use strict";

var BUCKET = "recipe-images";
var MAX_BILDER = 5;
var vy = document.getElementById("vy");
var recept = [];
var sok = "";
var valdTagg = "";
var visning = 0; // ökas vid varje sidbyte så att sena svar ignoreras

// ---------- Supabase ----------

function bas() { return window.CONFIG.url.replace(/\/+$/, ""); }

async function anrop(path, options) {
  options = options || {};
  var headers = Object.assign({ apikey: window.CONFIG.key }, options.headers);
  var svar;
  try {
    svar = await fetch(bas() + path, Object.assign({}, options, { headers: headers }));
  } catch (e) {
    throw new Error("Ingen anslutning. Kontrollera internet.");
  }
  var text = await svar.text();
  var data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
  if (!svar.ok) {
    var fel = new Error((data && (data.message || data.msg || data.error_description || data.error)) || ("Fel " + svar.status));
    fel.status = svar.status;
    throw fel;
  }
  return data;
}

function lasSession() {
  try { return JSON.parse(localStorage.getItem("session")); } catch (e) { return null; }
}

function sparaSession(data) {
  var s = {
    token: data.access_token,
    refresh: data.refresh_token,
    uid: data.user.id,
    slut: Date.now() + data.expires_in * 1000
  };
  localStorage.setItem("session", JSON.stringify(s));
  return s;
}

// Varje telefon får en anonym inloggning. Den krävs för att spara, ändra och ta bort.
async function session() {
  var s = lasSession();
  if (s && s.slut > Date.now() + 60000) return s;
  var json = { "Content-Type": "application/json" };
  if (s) {
    try {
      return sparaSession(await anrop("/auth/v1/token?grant_type=refresh_token", {
        method: "POST", headers: json, body: JSON.stringify({ refresh_token: s.refresh })
      }));
    } catch (e) {
      // Bara en ogiltig token får ersättas med en ny identitet, inte nätfel.
      if (e.status !== 400 && e.status !== 401 && e.status !== 403) throw e;
    }
  }
  return sparaSession(await anrop("/auth/v1/signup", { method: "POST", headers: json, body: "{}" }));
}

function bildUrl(path) {
  return bas() + "/storage/v1/object/public/" + BUCKET + "/" + encodeURI(path);
}

async function hamtaRecept() {
  recept = await anrop("/rest/v1/recipes?select=*&order=created_at.desc&limit=500");
}

function krympBild(fil) {
  return new Promise(function (klar, misslyckades) {
    var url = URL.createObjectURL(fil);
    var img = new Image();
    img.onload = function () {
      var skala = Math.min(1, 1400 / Math.max(img.width, img.height));
      var c = document.createElement("canvas");
      c.width = Math.round(img.width * skala);
      c.height = Math.round(img.height * skala);
      var ctx = c.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      c.toBlob(function (b) { b ? klar(b) : misslyckades(new Error("Kunde inte läsa bilden.")); }, "image/jpeg", 0.8);
    };
    img.onerror = function () {
      URL.revokeObjectURL(url);
      misslyckades(new Error("Kunde inte läsa bilden."));
    };
    img.src = url;
  });
}

async function taBortBilder(paths, s) {
  if (!paths.length) return;
  await anrop("/storage/v1/object/" + BUCKET, {
    method: "DELETE",
    headers: { Authorization: "Bearer " + s.token, "Content-Type": "application/json" },
    body: JSON.stringify({ prefixes: paths })
  });
}

// Skapar ett nytt recept, eller ändrar "gammalt". "behall" är bilderna som ska vara kvar.
async function sparaRecept(data, filer, gammalt, behall) {
  var s = await session();
  var nya = [];
  var rader;
  try {
    for (var i = 0; i < filer.length; i++) {
      var blob = await krympBild(filer[i]);
      var path = s.uid + "/" + Date.now() + "-" + Math.random().toString(36).slice(2, 8) + ".jpg";
      await anrop("/storage/v1/object/" + BUCKET + "/" + path, {
        method: "POST",
        headers: { Authorization: "Bearer " + s.token, "Content-Type": "image/jpeg" },
        body: blob
      });
      nya.push(path);
    }
    data.images = behall.concat(nya);
    rader = await anrop("/rest/v1/recipes" + (gammalt ? "?id=eq." + encodeURIComponent(gammalt.id) : ""), {
      method: gammalt ? "PATCH" : "POST",
      headers: { Authorization: "Bearer " + s.token, "Content-Type": "application/json", Prefer: "return=representation" },
      body: JSON.stringify(data)
    });
    if (!rader.length) throw new Error("Receptet finns inte längre.");
  } catch (e) {
    await taBortBilder(nya, s).catch(function () {});
    throw e;
  }
  if (gammalt) {
    var borttagna = gammalt.images.filter(function (p) { return behall.indexOf(p) < 0; });
    await taBortBilder(borttagna, s).catch(function () {});
  }
  return rader[0];
}

async function taBortRecept(r) {
  var s = await session();
  var rader = await anrop("/rest/v1/recipes?id=eq." + encodeURIComponent(r.id), {
    method: "DELETE",
    headers: { Authorization: "Bearer " + s.token, Prefer: "return=representation" }
  });
  if (!rader.length) throw new Error("Det gick inte att ta bort receptet.");
  await taBortBilder(r.images, s).catch(function () {});
}

// ---------- Gränssnitt ----------

// Bygger element utan innerHTML, så text från andra användare aldrig tolkas som HTML.
function el(tag, attrs) {
  var e = document.createElement(tag);
  Object.keys(attrs || {}).forEach(function (k) {
    if (k.slice(0, 2) === "on") e[k] = attrs[k];
    else e.setAttribute(k, attrs[k]);
  });
  for (var i = 2; i < arguments.length; i++) {
    [arguments[i]].flat().forEach(function (barn) {
      if (barn !== null && barn !== undefined && barn !== "") e.append(barn);
    });
  }
  return e;
}

function rensa() { vy.textContent = ""; window.scrollTo(0, 0); }

function tid(min) {
  if (!min) return "";
  var h = Math.floor(min / 60), m = min % 60;
  return [h ? h + " h" : "", m ? m + " min" : ""].filter(Boolean).join(" ");
}

// Gör om det som skrivits till en säker https-adress. "" om fältet är tomt, null om det inte är en länk.
function lankAdress(text) {
  text = (text || "").trim();
  if (!text) return "";
  if (/\s/.test(text)) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = "https://" + text;
  try {
    var u = new URL(text);
    if (u.protocol === "http:") u.protocol = "https:";
    return u.protocol === "https:" && u.hostname.indexOf(".") > 0 && u.href.length <= 500 ? u.href : null;
  } catch (e) { return null; }
}

function lankRad(text) {
  var adress = lankAdress(text);
  if (!adress) return null;
  return el("p", { class: "lank" }, el("a", { href: adress, rel: "noopener noreferrer" },
    "Öppna länk: " + new URL(adress).hostname.replace(/^www\./, "")));
}

function visaFel(text, igen) {
  rensa();
  vy.append(el("h1", {}, "Chopplistan"), el("p", { class: "fel" }, text),
    el("button", { onclick: igen }, "Försök igen"),
    " ", el("a", { class: "knapp sekundar", href: "#/" }, "Till listan"));
}

async function listSida(nr) {
  rensa();
  vy.append(el("h1", {}, "Chopplistan"), el("p", {}, "Laddar recept…"));
  try { await hamtaRecept(); } catch (e) {
    if (nr === visning) visaFel(e.message, visa);
    return;
  }
  if (nr !== visning) return;
  rensa();
  var taggRad = el("div", { class: "filter" });
  var lista = el("div");
  var falt = el("input", { type: "search", placeholder: "Sök på rätt, ingrediens eller tagg", "aria-label": "Sök" });
  falt.value = sok;
  falt.oninput = function () { sok = falt.value; rita(); };

  var alla = [];
  recept.forEach(function (r) {
    r.tags.forEach(function (t) { if (alla.indexOf(t) < 0) alla.push(t); });
  });
  alla.sort(function (a, b) { return a.localeCompare(b, "sv"); });
  if (alla.indexOf(valdTagg) < 0) valdTagg = "";

  function rita() {
    taggRad.textContent = "";
    alla.forEach(function (t) {
      taggRad.append(el("button", {
        class: t === valdTagg ? "vald" : "",
        "aria-pressed": String(t === valdTagg),
        onclick: function () { valdTagg = valdTagg === t ? "" : t; rita(); }
      }, t));
    });
    lista.textContent = "";
    var q = sok.trim().toLocaleLowerCase("sv");
    var traffar = recept.filter(function (r) {
      if (valdTagg && r.tags.indexOf(valdTagg) < 0) return false;
      return [r.title, r.subtitle, r.ingredients, r.tags.join(" ")].join(" ").toLocaleLowerCase("sv").indexOf(q) >= 0;
    });
    if (!traffar.length) lista.append(el("p", { class: "tom" }, recept.length ? "Inget recept matchar sökningen." : "Här finns inga recept än."));
    traffar.forEach(function (r) {
      var fakta = [tid(r.cook_minutes), r.tags.join(", ")].filter(Boolean).join(" / ");
      lista.append(el("a", { class: "post", href: "#/r/" + r.id },
        r.images.length ? el("img", { src: bildUrl(r.images[0]), alt: "", loading: "lazy" }) : null,
        el("div", {},
          el("h3", {}, r.title),
          r.subtitle ? el("p", { class: "under" }, r.subtitle) : null,
          fakta ? el("p", { class: "fakta" }, fakta) : null)));
    });
  }
  rita();
  vy.append(
    el("header", { class: "huvud" }, el("h1", {}, "Chopplistan"), el("a", { class: "knapp", href: "#/ny" }, "Nytt recept")),
    falt, taggRad, lista);
}

async function hittaRecept(id, nr) {
  var r = recept.find(function (x) { return x.id === id; });
  if (r) return r;
  rensa();
  vy.append(el("p", {}, "Laddar…"));
  try { await hamtaRecept(); } catch (e) {
    if (nr === visning) visaFel(e.message, visa);
    return null;
  }
  if (nr !== visning) return null;
  r = recept.find(function (x) { return x.id === id; });
  if (!r) visaFel("Receptet finns inte längre.", visa);
  return r || null;
}

async function receptSida(id, nr) {
  var r = await hittaRecept(id, nr);
  if (!r) return;
  rensa();
  var fel = el("p", { class: "fel" });
  var knapp = el("button", { class: "fara", onclick: async function () {
    if (!confirm("Ta bort \"" + r.title + "\" för alla? Det går inte att ångra.")) return;
    knapp.disabled = true;
    try {
      await taBortRecept(r);
      recept = [];
      location.replace("#/");
    } catch (e) {
      fel.textContent = e.message;
      knapp.disabled = false;
    }
  } }, "Ta bort");
  var rad = el("div", { class: "rad" },
    el("a", { class: "knapp sekundar", href: "#/" }, "Tillbaka"),
    el("a", { class: "knapp sekundar", href: "#/andra/" + r.id }, "Ändra"),
    knapp);
  var fakta = [tid(r.cook_minutes), r.tags.join(", ")].filter(Boolean).join(" / ");
  var ingredienser = r.ingredients.split("\n").map(function (x) { return x.trim(); }).filter(Boolean);
  vy.append(el("article", {},
    r.images.map(function (p) { return el("img", { class: "bild", src: bildUrl(p), alt: r.title }); }),
    el("h1", {}, r.title),
    r.subtitle ? el("p", { class: "under" }, r.subtitle) : null,
    fakta ? el("p", { class: "fakta" }, fakta) : null,
    lankRad(r.link),
    ingredienser.length ? [el("h2", {}, "Ingredienser"),
      el("ul", { class: "ingredienser" }, ingredienser.map(function (x) { return el("li", {}, x); }))] : null,
    r.instructions ? [el("h2", {}, "Gör så här"), el("div", { class: "text" }, r.instructions)] : null),
    rad, fel);
}

async function andraSida(id, nr) {
  var r = await hittaRecept(id, nr);
  if (r) formSida(r);
}

// Formuläret för både nytt recept och ändring av ett befintligt.
function formSida(gammalt) {
  rensa();
  var titel = el("input", { id: "titel", maxlength: "120", required: "" });
  var under = el("input", { id: "under", maxlength: "200" });
  var minuter = el("input", { id: "minuter", type: "number", inputmode: "numeric", min: "1", max: "10000" });
  var taggar = el("input", { id: "taggar", placeholder: "middag, vegetariskt, snabbt" });
  var ingredienser = el("textarea", { id: "ingredienser", rows: "6", maxlength: "5000", placeholder: "En ingrediens per rad" });
  var steg = el("textarea", { id: "steg", rows: "8", maxlength: "20000" });
  var lank = el("input", { id: "lank", inputmode: "url", maxlength: "500", autocapitalize: "off", autocomplete: "off", spellcheck: "false", placeholder: "Klistra in en adress (valfritt)" });
  var bilder = el("input", { id: "bilder", type: "file", accept: "image/*", multiple: "" });
  var miniatyrer = el("div", { class: "miniatyrer" });
  var fel = el("p", { class: "fel" });
  var spara = el("button", { type: "submit" }, gammalt ? "Spara ändringar" : "Spara recept");
  var valda = [];
  var behall = gammalt ? gammalt.images.slice() : [];
  var nuvarande = el("div", { class: "miniatyrer" });
  var tillbaka = gammalt ? "#/r/" + gammalt.id : "#/";

  if (gammalt) {
    titel.value = gammalt.title;
    under.value = gammalt.subtitle;
    minuter.value = gammalt.cook_minutes || "";
    taggar.value = gammalt.tags.join(", ");
    ingredienser.value = gammalt.ingredients;
    steg.value = gammalt.instructions;
    lank.value = gammalt.link || "";
  }

  function visaValda() {
    var plats = MAX_BILDER - behall.length;
    valda = Array.from(bilder.files).slice(0, plats);
    fel.textContent = bilder.files.length > plats ? "Max " + MAX_BILDER + " bilder. Resten används inte." : "";
    miniatyrer.textContent = "";
    valda.forEach(function (f) { miniatyrer.append(el("img", { src: URL.createObjectURL(f), alt: "" })); });
  }
  bilder.onchange = visaValda;

  function visaNuvarande() {
    nuvarande.textContent = "";
    behall.forEach(function (p) {
      nuvarande.append(el("figure", {},
        el("img", { src: bildUrl(p), alt: "" }),
        el("button", { type: "button", class: "sekundar", onclick: function () {
          behall.splice(behall.indexOf(p), 1);
          visaNuvarande();
          visaValda();
        } }, "Ta bort")));
    });
  }
  visaNuvarande();

  function falt(text, input) { return [el("label", { for: input.id }, text), input]; }

  var form = el("form", { onsubmit: async function (ev) {
    ev.preventDefault();
    if (!titel.value.trim()) { fel.textContent = "Skriv en titel."; return; }
    var adress = lankAdress(lank.value);
    if (adress === null) { fel.textContent = "Länken ser inte ut som en webbadress."; return; }
    var lista = [];
    taggar.value.split(",").forEach(function (t) {
      t = t.trim().toLocaleLowerCase("sv").slice(0, 30);
      if (t && lista.indexOf(t) < 0) lista.push(t);
    });
    spara.disabled = true;
    spara.textContent = "Sparar…";
    fel.textContent = "";
    var nr = visning;
    try {
      var sparat = await sparaRecept({
        title: titel.value.trim(),
        subtitle: under.value.trim(),
        cook_minutes: minuter.value ? Math.round(Number(minuter.value)) : null,
        tags: lista.slice(0, 12),
        ingredients: ingredienser.value.trim(),
        instructions: steg.value.trim(),
        link: adress
      }, valda, gammalt, behall);
      recept = [];
      if (nr === visning) location.replace("#/r/" + sparat.id);
    } catch (e) {
      fel.textContent = e.message;
      spara.disabled = false;
      spara.textContent = gammalt ? "Spara ändringar" : "Spara recept";
    }
  } },
    falt("Titel", titel),
    falt("Underrubrik", under),
    falt("Tillagningstid (minuter)", minuter),
    falt("Taggar (separera med komma)", taggar),
    falt("Ingredienser", ingredienser),
    falt("Gör så här", steg),
    falt("Länk", lank),
    falt("Bilder (max " + MAX_BILDER + ")", bilder),
    nuvarande,
    miniatyrer, fel,
    el("div", { class: "rad" }, spara, el("a", { class: "knapp sekundar", href: tillbaka }, "Avbryt")));

  vy.append(el("h1", {}, gammalt ? "Ändra recept" : "Nytt recept"), form);
}

function visa() {
  var nr = ++visning;
  if (!window.CONFIG.url || !window.CONFIG.key) {
    rensa();
    vy.append(el("h1", {}, "Chopplistan"),
      el("p", {}, "Appen är inte kopplad till Supabase än. Fyll i adress och publik nyckel i config.js och bygg om appen."));
    return;
  }
  var h = location.hash;
  if (h === "#/ny") formSida(null);
  else if (h.indexOf("#/andra/") === 0) andraSida(h.slice(8), nr);
  else if (h.indexOf("#/r/") === 0) receptSida(h.slice(4), nr);
  else listSida(nr);
}

window.onhashchange = visa;
visa();
