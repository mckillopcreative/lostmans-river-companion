// api.lostmansriver.com: the Lostman's River Worker (docs/LAUNCH-FLOW.md).
//
// The purchase is a key, not an account. Stripe's checkout.session.completed webhook (or the
// buyer's return to /app/?session_id=…) creates one random key, stores the parent's email
// against it, and emails the start link. Whoever opens /start/#<key> is in; their missions and
// badges sync under the key. Nothing about the child is stored here.
//
// Routes
//   POST /ev                    analytics counter (allow-listed events, Analytics Engine)
//   POST /stripe/webhook        Stripe → key + welcome email
//   GET  /session/:id           the key for a finished checkout (the welcome page polls this)
//   GET  /key/:key              is this key valid? (and does it hold the Wild Florida add-on)
//   GET|PUT /progress/:key      the reader's missions, field sign-offs, badges, start date
//   POST /restore               {email} → re-send the link (same answer whether or not it exists)
//   POST /pass                  {code, email?} → the book's Crew Pass: five reader keys with Wild Florida (the Amazon gift edition)
//   GET  /audio/:key/ch-NN.mp3  chapters 2–23 from R2, with Range support (and tm-NN.mp3, Training Manual lessons 2–15)
//   GET  /guide/:key/matts-fishing-journal.pdf  the ready-made journal PDF from R2
//   GET  /text/:key/ch-NN.json  chapters 2–23's text from R2 (text/), from READER_OPENS only
//   GET  /qr/:key.png           the start-link QR code for the email
//   POST /admin/issue           {email, note?, send?} with x-admin-key: comps, reviewers, tests
//   POST /waitlist              {email, adult: true, page?, src?} → on the opening-day list + one confirmation
//   GET  /waitlist/leave?e&t    signed one-click removal
//   GET  /admin/waitlist        the list, with x-admin-key
//   POST /admin/send-opening    {limit?|dry?|to?|template?} with x-admin-key: an email to the list, once each per template
//                               (template "opening", the default, or "news": the holiday news email; buyers are skipped for "news")
//   POST /admin/meta-test       {test_code} with x-admin-key: a pretend purchase to Meta's Test events
//
// KV (binding LR): k:<key> → {email, created, session, comp, wild}; e:<email> → key;
// s:<session> → key; p:<key> → progress; rl:<email> → restore count (1 h TTL);
// w:<email> → {created, page, src} (waitlist); rlw:<ip> → waitlist signups this hour
// bp:<email> → the crew a pass already opened for that email; rlp:<ip> → wrong pass codes this
// hour; bpd:<ip>:<day> and bpd:all:<day> → crews opened today (per address, and in all)
import { EVENTS } from '../../src/lib/events.mjs';
import { qrPng } from './qr.js';
import { welcomeEmail, waitlistEmail, openingEmail, offerEmail, giftEmail, crewEmail, wildEmail, newsEmail } from './email.js';
import { reportPurchase, reportCheckout, reportAmazonTap, fbcFrom, srcFrom } from './meta.js';
import { handleEmail } from './inbox.js';
import { isAnglers, anglersOrder, anglersRoute } from './anglers.js';
import { storiesRoute } from './stories.js';

const ORIGINS = [/^https:\/\/(www\.)?lostmansriver\.com$/, /^http:\/\/localhost(:\d+)?$/, /^http:\/\/127\.0\.0\.1(:\d+)?$/];
const KEY_RE = /^[A-HJ-NP-Za-km-z2-9]{24}$/; // no 0/O/1/I/l, so it survives being read aloud or retyped
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const BADGES = new Set(['snook', 'tarpon', 'captain']);
const FROM = { email: 'help@lostmansriver.com', name: 'Lostman’s River' };
// where a one-line note goes for every sale (the author's own inbox)
const NOTIFY = 'mckillopx3@gmail.com';
// KDP released the ebook from Select early (author, 2026-11-02, confirmed on the KDP bookshelf),
// so the reader is open; the date stays as a switch.
const READER_OPENS = '2026-11-02T00:00:00Z';

const clean = (s, n = 40) => String(s ?? '').replace(/[^\w .:/-]/g, '').slice(0, n);
const normEmail = (e) => String(e || '').trim().toLowerCase();
const okEmail = (e) => /^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/i.test(e);

function newKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join('');
}

function corsFor(request) {
  const origin = request.headers.get('origin') || '';
  return ORIGINS.some((re) => re.test(origin)) ? { 'access-control-allow-origin': origin, vary: 'origin' } : {};
}
const json = (data, status, cors) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...cors } });

// ---------- keys ----------
async function issueKey(env, { email, session = null, comp = false, note = '', wild = false }) {
  if (session) {
    const existing = await env.LR.get(`s:${session}`);
    if (existing) return { key: existing, created: false };
  }
  const key = newKey();
  const rec = { email: normEmail(email), created: new Date().toISOString(), session, comp, note: clean(note, 80), ...(wild ? { wild: true } : {}) };
  await env.LR.put(`k:${key}`, JSON.stringify(rec));
  if (rec.email) await env.LR.put(`e:${rec.email}`, key);
  if (session) await env.LR.put(`s:${session}`, key);
  return { key, created: true };
}
const getKey = async (env, key) => (KEY_RE.test(key) ? JSON.parse((await env.LR.get(`k:${key}`)) || 'null') : null);

// ---------- Wild Florida, the add-on (2026-11-16) ----------
// A key holds it when it was bought with the purchase (wild: true on the record), when it is a
// comp, or when the key is older than WILD_SINCE: Wild Florida was part of the Experience for the
// hours before it became an add-on, and nobody who bought then loses it.
// 2026-11-27: with WILD_INCLUDED = "1" it comes with every Experience, so every valid key holds it.
const wildIncluded = (env) => env.WILD_INCLUDED === '1';
const hasWild = (env, rec) => !!rec && (wildIncluded(env) || !!rec.wild || !!rec.comp || (!!env.WILD_SINCE && String(rec.created || '') < env.WILD_SINCE));
/** Every key from the same purchase as this one: the buyer's and the gift or crew keys. */
async function boatKeys(env, key) {
  const rec = await getKey(env, key);
  const out = new Set([key]);
  const base = String(rec?.session || '').split(':')[0];
  if (/^cs_/.test(base)) {
    const own = await env.LR.get(`s:${base}`);
    if (own) out.add(own);
    for (let i = 1; i <= 9; i++) {
      const g = await env.LR.get(`s:${base}:gift${i > 1 ? i : ''}`);
      if (!g) break;
      out.add(g);
    }
  }
  return [...out];
}
/** The $9.99 Wild Florida link bought on its own, by a family that already has the Experience.
 *  The page sends the reader's key in client_reference_id ("wild_<key>"); the email is the
 *  fallback. It unlocks every key from that purchase: one add-on covers the whole boat. */
async function addWild(env, session, ctx) {
  const done = await env.LR.get(`s:${session.id}`);
  if (done) return done;
  const email = normEmail(session.customer_details?.email || session.customer_email || '');
  const m = /^wild_([A-Za-z0-9]{24})$/.exec(session.client_reference_id || '');
  let key = m && (await getKey(env, m[1])) ? m[1] : null;
  if (!key && email) key = await env.LR.get(`e:${email}`);
  const cur = String(session.currency || 'usd').toLowerCase();
  const paid = `${cur === 'usd' ? '$' : cur.toUpperCase() + ' '}${((Number(session.amount_total) || 0) / 100).toFixed(2)}`;
  if (!key) {
    // paid, but nothing to attach it to: tell the author so it can be fixed by hand or refunded
    ctx?.waitUntil(
      sendMail(env, NOTIFY, {
        subject: 'Lostman’s River: Wild Florida add-on paid, NO KEY FOUND',
        text: `${paid} · ${email || 'no email'} · Stripe session ${session.id}\nNo purchase key came with the checkout and none is stored under that email. Find their purchase and switch Wild Florida on by hand, or refund it.`,
        html: `<p><strong>Wild Florida add-on paid, no key found.</strong></p><p>${paid} · ${email || 'no email'} · Stripe session ${session.id}</p><p>No purchase key came with the checkout and none is stored under that email. Find their purchase and switch Wild Florida on by hand, or refund it.</p>`,
      }),
    );
    return null;
  }
  const keys = await boatKeys(env, key);
  for (const k of keys) {
    const rec = await getKey(env, k);
    if (rec && !rec.wild) await env.LR.put(`k:${k}`, JSON.stringify({ ...rec, wild: true, wildSession: session.id }));
  }
  await env.LR.put(`s:${session.id}`, key);
  env.EVENTS?.writeDataPoint({ indexes: ['wild_sale'], blobs: ['wild_sale', 'upgrade', 'upgrade', ''], doubles: [1, (Number(session.amount_total) || 0) / 100] });
  if (email) ctx?.waitUntil(sendMail(env, email, wildEmail(keys.length)));
  ctx?.waitUntil(
    sendMail(env, NOTIFY, {
      subject: `Lostman’s River sale: ${paid} (Wild Florida add-on)`,
      text: `Wild Florida added to an earlier purchase.\n${paid} · ${email || 'no email on the session'} · ${keys.length} key${keys.length > 1 ? 's' : ''} unlocked · Stripe session ${session.id}`,
      html: `<p><strong>Wild Florida added to an earlier purchase.</strong></p><p>${paid} · ${email || 'no email on the session'} · ${keys.length} key${keys.length > 1 ? 's' : ''} unlocked · Stripe session ${session.id}</p>`,
    }),
  );
  return key;
}

const sendWelcome = (env, email, key, opts) => sendMail(env, email, welcomeEmail(key, opts));

async function sendMail(env, email, m) {
  // Resend (the author's existing account; free tier 3,000/month) when its key is set
  if (env.RESEND_API_KEY) {
    try {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ from: `${FROM.name} <${FROM.email}>`, to: [email], reply_to: FROM.email, subject: m.subject, html: m.html, text: m.text }),
      });
      const j = await r.json().catch(() => ({}));
      return r.ok ? { sent: true, id: j.id, via: 'resend' } : { sent: false, why: `resend ${r.status}: ${String(j.message || '').slice(0, 120)}` };
    } catch (e) {
      return { sent: false, why: `resend: ${String(e.message || e).slice(0, 120)}` };
    }
  }
  // Cloudflare Email Sending (needs Workers Paid) as the fallback
  if (!env.EMAIL) return { sent: false, why: 'no email provider: set RESEND_API_KEY' };
  try {
    const r = await env.EMAIL.send({ from: FROM, to: email, replyTo: FROM.email, subject: m.subject, html: m.html, text: m.text });
    return { sent: true, id: r?.messageId };
  } catch (e) {
    return { sent: false, why: `${e.code || 'error'}: ${String(e.message || e).slice(0, 120)}` };
  }
}

// ---------- Stripe ----------
async function verifyStripe(request, secret) {
  const sig = request.headers.get('stripe-signature') || '';
  const body = await request.text();
  const parts = Object.fromEntries(sig.split(',').map((kv) => kv.split('=')).filter((a) => a.length === 2).map(([k, v]) => [k, v]));
  const t = parts.t;
  const v1s = sig.split(',').filter((s) => s.startsWith('v1=')).map((s) => s.slice(3));
  if (!t || !v1s.length || Math.abs(Date.now() / 1000 - Number(t)) > 600) return null;
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(`${t}.${body}`)));
  const hex = Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
  // constant-time compare against each v1
  const ok = v1s.some((v) => v.length === hex.length && [...v].reduce((a, c, i) => a | (c.charCodeAt(0) ^ hex.charCodeAt(i)), 0) === 0);
  return ok ? JSON.parse(body) : null;
}

/** What came with this checkout beyond the buyer's own Experience: how many gift Experiences (0
 *  for a plain single) and whether the Wild Florida add-on is in it. Reads the line items
 *  from Stripe: a $24.99 Experience counts once per unit, the $34.99 pair twice, the $9.99 add-on
 *  once; everything beyond the buyer's own is a gift. Prices are matched in USD cents on the price
 *  itself, so Adaptive Pricing (Canadians paying CAD) doesn't confuse it. Capped at 5. The Wild
 *  Florida add-on (WILD_PRODUCT; links WILD_LINK and WILD_CREW_LINK) is not a reader: it is never
 *  counted as a gift, and it marks every key of the purchase. */
async function orderOf(env, session) {
  const { gifts: paid, wild } = await paidOrder(env, session);
  // Holiday "buy one, give one" (John, 2026-11-16): until BOGO_UNTIL a purchase that paid for one
  // reader also gets one Experience to give. A pair or a crew already has its extra keys.
  const bogo = !!env.BOGO_UNTIL && Date.now() < Date.parse(env.BOGO_UNTIL) && (Number(session.amount_subtotal) || 0) > 0;
  return { gifts: paid === 0 && bogo ? 1 : paid, wild };
}
async function paidOrder(env, session) {
  const sub = Number(session.amount_subtotal) || 0;
  const usd = String(session.currency || 'usd').toLowerCase() === 'usd';
  const link = session.payment_link || '';
  const isPairLink = !!env.PAIR_LINK && link === env.PAIR_LINK;
  const isCrewLink = !!link && [env.CREW_LINK, env.WILD_CREW_LINK].filter(Boolean).includes(link);
  const wildLink = !!link && [env.WILD_LINK, env.WILD_CREW_LINK].filter(Boolean).includes(link);
  let wild = wildLink;
  if (env.STRIPE_SECRET_KEY && session.id && (isPairLink || isCrewLink || wildLink || !usd || sub > 2499)) {
    try {
      const r = await fetch(`https://api.stripe.com/v1/checkout/sessions/${session.id}/line_items?limit=20`, { headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } });
      if (r.ok) {
        let n = 0;
        for (const li of (await r.json()).data || []) {
          const unit = Number(li.price?.unit_amount) || 0;
          const q = Math.max(1, Number(li.quantity) || 1);
          // $39.99 Full Crew = five readers, but only on the crew product (the signed paperback is
          // also $39.99 and must stay one); $34.99 pair = two; everything else (the $29.99 and old
          // $24.99 single, the $9.99 add-on) = one each
          const prod = typeof li.price?.product === 'string' ? li.price.product : li.price?.product?.id;
          if (env.WILD_PRODUCT && prod === env.WILD_PRODUCT) {
            wild = true; // the add-on: not a reader
            continue;
          }
          const crew = unit === 3999 && (env.CREW_PRODUCT ? prod === env.CREW_PRODUCT : isCrewLink);
          n += crew ? 5 * q : unit === 3499 ? 2 * q : q;
        }
        return { gifts: Math.max(0, Math.min(9, n - 1)), wild };
      }
    } catch {}
  }
  // Stripe unreachable: fall back on the link and the USD subtotal (less the add-on's $9.99)
  if (isCrewLink) return { gifts: 4, wild };
  if (isPairLink) return { gifts: 1, wild };
  if (usd && sub - (wild ? 999 : 0) >= 3498) return { gifts: 1, wild };
  return { gifts: 0, wild };
}

/** A US billing address in South Carolina: the state when a wallet gives one, else a 290–299 ZIP. */
export function isSouthCarolina(a) {
  if (!a) return false;
  const country = String(a.country || '').toUpperCase();
  if (country && country !== 'US') return false;
  if (String(a.state || '').toUpperCase() === 'SC') return true;
  return /^29\d/.test(String(a.postal_code || '').trim());
}

async function fulfil(env, session, ctx) {
  // 'no_payment_required' on a COMPLETED checkout covers an order that came to $0 (a 100%-off
  // code), should Stripe label it that way; an open checkout is never fulfilled
  const settled = session?.payment_status === 'paid' || (session?.payment_status === 'no_payment_required' && session?.status === 'complete');
  if (!session || !settled) return null;
  // the Anglers Edition (a printed book, worker/src/anglers.js): an order code, never a reader key
  if (isAnglers(env, session)) return anglersOrder(env, session, ctx, { sendMail, notify: NOTIFY });
  // Wild Florida bought on its own, for a purchase that already exists: no new key
  if (env.WILD_ADD_LINK && session.payment_link === env.WILD_ADD_LINK) return addWild(env, session, ctx);
  const email = session.customer_details?.email || session.customer_email || '';
  // Gift Experiences: "Keep one, give one" ($34.99), the $9.99 "gift a second Experience" add-on
  // at checkout, or a quantity of 2+. Gift keys are issued first, so they already exist by the
  // time the welcome page sees the buyer's own key. They carry no email (restore by email finds
  // the buyer's key); each gift email goes to the buyer to pass on.
  // the Wild Florida add-on covers every seat in the boat: the buyer's key and each gift or crew key
  // paidWild = the $9.99 add-on is on this order (counted and named in the sale alert);
  // wild = these keys get Wild Florida, paid for or included
  const { gifts, wild: paidWild } = await orderOf(env, session);
  const wild = paidWild || wildIncluded(env);
  const pair = gifts > 0;
  const giftKeys = [];
  for (let i = 0; i < gifts; i++) giftKeys.push(await issueKey(env, { email: '', session: `${session.id}:gift${i ? i + 1 : ''}`, note: 'gift', wild }));
  const { key, created } = await issueKey(env, { email, session: session.id, wild });
  // one email for the whole crew; the single-gift email for an older one-extra purchase
  const freshGifts = giftKeys.filter((g) => g.created).map((g) => g.key);
  if (freshGifts.length && email)
    ctx?.waitUntil(sendMail(env, email, giftKeys.length > 1 ? crewEmail(giftKeys.map((g) => g.key)) : giftEmail(freshGifts[0])));
  if (created && email) await sendWelcome(env, email, key, { gift: giftKeys.length === 1, wild });
  if (created) {
    // count the sale under the campaign that brought it (the code rode through Stripe in
    // client_reference_id); a Meta click with no code counts as "meta", the rest as "direct"
    const ref = session.client_reference_id || '';
    const src = srcFrom(ref) || (fbcFrom(ref) ? 'meta' : 'direct');
    env.EVENTS?.writeDataPoint({ indexes: ['purchase'], blobs: ['purchase', src, src, ''], doubles: [1, (Number(session.amount_total) || 0) / 100] });
    if (paidWild) env.EVENTS?.writeDataPoint({ indexes: ['wild_sale'], blobs: ['wild_sale', src, src, ''], doubles: [1, 9.99] });
    // and tell the author: one short email per sale (the buyer's address is the seller's to see)
    // the amount in the currency the buyer paid (Canadians pay CAD through Adaptive Pricing)
    const cur = String(session.currency || 'usd').toLowerCase();
    const usd = `${cur === 'usd' ? '$' : cur === 'cad' ? 'CA$' : cur.toUpperCase() + ' '}${((Number(session.amount_total) || 0) / 100).toFixed(2)}`;
    const when = new Date().toLocaleString('en-US', { timeZone: 'America/New_York' });
    const line = `${usd} · ${email || 'no email on the session'} · from ${src} · ${when} ET${gifts >= 4 ? ` · FULL CREW (${gifts + 1} readers)` : pair ? ` · PLUS ${gifts} GIFT EXPERIENCE${gifts > 1 ? 'S' : ''} (${gifts + 1} keys)` : ''}${paidWild ? ' · + WILD FLORIDA ADD-ON' : ''}`;
    // South Carolina buyers: checkout no longer collects tax (2026-11-12, John: no address forms;
    // he remits SC sales tax himself), so flag them from the ZIP or wallet address Stripe has
    const sc = isSouthCarolina(session.customer_details?.address);
    if (sc) env.EVENTS?.writeDataPoint({ indexes: ['sc_sale'], blobs: ['sc_sale', src, src, ''], doubles: [1, (Number(session.amount_total) || 0) / 100] });
    const scNote = sc ? `SOUTH CAROLINA buyer (ZIP ${session.customer_details?.address?.postal_code || '?'}): no tax was charged, so set aside SC sales tax on this sale.` : '';
    ctx?.waitUntil(
      sendMail(env, NOTIFY, {
        subject: `${sc ? '[SC tax] ' : ''}Lostman’s River sale: ${usd} (${src})`,
        text: `New purchase.\n${line}\n${scNote ? `\n${scNote}\n` : ''}\nKey issued and welcome email sent. Stripe session ${session.id}.`,
        html: `<p><strong>New purchase.</strong></p><p>${line}</p>${scNote ? `<p><strong>${scNote}</strong></p>` : ''}<p>Key issued and welcome email sent. Stripe session ${session.id}.</p>`,
      }),
    );
    // tell Meta about a purchase that began with an ad click (worker/src/meta.js); after the reply
    ctx?.waitUntil(reportPurchase(env, session));
  }
  return key;
}

// ---------- waitlist ----------
// The signed "take me off the list" token, so nobody can remove someone else's address.
async function leaveToken(env, email) {
  const secret = env.WAITLIST_SECRET || env.ADMIN_KEY || '';
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(`leave:${email}`)));
  return Array.from(mac.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
}
const leaveLink = async (env, email) => `https://api.lostmansriver.com/waitlist/leave?e=${encodeURIComponent(email)}&t=${await leaveToken(env, email)}`;
const page = (title, body) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="margin:0;background:#f6f1e7;font-family:Georgia,serif;color:#1f2a2e"><div style="max-width:520px;margin:12vh auto;padding:0 16px"><h1 style="color:#2f5d50">${title}</h1><p style="font-size:18px;line-height:1.5">${body}</p><p><a style="color:#2a7f8e" href="https://lostmansriver.com/">lostmansriver.com</a></p></div>`,
    { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } }
  );

// ---------- progress ----------
function cleanProgress(p) {
  const missions = {};
  for (const id of Object.keys(p?.missions || {})) if (/^m\d{2}$/.test(id)) missions[id] = true;
  const field = {};
  for (const [id, d] of Object.entries(p?.field || {})) if (/^m\d{2}$/.test(id) && /^\d{4}-\d{2}-\d{2}$/.test(d)) field[id] = d;
  const badges = (Array.isArray(p?.badges) ? p.badges : []).filter((b) => BADGES.has(b));
  const started = /^\d{4}-\d{2}-\d{2}$/.test(p?.started || '') ? p.started : '';
  return { missions, field, badges: [...new Set(badges)], started, updated: new Date().toISOString() };
}

// field sign-offs from two devices: keep every one, the earlier date when both have it
function mergeField(a = {}, b = {}) {
  const out = { ...a };
  for (const [id, d] of Object.entries(b)) if (!out[id] || d < out[id]) out[id] = d;
  return out;
}

// ---------- audio ----------
async function audio(request, env, key, file, cors) {
  if (!(await getKey(env, key))) return new Response('not found', { status: 404, headers: cors });
  // chapters 2–23 of the book, and lessons 2–15 of the Training Manual (tm-NN; lesson 1 is a public file)
  if (!/^(ch-(0[2-9]|1\d|2[0-3])|tm-(0[2-9]|1[0-5]))\.mp3$/.test(file)) return new Response('not found', { status: 404, headers: cors });
  if (!env.AUDIO) return new Response('audio storage not set up yet', { status: 503, headers: cors });
  const range = request.headers.get('range');
  let obj;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    const head = await env.AUDIO.head(file);
    if (!head) return new Response('not found', { status: 404, headers: cors });
    const size = head.size;
    let start = m && m[1] ? Number(m[1]) : 0;
    let end = m && m[2] ? Number(m[2]) : size - 1;
    if (m && !m[1] && m[2]) (start = size - Number(m[2])), (end = size - 1);
    end = Math.min(end, size - 1);
    obj = await env.AUDIO.get(file, { range: { offset: start, length: end - start + 1 } });
    return new Response(obj.body, { status: 206, headers: { 'content-type': 'audio/mpeg', 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1), 'cache-control': 'private, max-age=86400', ...cors } });
  }
  obj = await env.AUDIO.get(file);
  if (!obj) return new Response('not found', { status: 404, headers: cors });
  return new Response(obj.body, { headers: { 'content-type': 'audio/mpeg', 'accept-ranges': 'bytes', 'content-length': String(obj.size), 'cache-control': 'private, max-age=86400', ...cors } });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const cors = corsFor(request);
    if (request.method === 'OPTIONS')
      return new Response(null, { status: 204, headers: { ...cors, 'access-control-allow-methods': 'GET, PUT, POST', 'access-control-allow-headers': 'content-type, range', 'access-control-max-age': '86400' } });

    // ---- analytics ----
    if (path === '/ev') {
      if (request.method !== 'POST' || !cors['access-control-allow-origin']) return new Response(null, { status: 204, headers: cors });
      let body;
      try {
        const text = await request.text();
        if (text.length > 500) return new Response(null, { status: 204, headers: cors });
        body = JSON.parse(text);
      } catch {
        return new Response(null, { status: 204, headers: cors });
      }
      const name = clean(body?.n, 32);
      if (!Object.hasOwn(EVENTS, name)) return new Response(null, { status: 204, headers: cors });
      const spec = EVENTS[name];
      env.EVENTS?.writeDataPoint({
        indexes: [name],
        blobs: [name, spec.label ? clean(body.l) : '', clean(body.s, 32), body.o ? 'own' : ''],
        doubles: [1, spec.value ? Math.max(-1e6, Math.min(1e6, Number(body.v) || 0)) : 0],
      });
      // the checkout hand-off from an ad click: tell Meta from the server too (worker/src/meta.js)
      if (body.h && !body.o && (name === 'buy_click' || name === 'confirm_go' || name === 'pair_click' || name === 'crew_click' || name === 'anglers_buy'))
        ctx.waitUntil(reportCheckout(env, { ref: String(body.f || ''), eventId: String(body.e || ''), value: name === 'anglers_buy' ? 129 : name === 'crew_click' ? 39.99 : name === 'pair_click' ? 34.99 : 14.99, ip: request.headers.get('cf-connecting-ip') || '', ua: request.headers.get('user-agent') || '' }));
      // a tap to Amazon from an ad click (2026-12-07): AddToCart to Meta from the server, same id as the pixel's
      if (body.h && !body.o && name === 'amazon_click')
        ctx.waitUntil(reportAmazonTap(env, { ref: String(body.f || ''), eventId: String(body.e || ''), label: clean(body.l), ip: request.headers.get('cf-connecting-ip') || '', ua: request.headers.get('user-agent') || '' }));
      return new Response(null, { status: 204, headers: cors });
    }

    // ---- Stripe webhook ----
    if (path === '/stripe/webhook' && request.method === 'POST') {
      if (!env.STRIPE_WEBHOOK_SECRET) return new Response('webhook secret not set', { status: 503 });
      const event = await verifyStripe(request, env.STRIPE_WEBHOOK_SECRET);
      if (!event) return new Response('bad signature', { status: 400 });
      if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') await fulfil(env, event.data?.object, ctx);
      return new Response('ok');
    }

    // ---- the Anglers Edition: orders, photo uploads, the author's admin view (worker/src/anglers.js) ----
    if (path.startsWith('/anglers/') || path.startsWith('/admin/anglers')) {
      const r = await anglersRoute(request, env, ctx, path, { json, cors, sendMail, notify: NOTIFY, fulfil });
      if (r) return r;
    }

    // ---- voice stories: the code beside each photo in an Anglers Edition (worker/src/stories.js) ----
    if (path.startsWith('/stories/') || path.startsWith('/admin/stories')) {
      const r = await storiesRoute(request, env, ctx, path, { json, cors });
      if (r) return r;
    }

    // ---- the welcome page asks for its key ----
    let m;
    if ((m = /^\/session\/(cs_[A-Za-z0-9_]{10,200})$/.exec(path))) {
      let key = await env.LR.get(`s:${m[1]}`);
      // the webhook may be a few seconds behind the buyer; ask Stripe directly if we can
      if (!key && env.STRIPE_SECRET_KEY) {
        const r = await fetch(`https://api.stripe.com/v1/checkout/sessions/${m[1]}`, { headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } });
        if (r.ok) {
          const s = await r.json();
          if (!isAnglers(env, s)) key = await fulfil(env, s, ctx);
        }
      }
      // the crew's other links (s:<cs>:gift, :gift2 …), for the welcome page
      const gifts = [];
      if (key)
        for (let i = 1; i <= 9; i++) {
          const g = await env.LR.get(`s:${m[1]}:gift${i > 1 ? i : ''}`);
          if (!g) break;
          gifts.push(g);
        }
      const wild = key && hasWild(env, await getKey(env, key)) ? { wild: true } : {};
      return key ? json(gifts.length ? { key, gift: gifts[0], gifts, ...wild } : { key, ...wild }, 200, cors) : json({ pending: true }, 202, cors);
    }

    if ((m = /^\/key\/([A-Za-z0-9]+)$/.exec(path))) {
      const rec = await getKey(env, m[1]);
      return rec ? json({ ok: true, since: rec.created.slice(0, 10), wild: hasWild(env, rec) }, 200, cors) : json({ ok: false }, 404, cors);
    }

    if ((m = /^\/progress\/([A-Za-z0-9]+)$/.exec(path))) {
      if (!(await getKey(env, m[1]))) return json({ ok: false }, 404, cors);
      if (request.method === 'GET') return json(JSON.parse((await env.LR.get(`p:${m[1]}`)) || '{}'), 200, cors);
      if (request.method === 'PUT') {
        const text = await request.text();
        if (text.length > 8000) return json({ ok: false }, 413, cors);
        let incoming;
        try {
          incoming = JSON.parse(text);
        } catch {
          return json({ ok: false }, 400, cors);
        }
        // merge, never lose a mission: two devices can both be playing
        const prev = JSON.parse((await env.LR.get(`p:${m[1]}`)) || '{}');
        const merged = cleanProgress({
          missions: { ...(prev.missions || {}), ...(incoming.missions || {}) },
          field: mergeField(prev.field, incoming.field),
          badges: [...(prev.badges || []), ...(incoming.badges || [])],
          started: [prev.started, incoming.started].filter(Boolean).sort()[0] || '',
        });
        await env.LR.put(`p:${m[1]}`, JSON.stringify(merged));
        return json(merged, 200, cors);
      }
    }

    if (path === '/restore' && request.method === 'POST') {
      const same = json({ ok: true, message: 'If that email bought the Experience, the link is on its way.' }, 200, cors);
      let email;
      try {
        email = normEmail((await request.json()).email);
      } catch {
        return same;
      }
      if (!okEmail(email)) return same;
      const n = Number((await env.LR.get(`rl:${email}`)) || 0);
      if (n >= 3) return same;
      await env.LR.put(`rl:${email}`, String(n + 1), { expirationTtl: 3600 });
      const key = await env.LR.get(`e:${email}`);
      if (key) {
        const rec = await getKey(env, key);
        await sendWelcome(env, email, key, { resend: true, wild: hasWild(env, rec) });
        // the Experience(s) that came with that purchase to give away (buy one, give one; a crew):
        // they carry no email of their own, so this is the only way to get a lost one back
        const gifts = [];
        if (rec?.session)
          for (let i = 1; i <= 9; i++) {
            const g = await env.LR.get(`s:${rec.session}:gift${i > 1 ? i : ''}`);
            if (!g) break;
            gifts.push(g);
          }
        if (gifts.length) ctx?.waitUntil(sendMail(env, email, gifts.length > 1 ? crewEmail(gifts) : giftEmail(gifts[0])));
      }
      return same;
    }

    // ---- the Crew Pass (2026-11-20): the Amazon gift edition's last page carries one pass code ----
    // KDP prints every copy the same, so the code is shared by every book; what keeps it honest is
    // small: wrong guesses are limited, one address opens at most three crews a day, there is a
    // daily ceiling (BOOK_PASS_DAILY), and the author gets a line for every crew opened. The keys
    // are made the way a Full Crew purchase makes them (s:<id>, s:<id>:gift…), under an id that
    // starts cs_book_, so the welcome page, /restore and the gift cards all work unchanged.
    if (path === '/pass' && request.method === 'POST') {
      const passes = String(env.BOOK_PASS || '').split(',').map((s) => s.toUpperCase().replace(/[^A-Z0-9]/g, '')).filter(Boolean);
      if (!passes.length) return json({ ok: false, why: 'closed' }, 503, cors);
      const ip = request.headers.get('cf-connecting-ip') || 'unknown';
      const wrong = Number((await env.LR.get(`rlp:${ip}`)) || 0);
      if (wrong >= 10) return json({ ok: false, why: 'slow' }, 429, cors);
      let b;
      try {
        b = await request.json();
      } catch {
        return json({ ok: false, why: 'code' }, 400, cors);
      }
      const code = String(b.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 40);
      if (!passes.includes(code)) {
        await env.LR.put(`rlp:${ip}`, String(wrong + 1), { expirationTtl: 3600 });
        return json({ ok: false, why: 'code' }, 403, cors);
      }
      const email = normEmail(b.email);
      if (email && !okEmail(email)) return json({ ok: false, why: 'email' }, 400, cors);
      // the same email gets the same crew back, however often it asks
      const before = email ? await env.LR.get(`bp:${email}`) : null;
      if (before) return json({ ok: true, session: before, again: true }, 200, cors);
      const day = new Date().toISOString().slice(0, 10);
      const mine = Number((await env.LR.get(`bpd:${ip}:${day}`)) || 0);
      const all = Number((await env.LR.get(`bpd:all:${day}`)) || 0);
      const ceiling = Number(env.BOOK_PASS_DAILY) || 60;
      if (mine >= 3 || all >= ceiling) {
        if (all >= ceiling && all === ceiling) {
          await env.LR.put(`bpd:all:${day}`, String(all + 1), { expirationTtl: 172800 });
          ctx?.waitUntil(sendMail(env, NOTIFY, { subject: 'Lostman’s River: Crew Pass daily ceiling reached', text: `${ceiling} crews were opened with the book's pass code today, so the page is asking people to write to help@ until tomorrow. If that is real demand, raise BOOK_PASS_DAILY in worker/wrangler.toml; if not, the code may have been shared: change BOOK_PASS.`, html: `<p><strong>Crew Pass daily ceiling reached.</strong></p><p>${ceiling} crews were opened with the book's pass code today, so the page is asking people to write to help@ until tomorrow. If that is real demand, raise BOOK_PASS_DAILY in worker/wrangler.toml; if not, the code may have been shared: change BOOK_PASS.</p>` }));
        }
        return json({ ok: false, why: 'limit' }, 429, cors);
      }
      const session = `cs_book_${newKey()}`;
      const crew = [];
      for (let i = 0; i < 4; i++) crew.push((await issueKey(env, { email: '', session: `${session}:gift${i ? i + 1 : ''}`, note: 'book pass crew', wild: true })).key);
      const { key } = await issueKey(env, { email, session, note: 'book pass', wild: true });
      await env.LR.put(`bpd:${ip}:${day}`, String(mine + 1), { expirationTtl: 172800 });
      await env.LR.put(`bpd:all:${day}`, String(all + 1), { expirationTtl: 172800 });
      if (email) {
        await env.LR.put(`bp:${email}`, session);
        ctx?.waitUntil(sendWelcome(env, email, key, { wild: true }));
        ctx?.waitUntil(sendMail(env, email, crewEmail(crew)));
      }
      const own = !!b.own;
      env.EVENTS?.writeDataPoint({ indexes: ['book_pass'], blobs: ['book_pass', 'book', 'book', own ? 'own' : ''], doubles: [1, 0] });
      if (!own) {
        const when = new Date().toLocaleString('en-US', { timeZone: 'America/New_York' });
        ctx?.waitUntil(
          sendMail(env, NOTIFY, {
            subject: 'Lostman’s River: a book’s Crew Pass was opened',
            text: `A reader with the Amazon gift edition opened their crew (five readers, Wild Florida included).\n${email || 'no email left'} · ${when} ET · crew number ${all + 1} today`,
            html: `<p><strong>A book’s Crew Pass was opened.</strong></p><p>Five readers, Wild Florida included.</p><p>${email || 'no email left'} · ${when} ET · crew number ${all + 1} today</p>`,
          }),
        );
      }
      return json({ ok: true, session }, 200, cors);
    }

    // ---- waitlist (before opening day) ----
    if (path === '/waitlist' && request.method === 'POST') {
      const same = json({ ok: true }, 200, cors);
      let b;
      try {
        b = await request.json();
      } catch {
        return json({ ok: false }, 400, cors);
      }
      const email = normEmail(b.email);
      if (!okEmail(email)) return json({ ok: false, why: 'email' }, 400, cors);
      if (b.adult !== true) return json({ ok: false, why: 'adult' }, 400, cors);
      // a few signups an hour per address is plenty for a family; stops anyone using us to mail strangers
      const ip = request.headers.get('cf-connecting-ip') || 'x';
      const n = Number((await env.LR.get(`rlw:${ip}`)) || 0);
      if (n >= 8) return same;
      await env.LR.put(`rlw:${ip}`, String(n + 1), { expirationTtl: 3600 });
      if (await env.LR.get(`w:${email}`)) return same; // already on it: no second email
      const meta = { created: new Date().toISOString(), page: clean(b.page, 40), src: clean(b.src, 40) };
      await env.LR.put(`w:${email}`, JSON.stringify(meta), { metadata: meta });
      // answer the page now; the confirmation goes out after the reply
      ctx.waitUntil(leaveLink(env, email).then((l) => sendMail(env, email, waitlistEmail(l))));
      return same;
    }

    // the holiday promo code list: same store (w:<email>, kind "offer") and leave link as the
    // waitlist, but the reply email carries the code
    if (path === '/offer' && request.method === 'POST') {
      const same = json({ ok: true }, 200, cors);
      let b;
      try {
        b = await request.json();
      } catch {
        return json({ ok: false }, 400, cors);
      }
      const email = normEmail(b.email);
      if (!okEmail(email)) return json({ ok: false, why: 'email' }, 400, cors);
      if (b.adult !== true) return json({ ok: false, why: 'adult' }, 400, cors);
      const ip = request.headers.get('cf-connecting-ip') || 'x';
      const n = Number((await env.LR.get(`rlw:${ip}`)) || 0);
      if (n >= 8) return same;
      await env.LR.put(`rlw:${ip}`, String(n + 1), { expirationTtl: 3600 });
      const had = await env.LR.get(`w:${email}`, 'json');
      const meta = { created: had?.created || new Date().toISOString(), page: clean(b.page, 40), src: clean(b.src, 40), kind: 'offer' };
      await env.LR.put(`w:${email}`, JSON.stringify(meta), { metadata: meta });
      // send the code every time it's asked for (people lose emails); the list entry stays one row
      ctx.waitUntil(leaveLink(env, email).then((l) => sendMail(env, email, offerEmail(l))));
      return same;
    }

    if (path === '/waitlist/leave') {
      const email = normEmail(url.searchParams.get('e'));
      const t = url.searchParams.get('t') || '';
      if (!okEmail(email) || t !== (await leaveToken(env, email))) return page('That link didn’t work', 'Email <a href="mailto:help@lostmansriver.com">help@lostmansriver.com</a> and we’ll take you off by hand.');
      await env.LR.delete(`w:${email}`);
      return page('You’re off the list', 'We won’t email you about the opening. Thanks for looking in on Lostman’s River.');
    }

    // a pretend ad-click purchase to Events Manager → Test events, to check the Conversions API setup
    if (path === '/admin/meta-test' && request.method === 'POST') {
      if (!env.ADMIN_KEY || request.headers.get('x-admin-key') !== env.ADMIN_KEY) return new Response('no', { status: 403 });
      const b = await request.json().catch(() => ({}));
      const code = clean(b.test_code, 40);
      if (!code) return json({ ok: false, why: 'test_code from Events Manager → Test events is required, so nothing counts as a real sale' }, 400);
      const now = Date.now();
      const fake = { id: `cs_test_${now}`, created: Math.floor(now / 1000), amount_total: 2499, currency: 'usd', client_reference_id: `fb1_${now}_TestClickFromLostmansRiverAdmin`, customer_details: { email: 'test@example.com' } };
      return json(await reportPurchase({ ...env, META_TEST_EVENT_CODE: code }, fake), 200);
    }

    // Opening morning: email the list, up to `limit` addresses per call, never the same address twice
    // (ws:<email> records each send). {to} sends one copy to that address only, for checking;
    // {dry: true} only counts. Run repeatedly until `remaining` is 0 (scripts/send-opening.mjs).
    if (path === '/admin/send-opening' && request.method === 'POST') {
      if (!env.ADMIN_KEY || request.headers.get('x-admin-key') !== env.ADMIN_KEY) return new Response('no', { status: 403 });
      const b = await request.json().catch(() => ({}));
      // which email: the opening-day one (marker ws:<email>), or a named later one (wn:<name>:<email>)
      const tpl = b.template === 'news' ? 'news' : 'opening';
      const mark = (email) => (tpl === 'opening' ? `ws:${email}` : `wn:${tpl}:${email}`);
      const build = async (email, kind) => {
        const leave = await leaveLink(env, email);
        return tpl === 'news' ? newsEmail(leave, kind === 'offer' ? 'asked for the holiday offer' : 'joined the opening-day list') : openingEmail(leave);
      };
      if (b.to) {
        const to = normEmail(b.to);
        if (!okEmail(to)) return json({ ok: false, why: 'bad email' }, 400);
        return json({ ok: true, preview: to, template: tpl, mail: await sendMail(env, to, await build(to, 'offer')) }, 200);
      }
      const limit = Math.min(Number(b.limit) || 25, 50);
      const pending = [];
      let cursor;
      do {
        const r = await env.LR.list({ prefix: 'w:', cursor });
        for (const k of r.keys) pending.push({ email: k.name.slice(2), kind: k.metadata?.kind || '' });
        cursor = r.list_complete ? null : r.cursor;
      } while (cursor);
      const todo = [];
      let buyers = 0;
      for (const it of pending) {
        if (await env.LR.get(mark(it.email))) continue;
        // the news email sells; someone who has already bought is left out of it
        if (tpl !== 'opening' && (await env.LR.get(`e:${it.email}`))) {
          buyers++;
          continue;
        }
        todo.push(it);
      }
      if (b.dry) return json({ ok: true, template: tpl, list: pending.length, unsent: todo.length, buyersSkipped: buyers }, 200);
      const sent = [];
      const failed = [];
      for (const { email, kind } of todo.slice(0, limit)) {
        const m = await sendMail(env, email, await build(email, kind));
        if (m.sent) {
          await env.LR.put(mark(email), new Date().toISOString());
          sent.push(email);
        } else failed.push({ email, why: m.why });
      }
      return json({ ok: true, sent: sent.length, failed, remaining: todo.length - sent.length - failed.length }, 200);
    }

    if (path === '/admin/waitlist') {
      if (!env.ADMIN_KEY || request.headers.get('x-admin-key') !== env.ADMIN_KEY) return new Response('no', { status: 403 });
      const out = [];
      let cursor;
      do {
        const r = await env.LR.list({ prefix: 'w:', cursor });
        for (const k of r.keys) out.push({ email: k.name.slice(2), ...(k.metadata || {}) });
        cursor = r.list_complete ? null : r.cursor;
      } while (cursor);
      return json({ count: out.length, list: out }, 200);
    }

    if ((m = /^\/audio\/([A-Za-z0-9]+)\/([\w.-]+)$/.exec(path))) return audio(request, env, m[1], m[2], cors);

    // ---- Matt's Fishing Journal as a ready-made PDF, for key holders (made by scripts/journal-pdf.mjs, kept in R2) ----
    if ((m = /^\/guide\/([A-Za-z0-9]+)\/matts-fishing-journal\.pdf$/.exec(path))) {
      if (!(await getKey(env, m[1]))) return new Response('not found', { status: 404, headers: cors });
      const obj = await env.AUDIO?.get('guide/matts-fishing-journal.pdf');
      if (!obj) return new Response('not ready yet', { status: 503, headers: cors });
      return new Response(obj.body, { headers: { 'content-type': 'application/pdf', 'content-length': String(obj.size), 'content-disposition': 'inline; filename="Matts-Fishing-Journal.pdf"', 'cache-control': 'private, max-age=3600', ...cors } });
    }

    // ---- the fishing guide, The Sportfish of Lostman's River, as a digital copy for key holders (John, 2026-12-20:
    // "offer the second book inside the digital"). Made by scratchpad guide-digital/build.mjs from the KDP regular
    // edition, kept in R2 at guide/sportfish-of-lostmans-river.pdf. ----
    if ((m = /^\/guide\/([A-Za-z0-9]+)\/sportfish-of-lostmans-river\.pdf$/.exec(path))) {
      if (!(await getKey(env, m[1]))) return new Response('not found', { status: 404, headers: cors });
      const obj = await env.AUDIO?.get('guide/sportfish-of-lostmans-river.pdf');
      if (!obj) return new Response('not ready yet', { status: 503, headers: cors });
      return new Response(obj.body, { headers: { 'content-type': 'application/pdf', 'content-length': String(obj.size), 'content-disposition': 'inline; filename="The-Sportfish-of-Lostmans-River.pdf"', 'cache-control': 'private, max-age=3600', ...cors } });
    }

    // ---- the book's text, chapters 2–23, for key holders from READER_OPENS ----
    if ((m = /^\/text\/([A-Za-z0-9]+)\/(ch-(?:0[2-9]|1\d|2[0-3])\.json)$/.exec(path))) {
      if (!(await getKey(env, m[1]))) return json({ ok: false }, 404, cors);
      if (Date.now() < Date.parse(READER_OPENS)) return json({ ok: false, opens: READER_OPENS }, 425, cors);
      const obj = await env.AUDIO?.get(`text/${m[2]}`);
      if (!obj) return json({ ok: false, opens: READER_OPENS }, 425, cors);
      return new Response(obj.body, { headers: { 'content-type': 'application/json', 'cache-control': 'private, max-age=3600', ...cors } });
    }

    if ((m = /^\/qr\/([A-Za-z0-9]+)\.png$/.exec(path))) {
      if (!(await getKey(env, m[1]))) return new Response('not found', { status: 404 });
      const png = await qrPng(`https://lostmansriver.com/start/#${m[1]}`, 8);
      return new Response(png, { headers: { 'content-type': 'image/png', 'cache-control': 'private, max-age=31536000, immutable' } });
    }

    if (path === '/admin/issue' && request.method === 'POST') {
      if (!env.ADMIN_KEY || request.headers.get('x-admin-key') !== env.ADMIN_KEY) return new Response('no', { status: 403 });
      const b = await request.json().catch(() => ({}));
      const email = normEmail(b.email);
      if (email && !okEmail(email)) return json({ ok: false, why: 'bad email' }, 400);
      const { key } = await issueKey(env, { email, comp: true, note: b.note || 'comp' });
      const mail = email && b.send !== false ? await sendWelcome(env, email, key) : { sent: false, why: 'not requested' };
      return json({ ok: true, key, link: `https://lostmansriver.com/start/#${key}`, mail }, 200);
    }

    if (path === '/health') return new Response('ok', { headers: cors });
    return new Response('Lostman’s River', { status: 404 });
  },

  // mail to help@ / hello@ (Email Routing → this Worker): forward, and flag refund requests
  async email(message, env, ctx) {
    return handleEmail(message, env, ctx, { sendMail, notify: NOTIFY });
  },
};
