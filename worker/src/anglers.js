// The Anglers Edition (John, 2026-12-01): a $129 printed fish book built from Dad's own photos.
// A checkout through ANGLERS_LINK is NOT an Experience: no reader key, no welcome email. It makes an
// order code instead, emails the buyer the photo-upload link and the gift card, and tells the author.
// Photos go to R2 (the AUDIO bucket, under anglers/<order>/); Claude sorts them by species and the
// author approves a preview before anything is printed. Only the photos are required: the name in
// the book and the notes are optional (memory: anglers-edition-optional-fields). We never read or
// print a location from a photo.
//
// KV: a:<order> → {email, created, session, ship, paid, forName, notes, photos, done}
//     as:<session> → order
// Routes (index.js hands them here):
//   GET  /anglers/session/:cs      the order for a finished checkout (the thank-you page polls this)
//   GET  /anglers/:order           {ok, photos, forName, notes, done}
//   PUT  /anglers/:order/photo     raw image body (≤ 25 MB, image/*); ?name= the file's own name
//   POST /anglers/:order/details   {forName?, notes?, done?}
//   GET  /admin/anglers            every order (x-admin-key)
//   GET  /admin/anglers/:order     the order and its photo list (x-admin-key)
//   GET  /admin/anglers/:order/file?k=<r2 key>   one photo (x-admin-key)

const ORDER_RE = /^[A-HJ-NP-Za-km-z2-9]{20}$/;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const MAX_PHOTOS = 80;
const MAX_BYTES = 25 * 1024 * 1024;
const SITE = 'https://lostmansriver.com';

const newOrder = () => Array.from(crypto.getRandomValues(new Uint8Array(20)), (b) => ALPHABET[b % ALPHABET.length]).join('');
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const getOrder = async (env, id) => (ORDER_RE.test(id) ? JSON.parse((await env.LR.get(`a:${id}`)) || 'null') : null);
const putOrder = (env, id, rec) => env.LR.put(`a:${id}`, JSON.stringify(rec));

export const isAnglers = (env, session) => !!env.ANGLERS_LINK && session?.payment_link === env.ANGLERS_LINK;

/** A paid Anglers Edition checkout → an order code, the buyer's email, a line to the author. */
export async function anglersOrder(env, session, ctx, { sendMail, notify }) {
  const done = await env.LR.get(`as:${session.id}`);
  if (done) return done;
  const order = newOrder();
  const email = String(session.customer_details?.email || session.customer_email || '').trim().toLowerCase();
  const sd = session.collected_information?.shipping_details || session.shipping_details || null;
  // the checkout requires a phone number: the printer needs one for the delivery label
  const phone = String(session.customer_details?.phone || '');
  const ship = sd ? { name: sd.name || '', ...(sd.address || {}), phone } : null;
  const cur = String(session.currency || 'usd').toLowerCase();
  const paid = `${cur === 'usd' ? '$' : cur.toUpperCase() + ' '}${((Number(session.amount_total) || 0) / 100).toFixed(2)}`;
  // the books ordered: the Anglers Edition plus any "extra copy" add-ons (John, 2026-12-02: $59 each), read from the
  // checkout's line items; the copies are the same book, so qty = every item's quantity added up
  let qty = Math.max(1, Number(session.line_items?.data?.[0]?.quantity) || 1);
  let items = [];
  if (env.STRIPE_SECRET_KEY && session.id) {
    try {
      const r = await fetch(`https://api.stripe.com/v1/checkout/sessions/${session.id}/line_items?limit=20`, { headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } });
      if (r.ok) {
        items = ((await r.json()).data || []).map((li) => ({ name: String(li.description || ''), qty: Math.max(1, Number(li.quantity) || 1), unit: (Number(li.price?.unit_amount) || 0) / 100 }));
        if (items.length) qty = items.reduce((n, li) => n + li.qty, 0);
      }
    } catch {}
  }
  await putOrder(env, order, { email, created: new Date().toISOString(), session: session.id, ship, paid, qty, items, photos: 0, forName: '', notes: '', done: false });
  await env.LR.put(`as:${session.id}`, order);
  env.EVENTS?.writeDataPoint({ indexes: ['anglers_sale'], blobs: ['anglers_sale', 'anglers', 'anglers', ''], doubles: [1, (Number(session.amount_total) || 0) / 100] });
  if (email) ctx?.waitUntil(sendMail(env, email, anglersEmail(order)));
  const where = ship ? [ship.name, ship.line1, ship.line2, `${ship.city || ''} ${ship.state || ''} ${ship.postal_code || ''}`.trim(), ship.country].filter(Boolean).join(', ') : 'no shipping address on the session';
  const when = new Date().toLocaleString('en-US', { timeZone: 'America/New_York' });
  ctx?.waitUntil(
    sendMail(env, notify, {
      subject: `Anglers Edition sale: ${paid}`,
      text: `New Anglers Edition order.\n${paid} · ${qty} ${qty === 1 ? 'book' : 'books'} · ${email || 'no email'} · ${when} ET\nShip to: ${where}\nOrder ${order} · Stripe session ${session.id}\nThe buyer has the upload link; you'll get a note when they say the photos are in.`,
      html: `<p><strong>New Anglers Edition order.</strong></p><p>${esc(paid)} · ${qty} ${qty === 1 ? 'book' : 'books'} · ${esc(email || 'no email')} · ${esc(when)} ET</p><p>Ship to: ${esc(where)}</p><p>Order ${order} · Stripe session ${esc(session.id)}</p><p>The buyer has the upload link; you'll get a note when they say the photos are in.</p>`,
    }),
  );
  return order;
}

export function anglersEmail(order) {
  const up = `${SITE}/anglers/upload/#${order}`;
  const card = `${SITE}/anglers/card/`;
  const subject = 'Your Anglers Edition: send us the photos';
  // John, 2026-12-06: photos in by December 10 = the printed hardcover rushed for Christmas; the PDF is the floor.
  // The same moment as site.config.mjs anglers.rushUntil: KEEP THE TWO THE SAME.
  const rush = Date.now() < Date.parse('2026-12-11T05:00:00Z');
  const when = rush
    ? 'Send the photos by December 10 and we print and rush the hardcover to arrive by Christmas. Either way, by December 23 you’ll have the whole book as a PDF and a short video of it to show on Christmas morning.'
    : 'By December 23 you’ll get the whole book as a PDF and a short video of it to show on Christmas morning. The printed hardcover follows in January.';
  const text = [
    'Thank you. The book is under way.',
    '',
    `1. Send us the fishing photos, any time, from any phone or computer: ${up}`,
    '   Only the photos are needed. Old prints are fine: take a picture of the print.',
    '',
    `2. Need something to wrap? Print the gift card: ${card}`,
    '',
    when,
    '',
    'Keep this email: the upload link is how you add more photos later. Anyone with the link can add photos to this order, so keep it in the family.',
    '',
    'Questions? Just reply. If you don’t love the preview, you get your money back.',
    '',
    'Linda and John McKillop · Lostman’s River',
  ].join('\n');
  const p = (s, extra = '') => `<p style="margin:0 0 14px;font-size:16px;line-height:1.5;color:#1f2a2e;${extra}">${s}</p>`;
  const btn = (href, label, bg = '#e8873a') => `<p style="margin:6px 0 18px;"><a href="${href}" style="display:inline-block;background:${bg};color:#1f2a2e;font-family:Georgia,serif;font-weight:bold;font-size:16px;text-decoration:none;padding:12px 22px;border-radius:999px;">${label}</a></p>`;
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f6f1e7;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f6f1e7;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="560" cellspacing="0" cellpadding="0" style="max-width:560px;width:100%;background:#fbf8f1;border:1px solid #e2d9c7;border-radius:14px;">
<tr><td style="padding:28px 28px 24px;font-family:Georgia,'Times New Roman',serif;">
  <p style="margin:0 0 4px;font-size:14px;color:#a04d12;font-style:italic;">Anglers Edition</p>
  <h1 style="margin:0 0 18px;font-size:26px;line-height:1.2;color:#2f5d50;">Thank you. The book is under way.</h1>
  ${p('<strong>1. Send us the fishing photos,</strong> any time, from any phone or computer. Only the photos are needed. Old prints are fine: take a picture of the print.')}
  ${btn(up, 'Add the photos')}
  ${p('<strong>2. Need something to wrap?</strong> Print the gift card.')}
  ${btn(card, 'Print the gift card', '#d9e6df')}
  ${p(when, 'font-size:15px;')}
  ${p('Keep this email: the upload link is how you add more photos later. Anyone with the link can add photos to this order, so keep it in the family.', 'font-size:14px;color:#4b5a60;')}
  ${p('Questions? Just reply. If you don’t love the preview, you get your money back.', 'font-size:14px;color:#4b5a60;')}
  <p style="margin:18px 0 0;font-size:16px;color:#2f5d50;font-style:italic;">Linda and John McKillop · Lostman’s River</p>
</td></tr>
</table></td></tr></table></body></html>`;
  return { subject, text, html };
}

const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/heic': 'heic', 'image/heif': 'heif', 'image/webp': 'webp', 'image/gif': 'gif', 'image/tiff': 'tif' };

/** The /anglers/… and /admin/anglers… routes. Returns a Response, or null when the path isn't ours. */
export async function anglersRoute(request, env, ctx, path, { json, cors, sendMail, notify, fulfil }) {
  let m;
  if ((m = /^\/anglers\/session\/(cs_[A-Za-z0-9_]{10,200})$/.exec(path))) {
    let order = await env.LR.get(`as:${m[1]}`);
    if (!order && env.STRIPE_SECRET_KEY) {
      const r = await fetch(`https://api.stripe.com/v1/checkout/sessions/${m[1]}`, { headers: { authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } });
      if (r.ok) {
        const s = await r.json();
        if (isAnglers(env, s)) order = await fulfil(env, s, ctx);
      }
    }
    return order ? json({ order }, 200, cors) : json({ pending: true }, 202, cors);
  }

  if ((m = /^\/anglers\/([A-Za-z0-9]{20})$/.exec(path)) && request.method === 'GET') {
    const rec = await getOrder(env, m[1]);
    return rec ? json({ ok: true, photos: rec.photos || 0, forName: rec.forName || '', boat: rec.boat || '', notes: rec.notes || '', done: !!rec.done }, 200, cors) : json({ ok: false }, 404, cors);
  }

  if ((m = /^\/anglers\/([A-Za-z0-9]{20})\/photo$/.exec(path)) && request.method === 'PUT') {
    const rec = await getOrder(env, m[1]);
    if (!rec) return json({ ok: false, why: 'order' }, 404, cors);
    if (!env.AUDIO) return json({ ok: false, why: 'storage' }, 503, cors);
    if ((rec.photos || 0) >= MAX_PHOTOS) return json({ ok: false, why: 'full' }, 409, cors);
    const type = String(request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!type.startsWith('image/')) return json({ ok: false, why: 'type' }, 415, cors);
    const len = Number(request.headers.get('content-length') || 0);
    if (len > MAX_BYTES) return json({ ok: false, why: 'size' }, 413, cors);
    const body = await request.arrayBuffer();
    if (!body.byteLength || body.byteLength > MAX_BYTES) return json({ ok: false, why: 'size' }, 413, cors);
    const url = new URL(request.url);
    const name = String(url.searchParams.get('name') || '').replace(/[^\w.() -]/g, '').slice(0, 80);
    const n = (rec.photos || 0) + 1;
    const key = `anglers/${m[1]}/${String(n).padStart(3, '0')}-${Date.now().toString(36)}.${EXT[type] || 'img'}`;
    await env.AUDIO.put(key, body, { httpMetadata: { contentType: type }, customMetadata: { name } });
    // re-read before writing: two uploads can land at once, so count from storage, not memory
    const list = await env.AUDIO.list({ prefix: `anglers/${m[1]}/`, limit: 1000 });
    const fresh = (await getOrder(env, m[1])) || rec;
    await putOrder(env, m[1], { ...fresh, photos: list.objects.length, updated: new Date().toISOString() });
    return json({ ok: true, photos: list.objects.length }, 200, cors);
  }

  if ((m = /^\/anglers\/([A-Za-z0-9]{20})\/details$/.exec(path)) && request.method === 'POST') {
    const rec = await getOrder(env, m[1]);
    if (!rec) return json({ ok: false }, 404, cors);
    let b;
    try {
      const t = await request.text();
      if (t.length > 6000) return json({ ok: false }, 413, cors);
      b = JSON.parse(t);
    } catch {
      return json({ ok: false }, 400, cors);
    }
    const forName = String(b.forName ?? rec.forName ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40);
    // the boat's name is the cover title (John, 2026-12-01: "Whiskey Yankee Uniform: A family boat. A lifetime of fishing."); optional
    const boat = String(b.boat ?? rec.boat ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40);
    const notes = String(b.notes ?? rec.notes ?? '').replace(/[\u0000-\u0008\u000b-\u001f<>]/g, '').slice(0, 4000);
    const nowDone = !!b.done && !rec.done;
    await putOrder(env, m[1], { ...rec, forName, boat, notes, done: rec.done || !!b.done, updated: new Date().toISOString() });
    if (nowDone) {
      ctx?.waitUntil(
        sendMail(env, notify, {
          subject: `Anglers Edition: photos in (${rec.photos || 0})`,
          text: `The buyer says the photos are in.\nOrder ${m[1]} · ${rec.email || 'no email'} · ${rec.photos || 0} photos\nName in the book: ${forName || '(default: Dad)'}\nBoat on the cover: ${boat || '(none)'}\nNotes: ${notes || '(none)'}`,
          html: `<p><strong>The buyer says the photos are in.</strong></p><p>Order ${m[1]} · ${esc(rec.email || 'no email')} · ${rec.photos || 0} photos</p><p>Name in the book: ${esc(forName || '(default: Dad)')}</p><p>Boat on the cover: ${esc(boat || '(none)')}</p><p>Notes: ${esc(notes || '(none)').replace(/\n/g, '<br>')}</p>`,
        }),
      );
    }
    return json({ ok: true }, 200, cors);
  }

  // ---- admin: the author (or Claude, with the admin key) pulls the photos to build the book ----
  if (path.startsWith('/admin/anglers')) {
    if (!env.ADMIN_KEY || request.headers.get('x-admin-key') !== env.ADMIN_KEY) return new Response('no', { status: 403 });
    if (path === '/admin/anglers') {
      const out = [];
      let cursor;
      do {
        const l = await env.LR.list({ prefix: 'a:', cursor });
        for (const k of l.keys) out.push({ order: k.name.slice(2), ...JSON.parse((await env.LR.get(k.name)) || '{}') });
        cursor = l.list_complete ? null : l.cursor;
      } while (cursor);
      return json(out, 200, {});
    }
    if ((m = /^\/admin\/anglers\/([A-Za-z0-9]{20})$/.exec(path))) {
      const rec = await getOrder(env, m[1]);
      const list = env.AUDIO ? await env.AUDIO.list({ prefix: `anglers/${m[1]}/`, limit: 1000, include: ['customMetadata', 'httpMetadata'] }) : { objects: [] };
      return json({ order: m[1], ...rec, files: list.objects.map((o) => ({ key: o.key, size: o.size, name: o.customMetadata?.name || '', type: o.httpMetadata?.contentType || '' })) }, 200, {});
    }
    if ((m = /^\/admin\/anglers\/([A-Za-z0-9]{20})\/file$/.exec(path))) {
      const k = new URL(request.url).searchParams.get('k') || '';
      if (!k.startsWith(`anglers/${m[1]}/`)) return new Response('no', { status: 400 });
      const obj = await env.AUDIO?.get(k);
      return obj ? new Response(obj.body, { headers: { 'content-type': obj.httpMetadata?.contentType || 'application/octet-stream' } }) : new Response('not found', { status: 404 });
    }
  }
  return null;
}
