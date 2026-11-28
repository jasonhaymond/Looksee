// Tests for seeing what uses a notification channel and moving or copying
// those uses to another channel: GET /api/channels/:id/usage and
// POST /api/channels/:id/move (routes/channels.ts, services/channelUsage.ts).
// This is what the Channels page's "Used by" dialog and the app's "Used by"
// screen send.
//
// Runs against the real local test database through the real HTTP routes,
// signed in the same way the dashboard is. Each test says what behavior (or
// attack) it proves. Everything created is removed in afterAll, and the
// shared security settings row is put back as it was.

import "dotenv/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import bcrypt from "bcryptjs";
import { eq, inArray } from "drizzle-orm";
import request from "supertest";
import { app } from "../src/app.js";
import { loginWith2fa } from "./helpers.js";
import { db } from "../src/db/index.js";
import { alertRuleChannels, alertRules, checks, endpoints, notificationChannels, securitySettings, sites, users } from "../src/db/schema.js";
import { getSecuritySettings } from "../src/services/security.js";

const email = `test-chanmove-${crypto.randomUUID()}@example.com`;
let cookie: string;
let siteId: string;
let endpointId: string;
const channelIds: string[] = [];
let originalSecurityChannels: string[] = [];

/** Adds a channel of the given type and remembers it for cleanup. */
async function channel(type: "email" | "web_push" | "slack" | "teams", name = `chanmove-${type}-${crypto.randomUUID().slice(0, 8)}`) {
  const [row] = await db.insert(notificationChannels).values({ name, type, config: type === "email" ? { to: "ops@example.com" } : {} }).returning();
  channelIds.push(row.id);
  return row;
}

/** A check with one alert rule that notifies the given channels. */
async function ruleOn(primary: string[], escalation: string[] = []) {
  const [check] = await db.insert(checks).values({ name: `chanmove-check-${crypto.randomUUID().slice(0, 8)}`, siteId, endpointId, type: "ping", config: {} }).returning();
  const [rule] = await db.insert(alertRules).values({ checkId: check.id }).returning();
  const rows = [...primary.map((channelId) => ({ alertRuleId: rule.id, channelId, escalation: false })), ...escalation.map((channelId) => ({ alertRuleId: rule.id, channelId, escalation: true }))];
  if (rows.length) await db.insert(alertRuleChannels).values(rows);
  return { check, rule };
}

/** The channel IDs a rule notifies, split into normal and escalation. */
async function linksOf(ruleId: string) {
  const rows = await db.select().from(alertRuleChannels).where(eq(alertRuleChannels.alertRuleId, ruleId));
  return { primary: rows.filter((r) => !r.escalation).map((r) => r.channelId).sort(), escalation: rows.filter((r) => r.escalation).map((r) => r.channelId).sort() };
}

const usage = (id: string, c = cookie) => request(app).get(`/api/channels/${id}/usage`).set("Cookie", c);
const move = (id: string, body: Record<string, unknown>, c = cookie) => request(app).post(`/api/channels/${id}/move`).set("Cookie", c).send(body);

beforeAll(async () => {
  await db.insert(users).values({ email, passwordHash: await bcrypt.hash("TestPass123", 10) });
  cookie = await loginWith2fa(email, "TestPass123");
  siteId = (await db.insert(sites).values({ name: `chanmove-${crypto.randomUUID()}` }).returning())[0].id;
  endpointId = (await db.insert(endpoints).values({ siteId, name: "chanmove-ep" }).returning())[0].id;
  originalSecurityChannels = (await getSecuritySettings()).notifyChannelIds;
});

afterAll(async () => {
  await db.update(securitySettings).set({ notifyChannelIds: originalSecurityChannels }).where(eq(securitySettings.id, 1));
  // Deleting the site removes its endpoints, checks, rules and links with it.
  await db.delete(checks).where(eq(checks.siteId, siteId));
  await db.delete(endpoints).where(eq(endpoints.siteId, siteId));
  await db.delete(sites).where(eq(sites.id, siteId));
  if (channelIds.length) await db.delete(notificationChannels).where(inArray(notificationChannels.id, channelIds));
  await db.delete(users).where(eq(users.email, email));
});

describe("channel usage", () => {
  // Proves the list shows each rule with its check, site and endpoint, marks
  // escalation links, and the channel list carries the matching rule count.
  it("lists every alert rule that sends to a channel, with its check and role", async () => {
    const mail = await channel("email");
    const other = await channel("slack");
    const a = await ruleOn([mail.id]);
    const b = await ruleOn([other.id], [mail.id]);
    await ruleOn([other.id]);
    const res = await usage(mail.id);
    expect(res.status).toBe(200);
    expect(res.body.rules).toHaveLength(2);
    const byRule = new Map(res.body.rules.map((r: { ruleId: string }) => [r.ruleId, r]));
    expect(byRule.get(a.rule.id)).toMatchObject({ checkId: a.check.id, checkName: a.check.name, siteId, endpointName: "chanmove-ep", escalation: false });
    expect(byRule.get(b.rule.id)).toMatchObject({ escalation: true });
    const list = await request(app).get("/api/channels").set("Cookie", cookie);
    expect(list.body.find((c: { id: string }) => c.id === mail.id).ruleCount).toBe(2);
    expect(list.body.find((c: { id: string }) => c.id === other.id).ruleCount).toBe(2);
    // The secret delivery settings still never come back on the list.
    expect(list.body.find((c: { id: string }) => c.id === mail.id).config).toBeUndefined();
  });

  // Proves security notifications and watchdog agents using the channel are listed too.
  it("includes security notifications and watchdog agents", async () => {
    const chat = await channel("slack");
    await db.update(securitySettings).set({ notifyChannelIds: [chat.id] }).where(eq(securitySettings.id, 1));
    const [dog] = await db.insert(endpoints).values({ siteId, name: "chanmove-dog", watchdog: { enabled: true, afterMinutes: 5, emailTo: [], channelIds: [chat.id] } }).returning();
    const res = await usage(chat.id);
    expect(res.body.security).toBe(true);
    expect(res.body.watchdogs).toEqual([{ endpointId: dog.id, endpointName: "chanmove-dog" }]);
  });
});

describe("bulk move and copy", () => {
  // The main use: move every alert from an email channel to Notifications.
  // The email channel comes off; escalation links stay escalation links.
  it("moves chosen alert rules from email to Notifications, keeping each one's role", async () => {
    const mail = await channel("email");
    const push = await channel("web_push");
    const keep = await channel("slack");
    const a = await ruleOn([mail.id, keep.id]);
    const b = await ruleOn([keep.id], [mail.id]);
    const links = (await usage(mail.id)).body.rules.map((r: { linkId: string }) => r.linkId);
    const res = await move(mail.id, { to: push.id, mode: "move", linkIds: links });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ rules: 2, alreadyHadTarget: 0 });
    expect(await linksOf(a.rule.id)).toEqual({ primary: [keep.id, push.id].sort(), escalation: [] });
    expect(await linksOf(b.rule.id)).toEqual({ primary: [keep.id], escalation: [push.id] });
    expect((await usage(mail.id)).body.rules).toHaveLength(0);
  });

  // Copy keeps the source; only the ticked rules change.
  it("copies only the chosen rules and keeps the original channel", async () => {
    const mail = await channel("email");
    const push = await channel("web_push");
    const a = await ruleOn([mail.id]);
    const b = await ruleOn([mail.id]);
    const linkA = (await usage(mail.id)).body.rules.find((r: { ruleId: string }) => r.ruleId === a.rule.id).linkId;
    const res = await move(mail.id, { to: push.id, mode: "copy", linkIds: [linkA] });
    expect(res.body.rules).toBe(1);
    expect(await linksOf(a.rule.id)).toEqual({ primary: [mail.id, push.id].sort(), escalation: [] });
    expect(await linksOf(b.rule.id)).toEqual({ primary: [mail.id], escalation: [] });
  });

  // A rule that already notifies the target never gets it twice.
  it("doesn't add the target twice to a rule that already has it", async () => {
    const mail = await channel("email");
    const push = await channel("web_push");
    const a = await ruleOn([mail.id, push.id]);
    const links = (await usage(mail.id)).body.rules.map((r: { linkId: string }) => r.linkId);
    const res = await move(mail.id, { to: push.id, mode: "move", linkIds: links });
    expect(res.body).toMatchObject({ rules: 1, alreadyHadTarget: 1 });
    expect(await linksOf(a.rule.id)).toEqual({ primary: [push.id], escalation: [] });
  });

  // Attack: send another channel's link IDs to rewire rules that don't use
  // this channel. They must be ignored.
  it("ignores link IDs that belong to a different channel", async () => {
    const mail = await channel("email");
    const victim = await channel("slack");
    const push = await channel("web_push");
    const v = await ruleOn([victim.id]);
    const victimLink = (await usage(victim.id)).body.rules[0].linkId;
    const res = await move(mail.id, { to: push.id, mode: "move", linkIds: [victimLink] });
    expect(res.status).toBe(200);
    expect(res.body.rules).toBe(0);
    expect(await linksOf(v.rule.id)).toEqual({ primary: [victim.id], escalation: [] });
  });

  // Security notifications move too, and the cached settings are refreshed
  // so the very next notification uses the new channel.
  it("moves security notifications and refreshes the cached settings", async () => {
    const chat = await channel("slack");
    const push = await channel("web_push");
    await db.update(securitySettings).set({ notifyChannelIds: [chat.id] }).where(eq(securitySettings.id, 1));
    const res = await move(chat.id, { to: push.id, mode: "move", security: true });
    expect(res.body.security).toBe(true);
    expect((await getSecuritySettings()).notifyChannelIds).toEqual([push.id]);
  });

  // Security notifications never go through email channels (they're emailed
  // to the Security page's address), so moving them to one would silently
  // stop them; the move leaves them alone and says so.
  it("leaves security notifications alone when the target is an email channel", async () => {
    const chat = await channel("slack");
    const mail = await channel("email");
    await db.update(securitySettings).set({ notifyChannelIds: [chat.id] }).where(eq(securitySettings.id, 1));
    const res = await move(chat.id, { to: mail.id, mode: "move", security: true });
    expect(res.body).toMatchObject({ security: false, securitySkipped: true });
    // Read the stored row itself (the in-memory cache wasn't refreshed by
    // this test's direct database write, so it could be stale).
    const [row] = await db.select().from(securitySettings).where(eq(securitySettings.id, 1));
    expect(row.notifyChannelIds).toEqual([chat.id]);
  });

  // A watchdog agent can only send chat/webhook messages itself, so moving to
  // Notifications leaves it alone (and says so); moving to Teams works.
  it("moves watchdogs only to channel types an agent can deliver", async () => {
    const chat = await channel("slack");
    const push = await channel("web_push");
    const teams = await channel("teams");
    const [dog] = await db.insert(endpoints).values({ siteId, name: "chanmove-dog2", watchdog: { enabled: true, afterMinutes: 5, emailTo: [], channelIds: [chat.id] } }).returning();
    const blocked = await move(chat.id, { to: push.id, mode: "move", watchdogEndpointIds: [dog.id] });
    expect(blocked.body).toMatchObject({ watchdogs: 0, watchdogsSkipped: 1 });
    expect((await db.query.endpoints.findFirst({ where: eq(endpoints.id, dog.id) }))!.watchdog!.channelIds).toEqual([chat.id]);
    const ok = await move(chat.id, { to: teams.id, mode: "move", watchdogEndpointIds: [dog.id] });
    expect(ok.body).toMatchObject({ watchdogs: 1, watchdogsSkipped: 0 });
    const after = (await db.query.endpoints.findFirst({ where: eq(endpoints.id, dog.id) }))!.watchdog!;
    expect(after.channelIds).toEqual([teams.id]);
    // The rest of the watchdog's settings are untouched.
    expect(after).toMatchObject({ enabled: true, afterMinutes: 5 });
  });

  // Input checks: bad or missing target, moving to itself, malformed IDs,
  // nothing chosen, unknown source.
  it("refuses bad requests without changing anything", async () => {
    const mail = await channel("email");
    const a = await ruleOn([mail.id]);
    const link = (await usage(mail.id)).body.rules[0].linkId;
    expect((await move(mail.id, { mode: "move", linkIds: [link] })).status).toBe(400);
    expect((await move(mail.id, { to: mail.id, mode: "move", linkIds: [link] })).status).toBe(400);
    expect((await move(mail.id, { to: crypto.randomUUID(), mode: "move", linkIds: [link] })).status).toBe(400);
    expect((await move(mail.id, { to: channelIds[0], mode: "steal", linkIds: [link] })).status).toBe(400);
    expect((await move(mail.id, { to: channelIds[0], mode: "move", linkIds: ["1' OR '1'='1"] })).status).toBe(400);
    expect((await move(mail.id, { to: channelIds[0], mode: "move", linkIds: [] })).status).toBe(400);
    expect((await move(crypto.randomUUID(), { to: mail.id, mode: "move", linkIds: [link] })).status).toBe(404);
    expect((await move("not-a-uuid", { to: mail.id, mode: "move", linkIds: [link] })).status).toBe(404);
    expect((await usage("not-a-uuid")).status).toBe(404);
    expect(await linksOf(a.rule.id)).toEqual({ primary: [mail.id], escalation: [] });
  });

  // Authorization: both routes refuse a request with no session.
  it("requires a signed-in session", async () => {
    const mail = await channel("email");
    expect((await request(app).get(`/api/channels/${mail.id}/usage`)).status).toBe(401);
    expect((await request(app).post(`/api/channels/${mail.id}/move`).send({ to: channelIds[0], mode: "move", security: true })).status).toBe(401);
  });
});
