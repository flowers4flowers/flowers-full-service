// next/utility/slack/deckOpenedMessage.js

const NOT_PROVIDED = "not provided";
const UNTITLED_DECK = "Untitled deck";
const EMPTY_VALUE = "—";

const OPENED_LABELS = {
  unlock: "Deck unlocked (first time)",
  return: "Deck reopened (return visit)",
};

const FAILED_LABEL = "Failed deck unlock";

const FAILED_REASON_LABELS = {
  incorrect_password: "Wrong password",
  missing_company_and_password: "Wrong password, no company entered",
};

const FAILED_MUTE_NOTE =
  "Further failed attempts on this deck are muted for 10 minutes.";

function escapeSlack(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function textOr(value, fallback) {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : fallback;
}

function field(label, value) {
  return {
    type: "mrkdwn",
    text: `*${label}*\n${escapeSlack(value)}`,
  };
}

export function buildDeckOpenedMessage(data) {
  const label = OPENED_LABELS[data?.kind] || OPENED_LABELS.return;
  const title = textOr(data?.title, UNTITLED_DECK);
  const client = textOr(data?.client, EMPTY_VALUE);
  const company = textOr(data?.company, NOT_PROVIDED);

  return {
    text: escapeSlack(`${label}: ${company} opened "${title}"`),
    blocks: [
      {
        type: "section",
        text: { type: "mrkdwn", text: `*${label}*` },
      },
      {
        type: "section",
        fields: [
          field("Deck", title),
          field("Client", client),
          field("Company", company),
        ],
      },
    ],
  };
}

export function buildDeckUnlockFailedMessage(data) {
  const reason =
    FAILED_REASON_LABELS[data?.reason] ||
    FAILED_REASON_LABELS.incorrect_password;
  const title = textOr(data?.title, UNTITLED_DECK);
  const client = textOr(data?.client, EMPTY_VALUE);
  const company = textOr(data?.company, NOT_PROVIDED);

  return {
    text: escapeSlack(`${FAILED_LABEL}: ${company} on "${title}" (${reason})`),
    blocks: [
      {
        type: "section",
        text: { type: "mrkdwn", text: `*${FAILED_LABEL}*` },
      },
      {
        type: "section",
        fields: [
          field("Deck", title),
          field("Client", client),
          field("Company", company),
          field("Reason", reason),
        ],
      },
      {
        type: "context",
        elements: [{ type: "mrkdwn", text: FAILED_MUTE_NOTE }],
      },
    ],
  };
}

export async function postToSlackWebhook(url, payload) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`Slack webhook failed: ${response.status} ${body}`);
  }
}
