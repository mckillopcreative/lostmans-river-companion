// Reads the analytics counts from Workers Analytics Engine (dataset lostmans_events).
//   node scripts/metrics.mjs [days=7] [--own]       counts per event and label
//   node scripts/metrics.mjs funnel [days=30]       the landing → purchase → summer funnel
//   node scripts/metrics.mjs campaigns [days=30]    the landing page by campaign code: views, scroll,
//                                                    sample, audio, Buy, back from checkout, purchases
// Auth: CLOUDFLARE_API_TOKEN (needs Account Analytics: Read), else the token wrangler stored
// when you ran `wrangler login`. Rows marked own (authors' devices, ?own=1) are excluded
// unless --own is passed.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ACCOUNT = '91cf99ba149df24d16edfbc523306bc8';
function token() {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN;
  const p = join(process.env.APPDATA || join(process.env.HOME || '', '.config'), 'xdg.config', '.wrangler', 'config', 'default.toml');
  const alt = join(process.env.HOME || process.env.USERPROFILE || '', '.wrangler', 'config', 'default.toml');
  for (const f of [p, alt]) if (existsSync(f)) {
    const m = /oauth_token\s*=\s*"([^"]+)"/.exec(readFileSync(f, 'utf8'));
    if (m) return m[1];
  }
  console.error('No Cloudflare token: set CLOUDFLARE_API_TOKEN or run `npx wrangler login`.');
  process.exit(1);
}
async function sql(q) {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/analytics_engine/sql`, { method: 'POST', headers: { authorization: `Bearer ${token()}` }, body: q });
  const t = await r.text();
  if (!r.ok) throw new Error(`Analytics Engine ${r.status}: ${t.slice(0, 300)}`);
  return JSON.parse(t).data;
}

const args = process.argv.slice(2);
const own = args.includes('--own');
const funnel = args[0] === 'funnel';
const campaigns = args[0] === 'campaigns';
const books = args[0] === 'books'; // node scripts/metrics.mjs books [days=7]: taps to Amazon by book, and the Anglers page
const days = Number(args.find((a) => /^\d+$/.test(a)) || (funnel || campaigns ? 30 : 7));
const where = `timestamp > NOW() - INTERVAL '${days}' DAY${own ? '' : " AND blob4 != 'own'"}`;

if (books) {
  // John, 2026-12-06: "how many people are following the links to our book editions at Amazon but also our anglers own page"
  const rows = await sql(`SELECT blob1 AS event, blob2 AS label, SUM(_sample_interval) AS n, SUM(_sample_interval * double2) AS total FROM lostmans_events WHERE ${where} AND blob1 IN ('amazon_click', 'anglers_view', 'anglers_buy', 'anglers_sale', 'anglers_upload', 'landing_click', 'landing_view') GROUP BY event, label ORDER BY n DESC FORMAT JSON`);
  const pick = (e, test) => rows.filter((r) => r.event === e && (!test || test(r.label || '')));
  const sum = (rs) => rs.reduce((a, r) => a + Number(r.n), 0);
  const list = (rs) => rs.forEach((r) => console.log(`      ${String(r.n).padStart(5)}  ${r.label || '(no label)'}`));
  const guide = pick('amazon_click', (l) => /:sportfish$/.test(l));
  const pair = pick('amazon_click', (l) => /[:-]both$/.test(l)); // both books into the Amazon cart (since 2026-12-07)
  const novel = pick('amazon_click', (l) => !/:sportfish$/.test(l) && !/[:-]both$/.test(l));
  const toAnglers = pick('landing_click', (l) => /^anglers-/.test(l));
  console.log(`Books, last ${days} days${own ? ' (including own traffic)' : ''}`);
  console.log(`  ${String(sum(pick('landing_view'))).padStart(6)}  visits to the home page`);
  console.log(`  ${String(sum(novel)).padStart(6)}  taps to Amazon, the novel (by where the link was)`);
  list(novel);
  console.log(`  ${String(sum(guide)).padStart(6)}  taps to Amazon, the fishing guide`);
  list(guide);
  console.log(`  ${String(sum(pair)).padStart(6)}  taps to Amazon, both books into the cart`);
  list(pair);
  console.log(`  ${String(sum(toAnglers)).padStart(6)}  taps from the home page to the Anglers page`);
  list(toAnglers);
  console.log(`  ${String(sum(pick('anglers_view'))).padStart(6)}  visits to the Anglers page (by where they came from; counted since 2026-12-06)`);
  list(pick('anglers_view'));
  console.log(`  ${String(sum(pick('anglers_buy'))).padStart(6)}  Anglers Buy taps`);
  console.log(`  ${String(sum(pick('anglers_sale'))).padStart(6)}  Anglers Editions sold`);
} else if (campaigns) {
  const rows = await sql(`SELECT blob3 AS campaign, blob1 AS event, blob2 AS label, double2 AS v, SUM(_sample_interval) AS n, SUM(_sample_interval * double2) AS total FROM lostmans_events WHERE ${where} GROUP BY campaign, event, label, v FORMAT JSON`);
  const codes = [...new Set(rows.map((r) => r.campaign || '(none)'))].sort();
  const get = (c, e, v) => rows.filter((r) => (r.campaign || '(none)') === c && r.event === e && (v === undefined || Number(r.v) === v)).reduce((a, r) => a + Number(r.n), 0);
  const money = (c) => rows.filter((r) => (r.campaign || '(none)') === c && r.event === 'purchase').reduce((a, r) => a + Number(r.total), 0);
  // pill = the hero's "Hook the Experience" (hook_click until 2026-11-15, when it scrolled to the card;
  // buy_click "/:pill" since, when it opens the sheet, so it is also inside buy); card / cardbtn = the offer card's heading / buy buttons seen;
  // Since 2026-11-15 every Buy button opens the confirm sheet: buy = Buy taps (sticky = the ones
  // from the floating button), boat = the sheet's Full Boat switch turned on, go1 = Continue at the
  // one-reader price, go5 = Continue with the Full Boat (crew_click). Before that date crew_click
  // was a tap straight to the $39.99 checkout.
  const getL = (c, e, re) => rows.filter((r) => (r.campaign || '(none)') === c && r.event === e && re.test(r.label || '')).reduce((a, r) => a + Number(r.n), 0);
  const cols = ['views', 'scroll50', 'scroll90', 'sample', 'audio1', 'offer', 'pill', 'card', 'cardbtn', 'buy', 'sticky', 'boat', 'go1', 'go5', 'returned', 'bought', 'dollars'];
  console.log(`Landing page by campaign, last ${days} days${own ? ' (including own traffic)' : ''}`);
  console.log('  ' + 'campaign'.padEnd(18) + cols.map((c) => c.padStart(9)).join(''));
  for (const c of codes) {
    const vals = [get(c, 'landing_view'), get(c, 'scroll', 50), get(c, 'scroll', 90), get(c, 'sample_click'), get(c, 'audio_play'), get(c, 'offer_join'), get(c, 'hook_click') + getL(c, 'buy_click', /:pill$/), get(c, 'card_view', 1), get(c, 'card_view', 2), get(c, 'buy_click'), getL(c, 'buy_click', /:sticky$/) + getL(c, 'crew_click', /:sticky$/), get(c, 'boat_toggle', 1), get(c, 'confirm_go'), get(c, 'crew_click') - getL(c, 'crew_click', /:sticky$/), get(c, 'checkout_return'), get(c, 'purchase'), money(c).toFixed(2)];
    console.log('  ' + c.padEnd(18) + vals.map((v) => String(v).padStart(9)).join(''));
  }
  if (!codes.length) console.log('  (none yet)');
} else if (funnel) {
  const rows = await sql(`SELECT blob1 AS event, blob2 AS label, SUM(_sample_interval) AS n FROM lostmans_events WHERE ${where} GROUP BY event, label FORMAT JSON`);
  const get = (e, l) => rows.filter((r) => r.event === e && (l === undefined || r.label === l)).reduce((a, r) => a + Number(r.n), 0);
  const scroll90 = Number((await sql(`SELECT SUM(_sample_interval) AS n FROM lostmans_events WHERE ${where} AND blob1 = 'scroll' AND double2 = 90 FORMAT JSON`))[0]?.n || 0);
  const cardStep = async (s) => Number((await sql(`SELECT SUM(_sample_interval) AS n FROM lostmans_events WHERE ${where} AND blob1 = 'card_view' AND double2 = ${s} FORMAT JSON`))[0]?.n || 0);
  const [cardSeen, cardBtnSeen] = [await cardStep(1), await cardStep(2)];
  const boatOn = Number((await sql(`SELECT SUM(_sample_interval) AS n FROM lostmans_events WHERE ${where} AND blob1 = 'boat_toggle' AND double2 = 1 FORMAT JSON`))[0]?.n || 0);
  const steps = [
    ['Landing page views', get('landing_view')],
    ['Scrolled 90% of it', scroll90],
    ['Tried chapter 1', get('sample_click')],
    ['Heard chapter 1', get('audio_play', '1')],
    ['Listened to the end of ch 1', rows.filter((r) => r.event === 'audio_progress' && r.label === '1').length ? get('audio_progress', '1') : 0],
    ['Tapped "Hook the Experience" (hero pill)', get('hook_click') + rows.filter((r) => r.event === 'buy_click' && /:pill$/.test(r.label || '')).reduce((a, r) => a + Number(r.n), 0)],
    ['Saw the offer card', cardSeen],
    ['Saw the offer card\'s buy buttons', cardBtnSeen],
    ['Tapped a Buy button, the pill included (opens the sheet)', get('buy_click')],
    ['Switched on the Full Boat bonus', boatOn],
    ['Continued to checkout, one reader ($24.99)', get('confirm_go')],
    ['Continued to checkout, Full Boat ($39.99)', get('crew_click')],
    ['Closed the sheet', get('confirm_close')],
    ['Came back from checkout', get('checkout_return')],
    ['Bought (Worker count)', get('purchase')],
    ['Mission 1 done', get('mission_complete', 'm01')],
    ['Snook badge (m06)', get('badge_earned', 'snook')],
    ['Tarpon badge (m19)', get('badge_earned', 'tarpon')],
    ['Mission 23 done', get('mission_complete', 'm23')],
    ['License printed', get('license_print')],
  ];
  console.log(`Funnel, last ${days} days${own ? ' (including own traffic)' : ''}`);
  for (const [k, n] of steps) console.log(`  ${String(n).padStart(6)}  ${k}`);
} else {
  const rows = await sql(`SELECT blob1 AS event, blob2 AS label, blob3 AS campaign, SUM(_sample_interval) AS n, SUM(_sample_interval * double2) AS total FROM lostmans_events WHERE ${where} GROUP BY event, label, campaign ORDER BY event, n DESC FORMAT JSON`);
  console.log(`Events, last ${days} days${own ? ' (including own traffic)' : ''}`);
  if (!rows.length) console.log('  (none yet)');
  for (const r of rows) console.log(`  ${String(r.n).padStart(6)}  ${r.event}${r.label ? ' · ' + r.label : ''}${r.campaign ? ' · from ' + r.campaign : ''}${Number(r.total) ? ' · Σvalue ' + r.total : ''}`);
}
