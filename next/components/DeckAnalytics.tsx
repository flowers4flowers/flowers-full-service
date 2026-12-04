// next/components/DeckAnalytics.tsx

"use client";

import { useEffect, useRef } from "react";
import { getGAClientId, setGAParams } from "../utility/analytics";
import {
  claritySet,
  clarityIdentify,
  buildClaritySessionId,
} from "../utility/clarity";
import { useDeckAnalytics, DeckDescriptor } from "../utility/useDeckAnalytics";

const CLIENT_ID_TIMEOUT_MS = 2000;

type DeckAnalyticsProps = DeckDescriptor & {
  sessionIssuedAt?: number | null;
};

export default function DeckAnalytics({
  token,
  title,
  client,
  type,
  role,
  company,
  sessionIssuedAt,
}: DeckAnalyticsProps) {
  const { trackDeckView } = useDeckAnalytics({
    token,
    title,
    client,
    type,
    role,
    company,
  });
  const viewSentRef = useRef(false);
  const identifiedRef = useRef(false);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setGAParams({ viewer_role: role, viewer_company: company });

    const tags: [string, string][] = [
      ["deck_token", token],
      ["deck_title", title],
      ["deck_client", client],
      ["deck_type", type],
      ["viewer_role", role],
      ["viewer_company", company],
    ];

    tags.forEach(([key, value]) => {
      if (value) {
        claritySet(key, value);
      }
    });

    const claritySessionId =
      typeof sessionIssuedAt === "number"
        ? buildClaritySessionId(token, sessionIssuedAt)
        : undefined;

    getGAClientId((clientId) => {
      identifiedRef.current = true;
      clarityIdentify(clientId, clientId, claritySessionId);

      if (!viewSentRef.current) {
        viewSentRef.current = true;
        trackDeckView(clientId);

        if (timeoutRef.current) {
          clearTimeout(timeoutRef.current);
        }
      }
    });

    timeoutRef.current = setTimeout(() => {
      if (!identifiedRef.current && claritySessionId) {
        identifiedRef.current = true;
        clarityIdentify(claritySessionId, undefined, claritySessionId);
      }

      if (!viewSentRef.current) {
        viewSentRef.current = true;
        trackDeckView();
      }
    }, CLIENT_ID_TIMEOUT_MS);

    return () => {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
      }
    };
  }, [token, title, client, type, role, company, sessionIssuedAt, trackDeckView]);

  return null;
}
