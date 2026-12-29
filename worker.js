// Modul Live Multisport — Cloudflare Worker (motor de scanare + notificari Telegram)
// Cron: * * * * * (fiecare minut). Poarta in cod: 09:00-23:30 Europe/Bucharest.
// Fotbal + baschet in fiecare minut; tenis la 2 minute; cricket la 3 minute
// (sporturi lente — asa ramanem comod in limitele gratuite SportScore/KV/CPU).
//
// Ce face: citeste meciurile live SportScore (gratuit, fara cheie), compara
// baza pre-meci (istoricul echipelor, calculata o data per meci si cache-uita
// in KV) cu desfasurarea live si, cand o selectie principala per meci trece
// portile (cota reala >= 1,30 si sansa estimata >= 70%), trimite alerta pe
// Telegram (grup separat). Exercitiu pe hartie: jurnal + decontare automata +
// raport zilnic dimineata + bilant cu bife dupa fiecare 10 alarme + bilant
// de sfarsit de zi cu toate alarmele zilei (23:31 RO). Fara promisiuni de profit.
//
// Secrete necesare (Settings -> Variables and Secrets, tip Secret):
//   TELEGRAM_BOT_TOKEN  tokenul botului NOU (separat de Dropping Odds)
//   TELEGRAM_CHAT_ID    id-ul grupului separat (grupurile au id negativ, ex. -100...)
// Binding KV necesar: numele exact STATE
// Date: Powered by SportScore (https://sportscore.com)

const MIN_ODDS = 1.30;          // poarta: cota reala minima
const MIN_PROB = 0.70;          // poarta: sansa estimata minima (amestec model+piata)
const MODEL_WEIGHT = 0.45;      // amestec model/piata pentru sansa afisata
const ANTI_TRAP_PP = 0.18;      // nu notifica daca piata e cu >18pp sub sansa noastra (cota veche/gresita)
const MAX_DISAGREE_PP = 0.25;   // dezacord model-piata >25pp = probabil cota veche/gresita, respins
const MAX_MODEL_PROB = 0.97;    // plafon probabilitate model: niciodata 99-100% in mesaj
// Ajustari mici pe tip/sport (29.12.2026, date ziua 1: 28 decontate, fotbal
// 13/14, baschet 9/14; esantion mic, de reverificat dupa ~100 decontari):
// - totaluri puncte baschet: 3/6 castigate, 2 pierdute + 1 rambursata,
//   proiectia de ritm greseste in ambele sensuri -> sansa minima 74%
// - cornere fotbal: 1/2, singura cadere la fotbal, piata zgomotoasa -> 73%
// - handicap baschet linie mare |linie|>12,5: favoritul franeaza la final,
//   marja se topeste (Sydney -15,5 pierdut la diferenta 12) -> 74%
const MIN_PROB_BASKET_OU = 0.74;
const MIN_PROB_CORNERS = 0.73;
const MIN_PROB_BASKET_AH_BIG = 0.74;
const BASKET_AH_BIG_LINE = 12.5;
function minProbFor(c) {
  if (c.sport === "basketball" && c.type === "ou") return MIN_PROB_BASKET_OU;
  if (c.type === "corners") return MIN_PROB_CORNERS;
  if (c.sport === "basketball" && c.type === "ah" && Math.abs(c.line || 0) > BASKET_AH_BIG_LINE) return MIN_PROB_BASKET_AH_BIG;
  return MIN_PROB;
}
const FRESH_MIN = 6;            // garda de prospetime: selectie mai veche de 6 min expira fara mesaj
const MAX_DETAILS_PER_RUN = 12; // plafon detalii/cote per rulare (ridicat 6->12 pentru viteza: alarmele intarziau la coada)
const MAX_NEW_BASES_PER_RUN = 6;// plafon baze pre-meci noi per rulare (ridicat 3->6; istoric echipe = 2 cereri fiecare)
const MAX_REQ_PER_RUN = 28;     // plafon dur cereri SportScore per rulare (ridicat 16->28; frana zilnica 8.500 ramane)
const SPORTSCORE_DAY_BRAKE = 8500; // frana: peste atat trecem la scanare la 3 minute + anunt o data/zi
const MAX_NOTIF_PER_MATCH = 2;  // maxim 2 notificari per meci, a doua dupa >=20 min, alt tip de piata
const MAX_NOTIF_PER_RUN = 8;    // plafon notificari per rulare (ridicat 4->8, sa nu stea alarmele la coada)
const LOG_MAX = 300;
const BLOCK_SIZE = 10;          // bilant Telegram dupa fiecare 10 alarme notificate
const BLOCK_WAIT_MS = 6 * 3600 * 1000; // bloc trimis si cu ⏳ daca o alarma ramane nedecontata >6h
const TZ = "Europe/Bucharest";
const SPORT_ICON = { football: "⚽", basketball: "🏀", tennis: "🎾", cricket: "🏏" };
const SPORT_RO = { football: "Fotbal", basketball: "Baschet", tennis: "Tenis", cricket: "Cricket" };

// ---------- utilitare ----------
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const num = (x) => { const n = parseFloat(x); return Number.isFinite(n) ? n : null; };
function roParts(now) {
  const p = new Intl.DateTimeFormat("en-GB", {
    timeZone: TZ, hour: "numeric", minute: "numeric", hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const g = (t) => parseInt(p.find((x) => x.type === t).value, 10);
  return { hour: g("hour") % 24, minute: g("minute"),
    day: g("year") + "-" + String(g("month")).padStart(2, "0") + "-" + String(g("day")).padStart(2, "0") };
}
function inWindow(now) { // 09:00-23:30 RO
  const { hour, minute } = roParts(now);
  const t = hour * 60 + minute;
  return t >= 9 * 60 && t <= 23 * 60 + 30;
}
function fmtTimeRO(ms) {
  return new Intl.DateTimeFormat("ro-RO", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(ms));
}
function normCdf(z) { // aproximare normala standard
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989423 * Math.exp(-z * z / 2);
  let p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return z > 0 ? 1 - p : p;
}
function poissonPmf(k, lam) {
  if (lam <= 0) return k === 0 ? 1 : 0;
  let p = Math.exp(-lam);
  for (let i = 1; i <= k; i++) p *= lam / i;
  return p;
}
function slugFromUrl(url) {
  const parts = String(url || "").split("/").filter(Boolean);
  return parts.length > 2 ? parts[2] : null; // /sport/match/<slug>/[id/]
}
function matchKey(sport, m) {
  return sport + ":" + (m.id || m.slug || slugFromUrl(m.url) || (m.homeSlug + "-vs-" + m.awaySlug));
}
const VIRTUAL = /esoccer|e-soccer|efootball|ebasketball|virtual|gt leagues/i;
const YOUTH = /\bU1[4-9]\b|\bU2[0-3]\b|under[- ]?(1[4-9]|2[0-3])\b|youth/i;

// ---------- SportScore (defensiv la forma JSON) ----------
let reqCount = 0; // per rulare
async function ssFetch(path) {
  if (reqCount >= MAX_REQ_PER_RUN) throw new Error("plafon cereri/rulare");
  reqCount++;
  const sep = path.includes("?") ? "&" : "?";
  const r = await fetch("https://sportscore.com" + path + sep + "src=modul-live", {
    headers: { Accept: "application/json", "User-Agent": "ModulLiveMultisport/1.0" },
  });
  if (!r.ok) throw new Error("SportScore HTTP " + r.status + " " + path);
  return r.json();
}
async function fetchLive(sport) {
  const d = await ssFetch("/api/v1/fixtures/?sport=" + sport + "&status=live");
  const arr = d.matches || d.fixtures || d.data || [];
  return Array.isArray(arr) ? arr : [];
}
async function fetchDetail(sport, slug) {
  const d = await ssFetch("/api/widget/match/?sport=" + sport + "&slug=" + encodeURIComponent(slug));
  return d.match || d;
}
async function fetchTeamHistory(sport, slug) {
  const d = await ssFetch("/api/widget/team/?sport=" + sport + "&slug=" + encodeURIComponent(slug));
  const arr = d.matches || d.fixtures || [];
  return Array.isArray(arr) ? arr : [];
}

// Normalizare meci din lista/detaliu (campuri alternative tolerate)
function normMatch(sport, m) {
  const home = typeof m.home === "string" ? m.home : (m.home && m.home.name) || "?";
  const away = typeof m.away === "string" ? m.away : (m.away && m.away.name) || "?";
  return {
    sport, raw: m, home, away,
    homeSlug: m.home_slug || (m.home && m.home.slug) || null,
    awaySlug: m.away_slug || (m.away && m.away.slug) || null,
    slug: slugFromUrl(m.url) || m.slug || null,
    id: m.id || null,
    status: String(m.status || "").toLowerCase(),
    statusText: m.status_text || m.statusText || "",
    competition: m.competition || m.league || "",
    kickoff: m.time ? Date.parse(m.time) : null,
    minute: num(m.live_minute ?? m.minute),
    homeScoreRaw: m.home_score, awayScoreRaw: m.away_score,
    periods: Array.isArray(m.periods) ? m.periods : null,
    incidents: Array.isArray(m.incidents) ? m.incidents : null,
    stats: Array.isArray(m.stats) ? m.stats : null,
    odds: m.odds || null,
    homeInnings: m.home_innings || null, awayInnings: m.away_innings || null,
    bestOf: m.best_of || 3,
  };
}
function scorePair(m) { // scor numeric simplu (fotbal/baschet/tenis seturi)
  const h = num(m.homeScoreRaw), a = num(m.awayScoreRaw);
  return h === null || a === null ? null : { h, a };
}

// ---------- cote: parsare piete reale ----------
// Observat live 2026-12-29: markets[{key,label,rows[{company,...}]}]
//  1x2/ml: cote zecimale (home/draw/away). ah/ou: Hong Kong (+1 = zecimal),
//  ah "line" e handicapul oaspetilor (verificat pe meciuri live: favorita
//  gazda la 3-0 avea line 2.5) => handicap gazde = -line.
function hkToDec(x) { const n = num(x); return n === null ? null : (n < 1.5 ? n + 1 : n); }
function parseMarkets(odds) {
  const out = [];
  const markets = (odds && odds.markets) || [];
  for (const mk of markets) {
    const key = String(mk.key || "").toLowerCase();
    const label = String(mk.label || key);
    for (const row of mk.rows || []) {
      const company = row.company || row.bookmaker || "casa necunoscuta";
      if (key === "1x2" || key === "ml" || /match (result|winner)/i.test(label)) {
        const sides = {};
        if (num(row.home)) sides.home = num(row.home);
        if (num(row.draw)) sides.draw = num(row.draw);
        if (num(row.away)) sides.away = num(row.away);
        if (Object.keys(sides).length >= 2) out.push({ type: key === "1x2" ? "1x2" : "ml", company, sides });
      } else if (key === "ah" || /handicap/i.test(label)) {
        const line = num(row.line ?? row.handicap);
        const h = hkToDec(row.home), a = hkToDec(row.away);
        if (line !== null && h && a) out.push({ type: "ah", company, line: -line, sides: { home: h, away: a } });
      } else if (key === "ou" || /over\s*\/?\s*under/i.test(label)) {
        const line = num(row.line ?? row.total);
        const o = hkToDec(row.over), u = hkToDec(row.under);
        if (line !== null && o && u) out.push({ type: "ou", company, line, sides: { over: o, under: u } });
      } else if (/corner/i.test(label) && num(row.line) !== null) {
        const o = hkToDec(row.over), u = hkToDec(row.under);
        if (o && u) out.push({ type: "corners", company, line: num(row.line), sides: { over: o, under: u } });
      } else if (/both teams|btts|gg/i.test(label)) {
        const y = num(row.yes) || hkToDec(row.yes), n = num(row.no) || hkToDec(row.no);
        if (y && n) out.push({ type: "gg", company, sides: { yes: y, no: n } });
      }
    }
  }
  return out;
}
function devig(sides) { // probabilitati implicite fara marja, pe randul aceleiasi case
  let s = 0; const inv = {};
  for (const k in sides) { inv[k] = 1 / sides[k]; s += inv[k]; }
  for (const k in inv) inv[k] /= s;
  return inv;
}

// ---------- baza pre-meci din istoric (strict meciuri incheiate inainte de start) ----------
function finishedBefore(history, kickoffMs, teamSlug) {
  return history.filter((m) => {
    if (String(m.status || "").toLowerCase() !== "finished") return false;
    const t = m.time ? Date.parse(m.time) : null;
    if (kickoffMs && t && t >= kickoffMs) return false;
    return true;
  }).slice(0, 10);
}
function teamForAgainst(history, slug, kickoffMs) {
  const rows = [];
  for (const m of finishedBefore(history, kickoffMs, slug)) {
    const hs = num(m.home_score), as = num(m.away_score);
    if (hs === null || as === null) continue;
    const isHome = m.home_slug === slug;
    rows.push({ gf: isHome ? hs : as, ga: isHome ? as : hs });
  }
  return rows;
}
function avgShrunk(rows, key, prior, priorW) {
  let s = prior * priorW, n = priorW;
  for (const r of rows) { s += r[key]; n++; }
  return s / n;
}
function buildBase(sport, m, histHome, histAway) {
  const base = { sport, nHome: 0, nAway: 0, at: Date.now() };
  if (sport === "football") {
    const H = teamForAgainst(histHome, m.homeSlug, m.kickoff);
    const A = teamForAgainst(histAway, m.awaySlug, m.kickoff);
    base.nHome = H.length; base.nAway = A.length;
    const PRIOR = 1.35;
    const gfH = avgShrunk(H, "gf", PRIOR, 4), gaH = avgShrunk(H, "ga", PRIOR, 4);
    const gfA = avgShrunk(A, "gf", PRIOR, 4), gaA = avgShrunk(A, "ga", PRIOR, 4);
    base.lamHome = clamp(PRIOR * (gfH / PRIOR) * (gaA / PRIOR) * 1.08, 0.25, 3.4);
    base.lamAway = clamp(PRIOR * (gfA / PRIOR) * (gaH / PRIOR) * 0.95, 0.2, 3.2);
    base.cornersTotal = 9.5; // istoricul SportScore nu da cornere; prior + ritm live regresat
    base.desc = "goluri asteptate " + base.lamHome.toFixed(2) + "–" + base.lamAway.toFixed(2) +
      " (ultimele " + H.length + "/" + A.length + " meciuri)";
  } else if (sport === "basketball") {
    const H = teamForAgainst(histHome, m.homeSlug, m.kickoff);
    const A = teamForAgainst(histAway, m.awaySlug, m.kickoff);
    base.nHome = H.length; base.nAway = A.length;
    const pfH = avgShrunk(H, "gf", 80, 3), paH = avgShrunk(H, "ga", 80, 3);
    const pfA = avgShrunk(A, "gf", 80, 3), paA = avgShrunk(A, "ga", 80, 3);
    base.expHome = (pfH + paA) / 2; base.expAway = (pfA + paH) / 2;
    base.desc = "puncte asteptate " + Math.round(base.expHome) + "–" + Math.round(base.expAway) +
      " (ultimele " + H.length + "/" + A.length + " meciuri)";
  } else if (sport === "tennis") {
    const gw = (hist, slug) => {
      let won = 0, tot = 0, n = 0;
      for (const mm of finishedBefore(hist, m.kickoff, slug)) {
        if (!Array.isArray(mm.periods)) continue;
        n++;
        for (const p of mm.periods) {
          const isHome = mm.home_slug === slug;
          won += isHome ? (num(p.home) || 0) : (num(p.away) || 0);
          tot += (num(p.home) || 0) + (num(p.away) || 0);
        }
      }
      return { pct: tot ? won / tot : 0.5, n };
    };
    // istoricul din lista de echipa nu are mereu periods; fallback pe seturi
    const sw = (hist, slug) => {
      let won = 0, tot = 0, n = 0;
      for (const mm of finishedBefore(hist, m.kickoff, slug)) {
        const hs = num(mm.home_score), as = num(mm.away_score);
        if (hs === null || as === null) continue;
        n++; const isHome = mm.home_slug === slug;
        won += isHome ? hs : as; tot += hs + as;
      }
      return { pct: tot ? won / tot : 0.5, n };
    };
    const gH = gw(histHome, m.homeSlug), gA = gw(histAway, m.awaySlug);
    const sH = sw(histHome, m.homeSlug), sA = sw(histAway, m.awaySlug);
    base.nHome = Math.max(gH.n, sH.n); base.nAway = Math.max(gA.n, sA.n);
    const strengthH = clamp(((gH.n ? gH.pct : sH.pct) - 0.5) * 0.9, -0.16, 0.16);
    const strengthA = clamp(((gA.n ? gA.pct : sA.pct) - 0.5) * 0.9, -0.16, 0.16);
    // probabilitate punct pe serviciu propriu (prior ATP/WTA ~0,62)
    base.pServeHome = clamp(0.62 + strengthH - strengthA * 0.6, 0.48, 0.76);
    base.pServeAway = clamp(0.62 + strengthA - strengthH * 0.6, 0.48, 0.76);
    base.desc = "serviciu estimat " + Math.round(base.pServeHome * 100) + "% / " +
      Math.round(base.pServeAway * 100) + "% puncte castigate (ultimele " + base.nHome + "/" + base.nAway + " meciuri)";
  } else if (sport === "cricket") {
    const rpo = (hist, slug) => {
      let runs = 0, overs = 0, n = 0;
      for (const mm of finishedBefore(hist, m.kickoff, slug)) {
        const inn = mm.home_slug === slug ? mm.home_innings : mm.away_innings;
        if (!Array.isArray(inn)) continue;
        for (const i of inn) {
          const ov = oversToBalls(i.overs) / 6;
          if (ov >= 5) { runs += num(i.runs) || 0; overs += ov; n++; }
        }
      }
      return { rpo: overs ? runs / overs : null, n };
    };
    const H = rpo(histHome, m.homeSlug), A = rpo(histAway, m.awaySlug);
    base.nHome = H.n; base.nAway = A.n;
    base.rpoHome = H.rpo ? clamp((H.rpo * 2 + 7.6) / 3, 4.5, 11) : 7.6;
    base.rpoAway = A.rpo ? clamp((A.rpo * 2 + 7.6) / 3, 4.5, 11) : 7.6;
    base.desc = "ritm istoric " + base.rpoHome.toFixed(1) + " / " + base.rpoAway.toFixed(1) + " runs/over";
  }
  return base;
}
function oversToBalls(ov) { // "13.4" = 13 overs + 4 mingi
  const s = String(ov ?? "0");
  const [o, b] = s.split(".");
  return (parseInt(o, 10) || 0) * 6 + (parseInt(b || "0", 10) || 0);
}

// ---------- maturitate live (poarta inainte de orice notificare) ----------
function footballState(m) {
  const sc = scorePair(m); if (!sc) return null;
  let minute = m.minute;
  if (minute === null) {
    if (/half ?time/i.test(m.statusText)) minute = 45;
    else if (m.kickoff) minute = clamp(Math.round((Date.now() - m.kickoff) / 60000), 0, 120);
    else return null;
  }
  let redH = 0, redA = 0;
  for (const inc of m.incidents || []) {
    if (/red/i.test(inc.type || "")) { if (inc.side === "home") redH++; else if (inc.side === "away") redA++; }
  }
  const stat = (re) => {
    for (const s of m.stats || []) if (re.test(s.label || "")) return { h: num(s.home) || 0, a: num(s.away) || 0 };
    return null;
  };
  return { minute, h: sc.h, a: sc.a, redH, redA,
    sot: stat(/shots on target/i), corners: stat(/corners/i),
    dang: stat(/dangerous attacks/i) };
}
function footballMature(st) {
  if (!st || st.minute > 92) return false;
  if (st.minute >= 15) return true;
  // exceptie: eveniment timpuriu (gol sau rosu) => recalculare pe starea noua, de la min 8
  return st.minute >= 8 && (st.h + st.a > 0 || st.redH + st.redA > 0);
}
function basketballState(m) {
  const sc = scorePair(m); if (!sc) return null;
  const txt = m.statusText || "";
  const nbaLike = /nba|wnba|national basketball/i.test(m.competition || "");
  let period = null, periodsTotal = 4, periodLen = nbaLike ? 12 : 10;
  const qm = txt.match(/([1-4])(st|nd|rd|th)\s*quarter/i) || txt.match(/quarter\s*([1-4])/i);
  if (qm) period = parseInt(qm[1], 10);
  else if (/half ?time/i.test(txt)) { period = 2; }
  else if (/1st half/i.test(txt)) { period = 1; periodsTotal = 2; periodLen = 20; }
  else if (/2nd half/i.test(txt)) { period = 2; periodsTotal = 2; periodLen = 20; }
  else if (/overtime|\bOT\b/i.test(txt)) { period = periodsTotal; }
  if (period === null && m.periods && m.periods.length) period = Math.min(periodsTotal, m.periods.length);
  if (period === null) return null;
  const totalMin = periodsTotal * periodLen;
  // SportScore nu da ceasul la baschet: estimam minutele jucate din perioada + ritmul punctelor
  const pacePrior = 4.0; // puncte totale/minut, prior grosier
  let elapsed;
  if (/half ?time/i.test(txt) && periodsTotal === 4) elapsed = 2 * periodLen;
  else {
    const inPeriod = clamp((sc.h + sc.a) / pacePrior - (period - 1) * periodLen, 0, periodLen);
    elapsed = (period - 1) * periodLen + Math.max(inPeriod, period > 1 ? 0 : inPeriod);
    if (period > 1 && inPeriod === 0) elapsed = (period - 1) * periodLen + periodLen * 0.3;
  }
  return { h: sc.h, a: sc.a, period, periodsTotal, periodLen, totalMin,
    elapsed: clamp(elapsed, 0, totalMin), txt };
}
function basketballMature(st) { return !!st && st.elapsed >= 5 && st.elapsed < st.totalMin; }
function tennisState(m) {
  const sc = scorePair(m); // seturi
  if (!sc || !m.periods || !m.periods.length) return null;
  const sets = m.periods.map((p) => ({ h: num(p.home) || 0, a: num(p.away) || 0 }));
  const gamesH = sets.reduce((s, x) => s + x.h, 0), gamesA = sets.reduce((s, x) => s + x.a, 0);
  const cur = sets[sets.length - 1];
  const setDone = (x) => (x.h >= 6 || x.a >= 6) && Math.abs(x.h - x.a) >= 2 || x.h === 7 || x.a === 7;
  return { setsH: sc.h, setsA: sc.a, sets, gamesH, gamesA, cur,
    curSetDone: setDone(cur), bestOf: m.bestOf || 3 };
}
function tennisMature(st) {
  if (!st) return false;
  const games = st.gamesH + st.gamesA;
  const aSetDone = st.setsH + st.setsA >= 1;
  const breakLikely = Math.abs(st.cur.h - st.cur.a) >= 2; // avantaj de break probabil
  return games >= 4 || aSetDone || breakLikely;
}
function cricketState(m) {
  const parseInn = (arr) => (Array.isArray(arr) ? arr.map((i) => ({
    runs: num(i.runs) || 0, wkts: num(i.wickets) || 0, balls: oversToBalls(i.overs),
  })) : []);
  const H = parseInn(m.homeInnings), A = parseInn(m.awayInnings);
  if (!H.length && !A.length) return null;
  if (H.length + A.length > 2) return null; // test/multi-day: in afara modelului
  const all = [...H.map((x) => ({ ...x, side: "home" })), ...A.map((x) => ({ ...x, side: "away" }))];
  if (all.some((x) => x.balls > 50 * 6)) return null; // nu e limited-overs
  // innings-ul curent = cel cu mingi jucate si wickets <10, ultimul inceput
  const started = all.filter((x) => x.balls > 0);
  if (!started.length) return null;
  const maxOvers = /t20|twenty20/i.test(m.competition || "") ? 20 : 50;
  // innings-ul curent = cel neterminat (wickets <10 si overs neepuizate);
  // ordinea din arrays nu indica cronologia
  const incomplete = started.filter((x) => x.wkts < 10 && x.balls < maxOvers * 6);
  const cur = incomplete.length ? incomplete[incomplete.length - 1] : started[started.length - 1];
  const other = all.find((x) => x.side !== cur.side);
  return { H, A, cur, other: other || null, maxOvers,
    chase: !!(other && other.balls > 0 && (other.wkts >= 10 || other.balls >= maxOvers * 6 - 6)) };
}
function cricketMature(st) {
  return !!st && st.cur.balls >= 6 * 6 && st.cur.wkts < 10; // >=6 overs in innings-ul curent
}

// ---------- modele live: probabilitati pe piete ----------
// Fiecare candidat: {type, side, line?, label, modelProb, reason}
function footballCandidates(m, base, st) {
  const out = [];
  const minLeft = Math.max(0, 90 - st.minute);
  const frac = minLeft / 90;
  // presiune temperata: suturi pe poarta vs asteptat, regresie spre medie
  let pressH = 1, pressA = 1;
  if (st.sot && st.minute >= 15) {
    const expSotH = Math.max(0.6, base.lamHome * 3.2 * st.minute / 90);
    const expSotA = Math.max(0.6, base.lamAway * 3.2 * st.minute / 90);
    const w = clamp(st.minute / 90, 0, 0.55); // greutate mica, regresie
    pressH = clamp(1 + w * 0.35 * Math.tanh((st.sot.h - expSotH) / 2), 0.85, 1.18);
    pressA = clamp(1 + w * 0.35 * Math.tanh((st.sot.a - expSotA) / 2), 0.85, 1.18);
  }
  let lamH = base.lamHome * frac * pressH, lamA = base.lamAway * frac * pressA;
  // stare scor + rosu
  const diff = st.h - st.a;
  if (st.minute >= 55) { if (diff > 0) { lamH *= 0.92; lamA *= 1.1; } else if (diff < 0) { lamH *= 1.1; lamA *= 0.92; } }
  if (st.redH > st.redA) { lamH *= 0.72; lamA *= 1.28; }
  if (st.redA > st.redH) { lamA *= 0.72; lamH *= 1.28; }
  const MAXG = 7;
  const dist = [];
  for (let i = 0; i <= MAXG; i++) { dist.push([]); for (let j = 0; j <= MAXG; j++) dist[i].push(poissonPmf(i, lamH) * poissonPmf(j, lamA)); }
  const probWhere = (fn) => { let s = 0; for (let i = 0; i <= MAXG; i++) for (let j = 0; j <= MAXG; j++) if (fn(st.h + i, st.a + j)) s += dist[i][j]; return s; };
  const reasonBase = base.desc + "; live min " + st.minute + ", scor " + st.h + "-" + st.a +
    ", goluri asteptate ramase " + lamH.toFixed(2) + "–" + lamA.toFixed(2);
  out.push({ type: "1x2", side: "home", label: "Victorie " + m.home, modelProb: probWhere((h, a) => h > a), reason: reasonBase, settle: { kind: "1x2", side: "home" } });
  out.push({ type: "1x2", side: "draw", label: "Egal", modelProb: probWhere((h, a) => h === a), reason: reasonBase, settle: { kind: "1x2", side: "draw" } });
  out.push({ type: "1x2", side: "away", label: "Victorie " + m.away, modelProb: probWhere((h, a) => h < a), reason: reasonBase, settle: { kind: "1x2", side: "away" } });
  // handicap asiatic: probabilitate de castig integral (push/half tratate la decontare;
  // pentru poarta folosim probabilitatea de a nu pierde integral, conservator redus)
  out.ahProb = (line, side) => { // line = handicap gazde
    let win = 0, push = 0;
    for (let i = 0; i <= MAXG; i++) for (let j = 0; j <= MAXG; j++) {
      const margin = (st.h + i) - (st.a + j) + line;
      const v = side === "home" ? margin : -margin;
      if (v > 0.26) win += dist[i][j]; else if (v > -0.26) push += dist[i][j];
    }
    return win + push * 0.5;
  };
  out.ouProb = (line, side) => {
    let win = 0, push = 0;
    for (let i = 0; i <= MAXG; i++) for (let j = 0; j <= MAXG; j++) {
      const tot = st.h + st.a + i + j;
      const v = side === "over" ? tot - line : line - tot;
      if (v > 0.26) win += dist[i][j]; else if (v > -0.26) push += dist[i][j];
    }
    return win + push * 0.5;
  };
  // GG live (doar daca piata exista in API)
  const ggProb = st.h > 0 && st.a > 0 ? 1 : st.h > 0 ? 1 - poissonPmf(0, lamA) : st.a > 0 ? 1 - poissonPmf(0, lamH)
    : (1 - poissonPmf(0, lamH)) * (1 - poissonPmf(0, lamA));
  out.push({ type: "gg", side: "yes", label: "Ambele marcheaza (GG)", modelProb: ggProb, reason: reasonBase, settle: { kind: "gg", side: "yes" } });
  out.push({ type: "gg", side: "no", label: "Nu marcheaza ambele (GG Nu)", modelProb: 1 - ggProb, reason: reasonBase, settle: { kind: "gg", side: "no" } });
  // gol in prima repriza: fereastra 15-40, 0-0, ritm confirmat (presiune peste medie)
  if (st.minute >= 15 && st.minute <= 40 && st.h + st.a === 0) {
    const lamHT = (base.lamHome + base.lamAway) * ((45 - st.minute) / 90) * ((pressH + pressA) / 2);
    out.push({ type: "htgoal", side: "yes", label: "Gol in prima repriza", modelProb: 1 - Math.exp(-lamHT),
      reason: reasonBase + "; fereastra HT cu ritm confirmat", settle: { kind: "htgoal" } });
  }
  // cornere: ritm live regresat spre prior
  if (st.corners) {
    const played = st.corners.h + st.corners.a;
    const pace = st.minute > 0 ? played / st.minute * 90 : base.cornersTotal;
    const w = clamp(st.minute / 90, 0, 0.6);
    const expTotal = played + (base.cornersTotal * (1 - w) + pace * w) * frac;
    out.cornersProb = (line, side) => {
      const lamRem = Math.max(0.1, expTotal - played);
      let win = 0, push = 0;
      for (let k = 0; k <= 25; k++) {
        const v = side === "over" ? played + k - line : line - (played + k);
        if (v > 0.26) win += poissonPmf(k, lamRem); else if (v > -0.26) push += poissonPmf(k, lamRem);
      }
      return win + push * 0.5;
    };
    out.cornersReason = "cornere live " + played + " in min " + st.minute + ", total asteptat ~" + expTotal.toFixed(1);
  }
  out.reasonBase = reasonBase;
  return out;
}
function basketballCandidates(m, base, st) {
  const out = [];
  const minLeft = Math.max(0, st.totalMin - st.elapsed);
  const expMarginFull = base.expHome - base.expAway;
  const expTotalFull = base.expHome + base.expAway;
  // ritm live regresat spre baza
  const liveTotalPace = st.elapsed > 0 ? (st.h + st.a) / st.elapsed * st.totalMin : expTotalFull;
  const w = clamp(st.elapsed / st.totalMin, 0, 0.65);
  let projTotal = expTotalFull * (1 - w) + liveTotalPace * w;
  // regim faulturi final: meci strans in ultimele 2 min => puncte in plus
  if (minLeft <= 2 && Math.abs(st.h - st.a) <= 8) projTotal += 4;
  const marginMean = (st.h - st.a) + expMarginFull * (minLeft / st.totalMin) * 0.85;
  const marginSd = Math.max(1.2, 1.75 * Math.sqrt(minLeft));
  const totalMean = (st.h + st.a) + (projTotal / st.totalMin) * minLeft;
  const totalSd = Math.max(2, 2.0 * Math.sqrt(minLeft));
  const reason = base.desc + "; live " + st.h + "-" + st.a + " (" + (st.txt || "perioada " + st.period) +
    ", ~" + Math.round(st.elapsed) + "/" + st.totalMin + " min), total proiectat ~" + Math.round(totalMean);
  const pHome = normCdf(marginMean / marginSd);
  out.push({ type: "ml", side: "home", label: "Victorie " + m.home, modelProb: pHome, reason, settle: { kind: "ml", side: "home" } });
  out.push({ type: "ml", side: "away", label: "Victorie " + m.away, modelProb: 1 - pHome, reason, settle: { kind: "ml", side: "away" } });
  out.ahProb = (line, side) => { // line = handicap gazde (puncte)
    const mean = side === "home" ? marginMean + line : -(marginMean + line);
    return normCdf(mean / marginSd);
  };
  out.ouProb = (line, side) => side === "over"
    ? 1 - normCdf((line - totalMean) / totalSd)
    : normCdf((line - totalMean) / totalSd);
  out.reasonBase = reason;
  return out;
}
// Tenis Markov: punct -> game -> set -> meci
function gameWinProb(pServe) { // probabilitate ca serverul castige game-ul
  const p = pServe, q = 1 - p;
  const deuce = (p * p) / (p * p + q * q);
  let s = 0;
  s += Math.pow(p, 4) * (1 + 4 * q + 10 * q * q); // 4-0,4-1,4-2
  s += 20 * Math.pow(p, 3) * Math.pow(q, 3) * deuce; // ajunge la deuce 3-3
  return clamp(s, 0.01, 0.99);
}
function tennisCandidates(m, base, st) {
  const out = [];
  const needSets = Math.floor(st.bestOf / 2) + 1;
  const pGameHomeServe = gameWinProb(base.pServeHome);
  const pGameAwayServe = gameWinProb(base.pServeAway); // away castiga game pe serviciul lui
  // DP pe game-uri: stare (seturiH,seturiA,gameH set curent,gameA,server) -> distributie finala
  // server necunoscut din date: mediem cele doua posibilitati
  function simulate(server0) {
    const memo = new Map();
    function rec(sh, sa, gh, ga, server, totH, totA) {
      if (sh >= needSets || sa >= needSets) return { [sh + "," + sa + "," + totH + "," + totA]: 1 };
      const key = [sh, sa, gh, ga, server, totH, totA].join("|");
      if (memo.has(key)) return memo.get(key);
      const pHomeGame = server === "home" ? pGameHomeServe : 1 - pGameAwayServe;
      const res = {};
      for (const [homeWins, p] of [[true, pHomeGame], [false, 1 - pHomeGame]]) {
        let ngh = gh + (homeWins ? 1 : 0), nga = ga + (homeWins ? 0 : 1);
        let nsh = sh, nsa = sa;
        const setOver = (ngh >= 6 || nga >= 6) && Math.abs(ngh - nga) >= 2 || ngh === 7 || nga === 7;
        let sub;
        if (setOver) {
          if (ngh > nga) nsh++; else nsa++;
          sub = rec(nsh, nsa, 0, 0, server === "home" ? "away" : "home", totH + (homeWins ? 1 : 0), totA + (homeWins ? 0 : 1));
        } else {
          sub = rec(sh, sa, ngh, nga, server === "home" ? "away" : "home", totH + (homeWins ? 1 : 0), totA + (homeWins ? 0 : 1));
        }
        for (const k in sub) res[k] = (res[k] || 0) + p * sub[k];
      }
      memo.set(key, res);
      return res;
    }
    const cur = st.curSetDone ? { h: 0, a: 0 } : st.cur;
    return rec(st.setsH, st.setsA, cur.h, cur.a, server0, st.gamesH, st.gamesA);
  }
  const d1 = simulate("home"), d2 = simulate("away");
  const dist = {};
  for (const d of [d1, d2]) for (const k in d) dist[k] = (dist[k] || 0) + d[k] / 2;
  const probWhere = (fn) => { let s = 0; for (const k in dist) { const [sh, sa, gh, ga] = k.split(",").map(Number); if (fn(sh, sa, gh, ga)) s += dist[k]; } return s; };
  const reason = base.desc + "; live seturi " + st.setsH + "-" + st.setsA + ", game-uri " + st.gamesH + "-" + st.gamesA +
    " (set curent " + st.cur.h + "-" + st.cur.a + ")";
  out.push({ type: "ml", side: "home", label: "Victorie " + m.home, modelProb: probWhere((sh) => sh >= needSets), reason, settle: { kind: "ml", side: "home" } });
  out.push({ type: "ml", side: "away", label: "Victorie " + m.away, modelProb: probWhere((sh, sa) => sa >= needSets), reason, settle: { kind: "ml", side: "away" } });
  out.ahProb = (line, side) => { // handicap game-uri (line = handicap gazde) sau seturi daca |line|<=2.5 si fractiune .5
    if (Math.abs(line) <= 1.5 && Math.abs(line % 1) === 0.5) { // handicap seturi; peste = game-uri
      return probWhere((sh, sa) => (side === "home" ? sh - sa + line : sa - sh - line) > 0);
    }
    return probWhere((sh, sa, gh, ga) => (side === "home" ? gh - ga + line : ga - gh - line) > 0);
  };
  out.ouProb = (line, side) => probWhere((sh, sa, gh, ga) =>
    side === "over" ? gh + ga > line : gh + ga < line);
  out.reasonBase = reason;
  return out;
}
function cricketCandidates(m, base, st) {
  const out = [];
  const cur = st.cur;
  const oversBowled = cur.balls / 6;
  const oversLeft = Math.max(0, st.maxOvers - oversBowled);
  const baseRpo = cur.side === "home" ? base.rpoHome : base.rpoAway;
  const curRpo = oversBowled > 0 ? cur.runs / oversBowled : baseRpo;
  const w = clamp(oversBowled / st.maxOvers, 0, 0.6);
  const projRpo = baseRpo * (1 - w) + curRpo * w;
  const wicketsLeft = 10 - cur.wkts;
  const resource = clamp(wicketsLeft / 10, 0.15, 1); // simplificare tip DLS
  const projFinal = cur.runs + projRpo * oversLeft * (0.55 + 0.45 * resource);
  const sd = Math.max(8, 26 * Math.sqrt(oversLeft / 20) * (0.6 + 0.4 * resource));
  const reason = base.desc + "; live " + cur.runs + "/" + cur.wkts + " in " + oversBowled.toFixed(1) +
    " overs, proiectie finala ~" + Math.round(projFinal);
  if (st.chase && st.other) {
    const target = st.other.runs + 1;
    const pChase = normCdf((projFinal - target + 0.5) / sd);
    const chaseSide = cur.side, defendSide = cur.side === "home" ? "away" : "home";
    out.push({ type: "ml", side: chaseSide, label: "Victorie " + (chaseSide === "home" ? m.home : m.away),
      modelProb: pChase, reason: reason + ", tinta " + target, settle: { kind: "ml", side: chaseSide } });
    out.push({ type: "ml", side: defendSide, label: "Victorie " + (defendSide === "home" ? m.home : m.away),
      modelProb: 1 - pChase, reason: reason + ", tinta " + target, settle: { kind: "ml", side: defendSide } });
  }
  out.ouProb = (line, side) => side === "over"
    ? 1 - normCdf((line - projFinal) / sd)
    : normCdf((line - projFinal) / sd);
  out.reasonBase = reason;
  return out;
}

// ---------- asamblare candidati cu cote reale + porti ----------
// Handicapul de fotbal e scos (cererea utilizatorului, 29.12.2026: „Si scoate
// handicapul de la fotbal”), dar DNB ramane („Dnb poti lasa”): liniile de
// handicap fotbal nenule (±0,5, ±1,5, sferturi, intregi) sunt excluse; linia
// 0, etichetata „DNB (fara egal)”, ramane notificabila. Filtrarea e inainte de
// alegerea selectiei, deci nu blocheaza alta piata valabila pe acelasi meci.
// Handicapul ramane la baschet (puncte) si tenis (game-uri/seturi) — cerere
// explicita a utilizatorului. Totalul de goluri asiatic cu sferturi,
// cornerele, GG si rezultatul raman neatinse.
function superbetLineOk(sport, type, line) {
  if (sport === "football" && type === "ah") return line === 0;
  return true;
}
function labelFor(m, type, side, line, st) {
  const team = side === "home" ? m.home : m.away;
  if (type === "ah") {
    if (m.sport === "football" && line === 0) return "DNB (fara egal) " + team;
    const l = side === "home" ? line : -line;
    const unit = m.sport === "basketball" ? " puncte" : m.sport === "tennis" ? (Math.abs(line) <= 1.5 ? " seturi" : " game-uri") : "";
    return "Handicap " + team + " " + (l > 0 ? "+" : "") + String(l).replace(".", ",") + unit;
  }
  if (type === "ou") {
    const unit = m.sport === "football" ? " goluri" : m.sport === "basketball" ? " puncte" : m.sport === "tennis" ? " game-uri" : " runs";
    let s = (side === "over" ? "Peste " : "Sub ") + String(line).replace(".", ",") + unit;
    if (m.sport === "football" && st && side === "over" && line === st.h + st.a + 0.5) s += " (cel putin un gol in plus)";
    return s;
  }
  if (type === "corners") return "Cornere " + (side === "over" ? "Peste " : "Sub ") + String(line).replace(".", ",");
  return type + " " + side;
}
// Selectii deja decise matematic la momentul alarmei (defect vazut 29.12.2026:
// „Peste 1,5 goluri” la scor 2-0, model 100% — alarma inutila, rezultatul era
// deja iesit). O selectie decisa (sigur castigata, sigur pierduta sau fara
// risc/fara castig integral posibil, ex. linie asiatica atinsa) nu se
// notifica si nu blocheaza alta piata valabila pe acelasi meci: filtrarea se
// face aici, inainte de alegerea selectiei principale.
function alreadyDecided(m, st, c) {
  if (!st || !c) return false;
  const sport = m.sport;
  if (c.type === "ou" || c.type === "corners") {
    let cur = null, ended = false;
    if (c.type === "corners") {
      if (!st.corners) return false;
      cur = st.corners.h + st.corners.a;
    } else if (sport === "football" || sport === "basketball") {
      cur = st.h + st.a;
      ended = sport === "basketball" && st.elapsed >= st.totalMin;
    } else if (sport === "tennis") {
      cur = st.gamesH + st.gamesA;
      const need = Math.floor((st.bestOf || 3) / 2) + 1;
      ended = st.setsH >= need || st.setsA >= need;
    } else if (sport === "cricket") {
      cur = st.cur.runs;
      ended = st.cur.wkts >= 10 || st.cur.balls >= st.maxOvers * 6;
    }
    if (cur === null || c.line === undefined) return false;
    // totalul curent a atins/depasit linia: peste nu mai poate pierde,
    // sub nu mai poate castiga integral — rezultatul e decis
    return ended || cur >= c.line;
  }
  if (c.type === "gg") return st.h > 0 && st.a > 0; // ambele au marcat deja
  if (c.type === "htgoal") return st.minute > 45 || st.h + st.a > 0;
  if (c.type === "ah" && sport === "tennis") {
    const need = Math.floor((st.bestOf || 3) / 2) + 1;
    if (Math.abs(c.line) <= 1.5 && Math.abs(c.line % 1) === 0.5) { // handicap seturi
      const vals = [];
      for (let fh = st.setsH; fh <= need; fh++) for (let fa = st.setsA; fa <= need; fa++) {
        if ((fh >= need) === (fa >= need)) continue; // exact unul ajunge la need
        vals.push(c.side === "home" ? fh - fa + c.line : fa - fh - c.line);
      }
      return vals.length > 0 && (vals.every((v) => v >= 0) || vals.every((v) => v <= 0));
    }
    // handicap game-uri: margine curenta vs maximul de game-uri ramase
    // (supraestimare prudenta: 7 game-uri per set ramas posibil)
    const setsLeft = (need - st.setsH) + (need - 1 - st.setsA);
    const maxSwing = 7 * Math.max(0, setsLeft);
    const v = c.side === "home" ? (st.gamesH - st.gamesA) + c.line : (st.gamesA - st.gamesH) - c.line;
    return v - maxSwing >= 0 || v + maxSwing <= 0;
  }
  if ((c.type === "ml" || c.type === "1x2") && sport === "tennis") {
    const need = Math.floor((st.bestOf || 3) / 2) + 1;
    return st.setsH >= need || st.setsA >= need; // meciul s-a terminat deja
  }
  if (c.type === "ml" && sport === "cricket" && st.other) {
    if (st.cur.runs > st.other.runs) return true; // tinta atinsa
    const inningsOver = st.cur.wkts >= 10 || st.cur.balls >= st.maxOvers * 6;
    return inningsOver && st.other.balls > 0; // chase terminat (castig/egal/infrangere)
  }
  // fotbal/baschet handicap si rezultat: scorul se poate intoarce oricand
  // matematic inainte de final, deci nu sunt „decise”
  return false;
}
function attachOdds(m, cands, markets, st) {
  // candidati de baza (1x2/ml/gg) primesc cea mai buna cota reala gasita
  const result = [];
  for (const c of cands) {
    if (alreadyDecided(m, st, c)) continue; // deja iesita/pierduta: nu se notifica
    let best = null;
    for (const mk of markets) {
      if (mk.type !== c.type || !mk.sides[c.side]) continue;
      if (!best || mk.sides[c.side] > best.odds) best = { odds: mk.sides[c.side], company: mk.company, implied: devig(mk.sides)[c.side] };
    }
    if (best) result.push({ ...c, ...best, sport: m.sport, modelProb: clamp(c.modelProb, 0.001, MAX_MODEL_PROB) });
  }
  // piete cu linie (ah/ou/corners): probabilitate din model pe linia reala
  const seenLine = new Set();
  for (const mk of markets) {
    if (!["ah", "ou", "corners"].includes(mk.type)) continue;
    // filtru Superbet inainte de alegerea selectiei: o linie de handicap
    // nepariabila nu blocheaza alta piata valabila pe acelasi meci
    if (!superbetLineOk(m.sport, mk.type, mk.line)) continue;
    const probFn = mk.type === "ah" ? cands.ahProb : mk.type === "corners" ? cands.cornersProb : cands.ouProb;
    if (!probFn) continue;
    const implied = devig(mk.sides);
    for (const side in mk.sides) {
      if (alreadyDecided(m, st, { type: mk.type, side, line: mk.line })) continue;
      const dedupK = mk.type + "|" + side + "|" + mk.line;
      const cand = {
        sport: m.sport,
        type: mk.type, side, line: mk.line,
        label: labelFor(m, mk.type, side, mk.line, st),
        modelProb: clamp(probFn(mk.line, side), 0.001, MAX_MODEL_PROB),
        reason: mk.type === "corners" && cands.cornersReason ? cands.cornersReason : cands.reasonBase,
        odds: mk.sides[side], company: mk.company, implied: implied[side],
        settle: { kind: mk.type, side, line: mk.line },
      };
      const prev = result.findIndex((r) => r.type === cand.type && r.side === cand.side && r.line === cand.line);
      if (prev >= 0) { if (cand.odds > result[prev].odds) result[prev] = cand; }
      else if (!seenLine.has(dedupK)) { result.push(cand); seenLine.add(dedupK); }
    }
  }
  return result;
}
function passesGates(c) {
  if (!c.odds || c.odds < MIN_ODDS) return false;               // cota reala minima
  c.modelProb = clamp(c.modelProb, 0.001, MAX_MODEL_PROB);      // plafon model 97%
  const implied = c.implied ?? 1 / c.odds;
  // dezacord model-piata >25pp: probabil cota veche/pre-meci (defect vazut
  // 29.12.2026: Victorie gazde la 2-0 min 45, model 99% vs piata 62%, cota
  // 1,46 — live ar fi fost ~1,05-1,10). Alarmele legitime sunt apropiate
  // (ex. model 80 vs piata 69, 78 vs 71), deci pragul le pastreaza.
  if (Math.abs(c.modelProb - implied) > MAX_DISAGREE_PP) return false;
  const blended = MODEL_WEIGHT * c.modelProb + (1 - MODEL_WEIGHT) * implied;
  c.blended = blended;
  const minProb = minProbFor(c);                                 // prag per tip/sport (vezi sus)
  if (blended < minProb) return false;                           // sansa estimata minima
  if (implied < blended - ANTI_TRAP_PP) return false;           // anti-capcana: piata mult sub noi = cota veche/gresita
  if (c.modelProb < minProb - 0.08) return false;                // modelul singur nu trebuie sa fie slab
  return true;
}
function pickPrincipal(cands) {
  const passing = cands.filter(passesGates);
  if (!passing.length) return null;
  passing.sort((a, b) => b.blended - a.blended || a.odds - b.odds);
  return passing[0];
}
// Rama vizuala: alarmele se confundau intre ele in chat (cerere utilizator).
// Alarma = linie simpla groasa, bilanturile = linie dubla, ca sa se deosebeasca
// dintr-o privire. Latime fixa ~21 caractere: nu depinde de text, nu se rupe
// pe telefon. Mesajele sunt text simplu (fara parse_mode), deci niciun escape.
const FRAME_ALERT_TOP = "┏" + "━".repeat(20);
const FRAME_ALERT_BOT = "┗" + "━".repeat(20);
const FRAME_REPORT_TOP = "╔" + "═".repeat(20);
const FRAME_REPORT_BOT = "╚" + "═".repeat(20);
function frameAlert(text) { return FRAME_ALERT_TOP + "\n" + text + "\n" + FRAME_ALERT_BOT; }
function frameReport(text) { return FRAME_REPORT_TOP + "\n" + text + "\n" + FRAME_REPORT_BOT; }
function alertText(m, c, st, nowMs) {
  const scoreTxt = m.sport === "cricket" && st && st.cur
    ? st.cur.runs + "/" + st.cur.wkts + " (" + (st.cur.balls / 6).toFixed(1) + " overs)"
    : st && st.h !== undefined ? st.h + "-" + st.a
    : st && st.setsH !== undefined ? "seturi " + st.setsH + "-" + st.setsA + ", game-uri " + st.gamesH + "-" + st.gamesA : "";
  const whenTxt = m.sport === "football" && st ? "min " + st.minute
    : m.sport === "basketball" && st ? (st.txt || "perioada " + st.period) : "";
  return frameAlert([
    SPORT_ICON[m.sport] + " " + m.home + " – " + m.away,
    (m.competition ? m.competition + " · " : "") + [whenTxt, scoreTxt].filter(Boolean).join(" · "),
    "",
    "🎯 Selectie: " + c.label,
    "💰 Cota reala: " + c.odds.toFixed(2).replace(".", ",") + " (" + c.company + ") — verifica cota pe Superbet inainte",
    "📊 Sansa estimata: " + Math.round(c.blended * 100) + "% (model " + Math.min(97, Math.round(c.modelProb * 100)) +
      "%, piata " + Math.round((c.implied ?? 1 / c.odds) * 100) + "%)",
    "🧭 De ce: " + c.reason,
    "🕐 Alerta: " + fmtTimeRO(nowMs) + " RO · exercitiu pe hartie, fara promisiune de profit",
  ].join("\n"));
}

// ---------- Telegram ----------
let lastTelegramError = "";
async function sendTelegram(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) { lastTelegramError = "secrete lipsa"; return false; }
  try {
    const r = await fetch("https://api.telegram.org/bot" + String(env.TELEGRAM_BOT_TOKEN).trim() + "/sendMessage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: String(env.TELEGRAM_CHAT_ID).trim(), text, disable_web_page_preview: true }),
    });
    const d = await r.json().catch(() => null);
    if (!(d && d.ok)) lastTelegramError = "Telegram " + r.status + ": " + ((d && d.description) || "raspuns necunoscut");
    return !!(d && d.ok);
  } catch (e) { lastTelegramError = "eroare retea: " + e.message; return false; }
}

// ---------- stare KV (scrieri rare: doar la evenimente) ----------
async function loadState(env) {
  try {
    const raw = await env.STATE.get("state");
    if (raw) return JSON.parse(raw);
  } catch (e) { /* stare noua */ }
  return { log: [], notified: {}, counter: {}, reportDay: null, status: {}, errors: [] };
}
async function saveState(env, st) { await env.STATE.put("state", JSON.stringify(st)); }
function pruneNotified(st, nowMs) {
  for (const k in st.notified) if (nowMs - st.notified[k].t > 48 * 3600 * 1000) delete st.notified[k];
}

// ---------- decontare ----------
function settleEntry(entry, det) {
  // returneaza {result: 'win'|'loss'|'push'|'half-win'|'half-loss', profit} sau null daca nu e final
  const m = normMatch(entry.sport, det);
  if (m.status !== "finished") return null;
  const s = entry.settle;
  const odds = entry.odds;
  const res = (r) => ({ result: r, profit: r === "win" ? odds - 1 : r === "loss" ? -1 : r === "half-win" ? (odds - 1) / 2 : r === "half-loss" ? -0.5 : 0 });
  if (entry.sport === "football") {
    let h = num(det.home_score), a = num(det.away_score);
    if (h === null || a === null) return null;
    // 90 de minute regulamentare: daca exista incidente cu goluri dupa 90, recalculam
    const goals = (det.incidents || []).filter((i) => i.is_goal || /goal/i.test(i.type || ""));
    if (goals.length && goals.some((g) => (g.time || 0) > 90)) {
      h = goals.filter((g) => g.side === "home" && (g.time || 0) <= 90).length;
      a = goals.filter((g) => g.side === "away" && (g.time || 0) <= 90).length;
    }
    if (s.kind === "1x2") return res(s.side === "home" ? (h > a ? "win" : "loss") : s.side === "away" ? (a > h ? "win" : "loss") : (h === a ? "win" : "loss"));
    if (s.kind === "gg") { const gg = h > 0 && a > 0; return res((s.side === "yes") === gg ? "win" : "loss"); }
    if (s.kind === "htgoal") {
      const ht = (num(det.home_ht_score) || 0) + (num(det.away_ht_score) || 0);
      return res(ht > 0 ? "win" : "loss");
    }
    if (s.kind === "ah") return settleLine((h - a) + s.line, s.side, res);
    if (s.kind === "ou") return settleLine(h + a - s.line, s.side === "over" ? "home" : "away", res);
    if (s.kind === "corners") {
      const c = (det.stats || []).find((x) => /corners/i.test(x.label || ""));
      if (!c) return null;
      return settleLine((num(c.home) || 0) + (num(c.away) || 0) - s.line, s.side === "over" ? "home" : "away", res);
    }
  }
  if (entry.sport === "basketball" || entry.sport === "tennis") {
    const h = num(det.home_score), a = num(det.away_score);
    if (h === null || a === null) return null;
    if (s.kind === "ml") return res((s.side === "home") === (h > a) ? "win" : "loss");
    if (entry.sport === "basketball" && s.kind === "ah") return settleLine((h - a) + s.line, s.side, res);
    if (entry.sport === "basketball" && s.kind === "ou") return settleLine(h + a - s.line, s.side === "over" ? "home" : "away", res);
    if (entry.sport === "tennis" && (s.kind === "ah" || s.kind === "ou")) {
      const periods = det.periods || [];
      const gh = periods.reduce((x, p) => x + (num(p.home) || 0), 0);
      const ga = periods.reduce((x, p) => x + (num(p.away) || 0), 0);
      if (s.kind === "ou") return settleLine(gh + ga - s.line, s.side === "over" ? "home" : "away", res);
      if (Math.abs(s.line) <= 1.5) return settleLine((h - a) + s.line, s.side, res);
      return settleLine((gh - ga) + s.line, s.side, res);
    }
  }
  if (entry.sport === "cricket") {
    const winner = String(det.winner || "").toLowerCase();
    if (s.kind === "ml") {
      if (!winner) return null;
      const homeWon = winner.includes("home") || winner === entry.home.toLowerCase();
      const awayWon = winner.includes("away") || winner === entry.away.toLowerCase();
      if (!homeWon && !awayWon) return null;
      return res((s.side === "home") === homeWon ? "win" : "loss");
    }
    if (s.kind === "ou") return null; // runs total: nu decontam fara innings final clar
  }
  return null;
}
function settleLine(marginHome, side, res) {
  // marginHome: marja gazdelor dupa linie; linii sfert (.25/.75) = jumatate/jumatate
  const v = side === "home" ? marginHome : -marginHome;
  const frac = Math.abs(v % 1);
  if (frac === 0.25 || frac === 0.75) {
    const lo = Math.floor(Math.abs(v)) * Math.sign(v);
    const hi = lo + Math.sign(v);
    const r1 = lo > 0 ? "win" : lo < 0 ? "loss" : "push";
    const r2 = hi > 0 ? "win" : hi < 0 ? "loss" : "push";
    if (r1 === r2) return res(r1);
    if (r1 === "push" && r2 === "win" || r1 === "win" && r2 === "push") return res("half-win");
    if (r1 === "push" && r2 === "loss" || r1 === "loss" && r2 === "push") return res("half-loss");
    return res("push");
  }
  return res(v > 0 ? "win" : v < 0 ? "loss" : "push");
}
function summarize(entries) {
  const settled = entries.filter((e) => e.result && e.result !== "void");
  const wins = settled.filter((e) => e.result === "win" || e.result === "half-win").length;
  const profit = settled.reduce((s, e) => s + (e.profit || 0), 0);
  return { n: settled.length, wins, profit, roi: settled.length ? profit / settled.length * 100 : 0 };
}
function reportText(log, dayRO) {
  const yesterday = log.filter((e) => e.dayRO !== dayRO && e.result);
  const all = summarize(log);
  const lines = ["📋 Modul Live Multisport — raport zilnic (exercitiu pe hartie)", ""];
  const y = summarize(yesterday.slice(-60));
  lines.push("Decontate recent: " + y.wins + "/" + y.n + " castigate, profit flat " +
    y.profit.toFixed(2).replace(".", ",") + " u, ROI " + y.roi.toFixed(1).replace(".", ",") + "%");
  lines.push("Cumulat: " + all.wins + "/" + all.n + " castigate, profit flat " +
    all.profit.toFixed(2).replace(".", ",") + " u, ROI " + all.roi.toFixed(1).replace(".", ",") + "%");
  for (const sport of Object.keys(SPORT_RO)) {
    const s = summarize(log.filter((e) => e.sport === sport));
    if (s.n) lines.push(SPORT_ICON[sport] + " " + SPORT_RO[sport] + ": " + s.wins + "/" + s.n +
      ", ROI " + s.roi.toFixed(1).replace(".", ",") + "%");
  }
  const byType = {};
  for (const e of log) if (e.result) (byType[e.type] = byType[e.type] || []).push(e);
  for (const t in byType) {
    const s = summarize(byType[t]);
    lines.push("· tip " + t + ": " + s.wins + "/" + s.n + ", ROI " + s.roi.toFixed(1).replace(".", ",") + "%");
  }
  const pending = log.filter((e) => !e.result).length;
  lines.push("", "In asteptare decontare: " + pending + ". Esantion mic = fara concluzii, doar masurare.");
  return frameReport(lines.join("\n"));
}

// ---------- bilant la fiecare 10 alarme ----------
function ensureSeq(st) {
  st.log = st.log || [];
  if (!Number.isFinite(st.totalNotified)) st.totalNotified = st.log.length;
  if (!Number.isFinite(st.lastBlockReported)) st.lastBlockReported = 0;
  st.log.forEach((e, i) => { if (!Number.isFinite(e.seq)) e.seq = st.totalNotified - st.log.length + i + 1; });
  return st;
}
function blockDue(st, nowMs) {
  ensureSeq(st);
  const block = st.lastBlockReported + 1;
  const start = (block - 1) * BLOCK_SIZE + 1, end = block * BLOCK_SIZE;
  if (st.totalNotified < end) return null;
  const entries = st.log.filter((e) => e.seq >= start && e.seq <= end).sort((a, b) => a.seq - b.seq);
  if (entries.length < BLOCK_SIZE) return { block, start, end, entries, skip: true }; // iesite din jurnal (LOG_MAX): nu mai pot fi reconstruite
  const pending = entries.filter((e) => !e.result);
  if (pending.length && !pending.some((e) => nowMs - e.t > BLOCK_WAIT_MS)) return null; // asteptam decontarea
  return { block, start, end, entries, skip: false };
}
function blockMark(e) {
  if (!e.result) return "⏳";
  if (e.result === "win" || e.result === "half-win") return "✓";
  if (e.result === "loss" || e.result === "half-loss") return "✗";
  return "➖"; // push / void
}
function blockReportText(st, due) {
  const fmt = (x, d) => x.toFixed(d).replace(".", ",");
  const lines = ["📋 Bilanț alarme " + due.start + "–" + due.end + " (exercițiu pe hârtie)", ""];
  for (const e of due.entries) {
    lines.push(blockMark(e) + " " + e.seq + ". " + (SPORT_ICON[e.sport] || "") + " " + e.home + " – " + e.away +
      (e.finalScore ? " (" + e.finalScore + ")" : ""));
    lines.push("    " + e.label + " @" + fmt(e.odds, 2) +
      (e.result === "half-win" ? " · jumătate câștigată" : e.result === "half-loss" ? " · jumătate pierdută" :
       e.result === "push" ? " · rambursat" : e.result === "void" ? " · anulat" : !e.result ? " · încă nedecontată" : ""));
  }
  const b = summarize(due.entries);
  const pending = due.entries.filter((e) => !e.result).length;
  lines.push("", "Blocul " + due.start + "–" + due.end + ": " + b.wins + "/" + BLOCK_SIZE + " câștigate" +
    (pending ? " (" + pending + " în așteptare)" : "") + ", profit flat " + fmt(b.profit, 2) +
    " u, ROI " + fmt(b.roi, 1) + "%");
  const cum = summarize(st.log.filter((e) => e.seq <= due.end));
  lines.push("Cumulat (1–" + due.end + "): " + cum.wins + "/" + cum.n + " câștigate, profit flat " +
    fmt(cum.profit, 2) + " u, ROI " + fmt(cum.roi, 1) + "%");
  lines.push("Eșantion mic = fără concluzii, doar măsurare. Fără promisiune de profit.");
  return frameReport(lines.join("\n"));
}


// ---------- bilant de sfarsit de zi (toate alarmele zilei) ----------
// Pleaca o singura data pe zi, la prima rulare de dupa 23:30 RO (cronul e la
// minut, deci 23:31; scanarea ramane 09:00-23:30). Daca rularea de noapte e
// ratata (Worker oprit/deploy), pleaca la prima rulare din ziua urmatoare,
// inaintea raportului de dimineata, etichetat cu data zilei incheiate.
// Raportul de dimineata ramane separat (agregat cumulat, fara lista), deci
// nu e dublura: seara = lista zilei cu bife, dimineata = totaluri.
function prevDay(day) {
  const d = new Date(day + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
function entryDayRO(e) { return e.dayRO || roParts(new Date(e.t)).day; }
function dailyDue(st, nowMs) {
  const { day, hour, minute } = roParts(new Date(nowMs));
  const t = hour * 60 + minute;
  const last = st.lastEodReportDate || null;
  if (t > 23 * 60 + 30) { // dupa program: bilantul zilei de azi, chiar si fara alarme
    return last === day ? null : { day };
  }
  // inainte de 23:30: doar recuperarea zilei de ieri, daca bilantul ei n-a plecat
  const yesterday = prevDay(day);
  if (last && last >= yesterday) return null;
  const wasRunning = last || (st.status && st.status.day === yesterday) ||
    (st.log || []).some((e) => entryDayRO(e) === yesterday);
  return wasRunning ? { day: yesterday } : null; // prima instalare: nu inventam ziua de ieri
}
function dailyReportTexts(st, day) {
  const fmt = (x, d) => x.toFixed(d).replace(".", ",");
  const entries = (st.log || []).filter((e) => entryDayRO(e) === day)
    .sort((a, b) => (a.seq || 0) - (b.seq || 0) || a.t - b.t);
  const head = "🌙 Bilanț de sfârșit de zi — " + day + " (exercițiu pe hârtie)";
  if (!entries.length) {
    return [frameReport(head + "\n\nAzi nicio alarmă. Sistemul a rulat, porțile n-au fost trecute de nicio selecție.")];
  }
  const lines = [head, ""];
  entries.forEach((e, i) => {
    lines.push(blockMark(e) + " " + (i + 1) + ". (#" + e.seq + ") " + (SPORT_ICON[e.sport] || "") +
      " " + e.home + " – " + e.away + (e.finalScore ? " (" + e.finalScore + ")" : ""));
    lines.push("    " + e.label + " @" + fmt(e.odds, 2) +
      (e.result === "half-win" ? " · jumătate câștigată" : e.result === "half-loss" ? " · jumătate pierdută" :
       e.result === "push" ? " · rambursat" : e.result === "void" ? " · anulat" : !e.result ? " · încă nedecontată" : ""));
  });
  const d = summarize(entries);
  const pending = entries.filter((e) => !e.result).length;
  lines.push("", "Ziua " + day + ": " + d.wins + "/" + entries.length + " câștigate" +
    (pending ? " (" + pending + " în așteptare ⏳, bifele finale vin în bilanțul de bloc/dimineață)" : "") +
    ", profit flat " + fmt(d.profit, 2) + " u, ROI " + fmt(d.roi, 1) + "%" +
    (pending ? " (pe cele " + d.n + " decontate)" : ""));
  const cum = summarize(st.log || []);
  lines.push("Cumulat general: " + cum.wins + "/" + cum.n + " câștigate, profit flat " +
    fmt(cum.profit, 2) + " u, ROI " + fmt(cum.roi, 1) + "%");
  lines.push("Eșantion mic = fără concluzii, doar măsurare. Fără promisiune de profit.");
  // Telegram taie mesajele peste 4096 caractere: impartim lista in bucati
  const chunks = [];
  let cur = "";
  for (const line of lines) {
    if (cur && cur.length + line.length + 1 > 3800) { chunks.push(cur); cur = line; }
    else cur = cur ? cur + "\n" + line : line;
  }
  if (cur) chunks.push(cur);
  // fiecare bucata primeste rama de bilant (linia dubla), nota de parte inauntru
  return chunks.map((c, i) => frameReport(c +
    (chunks.length > 1 ? "\n(partea " + (i + 1) + "/" + chunks.length + ")" : "")));
}
async function maybeSendDaily(env, st, nowMs, summary) {
  const due = dailyDue(st, nowMs);
  if (!due) return false;
  for (const text of dailyReportTexts(st, due.day)) {
    const ok = await sendTelegram(env, text);
    if (!ok) { // marcare doar dupa confirmarea Telegram; esec = reincercare rularea urmatoare
      summary.errors.push("Telegram a esuat la bilantul de sfarsit de zi " + due.day + " (reincercam)");
      return false;
    }
  }
  st.lastEodReportDate = due.day;
  summary.dailyReport = due.day;
  return true;
}

// ---------- rularea principala (la fiecare minut) ----------
const STATE_FN = { football: footballState, basketball: basketballState, tennis: tennisState, cricket: cricketState };
const MATURE_FN = { football: footballMature, basketball: basketballMature, tennis: tennisMature, cricket: cricketMature };
const CAND_FN = { football: footballCandidates, basketball: basketballCandidates, tennis: tennisCandidates, cricket: cricketCandidates };
const SETTLE_AFTER_MIN = { football: 100, basketball: 90, tennis: 60, cricket: 360 };

async function runOnce(env, nowMs, opts) {
  opts = opts || {};
  reqCount = 0;
  const now = new Date(nowMs);
  const { day, hour } = roParts(now);
  const st = await loadState(env);
  st.log = st.log || []; st.notified = st.notified || {}; st.counter = st.counter || {};
  st.status = st.status || {}; st.errors = st.errors || []; ensureSeq(st);
  const summary = { at: now.toISOString(), sports: {}, notified: 0, settled: 0, errors: [] };
  let dirty = false;

  if (!opts.force && !inWindow(now)) {
    // noaptea nu scanam, dar la 23:31 pleaca bilantul de sfarsit de zi (o data/zi)
    if (!opts.dryRun && await maybeSendDaily(env, st, nowMs, summary)) await saveState(env, st);
    summary.last = "pauza (" + fmtTimeRO(nowMs) + " RO, in afara 09:00-23:30), nicio cerere consumata" +
      (summary.dailyReport ? "; bilant de sfarsit de zi trimis (" + summary.dailyReport + ")" : "");
    return summary; // fara scriere KV noaptea, in afara bilantului
  }
  if (st.counter.day !== day) { st.counter = { day, used: 0, flushed: 0, warnedDay: null }; dirty = true; }
  const epochMin = Math.floor(nowMs / 60000);
  const brake = st.counter.used >= SPORTSCORE_DAY_BRAKE;
  if (brake && !opts.force) {
    if (st.counter.warnedDay !== day) {
      st.counter.warnedDay = day; dirty = true;
      await sendTelegram(env, "⚠️ Modul Live Multisport: am trecut de " + SPORTSCORE_DAY_BRAKE +
        " cereri SportScore azi, trec la scanare la 3 minute pana maine, ca sa nu depasim limita gratuita.");
    }
    if (epochMin % 3 !== 0) {
      summary.last = "frana SportScore activa (" + st.counter.used + " cereri azi), scanare la 3 minute";
      if (dirty) await saveState(env, st);
      return summary;
    }
  }

  // fotbal + baschet fiecare minut; tenis la 2 min; cricket la 3 min
  let sports = ["football", "basketball"];
  if (epochMin % 2 === 0 || opts.force) sports.push("tennis");
  if (epochMin % 3 === 0 || opts.force) sports.push("cricket");
  // rotim ordinea sporturilor ca bazele noi sa nu infometeze mereu aceleasi sporturi
  const rot = epochMin % sports.length;
  sports = sports.slice(rot).concat(sports.slice(0, rot));

  let detailsUsed = 0, newBases = 0, notifSent = 0;
  const candidatesForDetail = [];

  for (const sport of sports) {
    let live = [];
    try { live = await fetchLive(sport); }
    catch (e) { summary.errors.push(sport + ": " + e.message); continue; }
    summary.sports[sport] = { live: live.length, mature: 0 };
    for (const raw of live) {
      try {
        const m = normMatch(sport, raw);
        if (m.status !== "live" || !m.slug) continue;
        if (VIRTUAL.test(m.competition) || YOUTH.test(m.competition + " " + m.home + " " + m.away)) continue;
        let state = STATE_FN[sport](m);
        if (sport !== "tennis") { // tenis: maturitatea se vede abia in detaliu (periods)
          if (!MATURE_FN[sport](state)) continue;
        } else if (!scorePair(m)) continue;
        if (sport === "cricket" && state && !state.chase) continue; // cricket: doar urmarirea tintei (chase) e modelabila
        summary.sports[sport].mature++;
        // prospetime: minutul live vs ora de start (date vechi = selectie expirata)
        if (sport === "football" && m.kickoff && state) {
          const elapsed = (nowMs - m.kickoff) / 60000;
          if (state.minute > elapsed + 10 || (elapsed > 135 && state.minute < 80)) continue;
        }
        // baza pre-meci: cache KV per meci, calculata o data
        const key = matchKey(sport, m);
        let base = null;
        try { const rawBase = await env.STATE.get("base:" + key); if (rawBase) base = JSON.parse(rawBase); } catch (e) { /* recalculam */ }
        if (!base) {
          if (newBases >= MAX_NEW_BASES_PER_RUN || reqCount > MAX_REQ_PER_RUN - 9 || !m.homeSlug || !m.awaySlug) continue; // detaliile au prioritate
          const histH = await fetchTeamHistory(sport, m.homeSlug);
          const histA = await fetchTeamHistory(sport, m.awaySlug);
          base = buildBase(sport, m, histH, histA);
          newBases++;
          await env.STATE.put("base:" + key, JSON.stringify(base),
            { expirationTtl: sport === "cricket" ? 4 * 86400 : 86400 });
        }
        if (base.nHome + base.nAway < 3 && sport !== "cricket") continue; // istoric prea subtire
        // pre-filtru ieftin: merita detaliul (cotele) doar daca modelul vede ceva plauzibil
        let plausibility = 0.5;
        if (sport !== "tennis" && state) {
          const cands = CAND_FN[sport](m, base, state);
          plausibility = Math.max(...cands.map((c) => c.modelProb), 0);
          if (sport === "football" && state.minute >= 55) plausibility = Math.max(plausibility, 0.62); // sub/peste tarziu
          if (sport === "basketball") plausibility = Math.max(plausibility, 0.62); // handicap/total pot trece oricand
          if (plausibility < 0.60) continue;
        }
        candidatesForDetail.push({ sport, m, base, key, plausibility });
      } catch (e) {
        summary.errors.push(sport + " meci: " + e.message);
      }
    }
  }

  candidatesForDetail.sort((a, b) => b.plausibility - a.plausibility);
  for (const item of candidatesForDetail) {
    if (detailsUsed >= MAX_DETAILS_PER_RUN || notifSent >= MAX_NOTIF_PER_RUN || reqCount >= MAX_REQ_PER_RUN - 1) break;
    const { sport, base, key } = item;
    let m = item.m;
    try {
      const det = await fetchDetail(sport, m.slug);
      detailsUsed++;
      m = normMatch(sport, { ...item.m.raw, ...det });
      const state = STATE_FN[sport](m);
      if (!MATURE_FN[sport](state)) continue;
      const cands = CAND_FN[sport](m, base, state);
      const withOdds = attachOdds(m, cands, parseMarkets(m.odds), state);
      const pick = pickPrincipal(withOdds);
      if (!pick) continue;
      const dedupKey = key + "|" + pick.type + "|" + pick.side + "|" + (pick.line ?? "");
      if (st.notified[dedupKey]) continue;
      const perMatch = Object.entries(st.notified).filter(([k]) => k.startsWith(key + "|"));
      if (perMatch.length >= MAX_NOTIF_PER_MATCH) continue;
      if (perMatch.length === 1) {
        const [pk, pv] = perMatch[0];
        if (nowMs - pv.t < 20 * 60000) continue;
        if (pk.split("|")[1] === pick.type) continue; // al doilea mesaj: alt tip de piata
      }
      // marcare "notificata" DOAR dupa ce Telegram confirma livrarea
      const ok = opts.dryRun ? false : await sendTelegram(env, alertText(m, pick, state, nowMs));
      if (opts.dryRun) {
        summary.dryPicks = summary.dryPicks || [];
        summary.dryPicks.push({ match: m.home + " – " + m.away, sport, label: pick.label,
          odds: pick.odds, company: pick.company, blended: Math.round(pick.blended * 100),
          model: Math.round(pick.modelProb * 100) });
        continue;
      }
      if (!ok) { summary.errors.push("Telegram a esuat la " + m.home + " – " + m.away + " (reincercam minutul urmator cat e proaspata)"); continue; }
      st.notified[dedupKey] = { t: nowMs };
      st.totalNotified++;
      st.log.push({
        seq: st.totalNotified,
        t: nowMs, dayRO: day, sport, home: m.home, away: m.away, competition: m.competition,
        slug: m.slug, type: pick.type, side: pick.side, line: pick.line ?? null,
        label: pick.label, odds: pick.odds, company: pick.company,
        prob: Math.round(pick.blended * 1000) / 1000, modelProb: Math.round(pick.modelProb * 1000) / 1000,
        settle: pick.settle, result: null, profit: null,
      });
      if (st.log.length > LOG_MAX) { // taiem doar din blocurile deja raportate, ca bilantul sa nu piarda alarme
        const reportedUpTo = st.lastBlockReported * BLOCK_SIZE;
        let excess = st.log.length - LOG_MAX;
        st.log = st.log.filter((e) => excess <= 0 || e.seq > reportedUpTo || (excess--, false));
      }
      notifSent++; summary.notified++; dirty = true;
    } catch (e) {
      summary.errors.push(sport + " detaliu: " + e.message);
    }
  }

  // decontare automata (max 6/rulare, doar meciuri probabil terminate; dupa notificari, nu le intarzie)
  let settleChecks = 0;
  for (const entry of st.log) {
    if (settleChecks >= 6 || reqCount >= MAX_REQ_PER_RUN - 1) break;
    if (entry.result || !entry.slug) continue;
    const ageMin = (nowMs - entry.t) / 60000;
    if (ageMin < (SETTLE_AFTER_MIN[entry.sport] || 120)) continue;
    if (ageMin > 3 * 24 * 60) { entry.result = "void"; entry.profit = 0; dirty = true; continue; }
    try {
      const det = await fetchDetail(entry.sport, entry.slug);
      settleChecks++;
      const r = settleEntry(entry, det);
      if (r) { entry.result = r.result; entry.profit = Math.round(r.profit * 1000) / 1000;
        if (det.home_score != null && det.away_score != null) entry.finalScore = det.home_score + "-" + det.away_score;
        summary.settled++; dirty = true; }
    } catch (e) { summary.errors.push("decontare: " + e.message); }
  }

  // bilant dupa fiecare 10 alarme: un singur mesaj per bloc, marcat raportat doar dupa confirmarea Telegram
  if (!opts.dryRun) {
    let due;
    while ((due = blockDue(st, nowMs))) {
      if (due.skip) { st.lastBlockReported = due.block; dirty = true; continue; }
      const ok = await sendTelegram(env, blockReportText(st, due));
      if (!ok) { summary.errors.push("Telegram a esuat la bilantul " + due.start + "-" + due.end + " (reincercam rularea urmatoare)"); break; }
      st.lastBlockReported = due.block; dirty = true;
      summary.blockReport = due.start + "-" + due.end;
    }
  }

  // bilant de sfarsit de zi ratat noaptea: pleaca acum, inaintea raportului de dimineata
  if (!opts.dryRun && await maybeSendDaily(env, st, nowMs, summary)) dirty = true;

  // raport zilnic dimineata (~09:00, o data pe zi)
  if (hour >= 9 && st.reportDay !== day && st.log.length > 0 && !opts.dryRun) {
    const ok = await sendTelegram(env, reportText(st.log, day));
    if (ok) { st.reportDay = day; dirty = true; summary.report = true; }
  }

  pruneNotified(st, nowMs);
  st.counter.used += reqCount;
  summary.requests = reqCount;
  summary.counterUsed = st.counter.used;
  summary.last = "OK · " + sports.map((s) => SPORT_RO[s] + " " + ((summary.sports[s] || {}).live ?? "-") + " live").join(" · ") +
    " · " + summary.notified + " notificari · " + summary.settled + " decontari · " + reqCount + " cereri SportScore";
  st.status = { at: summary.at, last: summary.last, counterUsed: st.counter.used, day, brake };
  if (summary.errors.length) st.errors = [...summary.errors, ...(st.errors || [])].slice(0, 10);
  // scriere KV rara: la evenimente, la fiecare ~50 cereri (contor) sau snapshot status la 10 min
  const statusAge = st.statusWrittenAt ? nowMs - st.statusWrittenAt : Infinity;
  if (dirty || st.counter.used - (st.counter.flushed || 0) >= 50 || statusAge > 10 * 60000) {
    st.counter.flushed = st.counter.used;
    st.statusWrittenAt = nowMs;
    await saveState(env, st);
    summary.kvWrite = true;
  }
  return summary;
}

function esc(s) { return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;"); }
export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runOnce(env, Date.now()).catch(() => {}));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/test") {
      const ok = await sendTelegram(env,
        "✅ Modul Live Multisport: test reusit. Alertele live (exercitiu pe hartie) vor veni in grupul asta separat.");
      return new Response(ok
        ? "Mesaj de test trimis pe Telegram in grupul separat. Verifica grupul."
        : "Trimiterea a esuat. Motiv Telegram: " + lastTelegramError + " — verifica TELEGRAM_BOT_TOKEN (botul nou), TELEGRAM_CHAT_ID si ca ai apasat Start in chatul cu botul.",
        { headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    if (url.pathname === "/log") {
      const st = await loadState(env);
      return new Response(JSON.stringify(st.log || [], null, 1),
        { headers: { "Content-Type": "application/json; charset=utf-8" } });
    }
    const st = await loadState(env);
    const s = st.status || {};
    const sum = summarize(st.log || []);
    const html = "<!doctype html><html lang='ro'><head><meta charset='utf-8'>" +
      "<meta name='viewport' content='width=device-width,initial-scale=1'>" +
      "<title>Modul Live Multisport — status</title></head><body style='font-family:system-ui;max-width:640px;margin:24px auto;padding:0 16px'>" +
      "<h2>Modul Live Multisport — status</h2>" +
      "<p>Ultima rulare: " + esc(s.at || "niciodata inca") + "<br>Rezultat: " + esc(s.last || "-") + "</p>" +
      "<p>Cereri SportScore azi: " + esc((st.counter && st.counter.used) || 0) + " (frana la " + SPORTSCORE_DAY_BRAKE + ")</p>" +
      "<p>Jurnal: " + (st.log || []).length + " selectii notificate · decontate " + sum.n +
      " · castigate " + sum.wins + " · ROI flat " + sum.roi.toFixed(1) + "% (exercitiu pe hartie)</p>" +
      ((st.errors || []).length ? "<p>Erori recente:<br>" + st.errors.map(esc).join("<br>") + "</p>" : "") +
      "<p>Program: scanare la fiecare minut, 09:00–23:30 ora Romaniei (fotbal+baschet fiecare minut, tenis la 2 min, cricket la 3 min).<br>" +
      "Alerta doar la cota ≥ " + String(MIN_ODDS).replace(".", ",") + " si sansa estimata ≥ " + Math.round(MIN_PROB * 100) +
      "%. Cota afisata e cea mai buna cota reala gasita in sursa pentru aceeasi piata/linie.<br>" +
      "Viteza: maxim " + MAX_DETAILS_PER_RUN + " detalii cu cote, " + MAX_NEW_BASES_PER_RUN + " baze noi si " + MAX_NOTIF_PER_RUN + " notificari per rulare (plafon " + MAX_REQ_PER_RUN + " cereri SportScore/rulare).<br>" +
      "Bilant: dupa fiecare 10 alarme notificate, lista cu bife ✓/✗ pe Telegram (ultimul bloc raportat: " + ((st.lastBlockReported || 0) * BLOCK_SIZE) + " alarme).<br>" +
      "Bilant de sfarsit de zi: la 23:31, lista cu toate alarmele zilei si bifele ✓/✗/⏳ (ultimul trimis: " + esc(st.lastEodReportDate || "niciunul inca") + ").<br>" +
      "Fotbal fara handicap (scos la cererea utilizatorului, 29.12.2026), dar DNB ramane: liniile de handicap fotbal nenule nu se notifica, linia 0 (DNB, fara egal) da; handicapul ramane la baschet (puncte) si tenis (game-uri/seturi). Total goluri asiatic cu sferturi ramane.<br>" +
      "Selectiile deja decise matematic (ex. Peste 1,5 goluri la 2-0) nu se notifica; dezacord model-piata peste 25pp = cota probabil veche, respins; modelul e plafonat la 97%.<br>" +
      "Ajustari 29.12.2026 (ziua 1: 28 decontate, fotbal 13/14, baschet 9/14; esantion mic, reverificat dupa ~100 decontari): sansa minima 74% la totaluri puncte baschet si handicap baschet linie mare (|linie|&gt;12,5), 73% la cornere fotbal; restul 70%.</p>" +
      "<p>Test Telegram: deschide adresa asta cu <b>/test</b> la final. Jurnal brut: <b>/log</b>.</p>" +
      "<p><a href='https://sportscore.com'>Powered by SportScore</a></p>" +
      "</body></html>";
    return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
  },
};

// Exportat doar pentru testele locale (nu afecteaza rularea pe Cloudflare)
export { MAX_DETAILS_PER_RUN, MAX_NEW_BASES_PER_RUN, MAX_REQ_PER_RUN, MAX_NOTIF_PER_RUN, SPORTSCORE_DAY_BRAKE, runOnce, poissonPmf, normCdf, parseMarkets, devig, hkToDec, buildBase,
  footballState, footballMature, basketballState, basketballMature, tennisState, tennisMature,
  cricketState, cricketMature, footballCandidates, basketballCandidates, tennisCandidates,
  cricketCandidates, attachOdds, passesGates, minProbFor, pickPrincipal, superbetLineOk, alreadyDecided, alertText, settleEntry,
  settleLine, summarize, reportText, ensureSeq, blockDue, blockReportText, BLOCK_SIZE, inWindow, gameWinProb, oversToBalls,
  dailyDue, dailyReportTexts, prevDay, entryDayRO };
