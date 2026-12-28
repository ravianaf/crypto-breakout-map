// Saves the page's predictions for the last closed UTC day before the outcome is known,
// and scores older saved days. Uses the same engine as index.html. No API keys.
const fs = require("fs"), path = require("path");
const root = path.join(__dirname, "..");
const OUT = process.env.RECORD_DIR || path.join(root, "record");
const CUT = +process.env.CUT_DAYS || 0; // testing only: pretend it is CUT days ago
const DAY = 864e5, API = "https://api.bitget.com/api/v2/spot", HIST = 420;
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const src = html.match(/<script id="engine">([\s\S]*?)<\/script>/)[1];
const ENGINE = new Function("module", src + "; return ENGINE;")(undefined);
const STABLES = JSON.parse(html.match(/var STABLES = (\[[^\]]*\]);/)[1]);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const iso = ms => new Date(ms).toISOString().slice(0, 10);
const now = Date.now() - CUT * DAY;

async function getJSON(url) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (r.status === 429 || r.status >= 500) throw new Error("http " + r.status);
      return await r.json();
    } catch (e) { if (i >= 5) throw e; await sleep(1200 * i); }
  }
}
const parse = a => (a || []).map(k => [+k[0], +k[1], +k[2], +k[3], +k[4], +k[6]]);
async function candles(id) {
  let k = parse((await getJSON(`${API}/market/candles?symbol=${id}&granularity=1Dutc&limit=${CUT ? 1000 : 300}`)).data);
  if (k.length >= 300) k = parse((await getJSON(`${API}/market/history-candles?symbol=${id}&granularity=1Dutc&endTime=${k[0][0]}&limit=200`)).data).concat(k);
  const m = new Map(k.map(x => [x[0], x]));
  const s = [...m.values()].sort((a, b) => a[0] - b[0]).filter(x => x[0] + DAY <= now).slice(-HIST);
  return { symbol: id.replace(/USDT$/, "") + "/USDT", ts: s.map(x => x[0]), o: s.map(x => x[1]), h: s.map(x => x[2]), l: s.map(x => x[3]), c: s.map(x => x[4]), v: s.map(x => x[5]) };
}
async function pool(items, n, fn) {
  let i = 0; const failed = [];
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) { const it = items[i++]; try { await fn(it); } catch (e) { failed.push(it); } await sleep(150); }
  }));
  return failed;
}
const read = f => JSON.parse(fs.readFileSync(f, "utf8"));
const bands = () => Array.from({ length: 5 }, () => ({ n: 0, up: 0 }));
const empty = () => ({ dist: { n: 0, right: 0, brier: 0, pageRight: 0, pageBrier: 0 }, rule: { n: 0, right: 0, pageRight: 0 }, ind: bands(), ch: { n: 0, right: 0, brier: 0, pageRight: 0, pageBrier: 0 }, n: 0, right: 0, up: 0, called: 0, calledRight: 0, brier: 0, bands: Array.from({ length: 5 }, () => ({ n: 0, up: 0, p: 0 })), winN: 0, winIn: 0, tgtN: 0, tgtHit: 0, lost: 0 });
function add(a, b) {
  for (const k in b) {
    if (Array.isArray(b[k])) b[k].forEach((x, i) => { for (const j in x) a[k][i][j] += x[j]; });
    else if (typeof b[k] === "object") for (const j in b[k]) a[k][j] += b[k][j];
    else a[k] += b[k];
  }
  return a;
}
// Direction: first daily close outside the rolling 30-day range within 30 days.
function score(day, byId, age) {
  const s = empty(), t = Date.parse(day.as_of + "T00:00:00Z");
  for (const [sym, p, upT, dnT, w20, w80, ind, chal, dist] of day.rows) {
    const co = byId[sym], t0 = co ? co.ts.indexOf(t) : -1;
    if (t0 < 0 || co.c.length - 1 - t0 < 30) { s.lost++; continue; }
    const last = co.c.length - 1;
    let brk = -1; for (let d = t0 + 1; d <= Math.min(t0 + 60, last); d++) if (co.ev[d]) { brk = d; break; }
    const in30 = brk >= 0 && brk - t0 <= 30;
    if (in30 && p != null) {
      const up = co.ev[brk] > 0 ? 1 : 0, b = s.bands[Math.min(4, Math.floor(p * 5))];
      s.n++; s.up += up; s.right += (p >= 0.5) === !!up ? 1 : 0; s.brier += (p - up) ** 2;
      b.n++; b.up += up; b.p += p;
      if (p >= 0.65 || p <= 0.35) { s.called++; s.calledRight += (p >= 0.65) === !!up ? 1 : 0; }
    }
    // Rule to beat: whichever trigger is closer to that day's close breaks first.
    if (in30 && p != null) {
      const up = co.ev[brk] > 0, c = co.c[t0], closerUp = Math.log(upT / c) <= Math.log(c / dnT);
      s.rule.n++; s.rule.right += closerUp === up ? 1 : 0; s.rule.pageRight += (p >= 0.5) === up ? 1 : 0;
    }
    if (in30 && p != null && dist != null) { // fitted model that sees only the distances to the triggers
      const up = co.ev[brk] > 0 ? 1 : 0, d = s.dist;
      d.n++; d.right += (dist >= 0.5) === !!up ? 1 : 0; d.brier += (dist - up) ** 2; d.pageRight += (p >= 0.5) === !!up ? 1 : 0; d.pageBrier += (p - up) ** 2;
    }
    if (in30 && ind != null) { const b = s.ind[ind === 0 ? 0 : ind <= 2 ? 1 : ind <= 4 ? 2 : ind <= 6 ? 3 : 4]; b.n++; b.up += co.ev[brk] > 0 ? 1 : 0; }
    if (in30 && p != null && chal != null) { // challenger and page on exactly the same moves
      const up = co.ev[brk] > 0 ? 1 : 0, c = s.ch;
      c.n++; c.right += (chal >= 0.5) === !!up ? 1 : 0; c.brier += (chal - up) ** 2; c.pageRight += (p >= 0.5) === !!up ? 1 : 0; c.pageBrier += (p - up) ** 2;
    }
    if (age <= 60) continue;
    if (w80 != null && w80 <= 60) { s.winN++; if (brk >= 0 && brk - t0 >= w20 && brk - t0 <= w80) s.winIn++; }
    if (in30 && brk + 30 <= last) {
      const up = co.ev[brk] > 0, target = up ? upT * upT / dnT : dnT * dnT / upT;
      s.tgtN++;
      for (let k = brk + 1; k <= brk + 30; k++) if (up ? co.h[k] >= target : co.l[k] <= target) { s.tgtHit++; break; }
    }
  }
  return s;
}

// ---- Challenger: same 14 inputs as the page's lean, weights refitted every day on past moves only.
// It is recorded and scored next to the page's lean. It never replaces it automatically.
function features(co, r, t, mk) {
  const f = ENGINE.leanParts(co, r, t);
  return f && f.concat(mk, [r.phase === "bull" ? 1 : 0, r.phase === "bear" ? 1 : 0]);
}
function solve(A, b) {
  const n = b.length;
  for (let i = 0; i < n; i++) for (let k = i + 1; k < n; k++) { const m = A[k][i] / A[i][i]; for (let j = i; j < n; j++) A[k][j] -= m * A[i][j]; b[k] -= m * b[i]; }
  const x = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) { let v = b[i]; for (let j = i + 1; j < n; j++) v -= A[i][j] * x[j]; x[i] = v / A[i][i]; }
  return x;
}
const prob = (w, f) => { let z = w[0]; for (let j = 0; j < f.length; j++) z += w[j + 1] * f[j]; return 1 / (1 + Math.exp(-z)); };
function train(coins, inputs) {
  const btc = coins.find(c => c.symbol === "BTC/USDT"), X = [], Y = [];
  for (let back = 30; back <= 350; back += 7) { // only moves whose 30 days are over
    const day = btc.ts[btc.ts.length - 1 - back], view = [], full = [];
    for (const co of coins) {
      const i = co.ts.indexOf(day); if (i < 69) continue;
      const cut = a => a.slice(0, i + 1);
      view.push(ENGINE.prepare({ symbol: co.symbol, ts: cut(co.ts), o: cut(co.o), h: cut(co.h), l: cut(co.l), c: cut(co.c), v: cut(co.v) })); full.push([co, i]);
    }
    if (!view.some(c => c.symbol === "BTC/USDT")) continue;
    const P = ENGINE.pools(view, 0), mk = ENGINE.leanMarket(view, 0);
    view.forEach((co, n) => {
      const t = co.c.length - 1, f = features(co, ENGINE.analyze(co, t, P.gaps, P.mv, P.tab), t, mk), [all, i] = full[n];
      if (!f || !f.every(isFinite)) return;
      for (let d = i + 1; d <= i + 30 && d < all.c.length; d++) if (all.ev[d]) { X.push(inputs ? f.slice(0, inputs) : f); Y.push(all.ev[d] > 0 ? 1 : 0); break; }
    });
  }
  if (X.length < 2000) return null;
  const m = X[0].length + 1, w = new Array(m).fill(0);
  for (let it = 0; it < 12; it++) { // Newton steps with a small ridge penalty
    const g = w.map((v, j) => j ? -v : 0), H = Array.from({ length: m }, (_, i) => Array.from({ length: m }, (_, j) => i === j ? (i ? 1 : 1e-9) : 0));
    X.forEach((f, k) => {
      const p = prob(w, f), x = [1, ...f], s = p * (1 - p);
      for (let i = 0; i < m; i++) { g[i] += (Y[k] - p) * x[i]; for (let j = 0; j < m; j++) H[i][j] += s * x[i] * x[j]; }
    });
    solve(H, g).forEach((d, j) => { w[j] += d; });
  }
  return { w, n: X.length };
}

(async () => {
  const listed = ((await getJSON(API + "/public/symbols")).data || []).filter(s =>
    s.quoteCoin === "USDT" && s.status === "online" && s.areaSymbol !== "yes" && !STABLES.includes(String(s.baseCoin).toUpperCase()));
  if (listed.length < 100) throw new Error("only " + listed.length + " coins listed");
  const byId = {};
  const failed = await pool(listed.map(s => ({ id: s.symbol, base: String(s.baseCoin).toUpperCase() })), 4, async s => {
    const k = await candles(s.id); k.symbol = s.base + "/USDT"; if (k.c.length) byId[k.symbol] = k;
  });
  if (failed.length > listed.length * 0.05 || !byId["BTC/USDT"]) throw new Error(failed.length + " coins failed to load; nothing saved");

  const asOf = iso(Math.floor(now / DAY) * DAY - DAY);
  const out = ENGINE.run(Object.values(byId).sort((a, b) => a.symbol < b.symbol ? -1 : 1), { noHistory: true });
  out.coins.forEach(co => { byId[co.symbol] = co; });
  fs.mkdirSync(path.join(OUT, "days"), { recursive: true }); fs.mkdirSync(path.join(OUT, "final"), { recursive: true });
  const file = path.join(OUT, "days", asOf + ".json");
  if (!fs.existsSync(file)) { // a saved day is never rewritten
    const off = d => d ? Math.round((Date.parse(d) - Date.parse(asOf)) / DAY) : null;
    const model = train(out.coins), simple = train(out.coins, 3), mk = ENGINE.leanMarket(out.coins, 0), btc = byId["BTC/USDT"];
    const btcOk = btc.c[btc.c.length - 1] > btc.c.slice(-20).reduce((x, y) => x + y, 0) / 20;
    const rows = out.rows.filter(r => r.as_of === asOf).map(r => {
      const co = byId[r.symbol], t = co.c.length - 1, f = model && features(co, r, t, mk);
      const ind = ENGINE.dailyChecks(co, r, co.c[t], r.status === "moving up now", btcOk, 15).filter(q => q.ok === true).length;
      const usable = f && f.every(isFinite) && r.lean_p != null;
      return [r.symbol, r.lean_p == null ? null : +r.lean_p.toFixed(4), r.up_trigger, r.down_trigger, off(r.bo_p20), off(r.bo_p80), ind,
        usable ? +prob(model.w, f).toFixed(4) : null,
        usable && simple ? +prob(simple.w, f.slice(0, 3)).toFixed(4) : null];
    });
    console.log("challenger trained on", model ? model.n : 0, "past moves");
    if (rows.length < listed.length * 0.5) throw new Error("only " + rows.length + " predictions; nothing saved");
    fs.writeFileSync(file, JSON.stringify({ as_of: asOf, made_at: new Date().toISOString(), cols: ["symbol", "chance_up", "up_trigger", "down_trigger", "window_from_day", "window_to_day", "indicator_score", "challenger_up", "distance_only_up"], challenger_weights: model && model.w.map(v => +v.toFixed(4)), rows }) + "\n");
  }

  // Futures funding and open interest, saved now for a later test. Not used by any prediction yet.
  fs.mkdirSync(path.join(OUT, "funding"), { recursive: true });
  const fundFile = path.join(OUT, "funding", asOf + ".json");
  if (!CUT && !fs.existsSync(fundFile)) {
    try {
      const t = (await getJSON("https://api.bitget.com/api/v2/mix/market/tickers?productType=USDT-FUTURES")).data || [];
      const rows = t.map(x => [x.symbol.replace(/USDT$/, "") + "/USDT", x.fundingRate, x.holdingAmount])
        .filter(r => byId[r[0]] && r[1] !== "" && r[1] != null).map(r => [r[0], +r[1], +r[2]]).sort((a, b) => a[0] < b[0] ? -1 : 1);
      if (rows.length < 50) throw new Error("only " + rows.length + " rows");
      fs.writeFileSync(fundFile, JSON.stringify({ as_of: asOf, taken_at: new Date().toISOString(), cols: ["symbol", "funding_rate", "open_interest_coins"], rows }) + "\n");
    } catch (e) { console.log("funding not saved:", e.message); } // never blocks the predictions
  }

  const days = fs.readdirSync(path.join(OUT, "days")).filter(f => f.endsWith(".json")).sort();
  const total = empty(); let scoredDays = 0;
  for (const f of days) {
    const age = Math.round((Date.parse(asOf) - Date.parse(f.slice(0, 10))) / DAY), done = path.join(OUT, "final", f);
    if (fs.existsSync(done)) { add(total, read(done)); scoredDays++; continue; }
    if (age < 30) continue;
    const s = score(read(path.join(OUT, "days", f)), byId, age);
    if (age >= 90) fs.writeFileSync(done, JSON.stringify(s) + "\n");
    add(total, s); scoredDays++;
  }
  const first = days[0].slice(0, 10);
  fs.writeFileSync(path.join(OUT, "record.json"), JSON.stringify({
    updated: new Date().toISOString(), funding_days: fs.readdirSync(path.join(OUT, "funding")).length, days_saved: days.length, first_day: first, last_day: days[days.length - 1].slice(0, 10),
    first_score_on: iso(Date.parse(first) + 31 * DAY), scored_days: scoredDays, total }, null, 1) + "\n");
  console.log("saved", asOf, "| coins", Object.keys(byId).length, "| failed", failed.length, "| days", days.length, "| scored", scoredDays);
})().catch(e => { console.error(e.message); process.exit(1); });
