# Implementation Plan: Slack Notifications for Deck Opens and Failed Unlocks

## 1. Goal

The team has no way of knowing in real time when a client opens a deck, or when someone is struggling to get in. The only Slack signal is the daily analytics report, which arrives the next morning, groups everything together, and depends on GA4. This change posts a Slack message to a dedicated channel:
- each time a non-admin viewer opens a deck in the portal, so the team can follow up while the client is still interested;
- when a non-admin viewer enters the wrong password, so the team can resend the password or spot unexpected access attempts.

## 2. Current System Behaviour

- **Portal URL:** decks are served at `/portal/<token>`. The token is the Kirby page UUID of a child page of `decks`.
- **Gate:** `next/app/(portal)/portal/[token]/page.js` calls `resolveDeckAccess` (`next/utility/deckAccess.js`). Without a valid session cookie, it renders `PasswordGate.js`, which asks for Company and Password.
- **Unlock:** the gate POSTs `{ company, password }` to `next/app/(portal)/portal/[token]/unlock/route.js`. The route:
  - loads the deck's password and expiry with `getDeckSecret` (`next/queries/deckQuery.js`), which returns only those two fields;
  - resolves the role with `resolveViewerRole` (`next/utility/deckSession.js`): a trimmed, lowercased company of exactly `admin` gives role `admin`, any other non-empty value gives `client`;
  - checks the password and normalises the company with `normalizeCompany`: admins become `admin`, values containing `@` become `redacted`, everything else is cut to 100 characters;
  - signs a JWT with `signDeckToken`, containing `deckId`, `passwordHash`, `role` and `company`. `iat` comes from jose's `setIssuedAt()` with no argument, meaning "now";
  - sets it as the `deck_session` cookie. Client cookies last up to 90 days, or until the deck expires if sooner. Admin cookies are session cookies.
- **After unlock:** the gate calls `router.refresh()`, so `page.js` runs again on the server, finds a valid cookie, and renders the deck.
- **Return visits:** a client with a valid cookie goes straight to the deck. `page.js` renders with status `unlocked` and the unlock route is never called.
- **What `resolveDeckAccess` returns:** `{ status, meta, role, company }`. It verifies the JWT, so `payload.iat` is available but is not returned today.
- **Analytics:** browser-side only (GA4 and Clarity, via `DeckAnalytics.tsx` and `useDeckAnalytics.ts`). The daily script `scripts/slack-analytics-daily.js`, run by GitHub Actions, posts a summary to `SLACK_WEBHOOK_URL_ANALYTICS` with axios.
- **Inngest:** already set up. The client is in `next/utility/inngest/client.ts` (app id `flowers-email-processor`), the function `processEmailThread` is in `next/utility/inngest/functions.ts`, and functions are served from `next/app/api/inngest/route.ts`. `inngest.send` is already used in production from `next/app/api/postmark/inbound/route.ts`, so the event key and Vercel integration are configured. The installed version is `inngest` 3.54.2.
- **Runtime constraints:** the app runs on Next 14.0.1 on Vercel. Next 14.0.1 has no after-response hook (`after` / `unstable_after` arrived in Next 15). On Vercel, a promise that isn't awaited may be dropped once the response is sent.

## 3. Desired Behaviour

- **What triggers a notification:**
  - **First unlock:** the unlock route succeeds with role `client`.
  - **Return visit:** `page.js` renders with status `unlocked` and role `client`, whatever the deck's content type. A deck that shows "This deck is not ready yet" still notifies.
- **Admins:** viewers with role `admin` never trigger a notification.
- **Wrong-password attempts:** the unlock route rejects a password while the role is not `admin` (error `incorrect_password` with role `client`, or `missing_company_and_password`). This sends a separate "failed unlock" message.
  - **Contents:** the deck title, client, the company typed (normalised, or "not provided" if blank) and the reason ("Wrong password", or "Wrong password, no company entered").
  - **Limit:** at most one failed-attempt message per deck in any 10-minute window, however many attempts are made.
  - **Never included:** the password that was typed.
- **Never notify:**
  - a wrong password when the company typed was `admin`;
  - a correct password with a missing company (`missing_company`), since that is a form mistake, not a failed password;
  - attempts on an expired or non-existent deck.
- **Repeat limit:** at most one notification per viewer session per deck in any 30-minute window. A viewer session is one cookie, identified by deck token plus the cookie's issued-at time.
  - The `router.refresh()` render straight after a successful unlock does not produce a second "return visit" message.
  - Refreshing or reopening the deck within 30 minutes does not notify.
  - Reopening after 30 minutes notifies again as a return visit.
- **Message contents:** the Slack message, posted to a new webhook `SLACK_WEBHOOK_URL_DECKS`, shows:
  - the deck title;
  - the deck's client field from the CMS;
  - the company the viewer entered, as stored in the cookie. Old cookies without a company show "not provided";
  - whether this was a first unlock or a return visit.
- **Never blocks the deck:** a missing webhook, an Inngest outage or a Slack error never stops the deck loading or the unlock succeeding. Failures are logged on the server.
- **Out of scope:** the daily Slack report, GA4 and Clarity tracking, and the gate UI all stay as they are.

## 4. Architecture Considerations

- **Inngest instead of a direct Slack call from the request.**
  - On Next 14 on Vercel, a direct Slack post would have to be awaited during the request, which adds Slack's round trip (typically 200–500ms) to every client page load.
  - With Inngest, the request only awaits `inngest.send`, which is a single short call to Inngest. Slack delivery happens in a separate function invocation, with retries.
  - Inngest is already deployed and used the same way, so there's no new dependency or infrastructure.
  - Trade-off: the page load still waits for `inngest.send`. This is small but not zero, and the plan accepts it.
- **Repeat limit with Inngest `rateLimit` instead of storage.**
  - The function is configured with `rateLimit` (limit 1, period 30 minutes), keyed on an event field holding `<deckToken>:<iat>`. Inngest drops any event over the limit for that key, so the function never runs for it.
  - This avoids a Mongo collection or an extra cookie. A server component can't set cookies in Next 14, so a cookie-based limit on return visits wouldn't work.
  - Inngest documents `rateLimit` as a hard limit where extra events are skipped, not queued. That's the behaviour we want. Throttle would queue them, and debounce would delay the first message.
- **Session identity = deck token + JWT `iat`.**
  - Each successful unlock issues a fresh cookie with its own `iat`, so different people, devices and browsers get separate keys.
  - The unlock route must know the `iat` it signed so its event uses the same key as the page render that follows. The plan makes the route choose the issued-at timestamp itself and pass it to `signDeckToken`, rather than reading it back.
  - Keying on company instead was rejected: two different people from the same company would hide each other's visits.
- **Ordering assumption:**
  - The unlock route awaits its send before it responds.
  - The browser only calls `router.refresh()` after receiving that response, so the "unlock" event always reaches Inngest before the page's "return" event. The unlock message wins and the return event is dropped.
  - If the unlock send fails, the page's return event goes through and Slack shows a "return visit". That is acceptable degradation.
- **Where the notify call sits:**
  - The unlock route already has everything except title and client. `getDeckSecret` is extended to also select title and client, so the route doesn't make a second Kirby call.
  - `page.js` already has `meta.title` and `meta.client`.
  - Both call one shared helper so the event shape is defined in one place.
- **Separation of concerns:**
  - **`deckNotify.js`:** knows how to describe a deck-open as an Inngest event.
  - **`slack/deckOpenedMessage.js`:** knows Slack's payload format and how to post to the webhook.
  - **Inngest function:** joins the two and owns retry and rate-limit policy.
  - `deckOpenedMessage.js` is placed under `utility/slack/` so future Slack messages from the Next app have a home.
- **HTTP client:** `fetch` (available in Next 14 on Node 18+) rather than axios. axios is only a dependency of the root scripts package, not of `next/package.json`.
- **Webhook not configured:** if `SLACK_WEBHOOK_URL_DECKS` is unset, the Inngest function logs a warning and finishes successfully without posting or retrying. Local development and preview deployments then work without a webhook.
- **Failed attempts use a separate event and function.**
  - Failed attempts are sent as their own event `deck/unlock-failed`, handled by a second Inngest function with its own `rateLimit` (limit 1, period 10 minutes) keyed on the deck token alone.
  - A failed attempt has no session cookie, so there is no per-viewer identity to key on. Keying per deck caps the volume during a guessing run, while still showing the first failure promptly.
  - Keying on IP address was rejected: it isn't needed for the goal and would mean sending viewer IPs to Inngest.
  - The trade-off: if two different people fail on the same deck within 10 minutes, only the first is reported. That is acceptable for an alert whose purpose is "someone is having trouble with this deck".
  - A separate function, rather than a `kind` on `deck/opened`, keeps the two rate limits independent: a failure must never use up the open-notification slot, and the other way round.
- **Admin-typed failures stay quiet.** Typing `admin` with a wrong password is almost always the team mistyping. This matches the daily report, which also leaves out failed unlocks from admins. The trade-off: someone guessing while posing as admin won't alert the channel.
- **Untrusted input in Slack:** the company is typed by the viewer. Slack mrkdwn treats `<`, `>` and `&` as control characters, and something like `<!channel>` would ping the whole channel. All dynamic text must be escaped before going into the message.

## 5. Data Flow

**First unlock**
1. The viewer submits company and password on the gate.
2. The unlock route validates both, resolves role `client`, normalises the company, and loads the deck's password, expiry, title and client through the extended `getDeckSecret`.
3. The route takes the current time in whole seconds as the issued-at value and passes it to `signDeckToken`, which writes it into the JWT as `iat`.
4. Because the role is `client`, the route calls the notify helper with: the deck token, title, client, normalised company, kind `unlock`, and the issued-at value.
5. The helper builds a rate-limit key from the token and issued-at value, and awaits `inngest.send` with event name `deck/opened` and data containing all of the above. Errors are caught and logged.
6. The route sets the cookie and responds as it does today.

**Return visit (and the refresh straight after unlock)**
1. `page.js` calls `resolveDeckAccess`, which now also returns the verified payload's `iat` as `sessionIssuedAt`.
2. If the status is `unlocked` and the role is `client`, `page.js` calls the notify helper with: the token, `meta.title`, `meta.client`, the company, kind `return`, and `sessionIssuedAt`.
3. This happens before branching on content type, so every content-type branch, including "not ready yet", is covered.
4. The helper sends the same event shape.

**Wrong-password attempt**
1. The viewer submits a wrong password.
2. The unlock route loads the deck through the extended `getDeckSecret` and resolves the role. A blank company gives a null role.
3. If the password check fails and the role is not `admin`:
   - the route normalises the company with `normalizeCompany(company, role)`, which also redacts email addresses;
   - it awaits `notifyDeckUnlockFailed` with the deck token, title, client, normalised company and reason (`incorrect_password` or `missing_company_and_password`).
4. The helper awaits `inngest.send` with event name `deck/unlock-failed`. Errors are caught and logged.
5. The route returns the same 401 JSON as today.
6. Inngest applies the per-deck 10-minute rate limit. If the event isn't skipped, the failure function posts a "failed unlock" message to the same webhook.

**Delivery**
1. Inngest receives `deck/opened`. The function's `rateLimit` reads the key from the event data.
2. If a run for that key has already started within 30 minutes, the event is skipped and nothing else happens.
3. Otherwise the function runs. In a single step, it:
   - reads `SLACK_WEBHOOK_URL_DECKS`;
   - builds the message from the event data;
   - posts it with `fetch`.
4. A non-2xx response throws, so Inngest retries the step under the function's retry policy.
5. The message appears in the dedicated Slack channel.

## 6. Component Responsibilities

### `next/utility/deckNotify.js` (new)
- **Responsible for:**
  - exporting the constants `DECK_OPENED_EVENT` (`"deck/opened"`) and `DECK_NOTIFY_WINDOW` (`"30m"`);
  - exporting the async function `notifyDeckOpened`, which takes one object argument:
    - `token` (string, required);
    - `title` (string, optional, defaults to empty);
    - `client` (string, optional, defaults to empty);
    - `company` (string, optional, defaults to "not provided");
    - `kind` (`"unlock"` or `"return"`, required);
    - `sessionIssuedAt` (number, seconds, required);
  - building `rateKey` as token, colon, issued-at value;
  - awaiting `inngest.send` with the event name and data;
  - catching and logging every error, and never rethrowing;
  - also exporting the constants `DECK_UNLOCK_FAILED_EVENT` (`"deck/unlock-failed"`) and `DECK_FAILED_NOTIFY_WINDOW` (`"10m"`);
  - also exporting the async function `notifyDeckUnlockFailed`, which takes one object argument:
    - `token` (string, required);
    - `title` (string, optional);
    - `client` (string, optional);
    - `company` (string, optional, defaults to "not provided" when blank);
    - `reason` (`"incorrect_password"` or `"missing_company_and_password"`, required);
  - `notifyDeckUnlockFailed` sends those fields as event data, has the same try/catch guarantee, and never accepts or sends the password.
- **Not responsible for:** deciding whether a viewer is a client or whether an attempt counts as a failure (callers check this), Slack formatting, or limiting repeats.
- **State:** none.

### `next/utility/slack/deckOpenedMessage.js` (new)
- **Responsible for:**
  - exporting `buildDeckOpenedMessage(data)`, which returns a Slack webhook payload object with:
    - a top-level plain-text `text` fallback for notifications;
    - a `blocks` array: one section headed by the kind label ("Deck unlocked" or "Deck reopened"), then fields for Deck, Client and Company;
    - all dynamic values escaped;
  - exporting `postToSlackWebhook(url, payload)`, which POSTs JSON with `fetch` and throws an error including the status code and response text when the response is not ok;
  - exporting `buildDeckUnlockFailedMessage(data)`, which returns a payload with:
    - a `text` fallback;
    - a section headed "Failed deck unlock";
    - fields for Deck, Client, Company and Reason, using readable reason labels ("Wrong password", "Wrong password, no company entered");
    - a short context line saying repeat failures on this deck are muted for 10 minutes;
  - holding the wording constants (labels, reason labels, the "not provided" fallback, the untitled-deck fallback);
  - a small internal escape helper for `&`, `<` and `>`.
- **Not responsible for:** reading env vars, Inngest, or deciding when to send.
- **State:** none.

### Inngest function `sendDeckOpenedSlack` in `next/utility/inngest/functions.ts` (modified file, new export)
- **Configuration:**
  - id `send-deck-opened-slack`, name "Send Deck Opened Slack";
  - `retries: 3`;
  - `rateLimit` with limit 1, period `DECK_NOTIFY_WINDOW`, key expression `event.data.rateKey`;
  - trigger: event `DECK_OPENED_EVENT`.
- **Responsible for:**
  - reading `SLACK_WEBHOOK_URL_DECKS`, then logging and returning `{ skipped: "no_webhook" }` if it is missing;
  - otherwise, in one `step.run` named `post-to-slack`, building and posting the message;
  - returning `{ sent: true }`.
- **Not responsible for:** filtering admins, which is done upstream.

### Inngest function `sendDeckUnlockFailedSlack` in `next/utility/inngest/functions.ts` (modified file, new export)
- **Configuration:**
  - id `send-deck-unlock-failed-slack`, name "Send Deck Unlock Failed Slack";
  - `retries: 3`;
  - `rateLimit` with limit 1, period `DECK_FAILED_NOTIFY_WINDOW`, key expression `event.data.token`;
  - trigger: event `DECK_UNLOCK_FAILED_EVENT`.
- **Behaviour:** the same as `sendDeckOpenedSlack`, including the missing-webhook skip, but using `buildDeckUnlockFailedMessage`.

### `next/app/api/inngest/route.ts` (modified)
- **Responsible for:** registering `sendDeckOpenedSlack` and `sendDeckUnlockFailedSlack` alongside `processEmailThread` in the `functions` array.

### `next/utility/deckSession.js` (modified)
- **Change:** `signDeckToken` accepts a sixth argument `issuedAt` (number, seconds, optional). When it's provided it is passed to `setIssuedAt`. When it's omitted, the current behaviour is unchanged.

### `next/utility/deckAccess.js` (modified)
- **Change:** `resolveDeckAccess` also returns `sessionIssuedAt`:
  - the verified payload's `iat` when the deck is unlocked and `iat` is a number;
  - otherwise null.
  - Every return branch includes the key.

### `next/queries/deckQuery.js` (modified)
- **Change:** `getDeckSecret` also selects `title` and `client` (`page.client.value`), and returns them as strings that default to empty.

### `next/app/(portal)/portal/[token]/unlock/route.js` (modified)
- **Responsible for (addition):**
  - computing the issued-at value once;
  - passing it to `signDeckToken`;
  - when the role is `client`, awaiting `notifyDeckOpened` with kind `unlock` before building the response;
  - in the two wrong-password branches (`missing_company_and_password`, and `incorrect_password` when the role is not `admin`), awaiting `notifyDeckUnlockFailed` with the normalised company and the error code as the reason, before returning the existing 401.

### `next/app/(portal)/portal/[token]/page.js` (modified)
- **Responsible for (addition):** after the locked and expired checks, when the role is `client` and `sessionIssuedAt` is a number, awaiting `notifyDeckOpened` with kind `return` before branching on content type.

### Unchanged components
`PasswordGate.js`, `DeckAnalytics.tsx`, `useDeckAnalytics.ts`, `DeckSessionWatcher.js`, the `pdf-file` and `session-status` routes, and `scripts/slack-analytics-daily.js` all stay the same.

## 7. Files Affected

- `next/utility/slack/deckOpenedMessage.js` (new): builds the opened and failed-unlock Slack payloads and posts them to a webhook.
- `next/utility/deckNotify.js` (new): event names, window constants, and the helpers that send `deck/opened` and `deck/unlock-failed`.
- `next/utility/inngest/functions.ts`: adds the rate-limited `sendDeckOpenedSlack` and `sendDeckUnlockFailedSlack` functions.
- `next/app/api/inngest/route.ts`: registers both new functions.
- `next/utility/deckSession.js`: lets callers set the JWT issued-at time.
- `next/utility/deckAccess.js`: exposes the session's issued-at time.
- `next/queries/deckQuery.js`: `getDeckSecret` also returns title and client.
- `next/app/(portal)/portal/[token]/unlock/route.js`: sends the `unlock` notification for clients, and the failed-unlock notification for non-admin wrong-password attempts.
- `next/app/(portal)/portal/[token]/page.js`: sends the `return` notification for clients.
- Environment, not code: add `SLACK_WEBHOOK_URL_DECKS` to `next/.env.local` and to the Vercel project's environment variables.

## 8. Step-by-Step Implementation

### Step 1: Create the Slack webhook (manual)
- **What:**
  1. In Slack, create a channel for deck activity.
  2. In the Slack app that owns the existing analytics webhook (or a new app), enable Incoming Webhooks and add a webhook for that channel.
  3. Add its URL as `SLACK_WEBHOOK_URL_DECKS` in Vercel (Production, and Preview if wanted) and in `next/.env.local`.
- **Why:** the function needs somewhere to post. Doing this first lets every later step be tested end to end.
- **Gotchas:**
  - Changes to Vercel env vars only apply to new deployments.
  - Never commit the URL.
  - Leaving it unset on Preview is fine. The function will skip.

### Step 2: Slack message module
- **What:** create `next/utility/slack/deckOpenedMessage.js` with `buildDeckOpenedMessage` and `postToSlackWebhook`, as described in section 6.
  - **Kind labels:** `unlock` gives "Deck unlocked (first time)". `return` gives "Deck reopened (return visit)".
  - **Fallback `text`:** one line combining the label, company and deck title, so phone notifications are readable.
  - **Fields:** Deck (title, or "Untitled deck"), Client (CMS client, or a dash), Company (or "not provided").
  - Also add `buildDeckUnlockFailedMessage` as described in section 6. It shares the escape helper and fallbacks.
- **Why:** it keeps Slack formatting in one place that can be tested.
- **Gotchas:**
  - Escape `&` before `<` and `>`, or the escapes get escaped again.
  - Slack webhooks return a plain-text body (`ok` or an error string), not JSON, so read the body as text.
  - A `fetch` error is not raised for HTTP error codes, so check `response.ok` explicitly and throw.
- **Connects to:** Step 4 imports both exports.

### Step 3: Notify helper and constants
- **What:** create `next/utility/deckNotify.js` with the two constants and `notifyDeckOpened`, as described in section 6. Import `inngest` from `./inngest/client`. The event data fields are `token`, `title`, `client`, `company`, `kind`, `sessionIssuedAt` and `rateKey`. Also add the failed-attempt constants and `notifyDeckUnlockFailed`. Its event data fields are `token`, `title`, `client`, `company` and `reason`.
- **Why:** both call sites share one event shape, and the function's trigger and rate-limit window refer to the same constants.
- **Gotchas:**
  - Wrap the whole send in try/catch and log with a clear prefix (for example "Deck notify failed:"), so a failed Inngest call can never become a 500 on unlock or an error page on the deck.
  - In local development without an Inngest dev server or event key, `inngest.send` throws. The catch handles that, but expect the log line locally.
- **Connects to:** used by Steps 7 and 8. The constants are used by Step 4.

### Step 4: Inngest function
- **What:** in `next/utility/inngest/functions.ts`, add and export `sendDeckOpenedSlack` and `sendDeckUnlockFailedSlack`, configured as in section 6. Import the four constants from `../deckNotify`, and the builders and poster from `../slack/deckOpenedMessage`.
- **Why:** it delivers the message in the background, with retries and the repeat limit.
- **Gotchas:**
  - The `rateLimit` key is an expression evaluated by Inngest, written as the string `event.data.rateKey`. It is not a JavaScript template.
  - Per Inngest's docs, the rate limit period must be between 1 second and 24 hours. `30m` is valid.
  - Read the env var outside `step.run`, so the "no webhook" branch doesn't record a step. Put the POST inside `step.run` so retries apply only to it.
  - The project allows importing JS into TS (`allowJs: true`, `strict: false`), so the imports from `.js` files compile.
- **Connects to:** Step 5 registers it.

### Step 5: Register the function
- **What:** in `next/app/api/inngest/route.ts`, import both new functions and add them to the `functions` array.
- **Why:** Inngest only knows about functions served from this endpoint.
- **Gotcha:** after deploy, Inngest has to re-sync the app to see the new function. With the Vercel integration this happens automatically on deploy. Check the Inngest dashboard (Step 10).

### Step 6: Issued-at plumbing in session and access
- **What:**
  - In `next/utility/deckSession.js`, add the optional sixth argument `issuedAt` to `signDeckToken`. Call `setIssuedAt(issuedAt)` when it's a number, and `setIssuedAt()` otherwise.
  - In `next/utility/deckAccess.js`, add `sessionIssuedAt` to every return object. Its value is `payload.iat` when unlocked and numeric, otherwise null.
- **Why:** the rate-limit key needs the same session identity at unlock time and at page-render time.
- **Gotchas:**
  - jose's `iat` is in whole seconds. The value the route computes must also be whole seconds (floor of milliseconds divided by 1000), or the keys won't match.
  - `resolveDeckAccess` is also used by `session-status/route.js`, which only reads `status`. The extra field is harmless there.
- **Connects to:** Steps 7 and 8 use both changes.

### Step 7: Unlock route
- **What:** in `next/queries/deckQuery.js`, extend `getDeckSecret`'s selection and return value with `title` and `client`. Then, in `unlock/route.js`, after all validation passes:
  1. compute `issuedAt` once in seconds;
  2. pass it to `signDeckToken`;
  3. if the role is `client`, await `notifyDeckOpened` with the token, the deck's title and client, the normalised company, kind `unlock` and `issuedAt`;
  4. build the response and set the cookie exactly as now.

  Also, in the existing failure branches:
  - **`missing_company_and_password`** (role null, wrong password): await `notifyDeckUnlockFailed` with the normalised company (it will be blank, so the helper shows "not provided") and that reason.
  - **`incorrect_password`:** await it only when the role is `client`.
  - **`missing_company`:** the password was correct, so leave it unchanged.
- **Why:** this is the only place that knows whether a password attempt succeeded or failed.
- **Gotchas:**
  - Send the open notification only after every failure branch, so a failed attempt never shows up as an open.
  - Never pass the submitted password to the helper.
  - Normalise the company in the failure branches too, so emails are redacted. At the moment `viewerCompany` is only computed after the checks, so compute it once, earlier.
  - Use the normalised company (`viewerCompany`), not the raw input, so emails stay redacted in Slack.
  - `getDeckSecret` is only used by the unlock route (check with a search before editing). Adding fields is backwards compatible.

### Step 8: Deck page
- **What:** in `page.js`, take `sessionIssuedAt` from `resolveDeckAccess` as well. After the `locked` branch and before the Figma, PDF and "not ready" branches, if the role is `client` and `sessionIssuedAt` is a number, await `notifyDeckOpened` with the token, `meta.title`, `meta.client`, the company, kind `return` and `sessionIssuedAt`.
- **Why:** return visits never hit the unlock route, and placing the call before the content branches covers every content type in one place.
- **Gotchas:**
  - The page is `force-dynamic`, so it runs on every request. That's intended. The rate limit stops repeats.
  - Don't put the call inside a client component. It must run on the server, where the Inngest event key is available.
  - The refresh straight after unlock also reaches this point. That's expected, and the rate limit drops it because the unlock event used the same key.

### Step 9: Local verification
- **What:**
  1. Run the Inngest dev server (`npx inngest-cli@latest dev`) alongside `next dev`.
  2. Put a test webhook in `.env.local`.
  3. Work through the scenarios in section 10.
- **Why:** it confirms the event shape, the rate limit and the Slack formatting before deploying.
- **Gotcha:** check in the dev server UI that rate-limited events show as skipped, not failed.

### Step 10: Deploy and confirm
- **What:**
  1. Deploy.
  2. In the Inngest dashboard, confirm the app shows `send-deck-opened-slack`.
  3. Unlock a test deck as a client and as `admin` in production, and confirm only the client unlock posts.
- **Why:** this checks that the sync, the env var and the production event key all work.

## 9. Edge Cases

- **Webhook missing in an environment:** the function logs and returns skipped, with no retries and no error noise.
- **Slack down or returning an error:** the step throws, and Inngest retries up to 3 times with backoff. If it still fails, the run is marked failed in the dashboard. The viewer is unaffected.
- **Inngest send fails (outage, missing event key):** caught and logged in `notifyDeckOpened`. The unlock or page load continues. A notification is lost for that open.
- **Unlock send fails but the next page-load send succeeds:** Slack shows "reopened (return visit)" instead of "unlocked". This is acceptable and rare.
- **Old cookies:**
  - cookies issued before this change have a valid `iat` from jose's default, so they work with the new key;
  - cookies without a company show "not provided";
  - cookies without a valid role are already treated as locked.
- **Same client on two devices or browsers:** different cookies give different `iat` values, so each produces its own notifications. This is intended.
- **Two unlocks in the same second on the same deck:** both would get the same key, and the second is skipped. This is extremely unlikely and harmless.
- **Client typed something malicious, such as `<!channel>`:** escaping turns it into literal text, so no mention is triggered.
- **Client typed an email address:** it's already "redacted" by `normalizeCompany` before it reaches the event.
- **Admin viewer:** both call sites check the role before notifying, so nothing is sent.
- **A client who types "admin":** treated as admin, so no notification. This matches the existing daily-report behaviour.
- **Deck expires while a cookie is still valid:** `resolveDeckAccess` returns `expired` before role checks, so no notification.
- **Password changed in the CMS:** old cookies become locked (the hash doesn't match), so no notification until the viewer unlocks again, which then notifies as `unlock`.
- **Vercel cold start:** the extra Inngest send adds a little to an already slow first request. It's accepted.
- **Bots or link unfurlers fetching the portal URL:** they have no cookie, so they hit the gate. Loading the gate doesn't notify; only a submitted wrong password does.
- **Repeated password guessing on one deck:** the first failure is reported, and the rest are dropped for 10 minutes. A long run of guessing produces about six messages an hour. If that becomes noisy, lengthen `DECK_FAILED_NOTIFY_WINDOW`.
- **A client fails, then succeeds straight away:** one failed-unlock message, then one unlock message. The two limits are independent, so both are sent. This is the expected and useful sequence.
- **A different client fails on the same deck within 10 minutes of another failure:** not reported, a known trade-off of keying per deck (section 4).
- **Wrong password with company `admin`:** deliberately not reported.
- **Failed-attempt send makes the 401 slower:** it adds the `inngest.send` time to the error response. This is acceptable, and it slightly slows down guessing too.

## 10. Test Considerations

**Manual, local with the Inngest dev server and a test webhook**
- **Client first unlock:** exactly one Slack message labelled as unlocked, showing the correct deck title, client and company. The dev server shows the follow-up return event as rate-limited or skipped.
- **Refresh within 30 minutes:** no new message, and the event shows as skipped.
- **Return after the window:** to test without waiting, temporarily change the window constant to `1m`, wait, refresh, and expect one "reopened" message. Revert the constant afterwards.
- **Admin unlock and admin refresh:** no events sent at all. Check the dev server's event list.
- **Wrong password with a client company:** one "Failed deck unlock" message showing the typed company and "Wrong password". The password itself appears nowhere in the Slack message or in the Inngest event payload.
- **Wrong password with a blank company:** one message with company "not provided" and reason "Wrong password, no company entered".
- **Several wrong passwords within 10 minutes:** only the first posts. The rest show as skipped in the dev server.
- **Wrong password with company `admin`, missing company with a correct password, and an expired deck:** no failed-unlock events sent.
- **A failure followed by a correct unlock:** a failed message, then an unlock message.
- **Company with `<`, `>` or `&`:** rendered literally in Slack.
- **Company that is an email address:** shown as "redacted".
- **Webhook env var removed:** the function run succeeds with the skipped result and a log line, and the deck works normally.
- **Inngest dev server stopped:** unlock and deck page still work, and the server log shows "Deck notify failed".
- **Each content type:** Figma, PDF and a deck with neither (not ready) each notify on a client return visit.

**Production**
- Repeat the client and admin checks on one test deck after deploy.

**Automated**
- The repo has no test runner set up for the Next app. If one is added later, the best candidates for unit tests are:
  - `buildDeckOpenedMessage`: labels, fallbacks, escaping;
  - `notifyDeckOpened`: swallows errors, builds the rate key correctly.
- Adding a test framework is out of scope for this change.

## 11. Implementation Order

1. **Slack and Vercel environment (manual):** create the webhook and set `SLACK_WEBHOOK_URL_DECKS` first, so every later step can be tested against a real channel.
2. **`next/utility/slack/deckOpenedMessage.js` (new):** the opened and failed-unlock payload builders and the poster. It has no dependencies, so it comes first.
3. **`next/utility/deckNotify.js` (new):** the event constants and both send helpers. The functions and the call sites depend on it.
4. **`next/utility/inngest/functions.ts` (existing):** adds both rate-limited Slack functions using the two new modules.
5. **`next/app/api/inngest/route.ts` (existing):** registers both functions so Inngest can run them.
6. **`next/utility/deckSession.js` (existing):** lets `signDeckToken` take an explicit issued-at, which the unlock route needs.
7. **`next/utility/deckAccess.js` (existing):** exposes `sessionIssuedAt`, which the page needs.
8. **`next/queries/deckQuery.js` (existing):** `getDeckSecret` returns title and client for the unlock message.
9. **`next/app/(portal)/portal/[token]/unlock/route.js` (existing):** sends the `unlock` notification and the failed-unlock notifications, using steps 3, 6 and 8.
10. **`next/app/(portal)/portal/[token]/page.js` (existing):** sends the `return` notification last, once the unlock path is working, so the rate-limit interaction between the two can be checked straight away.
