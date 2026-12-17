// Configurazione delle statistiche per QUESTO schermo.
// Copia questo file in "stats-config.js" (che NON va nel repository pubblico: vedi .gitignore).
window.STATS_CONFIG = {
  // Nome dello schermo: uno tra quelli elencati in SCREENS dentro Code.gs
  // (approfondimenti, sos, gallery, elettra). Minuscolo, senza spazi.
  screen: 'nome-schermo',

  // URL della web app di Apps Script (finisce con /exec)
  endpoint: 'https://script.google.com/macros/s/ID-DEPLOY/exec',

  // Identico a TOKEN in Code.gs
  token: 'TOKEN-SEGRETO'

  // Facoltativi (valori di default tra parentesi):
  // getLang: function () { return 'it'; },            // (legge <html lang>)
  // adminCorner: { corner: 'br', size: 160, taps: 5 } // angolo del gesto per aprire il pannello: br, bl, tr, tl
  //                                                   // metti adminCorner: null per disattivarlo
  // idleMs: 150000,       // chiusura di sicurezza se endSession() non arriva
  // uploadEveryMs: 600000 // frequenza dei tentativi di invio
};
