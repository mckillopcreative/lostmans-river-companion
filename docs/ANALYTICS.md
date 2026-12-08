# Analytics, search and ad pixels

*Live 2026-10-21. Modelled on the Socrates app's setup. No outside analytics company, no account to sign up for, no cookies, no identifiers.*

## 1. How it works

- **Page views and referrers:** Cloudflare Web Analytics, site `lostmansriver.com` (Cloudflare dashboard → Analytics & Logs → Web Analytics). The beacon token is in `site.config.mjs` → `analytics.cfBeaconToken`; it is public by design.
- **In-app events:** our own Worker at `https://api.lostmansriver.com/ev` (code in `worker/`, deploy with `npm run deploy:api`). The page sends a fire-and-forget beacon; the Worker writes one row to Workers Analytics Engine (dataset `lostmans_events`) only if the event name is on the allow-list in `src/lib/events.mjs`, and only from lostmansriver.com or localhost. Each row holds the event name, one short label, one number, a campaign code and an own-traffic flag. Nothing else: no IP, no device, no name.
- **The allow-list trap** (Socrates learned this one the hard way): an event missing from the list reads as zero forever. `scripts/check-events.mjs` runs in `npm run validate` and fails the build if a page sends a name the Worker would drop.
- **Your own traffic:** open any page once with `?own=1` on each of your devices (`?own=0` undoes it). Those events are tagged and left out of the numbers by default.
- **Campaigns:** the first `utm_campaign` (or `utm_source`) a browser arrives with is kept 30 days and attached to its events, so funnels split by ad.
- **Reading it:** `node scripts/metrics.mjs` (counts, last 7 days), `node scripts/metrics.mjs 30`, `node scripts/metrics.mjs funnel`. Add `--own` to include your own devices. It signs in with the existing `wrangler login`.
- **The books (2026-12-06):** `node scripts/metrics.mjs books [days]` prints taps to Amazon for the novel and for the fishing guide (labels ending `:sportfish`), for the pair (2026-12-07: both books into the Amazon cart, `site.bothUrl`; labels `/:both` on the pair card and `/:two-both` under the paperback button; John tapped it that evening and no books were added, so `bothUrl` is '' and the pair card has a button per book, `/:pair` for the novel and `/:pair:sportfish` for the guide, with `/:two:sportfish` under the paperback button), taps from the home page to the Anglers page, visits to the Anglers page by source (`anglers_view`), Anglers Buy taps, and Anglers sales. Every Amazon link is counted: one with no label of its own sends `amazon_click` as `<page>:link`.
- **Cost:** free tier (100,000 Analytics Engine rows a day).

## 2. Events

Events say what happened, never who.

| Event | Where | Label / number |
|---|---|---|
| `landing_view` | one per visit to the landing page, with the campaign code | page |
| `offer_view`, `offer_join`, `offer_close` | the holiday promo-code sheet: shown, email left (Meta `Lead`), dismissed | page |
| `scroll` | 50% and 90% of the landing page, once each | page / percent |
| `sample_click` | "Try the first chapter now" | page |
| `landing_click` | any other link on the landing page, by destination: `ch`, `app`, `map`, `fish`, `crew`, `about`, `section:chapters`, `out:amazon.com`… | to |
| `wild_round` | Wild Florida: a round finished | mode (name, clue, apart, speed), value = score |
| `wild_test` | Wild Florida: the test finished | pass or fail, value = score |
| `keeper_finish` | Keeper or Release? (Guide School): a level of eight fish finished | level (1 to 3), value = score |
| `manual_play` | Training Manual: a lesson started (once per lesson per visit) | lesson number |
| `manual_done` | Training Manual: a lesson heard to the end for the first time on the device | lesson number |
| `guide_pdf` | Matt's Fishing Journal: the ready-made PDF opened from the page (key holders only) | none |
| `guide_print` | Matt's Fishing Journal: the print / save-as-PDF button (key holders only) | none |
| `rig_finish` | Rig It Right (Guide School): a level of six scenarios finished | level (1 to 3), value = score |
| `boat_lesson` | Learn the Boat (Guide School): a lesson passed for the first time on the device | lesson id |
| `hook_click` | until 2026-11-15: the hero's "Hook the Experience" pill scrolling to the offer card. Since then the pill opens the confirm sheet and counts as `buy_click` with label `/:pill` | page |
| `card_view` | the landing offer card seen, once each per visit: step 1 = its heading on screen, step 2 = its buy buttons on screen | page / step |
| `crew_click` | the Full Crew Experience handed to Stripe. Since 2026-11-15: the confirm sheet's Continue with the Full Boat switch on, label `<page>:sheet`. Before: a tap straight to the $39.99 checkout (`/:card`, `<page>:sticky`) | page |
| `wild_toggle` | the confirm sheet's Wild Florida add-on switch (+$9.99): value 1 = switched on, 0 = off | page / on |
| `wild_what` | the sheet's "What's this?" under the add-on, opened | page |
| `wild_go` | Continue with the add-on switched on (sent as well as `confirm_go` or `crew_click`) | page |
| `wild_add_click` | "Add Wild Florida $9.99" on the Wild Florida page, tapped by a family that already has the Experience (straight to Stripe) | page |
| `wild_sale` | written by the Worker: the add-on sold, with a purchase (label = campaign) or on its own (label `upgrade`) | src, value = dollars |
| `boat_toggle` | the confirm sheet's Full Boat bonus switch (adds the Full Crew, up to five readers): value 1 = switched on, 0 = off | page / on |
| `buy_click` | the Buy button (landing page, app home, end of chapter 1); opens the confirm sheet | page |
| `confirm_go` | "Continue to secure checkout" on the confirm sheet, the real hand-off to Stripe (Meta's InitiateCheckout fires here) | page |
| `confirm_close` | the confirm sheet dismissed | page |
| `amazon_click` | the Amazon links | page |
| `checkout_return` | `/app/?welcome=1`, i.e. Stripe sent the buyer back | |
| `purchase` | written by the Worker when Stripe confirms a sale; the campaign code rides through Stripe's `client_reference_id` (`v2_<code>_…`) | campaign / dollars |
| `tile_click` | each tile on the app home | tile |
| `audio_play` | first play of a chapter's narration | chapter |
| `audio_progress` | 25 / 50 / 75 / 100% through a chapter | chapter / percent |
| `read_more` | "Keep reading" opened on the chapter 1 sample | chapter |
| `read_end` | reached the end of the chapter 1 sample | chapter |
| `mission_complete` | a mission done | mission id |
| `badge_earned` | snook, tarpon, captain | badge |
| `license_print` | the license printed | / missions done |
| `fishid_finish`, `chart_finish` | a game finished | level / score |

To add one: put it in `src/lib/events.mjs`, then call `track('name', { … })` or put `data-track="name"` on a link or button, then `npm run deploy:api` so the Worker accepts it.

## 3. The funnels

`node scripts/metrics.mjs funnel` prints these, own traffic excluded:

1. **Landing → purchase:** chapter 1 heard → chapter 1 finished → Buy clicked → back from checkout.
2. **The summer:** Mission 1 → snook badge (m06) → tarpon badge (m19) → Mission 23 → license printed.

Tag every ad link with `?utm_source=meta&utm_campaign=<name>` and the counts split by campaign. `node scripts/metrics.mjs campaigns` prints one row per campaign code: views, scroll 50/90, sample clicks, chapter 1 plays, Buy clicks, returns from checkout, purchases and dollars. Meta's own numbers (reach, clicks, cost) live in Ads Manager; ours are the truth for what happened on the site.

## 4. Search (Google)

Built: canonical links, descriptions and share cards on every page; structured data on the landing page (the book with its three editions, and the Experience as a product with its price); `noindex` on the license and 404; `sitemap.xml` and `robots.txt` generated at every build (`scripts/sitemap.mjs`).

To do once: **Google Search Console** → add property `lostmansriver.com` → verify with the DNS TXT record (Cloudflare → DNS → add TXT) or paste the HTML-tag code into `site.config.mjs` → `googleSiteVerification` → submit `https://lostmansriver.com/sitemap.xml`.

No star ratings in the structured data on purpose: Google does not allow ratings gathered from another site, and Amazon's 4.7 is that.

## 5. Ad pixels (Meta, Google Ads)

Set `site.config.mjs` → `ads.metaPixelId`, `ads.googleTagId` and `ads.googleBuyLabel` when the ad accounts exist. The pixel then loads only when all three hold: the page opted in with `<Base ads>` (today only the landing page `/`); an id is set; and the visit came from an ad click (`fbclid`, `gclid`, `wbraid`/`gbraid`, or `utm_medium=paid|cpc|ppc|paid_social`).

**Never on child pages.** The app, chapters, missions, games and license never load a pixel, and children arriving by the book's QR codes never carry an ad click id. This is the COPPA line in `docs/LAUNCH-FLOW.md` §6.

**Report the purchase server-side.** The Socrates app found ad blockers stopped about nine in ten browser pixel events. When the Stripe webhook lands on the Worker, relay the purchase to Meta's Conversions API and Google's offline conversions from there.

## 5b. Events Meta can optimize for

**The landing page as an Amazon funnel (2026-12-07 night).** The page opens on the two paperbacks as a pair. New `amazon_click` labels: `/:hero` and `/:hero:sportfish` (the two buttons), `/:hero-cover` and `/:hero-cover:sportfish` (the covers). Gone with the old hero: `/:bar`, `/:two`, `/:two:sportfish`, and the `anglers-bar` landing click. Compare taps to Amazon per home visit before and after this date (`node scripts/metrics.mjs books`).

**Amazon orders (2026-12-07): Amazon Attribution.** A tap to the novel's or the fishing guide's Amazon page gets an Amazon Attribution tag at tap time (`AMAZON_TAGS` in `src/scripts/track.ts`): one tag for a visitor who came from a Meta ad in the last 7 days, another for everyone else, none for own traffic. Read the result in the Amazon Ads console → Measurement & reporting → Amazon Attribution → campaign "LMR - lostmansriver.com site links": click-throughs, detail page views, purchases, and units per tag. That is the only place real Amazon orders can be tied to our links.

**A tap to Amazon is `AddToCart` (2026-12-07, John: "optimize for the event of clicking the Amazon links").** The first Amazon tap of a page view, any of the Amazon links, goes to Meta as the standard event `AddToCart` with `content_name` "Novel (Amazon)", "Fishing guide (Amazon)", or "Novel and fishing guide (Amazon)", no value. Browser pixel plus the Worker (`reportAmazonTap`, same event id `az_…`), ad-click visits only, never for own traffic. Not yet confirmed in Events Manager with a real ad click when this was written.

For ad-click visits to the landing page the pixel sends: `PageView`, `ViewContent` (sample click, or the chapter 1 sample played), `InitiateCheckout` (Buy), and `Purchase` from the Worker (server side, deduplicated by email hash and ad click). Plus three custom events: `SampleListened` (pct 25/50/75/100), `LandingScroll` (pct 50/90), `LandingClick` (to). To optimize an ad set for one of them: Events Manager → Custom conversions → create one from the custom event (e.g. SampleListened with pct ≥ 50), then set the ad set's performance goal to that conversion. Switch back to Purchase once there are ~50 purchases a week.

## 6. Author to-do

1. Open `lostmansriver.com/?own=1` once on each of your own phones, tablets and computers.
2. Google Search Console: verify and submit the sitemap.
3. When ads start: the Meta pixel id and Google Ads tag id + Buy conversion label.
