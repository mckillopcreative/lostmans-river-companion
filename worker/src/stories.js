// Voice stories for the Anglers Edition (John, 2026-12-03: "the person who gets the book scans the QR code and
// records a personal story about that fish; when somebody scans that code in the future, they hear the story in
// that person's voice"). Every photo in a buyer's book has a printed code, lostmansriver.com/v/#<book>-<slot>.
// Holding the book is the key: anyone who scans can listen and add a story. Only the device that recorded a story
// (it keeps a token) or the author (admin key) can remove one, so a grandchild can't erase Grandpa by accident.
//
// A printed code must never fail: any slot 1-99 of a real book works, whether or not its label was registered.
//
// KV: b:<book> → {who, order, created, slots: {<n>: {label}}}
// R2 (the AUDIO bucket): stories/<book>/<nn>/<id>.<ext>   customMetadata {by, secs, th (sha-256 of the token)}
//                        stories/<book>/photo-<nn>.jpg     the photo on that page, shown above the recorder
// Routes (index.js hands them here):
//   GET  /stories/:book                 {ok, who, slots: [{n, label, photo, count}]}
//   GET  /stories/:book/:n              {ok, who, label, photo, stories: [{id, by, at, secs, type}]}
//   GET  /stories/:book/:n/photo        the page's photo
//   PUT  /stories/:book/:n?by=&secs=    raw audio body (≤ 20 MB, audio/*) → {ok, id, token}
//   GET  /stories/:book/:n/:id[?dl=1]   the recording, with Range support (dl=1: as a download)
//   POST /stories/:book/:n/:id/remove   {token} → removes it (the recorder's own device only)
//   POST /admin/stories                 {who, order?} → {book}            (x-admin-key)
//   POST /admin/stories/:book           {who?, slots: [{n, label}]}       (x-admin-key)
//   PUT  /admin/stories/:book/:n/photo  jpeg body                         (x-admin-key)
//   POST /admin/stories/:book/:n/:id/remove                               (x-admin-key)
//   GET  /admin/stories                 every book and how many stories it holds (x-admin-key)

const BOOK_RE = /^[A-HJ-NP-Za-km-z2-9]{10}$/;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_PER_SLOT = 12;
const EXT = { 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac', 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/3gpp': '3gp', 'video/mp4': 'm4a', 'video/webm': 'webm' };
const TYPE = { m4a: 'audio/mp4', aac: 'audio/aac', webm: 'audio/webm', ogg: 'audio/ogg', mp3: 'audio/mpeg', wav: 'audio/wav', '3gp': 'audio/3gpp' };

const rand = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => ALPHABET[b % ALPHABET.length]).join('');
const pad = (n) => String(n).padStart(2, '0');
const text = (s, n) => String(s ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n);
const sha = async (s) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))), (b) => b.toString(16).padStart(2, '0')).join('');
const getBook = async (env, id) => (BOOK_RE.test(id) ? JSON.parse((await env.LR.get(`b:${id}`)) || 'null') : null);
const slotOk = (n) => Number.isInteger(n) && n >= 1 && n <= 99;
const count = (env, name, label, value = 0) => env.EVENTS?.writeDataPoint({ indexes: [name], blobs: [name, label, '', ''], doubles: [1, value] });

async function listAll(env, prefix) {
  const out = [];
  let cursor;
  do {
    const l = await env.AUDIO.list({ prefix, cursor, limit: 1000, include: ['customMetadata'] });
    out.push(...l.objects);
    cursor = l.truncated ? l.cursor : null;
  } while (cursor);
  return out;
}
// stories/<book>/<nn>/<id>.<ext> → {n, id, ext}
const parse = (key) => {
  const m = /^stories\/[^/]+\/(\d\d)\/([A-Za-z0-9]{6,40})\.([a-z0-9]{2,4})$/.exec(key);
  return m ? { n: Number(m[1]), id: m[2], ext: m[3] } : null;
};
const view = (o) => {
  const p = parse(o.key);
  return { id: p.id, by: o.customMetadata?.by || '', secs: Number(o.customMetadata?.secs) || 0, at: o.uploaded instanceof Date ? o.uploaded.toISOString() : String(o.uploaded || ''), type: TYPE[p.ext] || 'audio/mp4' };
};
const findStory = async (env, book, n, id) => (await env.AUDIO.list({ prefix: `stories/${book}/${pad(n)}/${id}.`, limit: 2, include: ['customMetadata'] })).objects[0] || null;

/** The /stories/… and /admin/stories… routes. Returns a Response, or null when the path isn't ours. */
export async function storiesRoute(request, env, ctx, path, { json, cors }) {
  let m;
  const url = new URL(request.url);
  const method = request.method;

  // ---- admin: the author (or Claude, with the admin key) sets a book up when it is laid out ----
  if (path.startsWith('/admin/stories')) {
    if (!env.ADMIN_KEY || request.headers.get('x-admin-key') !== env.ADMIN_KEY) return new Response('no', { status: 403 });
    if (path === '/admin/stories' && method === 'POST') {
      const b = await request.json().catch(() => ({}));
      const book = rand(10);
      await env.LR.put(`b:${book}`, JSON.stringify({ who: text(b.who, 60), order: text(b.order, 20), created: new Date().toISOString(), slots: {} }));
      return json({ ok: true, book }, 200, {});
    }
    if (path === '/admin/stories' && method === 'GET') {
      const out = [];
      let cursor;
      do {
        const l = await env.LR.list({ prefix: 'b:', cursor });
        for (const k of l.keys) {
          const book = k.name.slice(2);
          const stories = env.AUDIO ? (await listAll(env, `stories/${book}/`)).filter((o) => parse(o.key)).length : 0;
          out.push({ book, ...JSON.parse((await env.LR.get(k.name)) || '{}'), stories });
        }
        cursor = l.list_complete ? null : l.cursor;
      } while (cursor);
      return json(out, 200, {});
    }
    if ((m = /^\/admin\/stories\/([A-Za-z0-9]{10})$/.exec(path)) && method === 'POST') {
      const rec = await getBook(env, m[1]);
      if (!rec) return json({ ok: false }, 404, {});
      const b = await request.json().catch(() => ({}));
      const slots = {};
      for (const s of Array.isArray(b.slots) ? b.slots : []) if (slotOk(Number(s.n))) slots[Number(s.n)] = { label: text(s.label, 80) };
      await env.LR.put(`b:${m[1]}`, JSON.stringify({ ...rec, who: b.who != null ? text(b.who, 60) : rec.who, slots: Array.isArray(b.slots) ? slots : rec.slots, updated: new Date().toISOString() }));
      return json({ ok: true, slots: Object.keys(Array.isArray(b.slots) ? slots : rec.slots).length }, 200, {});
    }
    if ((m = /^\/admin\/stories\/([A-Za-z0-9]{10})\/(\d{1,2})\/photo$/.exec(path)) && method === 'PUT') {
      if (!(await getBook(env, m[1])) || !slotOk(Number(m[2]))) return json({ ok: false }, 404, {});
      const body = await request.arrayBuffer();
      if (!body.byteLength || body.byteLength > 3 * 1024 * 1024) return json({ ok: false, why: 'size' }, 413, {});
      await env.AUDIO.put(`stories/${m[1]}/photo-${pad(Number(m[2]))}.jpg`, body, { httpMetadata: { contentType: 'image/jpeg' } });
      return json({ ok: true }, 200, {});
    }
    if ((m = /^\/admin\/stories\/([A-Za-z0-9]{10})\/(\d{1,2})\/([A-Za-z0-9]{6,40})\/remove$/.exec(path)) && method === 'POST') {
      const o = await findStory(env, m[1], Number(m[2]), m[3]);
      if (!o) return json({ ok: false }, 404, {});
      await env.AUDIO.delete(o.key);
      return json({ ok: true }, 200, {});
    }
    return null;
  }

  if (!(m = /^\/stories\/([A-Za-z0-9]{10})(?:\/(\d{1,2}))?(?:\/([A-Za-z0-9]{5,40}))?(\/remove)?$/.exec(path))) return null;
  const book = m[1];
  const rec = await getBook(env, book);
  if (!rec) return json({ ok: false, why: 'book' }, 404, cors);
  if (!env.AUDIO) return json({ ok: false, why: 'storage' }, 503, cors);
  const n = m[2] ? Number(m[2]) : 0;
  const tail = m[3] || '';
  if (m[2] && !slotOk(n)) return json({ ok: false, why: 'slot' }, 404, cors);

  // the whole book: every photo and how many stories it holds
  if (!m[2] && method === 'GET') {
    const objs = await listAll(env, `stories/${book}/`);
    const counts = {};
    const photos = new Set();
    for (const o of objs) {
      const p = parse(o.key);
      if (p) counts[p.n] = (counts[p.n] || 0) + 1;
      const ph = /\/photo-(\d\d)\.jpg$/.exec(o.key);
      if (ph) photos.add(Number(ph[1]));
    }
    const ns = [...new Set([...Object.keys(rec.slots || {}).map(Number), ...Object.keys(counts).map(Number)])].sort((a, b) => a - b);
    return json({ ok: true, who: rec.who || '', slots: ns.map((k) => ({ n: k, label: rec.slots?.[k]?.label || '', photo: photos.has(k), count: counts[k] || 0 })) }, 200, cors);
  }
  if (!m[2]) return null;

  // one photo's stories
  if (!tail && method === 'GET') {
    const objs = (await listAll(env, `stories/${book}/${pad(n)}/`)).filter((o) => parse(o.key));
    const photo = !!(await env.AUDIO.head(`stories/${book}/photo-${pad(n)}.jpg`));
    const stories = objs.map(view).sort((a, b) => (a.at < b.at ? -1 : 1));
    return json({ ok: true, who: rec.who || '', label: rec.slots?.[n]?.label || '', photo, stories }, 200, cors);
  }

  if (tail === 'photo' && method === 'GET') {
    const obj = await env.AUDIO.get(`stories/${book}/photo-${pad(n)}.jpg`);
    return obj ? new Response(obj.body, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=3600', ...cors } }) : new Response('not found', { status: 404, headers: cors });
  }

  // a new recording
  if (!tail && method === 'PUT') {
    const type = String(request.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const ext = EXT[type];
    if (!ext) {
      count(env, 'story_fail', 'type');
      return json({ ok: false, why: 'type' }, 415, cors);
    }
    if (Number(request.headers.get('content-length') || 0) > MAX_BYTES) return json({ ok: false, why: 'size' }, 413, cors);
    const have = (await listAll(env, `stories/${book}/${pad(n)}/`)).filter((o) => parse(o.key)).length;
    if (have >= MAX_PER_SLOT) return json({ ok: false, why: 'full' }, 409, cors);
    const body = await request.arrayBuffer();
    if (body.byteLength < 800) return json({ ok: false, why: 'empty' }, 400, cors);
    if (body.byteLength > MAX_BYTES) return json({ ok: false, why: 'size' }, 413, cors);
    const id = `${Date.now().toString(36)}${rand(6)}`;
    const token = rand(24);
    const secs = Math.max(0, Math.min(3600, Math.round(Number(url.searchParams.get('secs')) || 0)));
    const by = text(url.searchParams.get('by'), 40);
    await env.AUDIO.put(`stories/${book}/${pad(n)}/${id}.${ext}`, body, { httpMetadata: { contentType: TYPE[ext] }, customMetadata: { by, secs: String(secs), th: await sha(token) } });
    count(env, 'story_saved', ext, secs);
    return json({ ok: true, id, token, story: { id, by, secs, at: new Date().toISOString(), type: TYPE[ext] } }, 200, cors);
  }

  // remove: only with the token the recording device was given
  if (tail && m[4] && method === 'POST') {
    const o = await findStory(env, book, n, tail);
    if (!o) return json({ ok: false }, 404, cors);
    const b = await request.json().catch(() => ({}));
    if (!b.token || (await sha(String(b.token))) !== o.customMetadata?.th) return json({ ok: false, why: 'token' }, 403, cors);
    await env.AUDIO.delete(o.key);
    count(env, 'story_removed', '');
    return json({ ok: true }, 200, cors);
  }

  // play or download one recording
  if (tail && !m[4] && method === 'GET') {
    const o = await findStory(env, book, n, tail);
    if (!o) return new Response('not found', { status: 404, headers: cors });
    const p = parse(o.key);
    const size = o.size;
    const base = { 'content-type': TYPE[p.ext] || 'application/octet-stream', 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=86400', ...cors };
    if (url.searchParams.get('dl') === '1') {
      const name = `${(o.customMetadata?.by || 'story').replace(/[^\w -]/g, '').trim() || 'story'}-${rec.slots?.[n]?.label?.replace(/[^\w -]/g, '').trim() || `photo-${n}`}.${p.ext}`.replace(/\s+/g, '-');
      base['content-disposition'] = `attachment; filename="${name}"`;
    }
    const range = request.headers.get('range');
    const r = range && /bytes=(\d*)-(\d*)/.exec(range);
    if (r && (r[1] || r[2])) {
      let start = r[1] ? Number(r[1]) : 0;
      let end = r[2] ? Number(r[2]) : size - 1;
      if (!r[1] && r[2]) (start = Math.max(0, size - Number(r[2]))), (end = size - 1);
      end = Math.min(end, size - 1);
      if (start > end) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}`, ...cors } });
      const obj = await env.AUDIO.get(o.key, { range: { offset: start, length: end - start + 1 } });
      return new Response(obj.body, { status: 206, headers: { ...base, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1) } });
    }
    const obj = await env.AUDIO.get(o.key);
    return new Response(obj.body, { headers: { ...base, 'content-length': String(size) } });
  }
  return null;
}
