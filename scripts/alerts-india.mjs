// ICT India Desk — background alert checker (NSE stocks + indices).
// Runs every ~5 minutes on GitHub Actions while the NSE market is open, uses the SAME analysis rules as the
// live app (it downloads them from the app's own page) and pushes phone notifications through ntfy.sh.
//
// Environment:
//   NTFY_TOPIC   secret topic name you subscribe to in the ntfy app (required unless DRY_RUN=1)
//   APP_URL      where the app lives            (default https://ict-india.vercel.app)
//   STOCKS_N     how many top stocks to watch   (default 40)
//   TIMEFRAMES   comma list                     (default 15m,1h)
//   TEST=1       just send a test notification
//   DRY_RUN=1    print what would be sent, send nothing
//   FORCE=1      run even when the market is closed (for testing)
import fs from 'node:fs';
import path from 'node:path';

const APP = process.env.APP_URL || 'https://ict-india.vercel.app';
const TOPIC = process.env.NTFY_TOPIC || '';
const N = +process.env.STOCKS_N || 40;
const TFS = (process.env.TIMEFRAMES || '15m,1h').split(',').map(s => s.trim()).filter(Boolean);
const DRY = process.env.DRY_RUN === '1';
const STATE = process.env.STATE_FILE || 'state/seen-india.json';
const HTF = { '15m': '4h', '1h': '1d', '4h': '1d', '1d': '1w' };
const TFSEC = { '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 };
const VALID_CANDLES = 24;

const fmt = p => p >= 1000 ? Number(p).toLocaleString('en-IN', { maximumFractionDigits: 1 }) : p >= 1 ? Number(p).toFixed(2) : Number(p).toPrecision(4);
const dur = s => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60); return h >= 48 ? `${Math.floor(h / 24)}d ${h % 24}h` : h ? `${h}h ${m}m` : `${m}m`; };
const istStr = t => new Date(t * 1000).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', hour: 'numeric', minute: '2-digit', hour12: true }) + ' IST';

async function ntfy(title, message, priority = 4, tags = ['bell'], click = APP) {
  if (DRY || !TOPIC) { console.log(`[DRY] ${title}\n      ${message}`); return; }
  const r = await fetch('https://ntfy.sh/', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: TOPIC, title, message, priority, tags, click }),
  });
  if (!r.ok) throw new Error('ntfy failed: ' + r.status);
}

if (process.env.TEST === '1') {
  await ntfy('India alerts are ON ✅', 'ICT India Desk will now notify you here when a stock or index trade is ready during market hours, even with the app closed.', 3, ['white_check_mark']);
  console.log('Test notification sent.');
  process.exit(0);
}
if (!TOPIC && !DRY) { console.error('NTFY_TOPIC is not set'); process.exit(1); }

// ---- load the app's own engine + data code, so alerts always match what you see in the app ----
const html = await (await fetch(APP + '/index.html?x=' + Date.now())).text();
const cut = (a, b) => { const i = html.indexOf(a), j = html.indexOf(b, i + 5); if (i < 0 || j < 0) throw new Error('Could not find ' + a + ' in ' + APP); return html.slice(i, j); };
const code = cut('/* ---------- india data ---------- */', '/* ---------- /india data ---------- */') + '\n' +
  cut('/* ---------- ICT analysis engine', '/* ---------- long-term hold engine');

// the app's data code asks its own server (/api/chart); from here we try Yahoo directly first, then the app's server
const realFetch = globalThis.fetch;
globalThis.fetch = async (u, o) => {
  if (typeof u === 'string' && u.startsWith('/api/chart')) {
    const q = new URL('http://x' + u).searchParams;
    try {
      const r = await realFetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(q.get('s'))}?interval=${q.get('i')}&range=${q.get('r')}&includePrePost=false`,
        { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ict-india-alerts)' } });
      if (r.ok) return r;
    } catch { }
    return realFetch(APP + u, o);
  }
  return realFetch(u, o);
};
const E = new Function(`const S={mode:'day'};const HTF=${JSON.stringify(HTF)};\n${code}\nreturn { analyze, makeSignal, klines, marketOpen, inSession, sessionEnd, nm, isIdx, STOCKS, INDICES,
  setMarket: typeof setMarket === 'function' ? setMarket : null, MKT: typeof MKT !== 'undefined' ? MKT : null };`)();
const { analyze, makeSignal, klines, marketOpen, inSession, sessionEnd, nm, isIdx, STOCKS, INDICES, setMarket, MKT } = E;

if (!marketOpen() && process.env.FORCE !== '1') { console.log('NSE market is closed — nothing to check.'); process.exit(0); }

const list = [...INDICES.slice(0, 4).map(x => x[0]), ...STOCKS.slice(0, N)];
console.log(`Watching ${list.length} symbols on ${TFS.join(', ')}`);

// ---- remember what we already told you ----
let seen = {};
try { seen = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { }
const now = Math.floor(Date.now() / 1000);
for (const k in seen) if (seen[k].seen < now - 5 * 86400) delete seen[k];

let sent = 0, ready = 0;
const queue = [];

// ---- is the WHOLE market swinging (news, crash)? then new signals pause / sizes halve, exactly like in the app ----
if (setMarket) {
  try {
    const [nc, nd] = await Promise.all([klines('^NSEI', '15m', 150), klines('^NSEI', '1d', 10)]);
    const ts = new Date(Date.now() + 19800e3), hr = ts.getUTCHours() + ts.getUTCMinutes() / 60;
    if (!process.env.FORCE && hr >= 9.75 && Date.now() / 1000 - nc[nc.length - 1].t > 40 * 60) { console.log('Nifty has stopped printing candles — exchange holiday. Nothing to do.'); process.exit(0); }
    setMarket('NIFTY 50', nc, nd.length > 1 ? nd[nd.length - 1].c / nd[nd.length - 2].c - 1 : 0, 0.012, 0.02);
  } catch (e) { console.log('market check skipped: ' + e.message); }
  console.log('Market state:', MKT.level, MKT.txt);
  if (MKT.level !== 'normal') {
    const mk = `mkt|${new Date(Date.now() + 19800e3).toISOString().slice(0, 10)}|${MKT.level}`;
    if (!seen[mk]) {
      seen[mk] = { seen: now };
      await ntfy(MKT.level === 'extreme' ? '🛑 Big market-wide move' : '⚠ The market is swinging',
        MKT.txt + (MKT.level === 'extreme' ? '. New trade alerts are paused until it calms down. Check the news first.' : '. News may be driving it — use half size; stops can slip.'),
        5, ['warning']);
      sent++;
    }
  }
}
for (const tf of TFS) {
  if (!TFSEC[tf]) continue;
  const intra = tf === '15m';
  for (let i = 0; i < list.length; i += 6) {
    await Promise.all(list.slice(i, i + 6).map(async s => {
      try {
        const [c, h] = await Promise.all([klines(s, tf, 500), klines(s, HTF[tf], 300)]);
        if (c.length < 100 || h.length < 30) return;
        const nn = tf === '1d' ? 2 : 3;
        const g = makeSignal(c, analyze(c, nn), analyze(h, 3).trend, false, s, true);
        if (g.state !== 'setup' || !g.zone) return;
        const z = g.zone, key = [s, tf, g.dir, z.kind, c[Math.min(z.i, c.length - 1)].t].join('|');
        const P = c[c.length - 1].c, L = g.dir === 'bull';
        let r = seen[key];
        if (!r) r = seen[key] = { t: c[c.length - 1].t, seen: now, entry: g.entry, sl: g.sl, tp1: g.tp1, al: {}, imm: Math.abs(P - g.entry) / P < 0.0015 };
        // same validity rules as the app: intraday setups end at 3:00 pm; others 24 candles; dead if stop/target already hit
        const until = intra ? (inSession(r.t) ? Math.min(r.t + VALID_CANDLES * TFSEC[tf], sessionEnd(r.t, 15)) : sessionEnd(r.t, 15)) : r.t + VALID_CANDLES * TFSEC[tf];
        let touched = r.imm ? r.t : null, invalid = false;
        for (const k of c) {
          if (k.t <= r.t) continue;
          if (!touched && (L ? k.l <= r.entry : k.h >= r.entry)) touched = k.t;
          if (!touched && (L ? k.c < r.sl : k.c > r.sl)) { invalid = true; break; }
          if (touched && (L ? k.l <= r.sl || k.h >= r.tp1 : k.h >= r.sl || k.l <= r.tp1)) { invalid = true; break; }
        }
        if (invalid || (!touched && now > until)) return;
        ready++;
        const name = nm(s), idx = isIdx(s), rr = Math.abs(r.tp1 - r.entry) / Math.abs(r.entry - r.sl);
        const word = idx ? (L ? 'CALL idea' : 'PUT idea') : 'BUY';
        if (!r.al.setup) {
          r.al.setup = now;
          queue.push({
            label: `${word} ${name} ${tf}`, rr,
            title: `${word} ${name} — trade ready (${tf})`,
            msg: `Entry ${fmt(r.entry)} · Stop ${fmt(r.sl)} · Target ${fmt(r.tp1)} (${rr.toFixed(1)}×)\nValid ~${dur(until - now)} (until ${istStr(until)}). Place a limit order; skip it if not filled by then.${intra ? ' Close intraday trades before 3:15 pm.' : ''}${g.size < 1 ? '\n⚠ Big price swings (possible news): use HALF your normal size.' : ''}`,
            tags: [L ? 'chart_with_upwards_trend' : 'chart_with_downwards_trend', 'bell'],
          });
        }
        if (!r.al.entry && (L ? P <= r.entry * 1.001 : P >= r.entry * 0.999)) {
          r.al.entry = now; sent++;
          await ntfy(`${name}: price reached your entry (${tf})`,
            `${word} entry ${fmt(r.entry)} · Stop ${fmt(r.sl)} · Target ${fmt(r.tp1)}. Check your order now.`, 5, ['rotating_light']);
        }
      } catch (e) { console.log(`skip ${s} ${tf}: ${e.message}`); }
    }));
  }
}
// Few new setups -> one notification each. Many at once (e.g. the first run of the day) -> one summary.
if (queue.length > 5) {
  queue.sort((x, y) => y.rr - x.rr);
  await ntfy(`${queue.length} India trades are ready right now`,
    queue.slice(0, 8).map(q => q.label).join(', ') + (queue.length > 8 ? ` +${queue.length - 8} more` : '') +
    `\nOpen the app for entry, stop, target and valid time of each. You'll get a separate alert for every new one from now on.`, 4, ['bell'], APP);
  sent++;
} else {
  for (const q of queue) { await ntfy(q.title, q.msg, 4, q.tags); sent++; }
}
fs.mkdirSync(path.dirname(STATE), { recursive: true });
fs.writeFileSync(STATE, JSON.stringify(seen));
console.log(`Done. Valid setups right now: ${ready}. Notifications sent: ${sent}.`);
