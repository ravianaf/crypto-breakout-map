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
const empty = () => ({ n: 0, right: 0, up: 0, called: 0, calledRight: 0, brier: 0, bands: Array.from({ length: 5 }, () => ({ n: 0, up: 0, p: 0 })), winN: 0, winIn: 0, tgtN: 0, tgtHit: 0, lost: 0 });
function add(a, b) {
  for (const k in b) if (k === "bands") b.bands.forEach((x, i) => { for (const j in x) a.bands[i][j] += x[j]; }); else a[k] += b[k];
  return a;
}
// Direction: first daily close outside the rolling 30-day range within 30 days.
function score(day, byId, age) {
  const s = empty(), t = Date.parse(day.as_of + "T00:00:00Z");
  for (const [sym, p, upT, dnT, w20, w80] of day.rows) {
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
    const rows = out.rows.filter(r => r.as_of === asOf).map(r =>
      [r.symbol, r.lean_p == null ? null : +r.lean_p.toFixed(4), r.up_trigger, r.down_trigger, off(r.bo_p20), off(r.bo_p80)]);
    if (rows.length < listed.length * 0.5) throw new Error("only " + rows.length + " predictions; nothing saved");
    fs.writeFileSync(file, JSON.stringify({ as_of: asOf, made_at: new Date().toISOString(), cols: ["symbol", "chance_up", "up_trigger", "down_trigger", "window_from_day", "window_to_day"], rows }) + "\n");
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
    updated: new Date().toISOString(), days_saved: days.length, first_day: first, last_day: days[days.length - 1].slice(0, 10),
    first_score_on: iso(Date.parse(first) + 31 * DAY), scored_days: scoredDays, total }, null, 1) + "\n");
  console.log("saved", asOf, "| coins", Object.keys(byId).length, "| failed", failed.length, "| days", days.length, "| scored", scoredDays);
})().catch(e => { console.error(e.message); process.exit(1); });
