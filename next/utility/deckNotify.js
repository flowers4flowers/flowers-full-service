// next/utility/deckNotify.js

import { inngest } from "./inngest/client";
import { buildClaritySessionId } from "./clarity";

export const DECK_OPENED_EVENT = "deck/opened";
export const DECK_NOTIFY_WINDOW = "30m";

export const DECK_UNLOCK_FAILED_EVENT = "deck/unlock-failed";
export const DECK_FAILED_NOTIFY_WINDOW = "10m";

const NOT_PROVIDED = "not provided";

function companyOrFallback(company) {
  return typeof company === "string" && company.trim().length > 0
    ? company
    : NOT_PROVIDED;
}

export async function notifyDeckOpened({
  token,
  title = "",
  client = "",
  company,
  kind,
  sessionIssuedAt,
  recordingUrl = null,
}) {
  try {
    await inngest.send({
      name: DECK_OPENED_EVENT,
      data: {
        token,
        title,
        client,
        company: companyOrFallback(company),
        kind,
        sessionIssuedAt,
        rateKey: `${token}:${sessionIssuedAt}`,
        recordingUrl:
          typeof recordingUrl === "string" && recordingUrl.length > 0
            ? recordingUrl
            : null,
        claritySessionId:
          typeof sessionIssuedAt === "number"
            ? buildClaritySessionId(token, sessionIssuedAt)
            : null,
      },
    });
  } catch (error) {
    console.error("Deck notify failed:", error);
  }
}

export async function notifyDeckUnlockFailed({
  token,
  title = "",
  client = "",
  company,
  reason,
}) {
  try {
    await inngest.send({
      name: DECK_UNLOCK_FAILED_EVENT,
      data: {
        token,
        title,
        client,
        company: companyOrFallback(company),
        reason,
      },
    });
  } catch (error) {
    console.error("Deck unlock-failed notify failed:", error);
  }
}
