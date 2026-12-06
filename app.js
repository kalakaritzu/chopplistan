"use strict";

var BUCKET = "recipe-images";
var MAX_BILDER = 5;
var vy = document.getElementById("vy");
var recept = [];
var sok = "";
var valdTagg = "";
var baraFavoriter = false;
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

// ---------- Mängder och favoriter ----------

var BRAK = { "½": "1/2", "¼": "1/4", "¾": "3/4", "⅓": "1/3", "⅔": "2/3" };

// "2", "1,5", "1/2", "1 1/2" och "½" blir tal. Tomt blir null, annan text NaN.
function lasMangd(text) {
  text = (text || "").replace(/[½¼¾⅓⅔]/g, function (t) { return " " + BRAK[t]; })
    .replace(/,/g, ".").replace(/\s+/g, " ").trim();
  if (!text) return null;
  var n = NaN, m;
  if (/^\d+(\.\d+)?$/.test(text)) n = Number(text);
  else if ((m = /^(?:(\d+) )?(\d+)\/(\d+)$/.exec(text))) n = Number(m[1] || 0) + Number(m[2]) / Number(m[3]);
  return n > 0 && n <= 100000 ? n : NaN;
}

function visaMangd(n) {
  var hel = Math.floor(n + 0.02), rest = n - hel;
  if (n < 20) {
    var delar = [[0, ""], [0.25, "¼"], [1 / 3, "⅓"], [0.5, "½"], [2 / 3, "⅔"], [0.75, "¾"]];
    for (var i = 0; i < delar.length; i++) {
      if (Math.abs(rest - delar[i][0]) < 0.02 && (hel || delar[i][1])) {
        return [hel || "", delar[i][1]].filter(Boolean).join(" ");
      }
    }
  }
  var steg = n >= 100 ? 1 : n >= 10 ? 10 : 100;
  var avrundat = Math.round(n * steg) / steg || Number(n.toPrecision(1));
  return String(avrundat).replace(".", ",");
}

// En ingrediensrad sparas som "mängd<tab>text". Äldre recept har bara text.
function delaRad(rad) {
  var i = rad.indexOf("\t");
  if (i >= 0) return { mangd: rad.slice(0, i).trim(), text: rad.slice(i + 1).trim() };
  var m = /^\s*(\d+ \d+\/\d+|\d+\/\d+|\d+(?:[.,]\d+)?(?: ?[½¼¾⅓⅔])?|[½¼¾⅓⅔])\s+(.*)$/.exec(rad);
  return m ? { mangd: m[1], text: m[2].trim() } : { mangd: "", text: rad.trim() };
}

function raderAv(text) {
  return text.split("\n").filter(function (x) { return x.trim(); });
}

// Favoriterna sparas bara i den här telefonen.
function lasFavoriter() {
  try {
    var f = JSON.parse(localStorage.getItem("favoriter"));
    return Array.isArray(f) ? f : [];
  } catch (e) { return []; }
}

function vaxlaFavorit(id) {
  var f = lasFavoriter(), i = f.indexOf(id);
  if (i < 0) f.push(id); else f.splice(i, 1);
  localStorage.setItem("favoriter", JSON.stringify(f));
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

// ---------- Rörelser och rutor ----------

var UT = "cubic-bezier(.2, .8, .2, 1)"; // snabb start, mjuk inbromsning

function rorelse(e, rutor, ms, extra) {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return Promise.resolve();
  var a = e.animate(rutor, Object.assign({ duration: ms, easing: UT }, extra));
  // Tidsgränsen gör att inget blir hängande om telefonen inte ritar upp rörelsen.
  return Promise.race([a.finished.catch(function () {}),
    new Promise(function (klar) { setTimeout(klar, ms + 150); })]);
}

function tonaIn(e, fordrojning) {
  return rorelse(e, [{ opacity: 0, transform: "translateY(10px)" }, { opacity: 1, transform: "none" }], 240,
    { delay: fordrojning || 0, fill: "backwards" });
}

function tonaBort(e) {
  return rorelse(e, [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "scale(.92)" }], 140, { fill: "forwards" });
}

// Bild som tonar in när den är hämtad.
function bild(attrs) {
  var visaBild = function () { this.classList.add("klar"); };
  return el("img", Object.assign({ onload: visaBild, onerror: visaBild }, attrs));
}

var notisTid;

function notis(text) {
  var gammal = document.querySelector(".notis");
  if (gammal) gammal.remove();
  clearTimeout(notisTid);
  var n = el("div", { class: "notis", role: "status" }, text);
  document.body.append(n);
  rorelse(n, [{ opacity: 0, transform: "translateY(14px)" }, { opacity: 1, transform: "none" }], 220);
  notisTid = setTimeout(function () {
    rorelse(n, [{ opacity: 1 }, { opacity: 0, transform: "translateY(8px)" }], 160, { fill: "forwards" })
      .then(function () { n.remove(); });
  }, 2200);
}

var stangRuta = null;

// Egen ruta nerifrån i stället för telefonens vanliga. Svarar true om man bekräftar.
// Telefonens bakåtknapp stänger rutan.
function fraga(rubrik, text, ja, nej) {
  if (stangRuta) return Promise.resolve(false);
  return new Promise(function (klar) {
    var svar = false;
    var tidigare = document.activeElement;
    var bakgrund = el("div", { class: "bakgrund", onclick: function () { svara(false); } });
    var avbryt = el("button", { type: "button", class: "sekundar", onclick: function () { svara(false); } }, nej);
    var bekrafta = el("button", { type: "button", class: "bekrafta", onclick: function () { svara(true); } }, ja);
    var ark = el("div", { class: "ark", role: "dialog", "aria-modal": "true", "aria-label": rubrik },
      el("h2", {}, rubrik), el("p", {}, text), el("div", { class: "knappar" }, bekrafta, avbryt));
    var lager = el("div", { class: "lager" }, bakgrund, ark);
    lager.onkeydown = function (ev) { if (ev.key === "Escape") svara(false); };

    function svara(v) {
      if (!stangRuta) return;
      svar = v;
      history.back(); // popstate stänger rutan
    }
    stangRuta = function () {
      stangRuta = null;
      lager.style.pointerEvents = "none";
      rorelse(bakgrund, [{ opacity: 1 }, { opacity: 0 }], 160, { fill: "forwards" });
      rorelse(ark, [{ transform: "none" }, { transform: "translateY(100%)" }], 170, { fill: "forwards" })
        .then(function () { lager.remove(); });
      if (tidigare && tidigare.focus) tidigare.focus({ preventScroll: true });
      klar(svar);
    };

    history.pushState({ ruta: true }, "");
    document.body.append(lager);
    rorelse(bakgrund, [{ opacity: 0 }, { opacity: 1 }], 200);
    rorelse(ark, [{ transform: "translateY(100%)" }, { transform: "none" }], 260);
    avbryt.focus({ preventScroll: true });
  });
}

var guideBakat = null; // sätts medan receptformuläret visas
var malEfterBackning = null;

window.onpopstate = function () {
  if (malEfterBackning) {
    var mal = malEfterBackning;
    malEfterBackning = null;
    location.replace(mal);
  } else if (stangRuta) {
    if (!(history.state && history.state.ruta)) stangRuta();
  } else if (guideBakat) {
    guideBakat();
  }
};

// Lämnar formuläret utan att dess steg blir kvar i historiken.
function lamna(mal) {
  var djup = (history.state && history.state.djup) || 0;
  if (!djup) { location.replace(mal); return; }
  malEfterBackning = mal;
  history.go(-djup);
}

function rensa() {
  guideBakat = null;
  vy.onscroll = window.onresize = null;
  if (window.visualViewport) window.visualViewport.onresize = null;
  vy.className = "";
  vy.textContent = "";
  vy.scrollTop = 0;
}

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
  vy.append(el("p", { class: "fel" }, text),
    el("button", { onclick: igen }, "Försök igen"),
    " ", el("a", { class: "knapp sekundar", href: "#/" }, "Till listan"));
}

// Bild med rundade hörn. Utan bild blir det en tom yta i samma storlek.
function foto(path, alt, extraKlass) {
  return el("div", { class: "foto" + (extraKlass ? " " + extraKlass : "") },
    path ? bild({ src: bildUrl(path), alt: alt, loading: "lazy" }) : null);
}

var ENHET = /^(kg|hg|g|ml|cl|dl|l|msk|tsk|krm|st|paket|förp|burkar|burk|klyftor|klyfta|nypor|nypa|skivor|skiva)(?=\s|$)\s*/i;

// Delar en visad rad så att mängd och enhet hamnar i egen spalt.
function ingrediensRad(rad, faktor, medSpalt) {
  if (rad.indexOf("\t") < 0) return el("li", {}, medSpalt ? el("span", { class: "antal" }) : null, el("span", {}, rad.trim()));
  var d = delaRad(rad), n = lasMangd(d.mangd), mangd = n > 0 ? visaMangd(n * faktor) : d.mangd, text = d.text;
  var m = mangd ? ENHET.exec(text) : null;
  if (m) { mangd += " " + m[1]; text = text.slice(m[0].length); }
  return el("li", {}, medSpalt ? el("span", { class: "antal" }, mangd ? el("span", { class: "tal" }, mangd) : null) : null,
    el("span", {}, text));
}

// Grå former som visas medan recepten hämtas, i samma mått som den riktiga sidan.
function ben(klass) { return el("div", { class: "ben " + klass, "aria-hidden": "true" }); }

function skelett(delar) {
  return el("div", { class: "skelett", role: "status", "aria-label": "Laddar" }, delar);
}

function listSkelett() {
  function kort(klass) {
    return el("div", { class: klass }, ben("b-foto"), ben("b-rubrik"), ben("b-rad"));
  }
  return skelett([
    el("div", { class: "sokrad" }, ben("b-sok"), ben("b-knapp")),
    el("div", { class: "b-filter" }, ben("b-flik"), ben("b-flik"), ben("b-flik")),
    el("div", { class: "rutnat" }, kort("kort stor"), kort("kort"), kort("kort"))
  ]);
}

function receptSkelett() {
  function ingrediens() { return el("div", { class: "b-ingrediens" }, ben("b-mangd"), ben("b-vara")); }
  return skelett([ben("b-hjalte"), ben("b-titel"), ben("b-rad"), ben("b-styr"),
    ingrediens(), ingrediens(), ingrediens(), ingrediens()]);
}

// ---------- Inköpslista ----------
// Sparas bara i den här telefonen, så den fungerar även i butiker med dålig täckning.

var ENHETSFORM = { burk: "burkar", klyfta: "klyftor", nypa: "nypor", skiva: "skivor" };

function lasInkop() {
  try {
    var d = JSON.parse(localStorage.getItem("inkop"));
    if (d && Array.isArray(d.recept) && Array.isArray(d.egna) && Array.isArray(d.klara)) return d;
  } catch (e) {}
  return { recept: [], egna: [], klara: [] };
}

function sparaInkop(d) { localStorage.setItem("inkop", JSON.stringify(d)); }

// Gör en ingrediens till { m: mängd eller null, enhet, text }.
function tillVara(mangd, text) {
  var n = lasMangd(mangd), m = n > 0 ? ENHET.exec(text) : null, enhet = "";
  if (m) {
    enhet = m[1].toLowerCase();
    text = text.slice(m[0].length);
    Object.keys(ENHETSFORM).forEach(function (en) { if (enhet === ENHETSFORM[en]) enhet = en; });
    if (enhet === "st") enhet = "";
  }
  if (mangd && !(n > 0)) text = mangd + " " + text;
  return { m: n > 0 ? n : null, enhet: enhet, text: text.trim() };
}

function varuNyckel(v) { return [v.m === null ? "-" : "n", v.enhet, v.text.toLocaleLowerCase("sv")].join("|"); }

// Samma vara från flera recept slås ihop och mängderna räknas samman.
function samladeVaror(d) {
  var alla = [], plats = {};
  d.recept.reduce(function (lista, r) { return lista.concat(r.varor); }, []).concat(d.egna).forEach(function (v) {
    var k = varuNyckel(v);
    if (!plats[k]) {
      plats[k] = { nyckel: k, m: v.m, enhet: v.enhet, text: v.text, klar: d.klara.indexOf(k) >= 0 };
      alla.push(plats[k]);
    } else if (v.m !== null) plats[k].m += v.m;
  });
  return alla;
}

function kvarAttHandla() { return samladeVaror(lasInkop()).filter(function (v) { return !v.klar; }).length; }

function visaVaraMangd(v) {
  if (v.m === null) return "";
  var enhet = v.m > 1 && ENHETSFORM[v.enhet] ? ENHETSFORM[v.enhet] : v.enhet;
  return [visaMangd(v.m), enhet].filter(Boolean).join(" ");
}

// Lägger till (eller byter ut) ett recepts ingredienser i den mängd som visas.
function laggIInkop(r, antal) {
  var faktor = r.portions ? antal / r.portions : 1;
  var varor = raderAv(r.ingredients).map(function (rad) {
    if (rad.indexOf("\t") < 0) return { m: null, enhet: "", text: rad.trim() };
    var d = delaRad(rad), v = tillVara(d.mangd, d.text);
    if (v.m !== null) v.m *= faktor;
    return v;
  }).filter(function (v) { return v.text || v.m !== null; });
  var data = lasInkop();
  var fanns = data.recept.some(function (x) { return x.id === r.id; });
  data.recept = data.recept.filter(function (x) { return x.id !== r.id; });
  data.recept.push({ id: r.id, titel: r.title, antal: r.portions ? antal : 0, varor: varor });
  var nya = varor.map(varuNyckel);
  data.klara = data.klara.filter(function (k) { return nya.indexOf(k) < 0; });
  sparaInkop(data);
  return fanns;
}

// Toningarna uppe och nere syns bara när det finns mer att rulla till i den riktningen.
function kopplaToningar(fast, toningNer, mer) {
  function toningar() {
    fast.classList.toggle("rullad", vy.scrollTop > 2);
    toningNer.classList.toggle("syns", vy.scrollHeight - vy.clientHeight - vy.scrollTop > 2);
    if (mer) mer();
  }
  vy.onscroll = window.onresize = toningar;
  return toningar;
}

function inkopSida() {
  rensa();
  var falt = el("input", { maxlength: "200", placeholder: "Lägg till, t.ex. 2 l mjölk", "aria-label": "Ny vara", enterkeyhint: "done", autocomplete: "off" });
  var kallor = el("div", { class: "kallor" });
  var varor = el("ul", { class: "varor" });
  var fot = el("div", { class: "rad" });
  var rubrikInfo = el("p", { class: "fakta" });
  var toningar = function () {};

  function rita() {
    var data = lasInkop(), lista = samladeVaror(data);
    var kvar = lista.filter(function (v) { return !v.klar; }).length;
    rubrikInfo.textContent = !lista.length ? "" : kvar ? kvar + (kvar === 1 ? " vara kvar" : " varor kvar") : "Allt är avbockat";

    kallor.textContent = "";
    data.recept.forEach(function (r) {
      var namn = r.titel + (r.antal ? " · " + r.antal + " port." : "");
      kallor.append(el("button", { type: "button", class: "kalla", "aria-label": "Ta bort " + r.titel + " från listan", onclick: function () {
        var d = lasInkop();
        d.recept = d.recept.filter(function (x) { return x.id !== r.id; });
        sparaInkop(d);
        rita();
      } }, el("span", {}, namn), el("span", { "aria-hidden": "true" }, "×")));
    });

    varor.textContent = "";
    lista.forEach(function (v) {
      var knapp = el("button", { type: "button", role: "checkbox", "aria-checked": String(v.klar), class: v.klar ? "vara klar" : "vara", onclick: function () {
        var d = lasInkop(), i = d.klara.indexOf(v.nyckel);
        if (i < 0) d.klara.push(v.nyckel); else d.klara.splice(i, 1);
        sparaInkop(d);
        v.klar = i < 0;
        knapp.classList.toggle("klar", v.klar);
        knapp.setAttribute("aria-checked", String(v.klar));
        rorelse(knapp.firstChild, [{ transform: "scale(.7)" }, { transform: "scale(1.15)" }, { transform: "none" }], 220);
        raknaOm();
      } },
        el("span", { class: "ruta", "aria-hidden": "true" }),
        el("span", { class: "namn" }, v.text || "(utan namn)"),
        el("span", { class: "hur" }, visaVaraMangd(v)));
      varor.append(el("li", {}, knapp));
    });
    if (!lista.length) varor.append(el("li", { class: "tom" }, "Listan är tom. Öppna ett recept och tryck på Lägg i inköpslistan, eller skriv in en vara ovan."));
    raknaOm();
  }

  // Uppdaterar räknaren och knapparna utan att bygga om raderna.
  function raknaOm() {
    var lista = samladeVaror(lasInkop());
    var kvar = lista.filter(function (v) { return !v.klar; }).length;
    rubrikInfo.textContent = !lista.length ? "" : kvar ? kvar + (kvar === 1 ? " vara kvar" : " varor kvar") : "Allt är avbockat";
    fot.textContent = "";
    if (!lista.length) { toningar(); return; }
    if (kvar < lista.length) {
      fot.append(el("button", { type: "button", class: "sekundar", onclick: function () {
        var d = lasInkop();
        var kvarvarande = function (v) { return d.klara.indexOf(varuNyckel(v)) < 0; };
        d.recept.forEach(function (r) { r.varor = r.varor.filter(kvarvarande); });
        d.recept = d.recept.filter(function (r) { return r.varor.length; });
        d.egna = d.egna.filter(kvarvarande);
        d.klara = [];
        sparaInkop(d);
        rita();
      } }, "Rensa avbockade"));
    }
    fot.append(el("button", { type: "button", class: "fara", onclick: async function () {
      var nr = visning;
      var ok = await fraga("Töm inköpslistan?", "Alla varor tas bort från listan i den här telefonen.", "Töm listan", "Avbryt");
      if (!ok || nr !== visning) return;
      sparaInkop({ recept: [], egna: [], klara: [] });
      rita();
    } }, "Töm listan"));
    toningar();
  }

  var form = el("form", { class: "nyvara", onsubmit: function (ev) {
    ev.preventDefault();
    if (!falt.value.trim()) return;
    var del = delaRad(falt.value.trim()), v = tillVara(del.mangd, del.text);
    var d = lasInkop();
    d.egna.push(v);
    d.klara = d.klara.filter(function (k) { return k !== varuNyckel(v); });
    sparaInkop(d);
    falt.value = "";
    rita();
    var sist = varor.querySelectorAll("li");
    if (sist.length) tonaIn(sist[sist.length - 1]);
  } }, falt, el("button", { type: "submit" }, "Lägg till"));

  // Rubriken och fältet ligger kvar överst, med samma toningar som i receptlistan.
  var fast = el("div", { class: "fast" },
    el("div", { class: "listtopp" },
      el("a", { class: "tillbaka", href: "#/", "aria-label": "Tillbaka" }),
      el("div", {}, el("h1", {}, "Inköpslista"), rubrikInfo)),
    form);
  var toningNer = el("div", { class: "toning-ner", "aria-hidden": "true" });
  vy.append(fast, kallor, varor, fot, toningNer);
  toningar = kopplaToningar(fast, toningNer);
  rita();
  [fast, kallor, varor, fot].forEach(function (e) { tonaIn(e); });
}

// Gör ett tal av ett id, så att samma recept alltid ger samma tal.
function idTal(id) {
  var h = 2166136261;
  for (var i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  return (h >>> 0) % 1000;
}

// Ger varje recept i listan: stor (full bredd) eller liten, och bildens höjd. Två stora i rad förekommer aldrig.
function radUtseende(lista) {
  var ut = [], i = 0, foregaendeStor = false;
  while (i < lista.length) {
    var tal = idTal(lista[i].id);
    // En stor rad hamnar aldrig näst sist, då skulle den sista bli en ensam stor bredvid den.
    var stor = i === 0 || i === lista.length - 1 || (!foregaendeStor && tal % 100 < 30 && i < lista.length - 2);
    if (stor) {
      ut.push({ stor: true, hojd: tal % 3 === 0 ? 250 : 220 });
      i += 1;
    } else {
      var hojd = [132, 148, 172][Math.floor(tal / 100) % 3];
      ut.push({ stor: false, hojd: hojd }, { stor: false, hojd: hojd });
      i += 2;
    }
    foregaendeStor = stor;
  }
  return ut;
}

async function listSida(nr) {
  rensa();
  vy.append(listSkelett());
  try { await hamtaRecept(); } catch (e) {
    if (nr === visning) visaFel(e.message, visa);
    return;
  }
  if (nr !== visning) return;
  rensa();
  var taggRad = el("div", { class: "filter" });
  var lista = el("div", { class: "rutnat" });
  var falt = el("input", { type: "search", placeholder: "Sök", "aria-label": "Sök" });
  falt.value = sok;
  falt.oninput = function () { sok = falt.value; rita(); };

  var alla = [];
  recept.forEach(function (r) {
    r.tags.forEach(function (t) { if (alla.indexOf(t) < 0) alla.push(t); });
  });
  alla.sort(function (a, b) { return a.localeCompare(b, "sv"); });
  if (alla.indexOf(valdTagg) < 0) valdTagg = "";

  var knappar = [];
  function filterKnapp(text, arVald, valj) {
    var k = el("button", { type: "button", onclick: function () { valj(); rita(true); centrera(k, "smooth"); } }, text);
    knappar.push({ k: k, arVald: arVald });
    taggRad.append(k);
  }
  filterKnapp("Alla", function () { return !baraFavoriter && !valdTagg; },
    function () { baraFavoriter = false; valdTagg = ""; });
  filterKnapp("Favoriter", function () { return baraFavoriter; },
    function () { baraFavoriter = !baraFavoriter; });
  alla.forEach(function (t) {
    filterKnapp(t, function () { return valdTagg === t; },
      function () { valdTagg = valdTagg === t ? "" : t; });
  });

  function rita(animera) {
    var favoriter = lasFavoriter();
    knappar.forEach(function (x) {
      x.k.classList.toggle("vald", x.arVald());
      x.k.setAttribute("aria-pressed", String(x.arVald()));
    });
    lista.textContent = "";
    var q = sok.trim().toLocaleLowerCase("sv");
    var traffar = recept.filter(function (r) {
      if (baraFavoriter && favoriter.indexOf(r.id) < 0) return false;
      if (valdTagg && r.tags.indexOf(valdTagg) < 0) return false;
      return [r.title, r.subtitle, r.ingredients, r.tags.join(" ")].join(" ").toLocaleLowerCase("sv").indexOf(q) >= 0;
    });
    if (!traffar.length) lista.append(el("p", { class: "tom kort stor" }, !recept.length ? "Här finns inga recept än." :
      baraFavoriter && !favoriter.length ? "Du har inga favoriter än. Öppna ett recept och lägg till det." :
      "Inget recept matchar sökningen."));
    // Nyaste först i full bredd. Resten ordnas i rader med en stor eller två små bilder. Receptets id avgör
    // vilken sorts rad det blir, så att det ser oregelbundet ut men ligger likadant varje gång.
    var utseende = radUtseende(traffar);
    traffar.forEach(function (r, i) {
      var stor = utseende[i].stor;
      var fakta = [favoriter.indexOf(r.id) >= 0 ? "Favorit" : "", tid(r.cook_minutes), stor ? r.tags.join(", ") : ""].filter(Boolean).join(" · ");
      var kort = el("a", { class: stor ? "kort stor" : "kort", href: "#/r/" + r.id },
        foto(r.images[0], ""),
        el("h3", {}, r.title),
        fakta ? el("p", { class: "fakta" }, fakta) : null);
      kort.style.setProperty("--hojd", utseende[i].hojd + "px");
      lista.append(kort);
    });
    toningar();
    // Korten kommer in ett efter ett, men inte medan man skriver i sökfältet.
    if (animera) Array.from(lista.children).slice(0, 8).forEach(function (kort, i) { tonaIn(kort, i * 35); });
  }
  var kvar = kvarAttHandla();
  var sokrad = el("div", { class: "sokrad" }, falt,
    el("a", { class: "knapp sekundar listknapp", href: "#/lista", "aria-label": "Inköpslista, " + kvar + " varor" },
      "Lista", kvar ? el("span", { class: "antalvaror" }, String(kvar)) : null),
    el("a", { class: "knapp", href: "#/ny" }, "Nytt"));
  var fast = el("div", { class: "fast" }, sokrad, taggRad);
  var toningNer = el("div", { class: "toning-ner", "aria-hidden": "true" });
  vy.append(fast, lista, toningNer);
  var toningar = kopplaToningar(fast, toningNer, function () {
    taggRad.classList.toggle("mer-vanster", taggRad.scrollLeft > 2);
    taggRad.classList.toggle("mer-hoger", taggRad.scrollWidth - taggRad.clientWidth - taggRad.scrollLeft > 2);
  });
  taggRad.onscroll = toningar;
  // Rullar kategoriraden så att den valda hamnar i mitten.
  function centrera(k, satt) {
    taggRad.scrollTo({ left: k.offsetLeft - (taggRad.clientWidth - k.offsetWidth) / 2, behavior: satt });
  }
  tonaIn(sokrad);
  rita(true);
  var vald = taggRad.querySelector(".vald");
  if (vald) { centrera(vald, "auto"); toningar(); }
}

async function hittaRecept(id, nr) {
  var r = recept.find(function (x) { return x.id === id; });
  if (r) return r;
  rensa();
  vy.append(receptSkelett());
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
    var nr = visning;
    var ok = await fraga("Ta bort \"" + r.title + "\"?", "Receptet tas bort för alla. Det går inte att ångra.", "Ta bort", "Avbryt");
    if (!ok || nr !== visning) return;
    knapp.disabled = true;
    knapp.textContent = "Tar bort…";
    try {
      await taBortRecept(r);
      recept = [];
      notis("Receptet togs bort");
      if (nr === visning) location.replace("#/");
    } catch (e) {
      fel.textContent = e.message;
      knapp.disabled = false;
      knapp.textContent = "Ta bort";
    }
  } }, "Ta bort");
  var rad = el("div", { class: "rad" },
    el("a", { class: "knapp sekundar", href: "#/andra/" + r.id }, "Ändra"),
    knapp);
  var fakta = [r.subtitle, tid(r.cook_minutes), r.tags.join(", ")].filter(Boolean).join(" · ");
  var ingredienser = raderAv(r.ingredients);
  var medSpalt = ingredienser.some(function (x) { return x.indexOf("\t") > 0; });
  var antal = r.portions || 0;
  var antalText = el("span", { "aria-live": "polite" });
  var punkter = el("ul", { class: "ingredienser" });
  function ritaIngredienser() {
    antalText.textContent = antal + (antal === 1 ? " portion" : " portioner");
    punkter.textContent = "";
    ingredienser.forEach(function (x) {
      punkter.append(ingrediensRad(x, r.portions ? antal / r.portions : 1, medSpalt));
    });
  }
  function andraAntal(steg) {
    var nytt = Math.min(100, Math.max(1, antal + steg));
    if (nytt === antal) return;
    antal = nytt;
    ritaIngredienser();
    var rutor = [{ opacity: .2, transform: "translateY(" + (steg > 0 ? 6 : -6) + "px)" }, { opacity: 1, transform: "none" }];
    [antalText].concat(Array.from(punkter.querySelectorAll(".tal"))).forEach(function (e) {
      rorelse(e, rutor, 180);
    });
  }
  ritaIngredienser();
  var portioner = r.portions ? el("div", { class: "portioner" },
    el("button", { type: "button", class: "sekundar", "aria-label": "Färre portioner", onclick: function () { andraAntal(-1); } }, "−"),
    antalText,
    el("button", { type: "button", class: "sekundar", "aria-label": "Fler portioner", onclick: function () { andraAntal(1); } }, "+")) : null;
  // Texten är alltid densamma, så knappen står stilla. Bara färgen ändras.
  var favorit = el("button", { type: "button", class: "favorit", onclick: function () {
    vaxlaFavorit(r.id);
    ritaFavorit();
    notis(lasFavoriter().indexOf(r.id) >= 0 ? "Tillagt i favoriter" : "Borttaget från favoriter");
  } }, "Favorit");
  function ritaFavorit() {
    var ar = lasFavoriter().indexOf(r.id) >= 0;
    favorit.classList.toggle("vald", ar);
    favorit.setAttribute("aria-pressed", String(ar));
  }
  ritaFavorit();
  // Knappen lägger in ingredienserna för det antal portioner som visas just nu.
  var handla = el("button", { type: "button", class: "sekundar handla", onclick: function () {
    var fanns = laggIInkop(r, antal);
    notis(fanns ? "Inköpslistan är uppdaterad" : "Tillagt i inköpslistan");
    ritaHandla();
  } }, "Lägg i inköpslistan");
  var visaLista = el("a", { class: "visalista", href: "#/lista" }, "Visa inköpslistan");
  function ritaHandla() { visaLista.hidden = !lasInkop().recept.some(function (x) { return x.id === r.id; }); }
  ritaHandla();
  vy.append(el("article", {},
    el("div", { class: r.images.length ? "topp med-bild" : "topp" },
      r.images.length ? foto(r.images[0], r.title, "hjalte") : null,
      el("a", { class: "tillbaka", href: "#/", "aria-label": "Tillbaka" })),
    el("h1", {}, r.title),
    fakta ? el("p", { class: "fakta" }, fakta) : null,
    lankRad(r.link),
    el("div", { class: "styr" }, portioner, favorit),
    ingredienser.length ? [punkter, handla, visaLista] : null,
    r.instructions ? [el("h2", {}, "Gör så här"), el("div", { class: "text" }, r.instructions)] : null,
    r.images.slice(1).map(function (p) { return bild({ class: "extra", src: bildUrl(p), alt: r.title, loading: "lazy" }); })),
    rad, fel);
  Array.from(vy.children).forEach(function (e) { tonaIn(e); });
}

async function andraSida(id, nr) {
  var r = await hittaRecept(id, nr);
  if (r) formSida(r);
}

// Formuläret för både nytt recept och ändring av ett befintligt, uppdelat i fyra steg.
var STEG = [
  ["Om receptet", "Börja med namnet. Resten kan du lämna tomt."],
  ["Bilder", "Första bilden blir omslaget. Du kan hoppa över det här."],
  ["Ingredienser", "Mängden i den smala rutan, enhet och vara bredvid."],
  ["Gör så här", "Beskriv hur man gör, och lägg till en länk om du vill."]
];

function formSida(gammalt) {
  rensa();
  vy.classList.add("med-guide");
  var sida = location.hash;
  var titel = el("input", { id: "titel", maxlength: "120" });
  var under = el("input", { id: "under", maxlength: "200" });
  var minuter = el("input", { id: "minuter", type: "number", inputmode: "numeric", min: "1", max: "10000" });
  var taggar = el("input", { id: "taggar", placeholder: "middag, vegetariskt, snabbt" });
  var portioner = el("input", { id: "portioner", type: "number", inputmode: "numeric", min: "1", max: "100", placeholder: "4" });
  var ingrader = el("div");
  var byggd = false, andrat = false;
  function nyRad(d) {
    var mangd = el("input", { class: "mangd", inputmode: "decimal", maxlength: "12", placeholder: "Mängd", "aria-label": "Mängd" });
    var text = el("input", { class: "vad", maxlength: "200", placeholder: "t.ex. dl mjöl", "aria-label": "Ingrediens" });
    mangd.value = d.mangd;
    text.value = d.text;
    var rad = el("div", { class: "ingrad" }, mangd, text,
      el("button", { type: "button", class: "sekundar", "aria-label": "Ta bort raden", onclick: function () {
        this.disabled = true;
        andrat = true;
        tonaBort(rad).then(function () {
          rad.remove();
          if (!ingrader.children.length) nyRad({ mangd: "", text: "" });
        });
      } }, "×"));
    // Enter går vidare i listan i stället för till nästa steg.
    mangd.onkeydown = function (ev) { if (ev.key === "Enter") { ev.preventDefault(); text.focus(); } };
    text.onkeydown = function (ev) { if (ev.key === "Enter") { ev.preventDefault(); nyRad({ mangd: "", text: "" }).focus(); } };
    ingrader.append(rad);
    if (byggd) tonaIn(rad);
    return mangd;
  }
  var steg = el("textarea", { id: "steg", rows: "10", maxlength: "20000" });
  var lank = el("input", { id: "lank", inputmode: "url", maxlength: "500", autocapitalize: "off", autocomplete: "off", spellcheck: "false", placeholder: "Klistra in en adress (valfritt)" });
  var bilder = el("input", { id: "bilder", class: "gomd", type: "file", accept: "image/*", multiple: "" });
  var bildnat = el("div", { class: "bildnat" });
  var fel = el("p", { class: "fel", role: "alert" });
  var valda = []; // nya bilder: { fil, url }
  var behall = gammalt ? gammalt.images.slice() : [];
  var tillbaka = gammalt ? "#/r/" + gammalt.id : "#/";
  var sparar = false;

  if (gammalt) {
    titel.value = gammalt.title;
    under.value = gammalt.subtitle;
    minuter.value = gammalt.cook_minutes || "";
    taggar.value = gammalt.tags.join(", ");
    portioner.value = gammalt.portions || "";
    raderAv(gammalt.ingredients).forEach(function (x) { nyRad(delaRad(x)); });
    steg.value = gammalt.instructions;
    lank.value = gammalt.link || "";
  }

  if (!ingrader.children.length) nyRad({ mangd: "", text: "" });

  // ----- bilder -----
  function bildRuta(src, nummer, taBort) {
    var figur = el("figure", {},
      bild({ src: src, alt: "" }),
      nummer === 0 ? el("figcaption", {}, "Omslag") : null,
      el("button", { type: "button", "aria-label": "Ta bort bilden", onclick: function () {
        this.disabled = true;
        andrat = true;
        tonaBort(figur).then(function () { taBort(); ritaBilder(); });
      } }, "×"));
    return figur;
  }

  function ritaBilder() {
    bildnat.textContent = "";
    behall.forEach(function (p, i) {
      bildnat.append(bildRuta(bildUrl(p), i, function () { behall.splice(behall.indexOf(p), 1); }));
    });
    valda.forEach(function (v, i) {
      bildnat.append(bildRuta(v.url, behall.length + i, function () { valda.splice(valda.indexOf(v), 1); }));
    });
    var antal = behall.length + valda.length;
    if (antal < MAX_BILDER) {
      bildnat.append(el("label", { class: "lagg-till", for: "bilder" },
        el("span", {}, "+"), antal ? "Fler bilder" : "Välj bilder"));
    }
  }

  bilder.onchange = function () {
    var plats = MAX_BILDER - behall.length - valda.length;
    var nya = Array.from(bilder.files);
    nya.slice(0, plats).forEach(function (f) { valda.push({ fil: f, url: URL.createObjectURL(f) }); });
    fel.textContent = nya.length > plats ? "Max " + MAX_BILDER + " bilder. Resten används inte." : "";
    if (nya.length) andrat = true;
    bilder.value = "";
    ritaBilder();
  };
  ritaBilder();

  // ----- kontroller -----
  function lasRader() {
    var r = { rader: [], harMangd: false, felMangd: null };
    Array.from(ingrader.children).forEach(function (rad) {
      var m = rad.querySelector(".mangd").value.trim(), t = rad.querySelector(".vad").value.trim();
      if (!m && !t) return;
      if (m && Number.isNaN(lasMangd(m))) r.felMangd = m;
      if (m) r.harMangd = true;
      r.rader.push(m + "\t" + t);
    });
    return r;
  }

  function antalPortioner() { return portioner.value ? Math.round(Number(portioner.value)) : null; }

  // Felet på ett steg, eller "" om det går bra.
  function kontrollera(n) {
    if (n === 0) {
      if (!titel.value.trim()) return "Skriv en titel.";
      var min = Number(minuter.value);
      if (minuter.value && !(min >= 1 && min <= 10000)) return "Tiden ska vara mellan 1 och 10000 minuter.";
    }
    if (n === 2) {
      var r = lasRader(), antal = antalPortioner();
      if (r.felMangd !== null) return "Mängden \"" + r.felMangd + "\" måste vara ett tal, t.ex. 2, 1,5 eller 1/2. Skriv övrigt i textrutan.";
      if (antal !== null && !(antal >= 1 && antal <= 100)) return "Antal portioner ska vara mellan 1 och 100.";
      if (r.harMangd && !antal) return "Fyll i hur många portioner mängderna gäller för.";
      if (r.rader.join("\n").length > 5000) return "Ingredienslistan är för lång.";
    }
    if (n === 3 && lankAdress(lank.value) === null) return "Länken ser inte ut som en webbadress.";
    return "";
  }

  // ----- steg -----
  var nu = 0;
  var stegNummer = el("span", { class: "stegnr", "aria-live": "polite" });
  var streck = STEG.map(function (s, i) {
    return el("button", { type: "button", "aria-label": s[0], onclick: function () { gaFram(i); } });
  });
  function falt(text, input) { return [el("label", { for: input.id }, text), input]; }
  var innehall = [
    [falt("Titel", titel), falt("Underrubrik", under), falt("Tillagningstid (minuter)", minuter),
      falt("Taggar (separera med komma)", taggar)],
    [bildnat, bilder],
    [el("label", { class: "portionsrad", for: "portioner" }, "Mängderna gäller för", portioner, "portioner"), ingrader,
      el("button", { type: "button", class: "sekundar bred", onclick: function () { nyRad({ mangd: "", text: "" }).focus(); } }, "Lägg till ingrediens")],
    [falt("Instruktioner", steg), falt("Länk", lank)]
  ];
  var delar = STEG.map(function (s, i) {
    return el("section", {}, el("h1", {}, s[0]), el("p", { class: "tips" }, s[1]), innehall[i].flat());
  });
  var bakat = el("button", { type: "button", class: "sekundar", onclick: function () { history.back(); } }, "Tillbaka");
  var framat = el("button", { type: "submit" });
  var sparaDirekt = gammalt ? el("button", { type: "button", class: "lankknapp stark", onclick: function () { spara(); } }, "Spara") : el("span");

  function visaSteg(n, animera) {
    var riktning = n > nu ? 1 : -1;
    nu = n;
    delar.forEach(function (d, i) { d.hidden = i !== n; });
    streck.forEach(function (k, i) {
      k.classList.toggle("klart", i <= n);
      if (i === n) k.setAttribute("aria-current", "step"); else k.removeAttribute("aria-current");
    });
    stegNummer.textContent = "Steg " + (n + 1) + " av " + STEG.length;
    bakat.hidden = n === 0;
    if (!sparar) framat.textContent = n < STEG.length - 1 ? "Nästa" : gammalt ? "Spara ändringar" : "Spara recept";
    fel.textContent = "";
    if (document.activeElement) document.activeElement.blur();
    vy.scrollTop = 0;
    if (animera) rorelse(delar[n], [{ opacity: 0, transform: "translateX(" + riktning * 28 + "px)" }, { opacity: 1, transform: "none" }], 240);
  }

  // Varje nytt steg läggs i historiken, så att telefonens bakåtknapp går ett steg tillbaka.
  function gaTill(n) {
    if (n === nu) return;
    var djup = (history.state && history.state.djup) || 0;
    history.pushState({ steg: n, djup: djup + 1 }, "");
    visaSteg(n, true);
  }

  // Framåt går det bara om stegen på vägen är rätt ifyllda.
  function gaFram(n) {
    for (var i = nu; i < n; i++) {
      var text = kontrollera(i);
      if (text) { gaTill(i); fel.textContent = text; return; }
    }
    gaTill(n);
  }

  async function spara() {
    if (sparar) return;
    for (var i = 0; i < STEG.length; i++) {
      var text = kontrollera(i);
      if (text) { gaTill(i); fel.textContent = text; return; }
    }
    var lista = [];
    taggar.value.split(",").forEach(function (t) {
      t = t.trim().toLocaleLowerCase("sv").slice(0, 30);
      if (t && lista.indexOf(t) < 0) lista.push(t);
    });
    sparar = true;
    framat.disabled = sparaDirekt.disabled = true;
    framat.textContent = "Sparar…";
    fel.textContent = "";
    var nr = visning;
    try {
      var sparat = await sparaRecept({
        title: titel.value.trim(),
        subtitle: under.value.trim(),
        cook_minutes: minuter.value ? Math.round(Number(minuter.value)) : null,
        tags: lista.slice(0, 12),
        portions: antalPortioner(),
        ingredients: lasRader().rader.join("\n"),
        instructions: steg.value.trim(),
        link: lankAdress(lank.value)
      }, valda.map(function (v) { return v.fil; }), gammalt, behall);
      recept = [];
      notis(gammalt ? "Ändringarna är sparade" : "Receptet är sparat");
      if (nr === visning) lamna("#/r/" + sparat.id);
    } catch (e) {
      sparar = false;
      framat.disabled = sparaDirekt.disabled = false;
      visaSteg(nu);
      fel.textContent = e.message;
    }
  }

  function avbryt() {
    if (!andrat) { lamna(tillbaka); return; }
    var nr = visning;
    fraga("Släng ändringarna?", "Det du har skrivit sparas inte.", "Släng", "Fortsätt skriva").then(function (ok) {
      if (ok && nr === visning) lamna(tillbaka);
    });
  }

  var form = el("form", { class: "guide", novalidate: "", onsubmit: function (ev) {
    ev.preventDefault();
    if (nu < STEG.length - 1) gaFram(nu + 1); else spara();
  } },
    el("div", { class: "guidetopp" },
      el("button", { type: "button", class: "lankknapp", onclick: avbryt }, "Avbryt"), stegNummer, sparaDirekt),
    el("div", { class: "stegrad" }, streck),
    delar, fel,
    el("div", { class: "guidenav" }, bakat, framat));
  form.oninput = function () { andrat = true; };

  // ----- tangentbordet -----
  // Fältet man skriver i lyfts upp i övre delen av skärmen, där tangentbordet aldrig når.
  var slutaSkriva;
  function skrivfalt() {
    var f = document.activeElement;
    return f && form.contains(f) && f.matches("textarea, input:not([type=file])") ? f : null;
  }
  function lyft(satt) {
    var f = skrivfalt();
    if (!f) return;
    var yta = vy.getBoundingClientRect(), r = f.getBoundingClientRect();
    var luft = f.tagName === "TEXTAREA" ? 40 : f.closest(".ingrad") ? 130 : 90;
    var topp = r.top - yta.top, botten = r.bottom - yta.top;
    if (topp >= 40 && botten <= Math.min(yta.height - 90, 340)) return; // syns redan bra
    vy.scrollTo({ top: vy.scrollTop + topp - luft, behavior: satt });
  }
  // Först mjukt, sedan direkt när tangentbordet är uppe ifall fältet ännu inte kommit på plats.
  var lyftTider = [];
  function avbrytLyft() { lyftTider.forEach(clearTimeout); lyftTider = []; }
  function lyftSnart() {
    avbrytLyft();
    lyftTider = [setTimeout(function () { lyft("smooth"); }, 60), setTimeout(function () { lyft("auto"); }, 450)];
  }

  var fore = 0;           // så långt sidan var rullad innan man började skriva
  var skrivSteg = 0;
  var lagst = Infinity;   // sidans minsta höjd medan man skrivit, alltså med tangentbordet uppe
  // Tar bort den extra platsen och går direkt tillbaka dit man var.
  function slutaLyfta() {
    clearTimeout(slutaSkriva);
    avbrytLyft();
    lagst = Infinity;
    if (!vy.contains(form) || !vy.classList.contains("skriver")) return;
    var mal = skrivSteg === nu ? fore : 0;
    vy.classList.remove("skriver");
    vy.scrollTop = mal;
  }
  function hojd() { return window.visualViewport ? window.visualViewport.height : window.innerHeight; }

  // Blir sidan hög igen har tangentbordet stängts, även om fältet fortfarande är valt.
  function nyHojd() {
    var f = skrivfalt();
    if (!f) return;
    var h = hojd();
    if (h > lagst + 150) { f.blur(); slutaLyfta(); return; }
    lagst = Math.min(lagst, h);
    lyftSnart();
  }

  form.addEventListener("focusin", function () {
    if (!skrivfalt()) return;
    clearTimeout(slutaSkriva);
    if (!vy.classList.contains("skriver") || skrivSteg !== nu) {
      fore = vy.scrollTop;
      skrivSteg = nu;
      lagst = hojd();
    }
    vy.classList.add("skriver"); // extra plats under, så att även sista fältet går att lyfta
    lyftSnart();
  });
  form.addEventListener("focusout", function () {
    // Väntar ett ögonblick, så att ett tryck på en knapp eller nästa fält hinner fram först.
    clearTimeout(slutaSkriva);
    slutaSkriva = setTimeout(function () { if (!skrivfalt()) slutaLyfta(); }, 150);
  });
  form.addEventListener("click", function (ev) {
    if (ev.target === skrivfalt()) { lagst = Math.min(lagst, hojd()); lyftSnart(); }
  });
  window.onresize = nyHojd;
  if (window.visualViewport) window.visualViewport.onresize = nyHojd;

  guideBakat = function () {
    if (location.hash === sida) visaSteg((history.state && history.state.steg) || 0, true);
  };
  visaSteg((history.state && history.state.steg) || 0);
  vy.append(form);
  byggd = true;
  tonaIn(form);
}

function visa() {
  var nr = ++visning;
  if (!window.CONFIG.url || !window.CONFIG.key) {
    rensa();
    vy.append(el("h1", {}, "Matappen"),
      el("p", {}, "Appen är inte kopplad till Supabase än. Fyll i adress och publik nyckel i config.js och bygg om appen."));
    return;
  }
  var h = location.hash;
  if (h === "#/ny") formSida(null);
  else if (h === "#/lista") inkopSida();
  else if (h.indexOf("#/andra/") === 0) andraSida(h.slice(8), nr);
  else if (h.indexOf("#/r/") === 0) receptSida(h.slice(4), nr);
  else listSida(nr);
}

// Appen färgar telefonens övre och nedre fält efter theme-color, som här följer --bg i style.css.
document.querySelector('meta[name="theme-color"]').content =
  getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();

window.onhashchange = visa;
visa();

// Städar bort det som den borttagna sparfunktionen lämnade kvar i telefonen.
localStorage.removeItem("recept");
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.getRegistration().then(function (r) { if (r) r.update(); }).catch(function () {});
}
