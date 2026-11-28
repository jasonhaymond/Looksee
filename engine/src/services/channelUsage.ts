// What uses a notification channel, and moving or copying those uses to
// another channel. Called by routes/channels.ts:
//   GET  /api/channels/:id/usage — the list on the Channels page and in the app
//   POST /api/channels/:id/move  — the bulk "move to / copy to" action
//
// A channel can be used in three places:
//   1. alert rules, through the alert_rule_channels link table, as a normal
//      channel or as an escalation channel (notified only after the rule's
//      escalation delay);
//   2. the security settings' notification channel list (security_settings
//      .notify_channel_ids). Security notifications are emailed separately to
//      the Security page's address and never go through email-type channels,
//      so a move to an email channel leaves this setting alone and says so;
//   3. watchdog agents' settings (endpoints.watchdog.channelIds). A watchdog
//      agent delivers on its own while the engine is down, so it can only use
//      chat and webhook channels (WATCHDOG_CHANNEL_TYPES); a move to any other
//      type leaves those watchdogs where they were and says so.
//
// Security: the routes require a signed-in session (Looksee has a single
// role). Only links that really belong to the source channel are changed, so
// a request can't use this to rewire other channels; every ID is checked to be
// UUID-shaped before it reaches a query; all changes happen in one database
// transaction, so a failure part-way leaves everything as it was.

import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { alertRuleChannels, alertRules, checks, endpoints, notificationChannels, securitySettings, sites } from "../db/schema.js";
import { isUuid } from "../lib/ids.js";
import { WATCHDOG_CHANNEL_TYPES } from "./watchdogAgents.js";
import { invalidateSecurityCache } from "./security.js";

/** One alert rule that uses the channel (one row per link). */
export type RuleUse = {
  linkId: string;
  ruleId: string;
  checkId: string;
  checkName: string;
  checkType: string;
  siteId: string;
  siteName: string;
  endpointId: string | null;
  endpointName: string | null;
  // true = escalation channel (notified only after the rule's escalation delay).
  escalation: boolean;
  ruleEnabled: boolean;
  triggerOn: string;
};

/** Everything that uses a channel. */
export type ChannelUsage = {
  rules: RuleUse[];
  // Whether security notifications go to this channel.
  security: boolean;
  // Watchdog agents that post to this channel.
  watchdogs: { endpointId: string; endpointName: string }[];
};

/**
 * Lists every alert rule, security setting and watchdog that uses a channel.
 *
 * @param channelId the channel's ID (already checked to be a UUID)
 * @returns the uses, alert rules sorted by site then check name
 */
export async function channelUsage(channelId: string): Promise<ChannelUsage> {
  // One query joins link → rule → check → site, plus the check's endpoint
  // when it has one (a left join, because site-level checks such as a URL
  // have no endpoint).
  const rows = await db
    .select({
      linkId: alertRuleChannels.id,
      ruleId: alertRules.id,
      checkId: checks.id,
      checkName: checks.name,
      checkType: checks.type,
      siteId: sites.id,
      siteName: sites.name,
      endpointId: endpoints.id,
      endpointName: endpoints.name,
      escalation: alertRuleChannels.escalation,
      ruleEnabled: alertRules.enabled,
      triggerOn: alertRules.triggerOn,
    })
    .from(alertRuleChannels)
    .innerJoin(alertRules, eq(alertRules.id, alertRuleChannels.alertRuleId))
    .innerJoin(checks, eq(checks.id, alertRules.checkId))
    .innerJoin(sites, eq(sites.id, checks.siteId))
    .leftJoin(endpoints, eq(endpoints.id, checks.endpointId))
    .where(eq(alertRuleChannels.channelId, channelId));
  rows.sort((a, b) => a.siteName.localeCompare(b.siteName) || a.checkName.localeCompare(b.checkName) || Number(a.escalation) - Number(b.escalation));

  const [sec] = await db.select({ ids: securitySettings.notifyChannelIds }).from(securitySettings).where(eq(securitySettings.id, 1));
  // Endpoints whose watchdog settings list this channel. The @> operator is
  // Postgres's "JSON contains": it matches a watchdog whose channelIds array
  // includes this ID. The ID is passed as a bound parameter, not pasted into
  // the SQL text.
  const dogs = await db
    .select({ endpointId: endpoints.id, endpointName: endpoints.name })
    .from(endpoints)
    .where(sql`${endpoints.watchdog} -> 'channelIds' @> ${JSON.stringify([channelId])}::jsonb`);
  dogs.sort((a, b) => a.endpointName.localeCompare(b.endpointName));
  return { rules: rows, security: Boolean(sec?.ids.includes(channelId)), watchdogs: dogs };
}

/**
 * How many alert rules use each channel, for the counts on the Channels list.
 *
 * @returns channel ID → number of distinct rules (a rule using the channel both
 *   normally and for escalation counts once)
 */
export async function ruleCounts(): Promise<Map<string, number>> {
  const rows = await db
    .select({ channelId: alertRuleChannels.channelId, n: sql<number>`count(distinct ${alertRuleChannels.alertRuleId})::int` })
    .from(alertRuleChannels)
    .groupBy(alertRuleChannels.channelId);
  return new Map(rows.map((r) => [r.channelId, r.n]));
}

/** What a move/copy request asks for (see moveChannelUses). */
export type MoveRequest = {
  to: string;
  // "move" takes the source channel off each chosen use; "copy" keeps it and adds the target.
  mode: "move" | "copy";
  linkIds: string[];
  security: boolean;
  watchdogEndpointIds: string[];
};

/** The outcome, shown to the user after a move/copy. */
export type MoveResult = {
  // Alert-rule links that now point at (move) or also point at (copy) the target.
  rules: number;
  // Of those, how many rules already had the target in the same role, so
  // nothing was added (a move then just removes the source).
  alreadyHadTarget: number;
  security: boolean;
  // true when security notifications were chosen but left unchanged because
  // the target is an email channel (security alerts don't use those).
  securitySkipped: boolean;
  watchdogs: number;
  // Watchdogs left unchanged because the target is a type agents can't deliver.
  watchdogsSkipped: number;
};

/**
 * Checks a move/copy request body.
 *
 * @param sourceId the channel being moved from (from the URL)
 * @param body the JSON body: { to, mode, linkIds, security, watchdogEndpointIds }
 * @returns the cleaned request, or an error message for a 400 response
 */
export function parseMoveRequest(sourceId: string, body: Record<string, unknown>): { value?: MoveRequest; error?: string } {
  const to = body.to;
  if (!isUuid(to)) return { error: "Choose the channel to move to" };
  if (to === sourceId) return { error: "Choose a different channel to move to" };
  const mode = body.mode === "copy" ? "copy" : body.mode === "move" ? "move" : null;
  if (!mode) return { error: 'mode must be "move" or "copy"' };
  // Lists of IDs: at most 5000 (more than any real install has), each UUID-shaped.
  const idList = (v: unknown, what: string): string[] | string => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.length > 5000 || v.some((id) => !isUuid(id))) return `${what} must be a list of IDs`;
    return [...new Set(v as string[])];
  };
  const linkIds = idList(body.linkIds, "linkIds");
  if (typeof linkIds === "string") return { error: linkIds };
  const watchdogEndpointIds = idList(body.watchdogEndpointIds, "watchdogEndpointIds");
  if (typeof watchdogEndpointIds === "string") return { error: watchdogEndpointIds };
  const security = body.security === true;
  if (!linkIds.length && !security && !watchdogEndpointIds.length) return { error: "Choose at least one alert rule, security notifications or a watchdog" };
  return { value: { to, mode, linkIds, security, watchdogEndpointIds } };
}

/**
 * Moves (or copies) chosen uses of one channel to another, in one transaction.
 *
 * Side effects: rewrites alert_rule_channels rows, security_settings
 * .notify_channel_ids and endpoints.watchdog.channelIds, then clears the
 * cached security settings so the change applies at once.
 *
 * @param sourceId the channel being moved from
 * @param req the cleaned request from parseMoveRequest
 * @returns what changed, or { notFound } when either channel doesn't exist
 */
export async function moveChannelUses(sourceId: string, req: MoveRequest): Promise<MoveResult | { notFound: "source" | "target" }> {
  const both = await db.select().from(notificationChannels).where(inArray(notificationChannels.id, [sourceId, req.to]));
  if (!both.some((c) => c.id === sourceId)) return { notFound: "source" };
  const target = both.find((c) => c.id === req.to);
  if (!target) return { notFound: "target" };
  const result: MoveResult = { rules: 0, alreadyHadTarget: 0, security: false, securitySkipped: false, watchdogs: 0, watchdogsSkipped: 0 };

  await db.transaction(async (tx) => {
    // ---- Alert rules ----
    if (req.linkIds.length) {
      // Only links that belong to the source channel: an ID of some other
      // channel's link is simply ignored.
      const links = await tx
        .select()
        .from(alertRuleChannels)
        .where(and(eq(alertRuleChannels.channelId, sourceId), inArray(alertRuleChannels.id, req.linkIds)));
      if (links.length) {
        // The target's existing links on the same rules, so a rule never ends
        // up with the same channel twice in the same role.
        const existing = await tx
          .select()
          .from(alertRuleChannels)
          .where(and(eq(alertRuleChannels.channelId, req.to), inArray(alertRuleChannels.alertRuleId, links.map((l) => l.alertRuleId))));
        const has = new Set(existing.map((l) => `${l.alertRuleId}:${l.escalation}`));
        const toAdd = links.filter((l) => !has.has(`${l.alertRuleId}:${l.escalation}`));
        result.rules = links.length;
        result.alreadyHadTarget = links.length - toAdd.length;
        if (toAdd.length) await tx.insert(alertRuleChannels).values(toAdd.map((l) => ({ alertRuleId: l.alertRuleId, channelId: req.to, escalation: l.escalation })));
        if (req.mode === "move") await tx.delete(alertRuleChannels).where(inArray(alertRuleChannels.id, links.map((l) => l.id)));
      }
    }

    // ---- Security notifications ----
    if (req.security) {
      const [s] = await tx.select().from(securitySettings).where(eq(securitySettings.id, 1));
      if (s?.notifyChannelIds.includes(sourceId) && target.type === "email") {
        // notifySecurity skips email channels (it emails the Security page's
        // address instead), so moving here would silently drop this route.
        result.securitySkipped = true;
      } else if (s?.notifyChannelIds.includes(sourceId)) {
        const kept = req.mode === "move" ? s.notifyChannelIds.filter((id) => id !== sourceId) : s.notifyChannelIds;
        const next = kept.includes(req.to) ? kept : [...kept, req.to];
        await tx.update(securitySettings).set({ notifyChannelIds: next, updatedAt: new Date() }).where(eq(securitySettings.id, 1));
        result.security = true;
      }
    }

    // ---- Watchdog agents ----
    if (req.watchdogEndpointIds.length) {
      const rows = await tx.select({ id: endpoints.id, watchdog: endpoints.watchdog }).from(endpoints).where(inArray(endpoints.id, req.watchdogEndpointIds));
      // Only watchdogs that really post to the source channel are changed.
      const watching = rows.filter((r) => r.watchdog?.channelIds?.includes(sourceId));
      if (!(WATCHDOG_CHANNEL_TYPES as readonly string[]).includes(target.type)) {
        // The agent couldn't deliver to the target type, so leave them as they are.
        result.watchdogsSkipped = watching.length;
      } else {
        for (const r of watching) {
          const w = r.watchdog!;
          const kept = req.mode === "move" ? w.channelIds.filter((id) => id !== sourceId) : w.channelIds;
          const channelIds = kept.includes(req.to) ? kept : [...kept, req.to];
          await tx.update(endpoints).set({ watchdog: { ...w, channelIds } }).where(eq(endpoints.id, r.id));
          result.watchdogs++;
        }
      }
    }
  });
  // The security settings are cached in memory; clear it so the next
  // security notification reads the new channel list.
  if (result.security) invalidateSecurityCache();
  return result;
}
