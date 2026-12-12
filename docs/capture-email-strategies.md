# Capture to email — research and plan

**Status (2026-12-12):** the recommended route is now built — browser form, on-screen keyboard, upload queue and the Netlify functions. How it works and what was tested is in `AGENTS.md`, section "Capture to email"; this document is the research behind it and is not kept in step with the code. Not built: the owner screen, the QR option. Never tried: a real Netlify deploy and a real mailbox.

**Original status:** a plan. Nothing in the repo implemented any of it when this was written. Written 2026-12-08 from research done 2026-12-07. Updated 2026-12-12: the owner confirmed the Netlify account is on a legacy plan (section 5).

**What the owner asked for:** at the installation a visitor presses the capture button, types an email address on an on-screen keyboard, and receives the image by email. Worst case, the image is stored together with the address so it can be sent by hand later.

**Owner's steer (2026-12-07):** the piece is hosted on Netlify; do it only if it can be free, otherwise leave it for the end.

**Short answer:** it can be free. One Netlify Function stores each capture in Netlify Blobs and sends it through a Gmail account over SMTP with an app password. No domain, no email-provider account, no paid plan. The account is on a legacy Netlify plan (owner, 2026-12-12), so Netlify's own limits are far away (section 5). One thing is still unchecked: whether Gmail accepts sign-ins from Netlify's servers (section 12).

How to read the labels in this document:
- **checked** — read on the provider's own page on 2026-12-07 (sources in section 13).
- **snippet** — seen only in a search-result excerpt of the provider's page; the page itself would not load.
- **measured** — measured in this app by the performance audit of 2026-12-07/08 (recorded in `AGENTS.md`).
- **estimate** / **inferred** / **not verified** — exactly that.

Nothing here was run against a real Netlify deploy, a real mailbox or the installation's screen.

---

## 1. What the capture side gives today

From `AGENTS.md` and the code on 2026-12-08:

- `captureFrame(root)` in `src/utils/captureFrame.js` returns a canvas with the artwork (background layers with their live opacity, filter and transforms, the noise overlay, the stamp canvases). The chrome is never drawn, so an overlay opened for the email flow cannot end up in the picture.
- `handleSnapshot` in `src/App.jsx` calls it, encodes with `canvas.toBlob(…, 'image/png')` and downloads the file through an object URL. It is triggered by the capture button (`.capture-fab`, on `onClick`), the `CAPTURA` button and the `s` key. It returns early while the start gate is up.
- Output is the CSS-pixel size of `.app-container`. The owner wants that kept for now ("keep images as they are", 2026-12-08).
- A PNG is about 2.5 MB at 1280x813 (**measured**). A capture takes 50–135 ms from press to download (**measured**).
- A failed capture is silent: only `console.error`. The email flow must turn that into a visible error screen.
- There is no busy guard and key auto-repeat is not filtered: a double tap or a held `s` starts several captures. The email flow needs both fixed.
- WebKit (every iPhone and iPad browser) has no canvas 2D `filter`. Since 2026-12-08 `captureFrame` applies `bgFilter` there in JavaScript (`src/utils/cssFilter.js`), so those captures carry the filter too. Its cost was not measured reliably (the only WebKit timings came from a hidden window) and not on a phone. The installation runs desktop Chrome, which uses the canvas filter directly.
- The `MENU` button is gone; the `h` key is the only way to the controls. On a touch-only screen the capture button is the only visible control.

## 2. The image that gets emailed

PNG is too large for this. Encode a JPEG from the same capture canvas and leave the PNG download as it is.

- **Format:** `canvas.toBlob(cb, 'image/jpeg', 0.88)`, then check `blob.type`.
- **Not WebP:** Safari cannot encode WebP from a canvas and silently returns a PNG (**snippet**: caniuse lists it unsupported through iOS 26.4, and a WebKit bug report describes the PNG fallback). It is also not smaller than JPEG on this noisy artwork (**estimate**).
- **Size cap:** if the long side is over 2048 px, draw the capture canvas into a smaller canvas first. A 4K screen at 100% scaling gives a 3840x2160 capture, whose JPEG would approach the upload limit in section 4. The cap applies to the emailed copy only: the capture itself and the PNG download stay at CSS-pixel size, as the owner asked. Whether a 4K kiosk should email a reduced copy at all is the owner's call.
- **Attachment, not link:** at about 1 MB the image is far under every mail limit. A link would need hosting and would leave visitor images on a public host.

Size **estimates** (ImageMagick on synthetic collages built from the repo's assets; the synthetic PNGs came out about 20% smaller than real captures, and a browser's quality scale differs a little):

| Output size | PNG | JPEG q0.80 | JPEG q0.88 | JPEG q0.92 |
|---|---|---|---|---|
| 1276x1253 | 2.7–3.4 MB | 0.20–0.44 MB | 0.28–0.60 MB | 0.49–0.93 MB |
| 1920x1080 | 3.5–4.7 MB | 0.24–0.62 MB | 0.35–0.82 MB | 0.61–1.21 MB |
| 1914x1880 | 5.8–6.9 MB | 0.33–0.80 MB | 0.50–1.06 MB | 0.91–1.69 MB |

## 3. Recommended free route: Netlify Function + Blobs + Gmail

```
 installation browser (page from Netlify)        Netlify                         Gmail
 capture -> JPEG Blob                 POST       function "capture"
 overlay: preview, email, confirm   /api/capture   check kiosk token
 queue in IndexedDB  ------------------------->    id seen before? -> answer, stop
   pending -> done   <------- answer ----------    write image + record to Blobs
                                                   send by SMTP  ----------------> visitor's inbox
                                                   mark record sent
                                                 function "capture-sweep" (scheduled)
                                                   retry stuck sends, delete old captures
                                                 function "owner-export" (owner token)
```

Steps:

1. On confirm, the browser writes `{id, email, JPEG}` to its own queue (section 7) and shows "done". It never waits for the network.
2. The queue posts the record to the `capture` function with the kiosk token.
3. The function checks the token, size and address, then looks the id up. If the id exists it answers with the stored status and does nothing else. A retried request therefore never sends a second email.
4. Otherwise it writes the image and a record (`pending`) to Blobs, sends the email, marks the record `sent`, and only then answers. It waits for the send because it was **not verified** that a function keeps running after it responds. If the send fails the record stays `pending` and the answer still says "stored".
5. A scheduled function retries records that have been `pending` for more than a few minutes and deletes captures older than the retention period.

Blobs is eventually consistent by default (changes can take up to 60 s to be visible everywhere). The id lookup and the scheduled job must ask for strong consistency, which the docs describe as opt-in (read in a summarised copy of the docs page). A crash between Gmail accepting a message and the record being marked can still produce one duplicate email; that is accepted, because a second copy of a keepsake is harmless and a lost one is not.

### Environment variables (set in Netlify, never in the repo)

| Name | Holds |
|---|---|
| `GMAIL_USER` | The sending mailbox's address |
| `GMAIL_APP_PASSWORD` | Its app password |
| `KIOSK_TOKEN` | Random string the installation browser must present to upload |
| `OWNER_TOKEN` | Random string for the export and purge function |

Never give any of these a `VITE_` prefix: Vite ships such variables to the browser.

### What the owner has to create

- A Gmail account for the show, with 2-Step Verification on and one app password. An app password opens the whole mailbox and will sit on a third-party host, so it should not be a personal account. A brand-new account may be held to lower limits (**not verified**); create it early.
- The four environment variables above.
- Nothing else: no domain, no email-provider account.

### Packages (versions on npm, 2026-12-07)

`nodemailer` 10.6.4, `@netlify/blobs` 11.1.12, `@netlify/functions` 6.2.0.

## 4. Limits that shape it

| Limit | Value | Label | Consequence |
|---|---|---|---|
| Function request body | 6 MB; about 4.5 MB for an image, because binary bodies are Base64-encoded | checked | The PNG does not fit reliably. JPEG with a size cap is required |
| Function run time | 60 s synchronous | checked | Store plus one SMTP send fits |
| Function memory | 1024 MB on free plans | checked | |
| Background functions | 256 KB body | checked | Cannot receive the image |
| Scheduled functions | All plans, 30 s per run, no request body | checked | Enough for a handful of retries per run |
| Blobs | Object up to 5 GB, key up to 600 bytes, 2 KB metadata, no expiry, no public URLs | checked (summarised copy) | Purge needs code. Images are private unless a function serves them |
| Rate limiting | Code rules on the free plan: 2 per project, per domain and IP, window up to 180 s | checked | One rule for the upload function |
| Gmail sending | 500 emails a day for a personal account; blocked 1–24 h when exceeded | checked | Covers 300 a day. Throttle and cap below it |
| Gmail message size | 25 MB | checked | No concern |
| Gmail app password | Needs 2-Step Verification; revoked when the account password changes; unavailable with Advanced Protection; Google calls app passwords "not recommended" | checked | |
| Gmail sign-in from Netlify's servers | Unknown | **not verified** | See section 12 |
| Outbound SMTP from a function | AWS says ports 465 and 587 are not restricted on Lambda (only 25); nothing Netlify-specific found | not verified for Netlify | Test before building on it |

## 5. Netlify plan: legacy (answered 2026-12-12)

The owner confirmed on 2026-12-12 that the account is on a legacy plan. The free tier is assumed here, since the owner wants the feature free; which legacy tier it is was not stated.

What that means for this plan:
- There are no credits. The credit costs and the "site is paused" risk below do not apply.
- 300 captures a day is about 9,000 function calls a month, plus about 2,900 for a sweep every 15 minutes: roughly 12,000 of the 125,000 allowed per site, about 10% (**estimate**).
- Run time would be about 8–10 hours a month at a guessed 3 s per call (**estimate**). The legacy allowance for run-time hours was not stated on the page read, so check it in the dashboard before the show.
- Bandwidth: serving each image back once (QR option, or the owner pulling images out) is about 9 GB a month at 1 MB each, of 100 GB shared with the piece's own images and sounds (**estimate**). Bandwidth is a hard limit on this plan.
- Netlify Forms is not an option: 100 submissions per site per month.
- Do not switch the account to a credit-based plan. The switch cannot be undone, and the credit-based Free plan is the tighter one for this use.

The comparison below is kept for reference.

Accounts created before 2025-09-04 are on a legacy plan unless switched; switching cannot be undone (**checked**). The plan is shown in the team dashboard under Usage & billing, Billing details, Plan.

| | Legacy free plan | Credit-based Free plan |
|---|---|---|
| Allowance | 125,000 function calls per site per month; 100 GB bandwidth per month | 300 credits per month, hard limit, no way to buy more |
| When it runs out | Bandwidth is a hard limit | **Every project on the account is paused** until the next cycle |
| What costs credits | n/a | Production deploy 15 each; compute 10 per GB-hour; bandwidth 20 per GB (function responses count); requests 2 per 10,000 |
| Forms | 100 submissions per site per month | Free and unlimited |
| Blobs | Included | Included, labelled Beta, no meter or quota listed |

All rows **checked**. Runtime hours on the legacy plan were not stated on the page read.

Cost of 300 captures a day on the credit-based plan, which this account is not on (**estimate**, assuming about 3 s per call at 1 GB):
- Store and email, nothing served back: about 75 credits a month. A 10-day show: about 27.
- The scheduled job every 15 minutes: about 8 a month.
- Serving each image back once (QR option, or the owner pulling images out to send from home): about 6 a day.
- The larger drains are elsewhere: 20 production deploys use the whole month, and the piece's own images cost 20 credits per GB served.

On the credit-based plan, running out pauses the site the installation loads from. During a show: no deploys, and watch the meter. On a legacy plan none of this is near a limit.

## 6. Fallbacks

**If Gmail does not accept sign-ins from Netlify's servers.** The function only stores. Sending moves to a small script on the owner's own computer, which reads captures through the owner-export function and sends through the same mailbox. Still free. Pulling the images out counts against the legacy plan's 100 GB of bandwidth (section 5).

**Another sender.** Brevo's free plan is the only other one usable without a domain: 300 emails a day, and a free-mail From address is replaced by an address at a Brevo domain (**snippet**). It has no headroom over 300 a day. See section 10.

**No email at all, still free.**
- *Store now, send by hand later.* The function stops after storing; the owner exports a list of id, address and image.
- *Netlify Forms with a file field.* Not usable on this account: the legacy plan allows 100 submissions a month, and only credit-based plans have unlimited forms. Almost no back-end code; the owner gets one notification per capture. Request limit 8 MB, 30 s timeout (**checked**). How long files are kept and how the spam filter treats submissions is not stated.
- *QR code or short link.* The screen shows a QR code for a link; a function serves the image from Blobs. Nothing is typed and no address is kept. The link can be shown before the upload has landed if the id is made in the browser; the link page says "not ready yet" until then.

**If the venue's internet is doubtful.** The page itself needs the connection: there is no service worker, and images and sounds are fetched as they are first used. In that case serve the built app from the installation computer and keep everything local:
- A small Node handler on that computer writes `images/<day>/<id>.jpg`, a `manifest.jsonl` line per capture and a `sendlog.jsonl` line per send event, in a folder outside the project. A sender script emails the backlog whenever a connection exists, at the venue or from home.
- Facts that matter for that route:
  - Browser storage belongs to one exact address. `localhost:3000` (dev) and `localhost:4173` (preview) are separate stores, so fix one port.
  - `vite preview` listens on the whole network unless told otherwise, because `preview.host` falls back to `server.host: true` (verified in the installed Vite 5.4.21).
  - `npm run dev` serves the whole project folder to the network, so captures must never live inside it.
- The local page can also post to the Netlify function when the connection is up (the function then needs CORS headers).

## 7. Browser side

### Queue (the minimum needed for any route)

One IndexedDB store keyed by id: `{id, email, createdAt, mime, bytes, consent, state, attempts}`.

- Write the record before any request. Show "done" when that write completes.
- Retry on a timer and on the `online` event.
- Retry on network errors, 5xx and 429. Park and flag any other 4xx (token lost, image too large, bad address): never delete it, never loop on it.
- Delete the record on a 2xx.
- Give the owner an export of everything still queued.
- Store the image as an `ArrayBuffer`, not a `Blob` (a conservative choice for WebKit; **not verified** as still necessary).
- Make ids with `crypto.getRandomValues`. `crypto.randomUUID` only exists on HTTPS or localhost (**checked**).

### Visitor flow

1. **Press capture.** Take the picture at once (move the button to `pointerdown`; `captureFrame` runs in one task). Then pause painting and sound and open the overlay. With fading presets the picture is whatever is still visible at the press.
2. **Preview.** The image, with "paint again" and "take it with me".
3. **Email.** Thumbnail, field, keyboard, consent line, a close button. "Next" enables only for a well-formed address. A chip offers a fix when the domain is one edit away from a common one.
4. **Confirm.** The address in very large type with "fix" and "send". One entry plus a confirm screen suits a kiosk better than typing twice.
5. **Done.** Shown when the local write completes. It never says "sent"; it says the image is on its way, may take a while, and to check spam. It shows a short code and a contact address for "it never arrived", then closes itself.

- **Cancel and timeout:** close discards everything. After 45–60 s idle a short countdown cancels the flow, so an abandoned form never blocks the next visitor.
- **Typo protection:** lower-case only, syntax check, one-tap domain chips, the near-miss suggestion, the confirm screen, and the code as recovery.
- **Errors:** if the capture or the local write fails, say so plainly. Do not show "done".
- **Consent line (draft, not legal advice):** the address is used only to send this image and is deleted N days after the show; the image is stored online for the same period. A mailing list would be a separate, unticked box.

### On-screen keyboard

- **Hand-built.** About 45 keys in one layout: digits, a–z, `@ . _ - +`, backspace, domain chips. `react-simple-keyboard` (3.8.304, published 2026-12-01) is the maintained library if full layouts are ever needed; the other candidates on npm were last published in 2022.
- **The field is not an `<input>`.** It is a styled element backed by React state. No OS keyboard, autofill, predictive bar or paste can then appear on any device. Whether those would re-suggest earlier visitors' addresses was **not verified**; this design removes the question.
- **When the OS keyboard would do:** on a tablet locked to the app. Not a safe bet on a touch monitor driven by a desktop OS, which is what the installation uses (**not verified**).
- **Keys act on `pointerdown`** with `preventDefault`, at least about 48 CSS px, with a visible pressed state and repeat on a held backspace.
- **The global `touch-action: none` and `user-select: none` help** (no zoom, scroll or long-press selection). Nothing in the overlay can scroll, so the consent text must be short.

### Keeping the overlay apart from the artwork

- The window `keydown` handler in `src/App.jsx` only ignores `INPUT` and `TEXTAREA` targets. Add a guard for the open overlay, or a physical `c` clears the canvas and Space changes the background while someone types.
- The canvas listeners live on `.canvas-layer` (React mouse handlers plus native `touchstart`/`touchmove`), so a full-viewport overlay above it blocks new touches and the sound engine. Three additions:
  - Exclude the overlay in `handleForegroundClick`, or presets with `fgChangeOnClick` swap the image on every key press.
  - Give `NetArtCanvas` a `paused` flag, mirrored into `propsRef`, for a touch that began before the overlay opened.
  - Add the overlay to the `hide-cursor` override beside `.start-screen` and `.capture-fab`, or a mouse pointer is invisible over the form.
- Offer the email flow only where the kiosk token is present. A visitor who opens the public site at home has no token and keeps today's plain download.
- Owner access on a touch-only screen (export, purge, queue status): a hidden gesture plus a PIN, since there is no menu button.

## 8. How image and address are related

- **Id:** `YYYYMMDD-HHMMSS-` plus six characters from an alphabet without look-alikes. It sorts by time and the suffix is the code shown to the visitor.
- **Record:** `{id, email, createdAt, bytes, consent, status, attempts, sentAt, error}`. In Blobs the image and the record are stored under the id; the address lives only in the record.
- **Never the address as a file name or key.** It would put personal data into listings, backups and logs, collide when one person makes several images, need a rename to fix a typo, and make wiping addresses mean touching every image.
- **A public image link is not the id.** If images are ever served (QR option), the link carries at least 128 random bits.

## 9. Privacy and abuse

- **The upload function must not be open.** Whatever it accepts is emailed from the show's mailbox. It requires the kiosk token, a size cap, a JPEG check, address validation and a rate-limit rule. The token is entered on the installation browser once, by typing it or through a URL fragment (never a query string), kept in `localStorage`, and never placed in the bundle.
- **No public listing.** Blobs have no public URLs. Export and purge sit behind the owner token.
- **Addresses** appear only in the record and in the mailbox's Sent folder. Never in URLs, keys, file names or logs.
- **Retention.** Blobs do not expire. The scheduled function deletes captures after the period the consent line promises; an owner command purges everything at teardown; the Sent folder is cleared by hand.
- **Served images** (QR option only) carry `X-Robots-Tag: noindex` and `Cache-Control: private, no-store`.

## 10. Free email senders compared

| Sender | Free cap | Size limit | Needed before sending to arbitrary visitors | Usable without owning a domain |
|---|---|---|---|---|
| **Gmail over SMTP** | 500 a day (checked) | 25 MB (checked) | 2-Step Verification, app password | **Yes** |
| Brevo | 300 a day (snippet) | 25 MB (snippet) | A verified sender address | Yes, with the From address replaced (snippet) |
| Mailjet | 200 a day, 6,000 a month (checked) | not stated | A validated sender | Not confirmed; below 300 a day anyway |
| Mailtrap | 150 a day, 4,000 a month (checked) | 10 MB (checked) | A verified domain you own (checked) | **No** |
| Resend | 100 a day, 3,000 a month; over-quota mail is dropped (checked) | 40 MB (checked) | A verified domain you own (checked) | **No** |
| Mailgun | 100 a day (checked) | not stated | Sandbox reaches at most 5 authorised recipients (checked) | **No** (inferred) |
| MailerSend | 500 a month, card required (checked) | 25 MB (checked) | From must match a verified or trial domain (checked) | **No** in practice |
| SMTP2GO | 1,000 a month (checked) | not stated | Sign-up refuses free-mail addresses (checked) | **No** (inferred) |
| Postmark | 100 a month (checked) | 10 MB (checked) | Confirmed sender signature | Too small |
| SendGrid | None; 60-day trial (checked) | | | |
| Amazon SES | Not free (checked) | 40 MB (checked) | Verified identity | |

- Form back-ends do not help: Formspree's free plan has 50 submissions a month, no uploads and no reply to the submitter; Web3Forms and EmailJS keep attachments for paid plans (**checked**).
- Google's sender rules require SPF or DKIM from every sender and warn against third parties using a `gmail.com` From address (**checked**). So the sound routes are: send through the mailbox's own SMTP, or use a provider with a domain you control.
- Owning a domain would not change the pick: no free API tier has headroom over 300 a day.

## 11. Implementation outline

New files:
- `netlify.toml` (the repo has none) — functions folder, the `/api/*` redirect, the schedule.
- `netlify/functions/capture.mjs` — steps 3–4 of section 3.
- `netlify/functions/capture-sweep.mjs` — scheduled retry and purge.
- `netlify/functions/owner-export.mjs` — list, download, purge; owner token.
- `src/utils/captureOutbox.js` — the queue of section 7.
- `src/components/CaptureFlow.jsx` — the overlay and its screens.
- `src/components/EmailKeyboard.jsx` — the keyboard.
- `src/components/OwnerPanel.jsx` — hidden gesture, PIN, export, purge, token entry.

Changed files:
- `src/App.jsx` — `handleSnapshot` split into "get the capture canvas" and "what to do with it"; busy guard; `e.repeat` filter; overlay state; guard in the `keydown` handler; exclusion in `handleForegroundClick`; `paused` passed down; queue started after `started`.
- `src/components/NetArtCanvas.jsx` — honour `paused` through `propsRef`.
- `src/index.css` — overlay, keyboard, cursor override.
- `package.json` — the three packages of section 3.
- `AGENTS.md` — document the flow.

Order:
1. A ten-minute test deploy: one function that sends a test message through Gmail SMTP. This settles the biggest unknown before anything else is written.
2. Overlay, keyboard and queue with owner export. This alone is the "store and send by hand" fallback.
3. The `capture` function and Blobs.
4. The scheduled function and owner export.
5. A rehearsal on the real screen, including with the network unplugged.

## 12. Uncertain or not verified

1. Which legacy tier the account is on (free is assumed), its run-time-hours allowance, and how much of the 100 GB of bandwidth the site already uses in a month.
2. Whether Gmail SMTP with an app password works from a Netlify Function at all: port reachability and Google's treatment of sign-ins from a data-centre address. Not tested.
3. Inbox placement of up to 300 similar messages a day from a personal mailbox, and whether a new account is held to a lower limit.
4. Blobs is labelled Beta with no published quota; this could change.
5. The compute estimate rests on a guessed 3 s per call.
6. Brevo's figures are from search snippets.
7. Whether a Netlify Function keeps running after it responds (the plan avoids depending on it).
8. JPEG sizes are estimates from synthetic collages, not real captures.
9. The fidelity gaps of the capture itself (see Snapshot in `AGENTS.md`) carry over to the emailed image.

Questions for the owner:
1. ~~Legacy or credit-based Netlify plan?~~ Answered 2026-12-12: legacy.
2. Is the venue's internet dependable enough to run the piece from Netlify, or should it run from the installation computer?
3. Is the installation screen touch-only, or is a keyboard or mouse within the visitors' reach?
4. Which mailbox sends, and what name and reply address should visitors see?
5. How long are addresses and images kept, where does the show take place (which privacy rules apply), and is a mailing-list opt-in wanted?
6. Language of the visitor-facing text.
7. May the images be kept or published after the show? If so the consent line must say it.
8. Expected captures per day at the peak.

## 13. Sources (public pages, read 2026-12-07)

Netlify
- https://netlify.com/pricing.md
- https://docs.netlify.com/manage/accounts-and-billing/billing/billing-for-credit-based-plans/how-credits-work/
- https://docs.netlify.com/manage/accounts-and-billing/billing/billing-for-credit-based-plans/credit-based-pricing-plans/
- https://docs.netlify.com/manage/accounts-and-billing/billing/billing-for-credit-based-plans/billing-faq-for-credit-based-plans/
- https://docs.netlify.com/manage/accounts-and-billing/billing/billing-for-legacy-plans/legacy-pricing-plans/
- https://docs.netlify.com/build/functions/configuration/
- https://docs.netlify.com/build/functions/scheduled-functions/
- https://docs.netlify.com/build/data-and-storage/netlify-blobs/
- https://docs.netlify.com/manage/forms/usage-and-billing/
- https://docs.netlify.com/manage/forms/setup/
- https://docs.netlify.com/manage/security/secure-access-to-sites/rate-limiting/

Gmail and sending
- https://support.google.com/mail/answer/22839
- https://support.google.com/mail/answer/6584
- https://support.google.com/accounts/answer/185833
- https://support.google.com/a/answer/81126
- https://nodemailer.com/usage/using-gmail
- https://docs.aws.amazon.com/ses/latest/dg/troubleshoot-smtp.html

Email providers
- https://resend.com/docs/knowledge-base/account-quotas-and-limits
- https://resend.com/docs/dashboard/domains/introduction
- https://resend.com/docs/dashboard/emails/attachments
- https://help.brevo.com/hc/en-us/articles/208580669
- https://help.brevo.com/hc/en-us/articles/16045394674066
- https://www.mailjet.com/pricing/
- https://mailtrap.io/pricing/
- https://docs.mailtrap.io/email-api-smtp/setup/sending-domain
- https://www.mailgun.com/pricing/
- https://documentation.mailgun.com/docs/mailgun/user-manual/domains/domains-sandbox
- https://www.mailersend.com/pricing
- https://www.smtp2go.com/pricing/
- https://postmarkapp.com/pricing
- https://www.twilio.com/en-us/changelog/sendgrid-free-plan
- https://aws.amazon.com/ses/pricing/
- https://www.emailjs.com/pricing/
- https://formspree.io/plans

Browser facts
- https://developer.mozilla.org/en-US/docs/Web/API/Crypto/randomUUID
- https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria
- https://webkit.org/blog/14403/updates-to-storage-policy/
- https://caniuse.com/mdn-api_htmlcanvaselement_todataurl_type_parameter_webp
- https://caniuse.com/mdn-api_canvasrenderingcontext2d_filter
