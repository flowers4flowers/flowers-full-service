# Implementation Plan: Clarity Session Recording Link in Deck Slack Notifications

## 1. Goal

The deck Slack notifications say who opened a deck (deck, client, company) but not how they interacted with it. To see that, someone has to open Microsoft Clarity, guess the time window and filter through recordings by hand. This change adds two things to the "deck opened" Slack messages (first unlock and return visit):

- a one-click "Watch session in Clarity" button that opens the viewer's recording;
- a backup session ID, so the recording can still be found when a direct link can't be built.

## 2. Current System Behaviour

**Clarity setup**
- Clarity is loaded for every page by an inline script in `next/app/layout.js`. The project ID `vioyjktsk2` is hardcoded inside the script string.
- Clarity sets two first-party cookies on the site's domain:
  - `_clck` holds the Clarity user ID;
  - `_clsk` holds the current Clarity session.
- Both cookies are sent with every same-origin request, including the gate's POST to `/portal/<token>/unlock` and the server render of `/portal/<token>`.
- `next/utility/clarity.ts` wraps the browser API as `claritySet`, `clarityEvent` and `clarityIdentify`.
  - `clarityIdentify(customId, friendlyName)` calls `window.clarity("identify", customId, undefined, undefined, friendlyName)`.
  - It always passes `undefined` for the custom session ID and custom page ID.
- `next/components/DeckAnalytics.tsx` (rendered by `page.js` for unlocked figma and pdf decks):
  - sets Clarity custom tags (`deck_token`, `deck_title`, `deck_client`, `deck_type`, `viewer_role`, `viewer_company`);
  - calls `clarityIdentify(gaClientId, gaClientId)` once the GA client ID resolves. If GA never returns a client ID, identify is never called.

**Slack notifications**
- **First unlock:** `next/app/(portal)/portal/[token]/unlock/route.js`, after a correct password with role `client`, signs the session JWT with `issuedAt`. It then calls `notifyDeckOpened({ token, title, client, company, kind: "unlock", sessionIssuedAt })`.
- **Return visit:** `next/app/(portal)/portal/[token]/page.js`, when `resolveDeckAccess` returns role `client` and a numeric `sessionIssuedAt` (the JWT `iat`), calls `notifyDeckOpened` with `kind: "return"`.
- **After unlock:** the gate calls `router.refresh()`. This re-runs `page.js` with the same cookie and the same `iat`, which also triggers a "return" event. It is dropped by Inngest's rate limit because it has the same `rateKey`.
- **Event:** `next/utility/deckNotify.js` sends the Inngest event `deck/opened` with `{ token, title, client, company, kind, sessionIssuedAt, rateKey }`. `rateKey` is `token:sessionIssuedAt`.
- **Posting:** `sendDeckOpenedSlack` in `next/utility/inngest/functions.ts` (rate limit 1 per `rateKey` per 30 minutes) calls `buildDeckOpenedMessage(event.data)` from `next/utility/slack/deckOpenedMessage.js` and posts it to `SLACK_WEBHOOK_URL_DECKS`.
- **Current message:** a header section (the label) and a fields section (Deck, Client, Company).
- **Not covered:** admins never trigger a message. Failed-unlock messages use a separate builder and event.

**Testing setup:** there is no test runner in `next/`. Only `next lint` is available.

## 3. Desired Behaviour

**Unlock and return-visit messages**
- Both messages contain everything they contain today, plus a Clarity section underneath.
- When a usable recording link exists, the section shows:
  - an actions block with a single link button labelled "Watch session in Clarity", which opens `https://clarity.microsoft.com/player/vioyjktsk2/<clarityUserId>/<claritySessionId>`;
  - a context line showing the backup session ID, a note that it can be searched under Clarity's "Custom session ID" filter, and a note that recordings can take a while to appear.
- When no usable link exists, the section shows:
  - no button;
  - a context line saying no direct recording link is available, then the same backup session ID and search note.

**When a link counts as usable**
- **Unlock messages:** both `_clck` and `_clsk` are present in the unlock request and both parse into valid IDs. The gate page was just loaded, so the session is current.
- **Return-visit messages:** the same cookie conditions, and the `_clsk` last-activity timestamp is less than 30 minutes old. If the timestamp is older, missing or can't be parsed, the button is left out. This is deliberately cautious: a link to the wrong (previous) session is worse than no link.
- **Practical consequence:** most return visits after a break of more than 30 minutes will show only the backup ID. The button will mostly appear on first unlocks and on return visits during an ongoing session (for example, a reload mid-read).

**Backup session ID**
- The value is `<deckToken>:<sessionIssuedAt>`, the same value as the existing `rateKey`.
- Every unlocked deck view tags its Clarity session with it through Clarity's identify API (custom session ID). This happens for clients and admins, though only clients produce Slack messages.
- Because the gate page and the unlocked deck share one Clarity session (`router.refresh()` is a soft navigation), the whole session, including the gate, can be found by this ID.

**What does not change**
- Failed-unlock messages, the daily digest script, consent handling, admin behaviour, rate limiting and notification triggers.
- Nothing about the Clarity work can block the deck or the unlock. Parsing failures only remove the button.

## 4. Architecture Considerations

- **Unofficial player URL.**
  - Clarity has no documented web API that returns a recording URL or its internal session ID.
  - The format `clarity.microsoft.com/player/{projectId}/{_clck first segment}/{_clsk first segment}` is how the Clarity dashboard builds its own links, and community tools (for example the GTM template at github.com/Jude-Nwachukwu/microsoft-clarity-playback-url) use it too. It is not documented by Microsoft and may change without notice.
  - This risk is why the backup custom session ID is always included.
  - Source docs: learn.microsoft.com/en-us/clarity/setup-and-installation/clarity-api and .../identify-api.
- **Building the link on the server from request cookies, instead of in the browser.**
  - The Slack message is already produced on the server, in the unlock route and the page render.
  - Reading the cookies there needs no new client-to-server request, no new API route, and no change to how notifications are triggered.
  - Trade-off: on return visits the server render runs before Clarity's script starts the new session, which is why the freshness check exists.
- **Undocumented `_clsk` format.**
  - The value is URL-encoded. Its segments are separated by `^` (older versions used `|`).
  - The first segment is the session ID. The second segment appears to be the last-activity time in epoch milliseconds.
  - The freshness check relies on that second segment. Because it is undocumented, the parser must treat anything unexpected as "not fresh". The implementer must confirm the real format in browser DevTools before writing the parser (see Step 1).
- **New server utility `next/utility/clarityRecording.js`.**
  - It keeps cookie parsing, ID validation and URL building out of `deckNotify.js`, which stays responsible only for sending events.
  - It takes a cookie store as input, so it works with both `request.cookies` (in the route handler) and `cookies()` from `next/headers` (in the page). Both expose `get(name)?.value`.
  - It is plain JS to match `deckNotify.js` and `deckSession.js`.
- **Single source for the project ID and the session ID format.**
  - `next/utility/clarity.ts` gains two exports:
    - a `CLARITY_PROJECT_ID` constant;
    - a pure `buildClaritySessionId(token, sessionIssuedAt)` helper.
  - They are imported by `layout.js` (snippet), `clarityRecording.js` (player URL), `deckNotify.js` (backup ID in the event) and `DeckAnalytics.tsx` (identify).
  - This guarantees that the ID in Slack is exactly the ID tagged in Clarity.
  - `clarity.ts` touches `window` only inside functions, so importing it on the server is safe. Its `declare global` block is type-only.
- **Backup ID computed in `deckNotify.js`, not by callers.**
  - `notifyDeckOpened` already receives `token` and `sessionIssuedAt`.
  - Deriving the ID there keeps the two call sites simple: they only add `recordingUrl`.
- **Link computed by callers, not inside `deckNotify.js`.**
  - Each caller knows its own `kind` and has its own cookie store.
  - The callers decide the freshness requirement: off for unlock, on for return.
- **Custom session ID instead of a custom tag.**
  - Clarity's docs present custom session ID as the identifier for finding sessions by your own session concept.
  - Custom tags already carry `deck_token` but cannot tell two sessions on the same deck apart.
- **Coupling.** The Slack builder gains knowledge of the Clarity URL only through the `recordingUrl` string in the event. It does not import Clarity code except for the dashboard link constant (see Step 6). No new dependencies.

## 5. Data Flow

**First unlock**
1. The visitor loads the password gate. The Clarity script in `layout.js` runs, starts a Clarity session and writes `_clck` and `_clsk` on the domain (if consent and browser settings allow).
2. The visitor submits the form. The browser POSTs to `/portal/<token>/unlock`, and the request carries the Clarity cookies.
3. The unlock route signs the session JWT with `issuedAt`. Because the role is `client`, it asks `clarityRecording.js` for a recording URL, passing `request.cookies` with the freshness requirement off.
4. The utility:
   - reads and URL-decodes both cookies;
   - takes the first segment of each;
   - validates that both IDs contain only lowercase letters and digits;
   - returns the player URL built from `CLARITY_PROJECT_ID`, or null.
5. The route calls `notifyDeckOpened` with the existing fields plus `recordingUrl`.
6. `deckNotify.js` computes the backup session ID with `buildClaritySessionId(token, sessionIssuedAt)`. It adds `recordingUrl` (or null) and `claritySessionId` to the `deck/opened` event data.
7. Inngest runs `sendDeckOpenedSlack`. `buildDeckOpenedMessage` reads `recordingUrl` and `claritySessionId` from the event and appends the actions block and/or the context block. The message is posted to Slack.
8. In the browser, the gate calls `router.refresh()`. `page.js` renders the deck and passes `sessionIssuedAt` to `DeckAnalytics`. `DeckAnalytics` calls Clarity identify with the same backup session ID, which tags the current Clarity session (the one in the Slack link).

**Return visit**
1. The visitor opens `/portal/<token>` with a valid deck cookie. `page.js` runs on the server; the request carries whatever `_clck` and `_clsk` are left from the previous visit.
2. `page.js` asks `clarityRecording.js` for a recording URL, passing `cookies()` with the freshness requirement on. The utility also reads the `_clsk` last-activity timestamp and returns null unless it is within 30 minutes of now.
3. The flow continues as in first unlock steps 5–7, with `kind: "return"`.
4. In the browser, `DeckAnalytics` tags the new or continuing Clarity session with the backup session ID.
5. The ID is the same for every visit on the same deck cookie, because it is keyed on the cookie's `iat`. A filter search therefore returns every Clarity session for that deck cookie. That is expected and useful.

## 6. Component Responsibilities

### `next/utility/clarity.ts` (modified)
- **Responsible for:** holding the Clarity project ID constant, the backup-session-ID format, and the browser API wrappers.
- **Not responsible for:** reading cookies, or anything Slack-related.
- **New exports:**
  - `CLARITY_PROJECT_ID`: string constant `vioyjktsk2`.
  - `buildClaritySessionId(token: string, sessionIssuedAt: number)`: returns `"<token>:<sessionIssuedAt>"`.
- **Changed export:** `clarityIdentify` gains an optional `customSessionId` parameter, which is forwarded as the third argument of Clarity's identify call (replacing the hardcoded `undefined`).
  - The parameter order must follow Clarity's signature (custom ID, custom session ID, custom page ID, friendly name).
  - The existing friendly-name argument must keep its position.
- **State:** none.

### `next/utility/clarityRecording.js` (new)
- **Responsible for:**
  - parsing `_clck` and `_clsk` from a cookie store;
  - validating the extracted IDs;
  - the optional freshness check;
  - building the player URL.
- **Not responsible for:** sending events, building the backup ID, or Slack formatting.
- **Exported function:** `getClarityRecordingUrl(cookieStore, options)`.
  - `cookieStore` (required): any object with `get(name)` returning `{ value }` or undefined.
  - `options.requireFresh` (optional boolean, default false): when true, return null unless `_clsk`'s last-activity timestamp is within the freshness window.
  - Returns a URL string or null. It never throws: everything is wrapped so that any failure returns null and logs once at `console.warn`.
- **Module constants:**
  - cookie names `_clck` and `_clsk`;
  - player base URL `https://clarity.microsoft.com/player`;
  - freshness window of 30 minutes in milliseconds;
  - the ID validation pattern (lowercase letters and digits only, with a reasonable maximum length).
- **State:** none.

### `next/utility/deckNotify.js` (modified)
- **Responsible for:** adding `recordingUrl` and `claritySessionId` to the `deck/opened` event.
- **Not responsible for:** reading cookies or deciding freshness.
- **`notifyDeckOpened` parameters:** gains optional `recordingUrl` (string or null, default null).
- **Event data:** gains `recordingUrl` and `claritySessionId`. `claritySessionId` is built with `buildClaritySessionId` when `sessionIssuedAt` is a number; otherwise null.
- **Unchanged:** `rateKey` and the failed-unlock function.

### `next/utility/slack/deckOpenedMessage.js` (modified)
- **Responsible for:** rendering the Clarity section in `buildDeckOpenedMessage`.
- **Not responsible for:** validating or building URLs.
- **Input:** event data that now may include `recordingUrl` and `claritySessionId`.
- **New module constants:**
  - button label "Watch session in Clarity";
  - button `action_id` (for example `open_clarity_recording`);
  - the "no direct link" wording;
  - the search-hint wording (mentioning the "Custom session ID" filter);
  - the "recordings can take a while to appear" note;
  - optionally the Clarity dashboard URL for the project, built from `CLARITY_PROJECT_ID`.
- **Rendering rules:**
  - The actions block is added only when `recordingUrl` is a non-empty string starting with `https://clarity.microsoft.com/`. This is a defensive re-check, because event data crosses a service boundary.
  - The context block is added when either `recordingUrl` or `claritySessionId` is present. The session ID is escaped with the existing `escapeSlack` and shown in inline code formatting.
- **Unchanged:** the plain-text `text` fallback and `buildDeckUnlockFailedMessage`.

### `next/app/(portal)/portal/[token]/unlock/route.js` (modified)
- **Responsible for:** calling `getClarityRecordingUrl(request.cookies, { requireFresh: false })` inside the existing `role === "client"` branch, and passing the result as `recordingUrl` to `notifyDeckOpened`.
- **Not responsible for:** anything else. Admin and failed paths are untouched.

### `next/app/(portal)/portal/[token]/page.js` (modified)
- **Responsible for:**
  - calling `getClarityRecordingUrl(cookies(), { requireFresh: true })` inside the existing client-and-`sessionIssuedAt` branch and passing `recordingUrl` to `notifyDeckOpened`;
  - passing `sessionIssuedAt` as a new prop to both `DeckAnalytics` usages (figma and pdf).
- **Gotcha:** `cookies` must be imported from `next/headers`. `deckAccess.js` already uses it, so the page is already dynamic (`force-dynamic` is set anyway).

### `next/components/DeckAnalytics.tsx` (modified)
- **Responsible for:** also tagging the Clarity session with the backup session ID.
- **Props:** the existing `DeckDescriptor` fields (token, title, client, type, role, company; all required strings), plus `sessionIssuedAt` (optional, number or null). It is the session JWT issued-at time and is used to build the custom session ID.
- **Type:** define this as a local props type (DeckDescriptor plus the new field) rather than changing `DeckDescriptor`, because `DeckDescriptor` is shared with `useDeckAnalytics` and `PasswordGate`, which don't need it.
- **Behaviour:**
  - When `sessionIssuedAt` is a number, build the ID with `buildClaritySessionId` and pass it as the custom session ID in the identify call once the GA client ID resolves.
  - If the GA client ID times out (the existing 2-second fallback), still call identify, using the backup session ID as the custom ID too, so the session is tagged even without GA.
  - Add `sessionIssuedAt` to the effect's dependency list.
- **State:** existing refs only; no new state.

### `next/app/layout.js` (modified)
- **Responsible for:** using `CLARITY_PROJECT_ID` in the Clarity snippet string instead of the literal. No behaviour change.

### Unchanged
- `deckAccess.js`: already returns `sessionIssuedAt`.
- `deckSession.js`, `PasswordGate.js`, `useDeckAnalytics.ts`.
- `inngest/functions.ts` and `api/inngest/route.ts`: the function passes `event.data` straight to the builder, so the new fields flow through without changes.
- `scripts/slack-analytics-daily.js`.

## 7. Files Affected

| File | Why |
|---|---|
| `next/utility/clarity.ts` | Adds the project ID constant and the session-ID helper; `clarityIdentify` accepts a custom session ID. |
| `next/utility/clarityRecording.js` (new) | Parses Clarity cookies into a player URL, with an optional freshness check. |
| `next/app/layout.js` | Uses the shared project ID constant in the Clarity snippet. |
| `next/utility/deckNotify.js` | Carries `recordingUrl` and `claritySessionId` on the `deck/opened` event. |
| `next/utility/slack/deckOpenedMessage.js` | Renders the button and the context line. |
| `next/app/(portal)/portal/[token]/unlock/route.js` | Builds the recording URL for first unlocks. |
| `next/app/(portal)/portal/[token]/page.js` | Builds the recording URL for return visits (fresh only); passes `sessionIssuedAt` to `DeckAnalytics`. |
| `next/components/DeckAnalytics.tsx` | Tags the Clarity session with the backup session ID. |

## 8. Step-by-Step Implementation

### Step 1: Confirm the real cookie format (manual, before any code)
- **What:** in the local dev server or production, open a portal deck page in a browser with no consent blocker. In DevTools > Application > Cookies, record the raw values of `_clck` and `_clsk`. Confirm:
  - **Encoding:** whether the values are URL-encoded (`%5E` for `^`).
  - **`_clsk`:** whether it is split by `^` (or `|`); whether the first segment is a short lowercase alphanumeric ID; whether the second segment is a 13-digit epoch-milliseconds timestamp that updates as you interact.
  - **`_clck`:** whether its first segment is a lowercase alphanumeric ID.
  - **Link check:** open the Clarity dashboard, find the same recording (Recordings, filter by the `deck_token` tag), use its share or open-in-new-tab action, and confirm the URL matches `clarity.microsoft.com/player/vioyjktsk2/<_clck id>/<_clsk id>`.
- **Why:** the format is undocumented, and everything downstream depends on it.
- **Gotcha:** if the dashboard's own URL differs (for example extra path segments or query parameters), update the URL pattern in Step 3 to match what Clarity actually produces. If the second `_clsk` segment is not a timestamp, the freshness check cannot be built as designed. Return visits would then fall back to "backup ID only" (always null when `requireFresh` is true), and the user should be told.
- **Leads to:** Step 3's parsing rules.

### Step 2: Shared constants and identify change in `clarity.ts`
- **What:**
  - Export `CLARITY_PROJECT_ID` with value `vioyjktsk2`.
  - Export `buildClaritySessionId(token, sessionIssuedAt)` returning the colon-joined string.
  - Extend `clarityIdentify` with an optional custom session ID parameter. Pass it as the third argument to `window.clarity("identify", ...)`, keeping custom page ID `undefined` and friendly name in fifth position.
- **Why:** later steps import these from one place.
- **Gotchas:**
  - Changing the parameter order of `clarityIdentify` breaks the existing call in `DeckAnalytics.tsx`. Either add the new parameter at the end of the wrapper's own signature (and map it to Clarity's third slot internally), or update the only caller in Step 8. Search the repo for all `clarityIdentify` callers before deciding; currently there is one.
  - The ID format must not change after release, or Slack IDs and Clarity tags will stop matching for open sessions.
- **Leads to:** Steps 3, 4, 5 and 8 import from here.

### Step 3: Create `next/utility/clarityRecording.js`
- **What:** implement `getClarityRecordingUrl(cookieStore, { requireFresh })`:
  1. Read `_clck` and `_clsk` values from the store. Return null if either is missing.
  2. URL-decode each value safely. A malformed value must not throw out of the function.
  3. Split each value on `^`; if there is no `^`, split on `|`. Take the first segment of each.
  4. Validate both segments against the ID pattern (lowercase letters and digits, sensible length cap). Return null if either fails.
  5. If `requireFresh`: parse the second `_clsk` segment as an integer of epoch milliseconds. Return null if it is not a finite number, is in the future by more than a small skew allowance (for example 5 minutes), or is older than 30 minutes.
  6. Return the player URL built from the base URL, `CLARITY_PROJECT_ID`, the `_clck` ID and the `_clsk` ID, joined by `/`.
  7. Wrap the body so any unexpected error returns null after a single `console.warn` with no cookie values logged.
- **Why:** this is the only place that knows the undocumented cookie format, so a future format change is fixed in one file.
- **Gotchas:**
  - Do not log raw cookie values. They are viewer identifiers.
  - Validation is also the injection guard: only validated IDs reach the URL, so nothing user-controlled can change the host or path.
  - The function must stay synchronous and cheap, because it runs during the page render.
- **Leads to:** Steps 6 and 7 call it.

### Step 4: Use the constant in `layout.js`
- **What:** import `CLARITY_PROJECT_ID` from `../utility/clarity` and put it into the existing Clarity snippet string instead of the literal ID.
- **Why:** one source for the project ID.
- **Gotchas:**
  - The snippet is a string inside `dangerouslySetInnerHTML`. The value must end up as a quoted JS string literal in the output, exactly as today.
  - After the change, check the rendered page source to confirm the snippet still reads `"clarity", "script", "vioyjktsk2"`.
- **Leads to:** independent of the Slack work; it's grouped here because it touches the same constant.

### Step 5: Event payload in `deckNotify.js`
- **What:**
  - Add an optional `recordingUrl` parameter (default null) to `notifyDeckOpened`.
  - In the event data, add `recordingUrl` (null when not a non-empty string) and `claritySessionId` (from `buildClaritySessionId(token, sessionIssuedAt)` when `sessionIssuedAt` is a number, else null).
- **Why:** the Inngest function passes event data straight to the builder, so this is the only plumbing needed.
- **Gotchas:**
  - Leave `rateKey` exactly as is. It drives rate limiting.
  - `notifyDeckUnlockFailed` is untouched.
- **Leads to:** Step 6 reads these fields.

### Step 6: Slack rendering in `deckOpenedMessage.js`
- **What:** in `buildDeckOpenedMessage`, after the existing fields section, append:
  - **Actions block**, if `recordingUrl` passes the defensive check (non-empty string starting with `https://clarity.microsoft.com/`): a single `button` element with `plain_text` label "Watch session in Clarity", the URL, and an `action_id`.
  - **Context block**, if `recordingUrl` or `claritySessionId` is present, with one mrkdwn element:
    - when there is no URL, the "no direct recording link" wording first;
    - when `claritySessionId` exists, the escaped ID in inline code with the hint to search Clarity's "Custom session ID" filter;
    - the "recordings can take a while to appear" note.
  - Optionally, include a mrkdwn link to the Clarity project dashboard in the no-link case, so the person has somewhere to paste the ID.
- **Why:** this is the visible change the team asked for.
- **Gotchas:**
  - Slack link buttons also send an interaction payload to the Slack app's Request URL if interactivity is enabled on the app that owns the webhook. If the app has interactivity on with no handler, users may see a warning icon after clicking. The link still opens. If this is noticed in Step 10, either turn interactivity off for that Slack app or switch to a mrkdwn link in the context block.
  - Slack's button `url` limit is 3000 characters; player URLs are well under it.
  - The dashboard URL format (`https://clarity.microsoft.com/projects/view/<projectId>/dashboard`) is not officially documented either. Verify it in the browser before including it, or leave the optional link out.
  - Keep `escapeSlack` on the session ID. Do not escape the button URL, which goes in a JSON field, not mrkdwn.
- **Leads to:** this completes the message side; Steps 7 and 8 supply the data.

### Step 7: Unlock route
- **What:** inside the existing `role === "client"` branch, before calling `notifyDeckOpened`, call `getClarityRecordingUrl(request.cookies, { requireFresh: false })` and pass the result as `recordingUrl`.
- **Why:** the gate page just ran Clarity, so its session cookie is current.
- **Gotchas:**
  - `request` is the standard Next route-handler request, so `request.cookies.get(name)` is available.
  - Do not call the utility for admins or failed attempts.
  - A fast visitor can submit before Clarity's async script has written its cookies. The utility returns null and the message falls back to the backup ID. This is acceptable.
- **Leads to:** Step 8 handles the matching return path.

### Step 8: Page render and `DeckAnalytics`
- **What:**
  - **`page.js`:** import `cookies` from `next/headers` and `getClarityRecordingUrl`. Inside the existing client branch, compute the URL with `requireFresh: true` and pass it to `notifyDeckOpened`. Pass `sessionIssuedAt` to both `DeckAnalytics` elements.
  - **`DeckAnalytics.tsx`:** accept `sessionIssuedAt`. Build the backup ID when it is a number and pass it as the custom session ID in the GA-client-ID identify call. In the timeout fallback, call identify with the backup ID as both custom ID and custom session ID, but only if the GA callback has not already identified (use the existing `viewSentRef` pattern or a dedicated ref, so identify runs once per mount).
- **Why:** return visits get links only when they're trustworthy, and every unlocked session is tagged so the backup ID always works.
- **Gotchas:**
  - The `router.refresh()` render right after an unlock also runs the return branch. Its event is dropped by the existing rate limit, so the freshness check there is irrelevant.
  - `sessionIssuedAt` crosses from a server component to a client component as a prop. It is a plain number or null, so it serialises fine.
  - Per Clarity's identify docs, identify should be called on every page load, which this component already does on mount.
  - Run `next lint` and a type check after changing the TS component.
- **Leads to:** the feature is complete; Steps 9–10 verify it.

### Step 9: Local verification
- **What:** run the Next dev server and the Inngest dev server, with `SLACK_WEBHOOK_URL_DECKS` pointing to a test channel. Run every scenario in section 10.
- **Why:** there are no automated tests.

### Step 10: Deploy and confirm in production
- **What:** after deploying, unlock a test deck as a client from a normal browser. Wait until Clarity shows the session (it can take some time), click the Slack button, and confirm it opens the matching recording. Search the backup ID in Clarity's Custom session ID filter and confirm it finds the same session.
- **Why:** the player URL and cookie format can only be fully proven against the live Clarity project.
- **Gotcha:** Clarity takes time (the FAQ mentions up to a few hours) before custom filters and new sessions are searchable. Don't treat an immediate miss as failure.

## 9. Edge Cases

- **No consent (EEA, UK, CH) or cookies blocked:** Clarity sets no cookies, so there is no button; the message shows the backup ID. With no consent Clarity may also not record the session, in which case the backup ID search finds nothing. Nothing in this plan works around consent, by design.
- **Ad blocker blocks `clarity.ms`:** no cookies and no recording. Same fallback; nothing breaks.
- **Visitor submits the gate before the Clarity script has loaded:** no cookies on the unlock request, so no button on the unlock message. The session still gets tagged later by `DeckAnalytics`, so the backup ID works.
- **Stale `_clsk` on return visits:** the freshness check removes the button. If the undocumented timestamp segment is missing or changes meaning, the parser returns null; the failure mode is "no button", never "wrong session".
- **Fresh `_clsk` but Clarity starts a new session anyway** (for example after a day boundary or browser restart within 30 minutes): the link could open the preceding session. This is rare and accepted; the backup ID still finds the correct one.
- **Clarity changes the player URL or cookie format:** links break or validation starts rejecting IDs. The backup ID keeps working because it uses the documented identify API. The fix is limited to `clarityRecording.js`.
- **Malformed or tampered cookies:** decoding is guarded and IDs are validated against a strict pattern, so the worst case is no button. Nothing user-controlled reaches the URL host or path.
- **Recording not yet processed when the Slack button is clicked:** Clarity shows a not-found or empty player. The context note warns about the delay.
- **Recording older than 30 days:** Clarity's retention ends and the link stops working unless the recording was favourited in Clarity. Accepted.
- **Same browser viewing several decks in one Clarity session:** the link opens the whole session, which may include other portal pages. Accepted; the custom tags and the backup ID still identify the deck.
- **Admins:** no Slack message, so no link; `DeckAnalytics` still tags their sessions, which is harmless.
- **Old events in the Inngest queue at deploy time:** they have no `recordingUrl` or `claritySessionId` fields. The builder must treat missing fields exactly like null and render today's message.
- **Rate-limited events:** dropped as today; no change.

## 10. Test Considerations

There is no test framework; validate manually with the Next dev server, the Inngest dev server (inspect event payloads there) and a test Slack webhook.

**Manual scenarios**
1. **First unlock, normal browser:** a message arrives with the button and a context line showing `<token>:<iat>`. The button URL matches the format confirmed in Step 1, and the Inngest event shows both new fields.
2. **Immediate `router.refresh()` after unlock:** no second message (rate limit), as before.
3. **Return visit after more than 30 minutes of inactivity:** to speed this up, temporarily lower the freshness constant locally, or edit the `_clsk` timestamp in DevTools to an old value. The message shows the "no direct recording link" wording plus the backup ID, and no button.
4. **Return visit while active:** for example, reload after more than 30 minutes of continuous reading, or temporarily shorten `DECK_NOTIFY_WINDOW` locally. The button is present.
5. **Clarity cookies deleted in DevTools before unlocking:** no button, backup ID present, unlock succeeds normally.
6. **`_clsk` replaced with garbage in DevTools:** no button, no exceptions, and one warning in the server log with no cookie values.
7. **Admin unlock and admin return visit:** no Slack message, exactly as today.
8. **Failed unlock:** message unchanged, with no Clarity section.
9. **Clarity identify:** in the browser console, confirm the identify call carries the custom session ID (for example via the network payload to Clarity, or by temporarily logging in the wrapper). After processing time, the Clarity dashboard's "Custom session ID" filter finds the session.
10. **Layout snippet:** the rendered HTML still contains the project ID, and Clarity still loads on non-portal pages.
11. **Lint and types:** `next lint` passes and there are no TypeScript errors in `clarity.ts` or `DeckAnalytics.tsx`.

**Future automated tests**, if a runner is added later: `getClarityRecordingUrl` (valid, missing, malformed, `|`-delimited, stale, future and fresh cookies) and `buildDeckOpenedMessage` (with link, without link, with neither field) are pure functions and good first candidates.

## 11. Implementation Order

1. **Manual cookie-format check** (no file): confirm `_clck`/`_clsk` structure and the player URL against the live dashboard first, because every later step depends on it.
2. **`next/utility/clarity.ts`** (existing, modified): add `CLARITY_PROJECT_ID`, `buildClaritySessionId`, and the custom-session-ID parameter on `clarityIdentify`. Everything else imports these.
3. **`next/utility/clarityRecording.js`** (new): implement the cookie parser and player-URL builder using the confirmed format and the shared constant.
4. **`next/app/layout.js`** (existing, modified): switch the snippet to the shared constant while the constant is fresh in mind; isolated and easy to verify.
5. **`next/utility/deckNotify.js`** (existing, modified): add `recordingUrl` and `claritySessionId` to the event, so both callers and the builder have a contract to work against.
6. **`next/utility/slack/deckOpenedMessage.js`** (existing, modified): render the button and context line from the new event fields, safely ignoring their absence.
7. **`next/app/(portal)/portal/[token]/unlock/route.js`** (existing, modified): supply `recordingUrl` for first unlocks; this is the simplest end-to-end path to test first.
8. **`next/app/(portal)/portal/[token]/page.js`** (existing, modified): supply fresh-only `recordingUrl` for return visits and pass `sessionIssuedAt` to `DeckAnalytics`.
9. **`next/components/DeckAnalytics.tsx`** (existing, modified): tag sessions with the backup ID via identify, including the GA-timeout fallback; last because it depends on the new prop from step 8.
