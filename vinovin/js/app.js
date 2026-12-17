/* Navigazione: home, pagine (#/id), lingua IT/EN, ritorno automatico alla home.
   ES2017 senza moduli: funziona su Tizen 7 (Chromium 94) e da file://. */
(function () {
  "use strict";

  var conf = window.CONFIG || {};
  var $ = function (id) { return document.getElementById(id); };
  var palco = $("palco");
  var vistaVisibile = $("home");
  var inHome = true;

  /* scala del palco 1920×1080 (sullo schermo vale 1) */
  function scala() {
    var s = Math.min(window.innerWidth / 1920, window.innerHeight / 1080);
    palco.style.transform = s === 1 ? "" :
      "translate(" + (window.innerWidth - 1920 * s) / 2 + "px," +
      (window.innerHeight - 1080 * s) / 2 + "px) scale(" + s + ")";
  }
  window.addEventListener("resize", scala);
  scala();

  /* contenuti: protostoria e romana (da contenuti.js, generato dai .md) */
  var DATI = window.CONTENUTI || {};
  var sez = null;                  // argomento aperto: "protostoria" | "romana"
  var apprCorrente = -1;

  function esc(s) { return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
  function perLingua(nome, fn) {
    return ["it", "en"].map(function (l) { return '<div class="' + l + '">' + fn(DATI[nome][l]) + "</div>"; }).join("");
  }
  function icona(nome) { return nome === "romana" ? "anfora" : "brocca"; }

  function riempiElenco(nome) {
    var n = DATI[nome].it.sezioni.length, h = "";
    $("menu").className = "vista p-menu ico-" + icona(nome);
    $("menu-filigrana").src = "img/" + icona(nome) + ".png";
    $("menu-intro").innerHTML = perLingua(nome, function (d) {
      return "<h1>" + esc(d.titolo) + "</h1><p>" + esc(d.sottotitolo) + "</p>";
    });
    for (var i = 0; i < n; i++) {
      h += '<a href="#/' + nome + "/" + (i + 1) + '" data-stats="nav:' + nome + "-" + (i + 1) + '"><img src="img/' + icona(nome) + '.png" alt="">' +
        ["it", "en"].map(function (l) { return '<span class="' + l + '">' + esc(DATI[nome][l].sezioni[i].titolo) + "</span>"; }).join("") + "</a>";
    }
    $("menu-elenco").innerHTML = h;
  }
  function riempiApprofondimento(nome, i) {
    apprCorrente = i;
    $("approfondimento").className = "vista p-approfondimento ico-" + icona(nome);
    $("appr-filigrana").src = "img/" + icona(nome) + ".png";
    $("appr-testo").innerHTML = perLingua(nome, function (d) {
      var s = d.sezioni[i];
      return "<h1>" + esc(s.titolo) + "</h1>" + s.blocchi.map(function (b) {
        if (b.h3) return "<h2>" + esc(b.h3) + "</h2>";
        return b.p ? "<p>" + esc(b.p) + "</p>" :
          "<ul>" + b.ul.map(function (x) { return "<li>" + esc(x) + "</li>"; }).join("") + "</ul>";
      }).join("");
    });
    $("appr-conta").textContent = (i + 1) + " / " + DATI[nome].it.sezioni.length;
  }
  /* se il testo non sta nella pagina, rimpicciolisce il carattere (minimo 22px) */
  function adattaTesto() {
    var box = $("appr-testo"), px = 29;
    box.style.fontSize = px + "px";
    while (box.scrollHeight > box.clientHeight && px > 22) { px -= 1; box.style.fontSize = px + "px"; }
  }

  /* viste: #/ (home), #/protostoria, #/protostoria/N, #/romana, #/romana/N */
  function mostra(percorso) {
    var parti = percorso.split("/");
    var idVista = "home", nome = parti[0];
    sez = null;
    if (DATI[nome]) {
      sez = nome;
      var n = parseInt(parti[1], 10);
      if (n >= 1 && n <= DATI[nome].it.sezioni.length) { riempiApprofondimento(nome, n - 1); idVista = "approfondimento"; }
      else { riempiElenco(nome); idVista = "menu"; }
    }
    var vista = $(idVista);
    if (vista !== vistaVisibile) {
      vistaVisibile.hidden = true;
      vista.hidden = false;
      vistaVisibile = vista;
    }
    if (idVista === "approfondimento") adattaTesto();
    inHome = idVista === "home";
    $("btn-home").hidden = inHome;
    $("barra-appr").hidden = idVista !== "approfondimento";
  }
  function vai(id) { location.hash = id ? "#/" + id : ""; }
  function daHash() { mostra(location.hash.replace(/^#\/?/, "")); }
  window.addEventListener("hashchange", daHash);
  function home() { vai(""); }
  function vaiAppr(i) {
    var n = DATI[sez].it.sezioni.length;
    vai(sez + "/" + (((i % n) + n) % n + 1));
  }
  $("btn-home").addEventListener("click", home);
  $("btn-prec").addEventListener("click", function () { vaiAppr(apprCorrente - 1); });
  $("btn-succ").addEventListener("click", function () { vaiAppr(apprCorrente + 1); });

  /* lingua (italiano all'avvio e a ogni ritorno automatico alla home) */
  var LINGUE = {
    it: { altra: "en", bandiera: "img/lingua-en.png", etichetta: "English" },
    en: { altra: "it", bandiera: "img/lingua-it.png", etichetta: "Italiano" }
  };
  function impostaLingua(l) {
    document.documentElement.lang = l;
    if (vistaVisibile && vistaVisibile.id === "approfondimento") adattaTesto();
    $("img-lingua").src = LINGUE[l].bandiera;
    $("btn-lingua").setAttribute("aria-label", LINGUE[l].etichetta);
  }
  $("btn-lingua").addEventListener("click", function () {
    impostaLingua(LINGUE[document.documentElement.lang].altra);
  });
  impostaLingua("it");

  /* ritorno automatico alla home */
  var timer = null;
  function riarma() {
    clearTimeout(timer);
    if (conf.ritornoHomeSecondi > 0) {
      timer = setTimeout(function () {
        if (window.Stats) window.Stats.endSession();
        impostaLingua("it");
        if (!inHome || location.hash) home();
      }, conf.ritornoHomeSecondi * 1000);
    }
  }
  ["pointerdown", "touchstart", "keydown", "wheel"].forEach(function (ev) {
    document.addEventListener(ev, riarma, { passive: true, capture: true });
  });

  /* chiosco + tastiera per i test */
  document.addEventListener("contextmenu", function (e) { e.preventDefault(); });
  document.addEventListener("dragstart", function (e) { e.preventDefault(); });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" || e.key === "Home") home();
    if (!$("barra-appr").hidden) {
      if (e.key === "ArrowRight") vaiAppr(apprCorrente + 1);
      if (e.key === "ArrowLeft") vaiAppr(apprCorrente - 1);
    }
  });

  daHash();
  riarma();
  if (window.Stats) window.Stats.init(window.STATS_CONFIG);
})();
