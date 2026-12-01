// Generic POST — covers Discord/Slack (which both accept a JSON {content}-
// or {text}-shaped payload via an incoming webhook URL), ntfy (accepts a
// plain-text POST body), and Telegram (via its bot API's sendMessage
// endpoint, url-shaped the same way). The channel config's `url` and
// optional `bodyTemplate` are what differ per destination, not the code path.
//
// Security: the message can quote text an attacker chose (a probed URL, a
// sign-in email). Disguised links and mentions in it are already broken up
// by defangChat (templates.ts); on top of that, a Discord webhook using the
// default body is sent with mentions switched off entirely (see below).

import { own } from "../../lib/own.js";
import { defangChat } from "./templates.js";

/**
 * Whether a URL is a Discord webhook (discord.com or discordapp.com,
 * including the ptb./canary. test-build hosts). Parsed with URL, so a
 * look-alike such as "https://evil.example/discord.com/api/webhooks" doesn't
 * count.
 *
 * @param url the channel's webhook URL
 */
export function isDiscordWebhook(url: string): boolean {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    const discord = ["discord.com", "discordapp.com"].some((d) => host === d || host.endsWith(`.${d}`));
    return discord && u.pathname.startsWith("/api/webhooks/");
  } catch {
    return false;
  }
}

/**
 * Sends a message to the channel's webhook URL.
 *
 * @param config the channel config: `url`, and optionally `bodyTemplate`
 *   (JSON with {{name}} placeholders; defaults to {"content": "{{message}}"})
 * @param message the rendered alert/security text
 * @param vars other alert values a custom template can use
 * Side effect: one HTTP POST to the configured URL. Throws if it's refused.
 */
export async function sendWebhook(config: unknown, message: string, vars: Record<string, unknown> = {}) {
  const url = typeof config === "object" && config && "url" in config ? String((config as { url: unknown }).url) : undefined;
  if (!url) throw new Error("Webhook channel config is missing 'url'");

  const custom = typeof config === "object" && config && "bodyTemplate" in config ? String((config as { bodyTemplate: unknown }).bodyTemplate) : undefined;

  let body: string;
  if (!custom && isDiscordWebhook(url)) {
    // Discord with the default body: allowed_mentions {parse: []} tells
    // Discord not to ping anyone, whatever the text says — so even a mention
    // that slipped past defangChat can't notify @everyone. A custom body
    // template is the admin's own choice and is sent as written (add
    // "allowed_mentions" to it to get the same protection).
    body = JSON.stringify({ content: message, allowed_mentions: { parse: [] } });
  } else {
    // JSON-string escaping (not just quotes) — a message with a newline or
    // backslash would otherwise produce an invalid body the receiver rejects.
    // {{message}} is the rendered alert body; any other alert variable
    // ({{title}}, {{check}}, {{status}}, {{url}}…) can be used too. The
    // regex matches "{{", optional spaces, a word and "}}", e.g. "{{ check }}".
    // Every value except {{url}} (Looksee's own link) goes through
    // defangChat, since these are raw alert values — a check result can
    // quote attacker-chosen text. Running it twice changes nothing, so the
    // already-safe message and title are unaffected.
    const values: Record<string, unknown> = { ...vars, message };
    body = (custom ?? '{"content": "{{message}}"}').replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, name: string) => {
      const raw = String(own(values, name) ?? "");
      return JSON.stringify(name === "url" ? raw : defangChat(raw)).slice(1, -1);
    });
  }

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  if (!res.ok) throw new Error(`Webhook POST failed: ${res.status} ${res.statusText}`);
}
