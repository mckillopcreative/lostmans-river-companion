// One call for every analytics event: track('mission_complete', { id: 'm03' }).
// Sends a fire-and-forget beacon to our own Worker (api.lostmansriver.com/ev), which counts
// only the event names in src/lib/events.mjs. Counts only: no names, emails, free text or
// device ids leave the device. Page views are counted separately by Cloudflare Web Analytics.
// See docs/ANALYTICS.md.
import { EVENTS, EVENT_ENDPOINT } from '../lib/events.mjs';

type Props = Record<string, string | number | boolean>;
type W = Window & { lrAds?: (name: string, props?: Props) => void };

// first-touch campaign code (utm_campaign, else utm_source), kept 30 days; and an "own traffic"
// flag set by visiting any page with ?own=1 (cleared with ?own=0) so the authors' own taps
// don't swamp the numbers
function context() {
  let src = '';
  let own = false;
  try {
    const q = new URLSearchParams(location.search);
    // utm_content, when an ad carries one, is added to the code: the South Florida ad reuses the Smugglers post
    // (whose link says lr-story) and adds utm_content=sfl through Meta's URL parameters, so it reads "lr-story-sfl"
    const tidy = (v: string | null) => (v || '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
    const extra = tidy(q.get('utm_content')).slice(0, 8);
    const base = tidy(q.get('utm_campaign') || q.get('utm_source'));
    const code = (base && extra ? `${base.slice(0, 31 - extra.length)}-${extra}` : base).slice(0, 32);
    const saved = JSON.parse(localStorage.getItem('lr-src') || 'null') as { c: string; t: number } | null;
    if (saved && Date.now() - saved.t < 30 * 864e5) src = saved.c;
    else if (code) {
      src = code;
      localStorage.setItem('lr-src', JSON.stringify({ c: code, t: Date.now() }));
    }
    if (q.get('own') === '1') localStorage.setItem('lr-own', '1');
    if (q.get('own') === '0') localStorage.removeItem('lr-own');
    own = localStorage.getItem('lr-own') === '1';
  } catch {}
  return { src, own };
}

// A Meta ad click (?fbclid=…) is kept 7 days so a purchase that began with that ad can be
// reported to Meta from the Worker (worker/src/meta.js). Only ad clicks carry an fbclid; book QR
// codes and ordinary visits never do, so nothing is kept for them.
const FBC = 'lr-fbc';
function rememberAdClick() {
  try {
    const q = new URLSearchParams(location.search);
    const id = q.get('fbclid') || '';
    // sfl: whether THIS ad click came from the South Florida ad (utm_content=sfl). Kept with the click itself, so the
    // Amazon tag follows the latest ad click; the first-touch campaign code (context().src) can name an older ad.
    // (Found 2026-12-08: a visitor who came from a national ad and later from the South Florida ad got the national tag.)
    if (/^[A-Za-z0-9_-]{10,180}$/.test(id)) localStorage.setItem(FBC, JSON.stringify({ c: id, t: Date.now(), sfl: (q.get('utm_content') || '').toLowerCase() === 'sfl' }));
  } catch {}
}
/** Did the latest Meta ad click (within 7 days) come from the South Florida ad? */
function adClickIsSfl() {
  try {
    const s = JSON.parse(localStorage.getItem(FBC) || 'null') as { t: number; sfl?: boolean } | null;
    return !!(s && Date.now() - s.t < 7 * 864e5 && s.sfl);
  } catch {}
  return false;
}
/** "fb1_<ms>_<fbclid>" for Stripe's client_reference_id, or '' (no ad click in the last 7 days). */
function adClickRef() {
  try {
    const s = JSON.parse(localStorage.getItem(FBC) || 'null') as { c: string; t: number } | null;
    if (s && Date.now() - s.t < 7 * 864e5) return `fb1_${s.t}_${s.c}`;
    localStorage.removeItem(FBC);
  } catch {}
  return '';
}

/** The first-touch campaign code, so a waitlist signup can say which ad brought it. */
export const campaign = () => context().src;

/** One "started checkout" per page view has gone to Meta already. */
let checkoutTold = false;
/** One "tapped to Amazon" per page view has gone to Meta already. */
let amazonTold = false;

export function track(name: string, props?: Props) {
  // "Started checkout" for Meta. Since 2026-11-19 (John) that is the FIRST Buy step of a page view:
  // normally the Buy tap that opens the sheet, else the sheet's Continue or a straight-to-Stripe
  // button. From Nov 15 to Nov 19 only Continue counted, and the ad sets that optimise for this
  // event got 0 signals in three days (6 Buy taps, no Continue). Once per page view, so opening the
  // sheet and then continuing is one checkout, not two. For an ad-referred visit it carries the ad
  // click and an event id, so the Worker reports it to Meta from the server with the same id the
  // browser pixel uses.
  // anglers_buy (2026-12-06): the Anglers Edition's Buy tap goes straight to Stripe, so it is a checkout start too ($129)
  const step = name === 'buy_click' || name === 'confirm_go' || name === 'pair_click' || name === 'crew_click' || name === 'anglers_buy';
  const handoff = step && !checkoutTold;
  if (handoff) checkoutTold = true;
  // A tap to Amazon (John, 2026-12-07: "optimize for the event of clicking the Amazon links ... pretty solid
  // potential buyers"). The first one of a page view goes to Meta as AddToCart, from the browser pixel and,
  // for an ad-referred visit, from the Worker with the same event id ("az_…"). Our own count is unchanged.
  const amazon = name === 'amazon_click' && !amazonTold;
  if (amazon) amazonTold = true;
  const adRef = handoff || amazon ? adClickRef() : '';
  const eid = adRef ? `${amazon ? 'az' : 'ic'}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}` : '';
  // the ad pixel (parent-facing landing page only, ad-referred visits only) mirrors a few events;
  // ic: 1 marks the one call per page view that Meta should count as the checkout start, az: 1 the Amazon tap
  (window as W).lrAds?.(name, handoff ? { ...(props || {}), ic: 1, ...(eid ? { eid } : {}) } : amazon ? { ...(props || {}), az: 1, ...(eid ? { eid } : {}) } : props);
  const spec = (EVENTS as Record<string, { label?: string; value?: string }>)[name];
  if (!spec) return; // not an allowed event; scripts/check-events.mjs catches this at build
  const body: Record<string, string | number | boolean> = { n: name };
  if (spec.label && props?.[spec.label] !== undefined) body.l = String(props[spec.label]).slice(0, 40);
  if (spec.value && props?.[spec.value] !== undefined) body.v = Number(props[spec.value]) || 0;
  const { src, own } = context();
  if (src) body.s = src;
  if (own) body.o = true;
  if (eid) {
    body.h = 1;
    body.f = adRef;
    body.e = eid;
  }
  const payload = JSON.stringify(body);
  try {
    // text/plain keeps it a "simple" request: no CORS preflight, nothing to wait for
    const blob = new Blob([payload], { type: 'text/plain' });
    if (!navigator.sendBeacon?.(EVENT_ENDPOINT, blob)) {
      fetch(EVENT_ENDPOINT, { method: 'POST', body: payload, keepalive: true, mode: 'no-cors', headers: { 'content-type': 'text/plain' } }).catch(() => {});
    }
  } catch {}
}

/** Amazon Attribution tags (Amazon Ads console → Measurement & reporting → Amazon Attribution → campaign
 *  "LMR - lostmansriver.com site links", 587612054054151416, made 2026-12-07). Per book: `meta` for a visitor
 *  who came from a Meta ad in the last 7 days (ad groups "Site from a Meta ad - …"), `site` for everyone else
 *  ("Site other visitors - …"). Amazon then reports click-throughs, page views, and purchases per tag, which
 *  is the only way to see orders: John, 2026-12-07, wants to "optimize CAC". These ids are not secrets. */
// `sfl` (added the same night): a visitor whose campaign code ends "-sfl", the South Florida ad ("Site from Meta
// South Florida ad - …"), so that ad's Amazon orders can be read apart from the national ads'.
const AMAZON_TAGS: Record<string, { site: string; meta: string; sfl: string }> = {
  B0BV41JY8N: { site: '1D22593FD9C586376A4CF44FC5551F7C', meta: '85D5486B6D48896DF79FA5F39211F435', sfl: '54576DAB13E32FC75213DC944FC5BEFA' }, // the novel, paperback
  B0HTYMT1MN: { site: 'BB409D912916B37D940CC5CAC12760FA', meta: '8C4752F9AF65B35E0E2EE988C8F1AB3F', sfl: '643BE4319E903DA9861358A8FFD30AD2' }, // the fishing guide
};

/** Declarative tracking: any element with data-track="name" (and optional data-track-*
 *  props) sends that event when clicked. Bound once, from the layout. */
export function bindClicks() {
  // inline game scripts call window.lrTrack rather than importing
  (window as unknown as { lrTrack: typeof track }).lrTrack = track;
  context(); // records a campaign code or own-traffic flag from the landing URL
  rememberAdClick();
  document.addEventListener(
    'click',
    (e) => {
      // carry an ad click through Stripe checkout, so the purchase can be credited to the ad
      const buy = (e.target as Element | null)?.closest<HTMLAnchorElement>('a[href^="https://buy.stripe.com/"]');
      // Stripe hands this back in the webhook: "v2_<campaign code>_<fb1_<ms>_<fbclid> or empty>".
      // Only letters, digits, - and _ are allowed in it, so the code is reduced to [a-z0-9-].
      const ref = buy ? adClickRef() : '';
      const code = buy ? context().src.replace(/[^a-z0-9-]/g, '-') : '';
      let cref = ref || code ? `v2_${code}_${ref}` : '';
      if (cref.length > 200) cref = ref; // an unusually long fbclid: keep the ad click, drop the code
      // (the Wild Florida upgrade link carries the reader's key there instead: data-ref-keep)
      if (buy && cref && !buy.dataset.refKeep) {
        const u = new URL(buy.href);
        u.searchParams.set('client_reference_id', cref);
        buy.href = u.toString();
      }
      // Amazon Attribution (2026-12-07): a tap to the novel's or the guide's Amazon page carries a tag, so
      // Amazon's ad console can report the orders that followed (see AMAZON_TAGS). Not for the authors' own taps.
      const dp = (e.target as Element | null)?.closest<HTMLAnchorElement>('a[href^="https://www.amazon.com/dp/"]');
      if (dp && !context().own) {
        const m = /^https:\/\/www\.amazon\.com\/dp\/([A-Z0-9]{10})(?:[/?#]|$)/.exec(dp.href);
        const t = m ? AMAZON_TAGS[m[1]] : undefined;
        // Found 2026-12-14: about half of ad visitors arrive with no fbclid (Meta leaves it off for some phones), so they
        // got the "other visitors" tag and their orders looked like non-ad orders. Without an fbclid, the campaign code
        // decides: every ad's code starts "lr-", and the South Florida ad's ends "-sfl".
        const code = context().src;
        const which = adClickRef() ? (adClickIsSfl() ? t?.sfl : t?.meta) : /^lr-/.test(code) ? (/-sfl$/.test(code) ? t?.sfl : t?.meta) : t?.site;
        if (m && t && !dp.href.includes('maas=')) dp.href = `https://www.amazon.com/dp/${m[1]}?maas=maas_adg_${which}_afap_abs&ref_=aa_maas&tag=maas`;
      }
      const el = (e.target as Element | null)?.closest<HTMLElement>('[data-track]');
      if (!el) {
        // no Amazon link goes uncounted: one without its own label still sends amazon_click "<page>:link"
        const amz = (e.target as Element | null)?.closest<HTMLAnchorElement>('a[href*="amazon.com/"]');
        if (amz) track('amazon_click', { page: `${location.pathname}:link` });
        return;
      }
      const props: Props = {};
      for (const [k, v] of Object.entries(el.dataset)) {
        if (k.startsWith('track') && k !== 'track' && v) props[k.slice(5).replace(/^./, (c) => c.toLowerCase())] = v;
      }
      track(el.dataset.track!, Object.keys(props).length ? props : undefined);
    },
    { capture: true },
  );
}
