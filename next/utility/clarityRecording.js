// next/utility/clarityRecording.js

import { CLARITY_PROJECT_ID } from "./clarity";

const CLCK_COOKIE = "_clck";
const CLSK_COOKIE = "_clsk";
const PLAYER_BASE_URL = "https://clarity.microsoft.com/player";
const FRESH_WINDOW_MS = 30 * 60 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const ID_PATTERN = /^[a-z0-9]{1,32}$/;
const TIMESTAMP_PATTERN = /^\d{13}$/;

function readSegments(cookieStore, name) {
  const raw = cookieStore?.get(name)?.value;

  if (typeof raw !== "string" || raw.length === 0) {
    return null;
  }

  let decoded;

  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }

  const delimiter = decoded.includes("^") ? "^" : "|";
  return decoded.split(delimiter);
}

function isFresh(lastActivity, now) {
  if (typeof lastActivity !== "string" || !TIMESTAMP_PATTERN.test(lastActivity)) {
    return false;
  }

  const timestamp = Number(lastActivity);

  return timestamp <= now + CLOCK_SKEW_MS && now - timestamp <= FRESH_WINDOW_MS;
}

export function getClarityRecordingUrl(cookieStore, { requireFresh = false } = {}) {
  try {
    const clck = readSegments(cookieStore, CLCK_COOKIE);
    const clsk = readSegments(cookieStore, CLSK_COOKIE);

    if (!clck || !clsk) {
      return null;
    }

    const [userId] = clck;
    const [sessionId, lastActivity] = clsk;

    if (!ID_PATTERN.test(userId) || !ID_PATTERN.test(sessionId)) {
      return null;
    }

    if (requireFresh && !isFresh(lastActivity, Date.now())) {
      return null;
    }

    return `${PLAYER_BASE_URL}/${CLARITY_PROJECT_ID}/${userId}/${sessionId}`;
  } catch {
    console.warn("Clarity recording URL could not be built");
    return null;
  }
}
