/**
 * What went wrong inside a page while the crawl read it: uncaught exceptions and
 * unhandled rejections, console errors, and responses of 400 and up. The report
 * lists them and nothing else uses them, since a page can log an error it expects.
 *
 * The text comes from a page opened with the owner's session, so only a cleaned
 * first line is kept: no query strings, no control characters, and nothing at all
 * of a message that holds something shaped like a credential.
 */

import type { Page } from "playwright-core";
import { normalizeRoute, type PageError } from "./explore.js";
import { credentialViolation } from "./explore-rules.js";

/** Most different errors kept for one page. A page that logs a counter would otherwise never stop adding. */
const MAX_KEPT = 50;
const MAX_LENGTH = 160;
/** Chromium logs every failed response to the console too, and the response itself says more. */
const LOGGED_RESPONSE = /^Failed to load resource: the server responded with a status of/;

/** A URL as the report may show it: no query, hash or user, record ids collapsed, and no origin on the site's own. */
export function shownUrl(url: string, origin: string): string {
  try {
    const parsed = new URL(url);
    // data: and blob: hold their content, or nothing worth reading, after the colon.
    if (!/^(https?|wss?):$/.test(parsed.protocol)) return parsed.protocol;
    return `${parsed.origin === origin ? "" : parsed.origin}${normalizeRoute(parsed.href, parsed.origin)}`;
  } catch {
    return "an address that cannot be read";
  }
}

/** The first line of a message with every URL in it shortened, or a note that it was left out. */
export function shownMessage(message: string, origin: string): string {
  const line = message.slice(0, 4_000).split(/[\r\n]+/).find((l) => l.trim() !== "") ?? "";
  const text = line
    .replaceAll(/\b(?:https?|wss?):\/\/[^\s"'`<>()]+/gi, (url) => shownUrl(url, origin))
    // A page must not be able to write escape codes to the terminal.
    .replaceAll(/[\p{Cc}\p{Cf}]/gu, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
  if (text === "") return "no message";
  if (credentialViolation(JSON.stringify(text), "") !== undefined) return "message left out, it holds something shaped like a credential";
  return text.length > MAX_LENGTH ? `${text.slice(0, MAX_LENGTH)}...` : text;
}

/** Start listening to a page that has not navigated yet. The result returns what came so far, first seen first. */
export function watchErrors(page: Page, origin: string): () => PageError[] {
  const seen = new Map<string, number>();
  const note = (text: string): void => {
    const count = seen.get(text);
    if (count !== undefined || seen.size < MAX_KEPT) seen.set(text, (count ?? 0) + 1);
  };
  page.on("pageerror", (error) => note(`uncaught ${shownMessage(error.name ? `${error.name}: ${error.message}` : error.message, origin)}`));
  page.on("console", (message) => {
    if (message.type() !== "error" || LOGGED_RESPONSE.test(message.text())) return;
    // Chromium names the resource that never answered beside the message, not in it.
    const from = message.text().startsWith("Failed to load resource:") ? ` (${shownUrl(message.location().url, origin)})` : "";
    note(`console error: ${shownMessage(message.text(), origin)}${from}`);
  });
  page.on("response", (response) => {
    if (response.status() >= 400) note(`HTTP ${response.status()} on ${response.request().method()} ${shownUrl(response.url(), origin)}`);
  });
  return () => [...seen].map(([text, count]) => ({ text, count }));
}
