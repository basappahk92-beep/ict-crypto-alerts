// ICT Crypto Desk — background alert checker.
// Runs every ~5 minutes on GitHub Actions, uses the SAME analysis rules as the live app
// (it downloads them from the app's own page), and pushes phone notifications through ntfy.sh.
//
// Environment:
//   NTFY_TOPIC   secret topic name you subscribe to in the ntfy app (required unless DRY_RUN=1)
//   APP_URL      where the app lives            (default https://ict-crypto.vercel.app)
//   COINS_N      how many top coins to watch    (default 40)
//   TIMEFRAMES   comma list                     (default 1h,4h)
//   TEST=1       just send a test notification
//   DRY_RUN=1    print what would be sent, send nothing
import fs from 'node:fs';
import path from 'node:path';

const APP = process.env.APP_URL || 'https://ict-crypto.vercel.app';
const TOPIC = process.env.NTFY_TOPIC || '';
const N = +process.env.COINS_N || 40;
const TFS = (process.env.TIMEFRAMES || '1h,4h').split(',').map(s => s.trim()).filter(Boolean);
const DRY = process.env.DRY_RUN === '1';
const STATE = process.env.STATE_FILE || 'state/seen.json';
const HOSTS = ['https://data-api.binance.vision', 'https://api.binance.com']; // "vision" works from US-based servers
const HTF = { '15m': '4h', '1h': '1d', '4h': '1d', '1d': '1w' };
const TFSEC = { '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 };
const VALID_CANDLES = 24;

const fmt = p => p >= 1000 ? p.toLocaleString('en', { maximumFractionDigits: 1 }) : p >= 1 ? p.toFixed(3) : Number(p).toPrecision(4);
const dur = s => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60); return h >= 48 ? `${Math.floor(h / 24)}d ${h % 24}h` : h ? `${h}h ${m}m` : `${m}m`; };
const utc = t => new Date(t * 1000).toISOString().slice(5, 16).replace('T', ' ') + ' UTC';

async function ntfy(title, message, priority = 4, tags = ['bell'], click = APP) {
  if (DRY || !TOPIC) { console.log(`[DRY] ${title}\n      ${message}`); return; }
  const r = await fetch('https://ntfy.sh/', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: TOPIC, title, message, priority, tags, click }),
  });
  if (!r.ok) throw new Error('ntfy failed: ' + r.status);
}

if (process.env.TEST === '1') {
  await ntfy('Background alerts are ON ✅', 'ICT Crypto Desk will now notify you here when a trade is ready, even with the app closed.', 3, ['white_check_mark']);
  console.log('Test notification sent.');
  process.exit(0);
}
if (!TOPIC && !DRY) { console.error('NTFY_TOPIC is not set'); process.exit(1); }

// ---- load the app's own analysis engine, so alerts always match what you see in the app ----
const html = await (await fetch(APP + '/index.html?x=' + Date.now())).text();
const a = html.indexOf('/* ---------- ICT analysis engine'), b = html.indexOf('/* ---------- long-term hold engine');
if (a < 0 || b < 0) throw new Error('Could not find the analysis engine in ' + APP);
const { analyze, makeSignal, setMarket, MKT } = new Function(html.slice(a, b) +
  "\nreturn { analyze, makeSignal, setMarket: typeof setMarket === 'function' ? setMarket : null, MKT: typeof MKT !== 'undefined' ? MKT : null };")();
const skipSrc = html.match(/const SKIP=(\/.*?\/);/);
const SKIP = skipSrc ? new Function('return ' + skipSrc[1])() : /^(USDC|FDUSD|TUSD|BUSD|DAI)$/;

async function get(p) {
  let err;
  for (const h of HOSTS) { try { const r = await fetch(h + p); if (r.ok) return await r.json(); err = r.status; } catch (e) { err = e; } }
  throw new Error('Binance data unavailable: ' + err);
}
const klines = async (s, tf, n) => (await get(`/api/v3/klines?symbol=${s}&interval=${tf}&limit=${n}`))
  .map(k => ({ t: Math.floor(k[0] / 1000), o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] }));

// top coins by volume (same filters as the app)
const tick = await get('/api/v3/ticker/24hr');
const coins = tick.filter(x => x.symbol.endsWith('USDT') && !SKIP.test(x.symbol.slice(0, -4)) && +x.quoteVolume > 0 &&
  +x.lowPrice > 0 && (+x.highPrice / +x.lowPrice - 1) >= 0.012)
  .sort((x, y) => y.quoteVolume - x.quoteVolume).slice(0, N).map(x => x.symbol);
console.log(`Watching ${coins.length} coins on ${TFS.join(', ')}`);

// ---- remember what we already told you ----
let seen = {};
try { seen = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { }
const now = Math.floor(Date.now() / 1000);
for (const k in seen) if (seen[k].seen < now - 5 * 86400) delete seen[k];

let sent = 0, ready = 0;
const queue = [];

// ---- is the WHOLE crypto market swinging (news, crash)? then new signals pause / sizes halve, exactly like in the app ----
if (setMarket) {
  try {
    const bc = await klines('BTCUSDT', '1h', 150);
    setMarket('Bitcoin', bc, bc.length > 25 ? bc[bc.length - 1].c / bc[bc.length - 25].c - 1 : 0, 0.04, 0.07);
  } catch (e) { console.log('market check skipped: ' + e.message); }
  console.log('Market state:', MKT.level, MKT.txt);
  if (MKT.level !== 'normal') {
    const mk = `mkt|${new Date().toISOString().slice(0, 13)}|${MKT.level}`;   // at most once an hour
    if (!seen[mk]) {
      seen[mk] = { seen: now };
      await ntfy(MKT.level === 'extreme' ? '🛑 Big crypto market move' : '⚠ Crypto market is swinging',
        MKT.txt + (MKT.level === 'extreme' ? '. New trade alerts are paused until it calms down. Check the news first.' : '. News may be driving it — use half size; stops can slip.'),
        5, ['warning']);
      sent++;
    }
  }
}
for (const tf of TFS) {
  if (!TFSEC[tf]) continue;
  for (let i = 0; i < coins.length; i += 8) {
    await Promise.all(coins.slice(i, i + 8).map(async s => {
      try {
        const [c, h] = await Promise.all([klines(s, tf, 500), klines(s, HTF[tf], 300)]);
        if (c.length < 100 || h.length < 30) return;
        const nn = tf === '1d' ? 2 : 3;
        const g = makeSignal(c, analyze(c, nn), analyze(h, 3).trend, false, true);
        if (g.state !== 'setup' || !g.zone) return;
        const z = g.zone, key = [s, tf, g.dir, z.kind, c[Math.min(z.i, c.length - 1)].t].join('|');
        const P = c[c.length - 1].c, L = g.dir === 'bull';
        let r = seen[key];
        if (!r) r = seen[key] = { t: c[c.length - 1].t, seen: now, entry: g.entry, sl: g.sl, tp1: g.tp1, al: {}, imm: Math.abs(P - g.entry) / P < 0.0015 };
        // same validity rules as the app: entry order good for 24 candles; dead if stop/target already hit
        const until = r.t + VALID_CANDLES * TFSEC[tf];
        let touched = r.imm ? r.t : null, invalid = false;
        for (const k of c) {
          if (k.t <= r.t) continue;
          if (!touched && (L ? k.l <= r.entry : k.h >= r.entry)) touched = k.t;
          if (!touched && (L ? k.c < r.sl : k.c > r.sl)) { invalid = true; break; }
          if (touched && (L ? k.l <= r.sl || k.h >= r.tp1 : k.h >= r.sl || k.l <= r.tp1)) { invalid = true; break; }
        }
        if (invalid || (!touched && now > until)) return;
        ready++;
        const coin = s.replace('USDT', ''), rr = Math.abs(r.tp1 - r.entry) / Math.abs(r.entry - r.sl);
        if (!r.al.setup) {
          r.al.setup = now;
          queue.push({
            label: `${L ? 'BUY' : 'SELL'} ${coin} ${tf}`, rr, until,
            title: `${L ? 'BUY' : 'SELL'} ${coin} — trade ready (${tf})`,
            msg: `Entry ${fmt(r.entry)} · Stop ${fmt(r.sl)} · Target ${fmt(r.tp1)} (${rr.toFixed(1)}×)\nEntry order valid ~${dur(until - now)} (until ${utc(until)}). Place a limit order; skip it if not filled by then.${g.size < 1 ? '\n⚠ Big price swings (possible news): use HALF your normal size.' : ''}`,
            tags: [L ? 'chart_with_upwards_trend' : 'chart_with_downwards_trend', 'bell'],
          });
        }
        if (!r.al.entry && (L ? P <= r.entry * 1.001 : P >= r.entry * 0.999)) {
          r.al.entry = now; sent++;
          await ntfy(`${coin}: price reached your entry (${tf})`,
            `${L ? 'BUY' : 'SELL'} entry ${fmt(r.entry)} · Stop ${fmt(r.sl)} · Target ${fmt(r.tp1)}. Check your order now.`, 5, ['rotating_light']);
        }
      } catch (e) { console.log(`skip ${s} ${tf}: ${e.message}`); }
    }));
  }
}
// Few new setups -> one notification each. Many at once (e.g. the very first run) -> one summary, so your phone isn't flooded.
if (queue.length > 5) {
  queue.sort((x, y) => y.rr - x.rr);
  await ntfy(`${queue.length} trades are ready right now`,
    queue.slice(0, 8).map(q => q.label).join(', ') + (queue.length > 8 ? ` +${queue.length - 8} more` : '') +
    `\nOpen the app for entry, stop, target and valid time of each. You'll get a separate alert for every new one from now on.`, 4, ['bell'], APP);
  sent++;
} else {
  for (const q of queue) { await ntfy(q.title, q.msg, 4, q.tags); sent++; }
}
fs.mkdirSync(path.dirname(STATE), { recursive: true });
fs.writeFileSync(STATE, JSON.stringify(seen));
console.log(`Done. Valid setups right now: ${ready}. Notifications sent: ${sent}.`);
