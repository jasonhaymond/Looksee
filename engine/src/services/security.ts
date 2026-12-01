// Security events and responses: settings, the event log (failed logins,
// lockouts, scans, allowlist denials…), rules that notify or block an address
// automatically, IP blocks, and recognising known exploit/scanner paths.
//
// Blocks never apply to the admin's own known addresses, so a rule can't lock
// the admin out.

import type { Request } from "express";
import { and, eq, gt, gte, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { endpoints, ipBlocks, notificationChannels, securityEvents, securityRules, securitySettings, trustedIps, users } from "../db/schema.js";
import { buildList, clientIp, ipInList, listHas } from "../lib/ipMatch.js";
import { logger } from "../lib/logger.js";
import { sendEmail } from "./notifications/email.js";
import { deliverText } from "./alerting.js";
import { alertTime, dashboardUrl, defangChat, withTime } from "./notifications/templates.js";
import { own } from "../lib/own.js";

export type SecuritySettings = typeof securitySettings.$inferSelect;

// Every kind the engine records, with a plain description for the rule
// editor and the event log filter.
export const SECURITY_EVENT_KINDS: Record<string, { label: string; severity: "info" | "warn" | "critical" }> = {
  login_success: { label: "Successful sign-in", severity: "info" },
  login_failed: { label: "Failed sign-in (wrong email or password)", severity: "warn" },
  login_locked: { label: "Sign-in refused: account or IP locked out", severity: "warn" },
  login_new_ip: { label: "Sign-in from a new IP address", severity: "warn" },
  new_ip_confirmed: { label: "New IP confirmed by emailed code", severity: "info" },
  totp_failed: { label: "Wrong two-factor code, passkey or email code", severity: "warn" },
  totp_enrolled: { label: "Two-factor authentication set up", severity: "info" },
  passkey_added: { label: "Passkey added", severity: "warn" },
  passkey_removed: { label: "Passkey removed", severity: "info" },
  recovery_code_used: { label: "Two-factor recovery code used", severity: "warn" },
  password_changed: { label: "Password changed", severity: "warn" },
  session_revoked: { label: "Session signed out remotely", severity: "info" },
  allowlist_denied: { label: "Request from an IP not on the allowlist", severity: "warn" },
  ip_blocked: { label: "IP blocked (by a rule or by hand)", severity: "warn" },
  // Recorded at most once a minute per address (middleware/securityGate.ts),
  // so a blocked agent polling every 15 seconds can't flood the log.
  blocked_request: { label: "Request refused because its IP is blocked", severity: "info" },
  scan_probe: { label: "Scanner/exploit probe (e.g. /.env, /wp-login.php)", severity: "warn" },
  bad_agent_key: { label: "Agent/collector request with an invalid key", severity: "warn" },
  bad_push_token: { label: "Heartbeat URL with an unknown token", severity: "info" },
  // The Android app's notification stream (services/appStream.ts).
  bad_app_token: { label: "App notification connection with an invalid phone token", severity: "warn" },
  app_device_added: { label: "Phone registered for app notifications", severity: "warn" },
  app_device_removed: { label: "Phone removed from app notifications", severity: "info" },
  rate_limited: { label: "Rate limit hit", severity: "warn" },
  settings_changed: { label: "Security settings changed", severity: "warn" },
};

export const DEFAULT_RULES: Omit<typeof securityRules.$inferInsert, "id">[] = [
  { name: "Password guessing", kinds: ["login_failed", "totp_failed"], threshold: 5, windowMinutes: 10, perIp: true, notify: true, blockMinutes: 60, cooldownMinutes: 60 },
  { name: "Vulnerability scanner", kinds: ["scan_probe"], threshold: 3, windowMinutes: 10, perIp: true, notify: true, blockMinutes: 1440, cooldownMinutes: 360 },
  { name: "Agent key guessing", kinds: ["bad_agent_key"], threshold: 10, windowMinutes: 10, perIp: true, notify: true, blockMinutes: 60, cooldownMinutes: 60 },
  { name: "App token guessing", kinds: ["bad_app_token"], threshold: 10, windowMinutes: 10, perIp: true, notify: true, blockMinutes: 60, cooldownMinutes: 60 },
  { name: "Heartbeat token guessing", kinds: ["bad_push_token"], threshold: 30, windowMinutes: 10, perIp: true, notify: true, blockMinutes: 60, cooldownMinutes: 60 },
  { name: "Sign-in from a new IP", kinds: ["login_new_ip"], threshold: 1, windowMinutes: 1, perIp: true, notify: true, blockMinutes: null, cooldownMinutes: 0 },
  { name: "Lockout or password change", kinds: ["login_locked", "password_changed", "recovery_code_used"], threshold: 1, windowMinutes: 1, perIp: false, notify: true, blockMinutes: null, cooldownMinutes: 0 },
];

// The settings row kept in memory for 10 seconds: it's read on every
// request (allowlist, lockouts), so this saves a query per request.
let settingsCache: { at: number; value: SecuritySettings } | null = null;

/**
 * The security settings (single row), from the 10-second cache when fresh.
 * The first ever read creates the row and the default rules; the second
 * select covers a race where another request created it first.
 */
export async function getSecuritySettings(): Promise<SecuritySettings> {
  if (settingsCache && Date.now() - settingsCache.at < 10_000) return settingsCache.value;
  let [row] = await db.select().from(securitySettings).where(eq(securitySettings.id, 1));
  if (!row) {
    [row] = await db.insert(securitySettings).values({ id: 1 }).onConflictDoNothing().returning();
    row ??= (await db.select().from(securitySettings).where(eq(securitySettings.id, 1)))[0];
    // First run: seed the default rules alongside the settings row.
    if (!(await db.select({ id: securityRules.id }).from(securityRules).limit(1)).length) await db.insert(securityRules).values(DEFAULT_RULES);
  }
  settingsCache = { at: Date.now(), value: row };
  return row;
}

/** Drops the cached settings and block list, so a change made on the Security page applies at once. */
export function invalidateSecurityCache() {
  settingsCache = null;
  blockCache = null;
}

// ---- IP blocks ---------------------------------------------------------

// Active IP blocks, kept in memory for 10 seconds (checked on every request).
let blockCache: { at: number; list: ReturnType<typeof buildList>; entries: string[] } | null = null;

/**
 * Whether an address is currently blocked (a block with no end, or one that
 * hasn't ended yet). Matches single addresses and ranges (lib/ipMatch.ts).
 *
 * @param ip the client's address
 */
export async function isBlocked(ip: string): Promise<boolean> {
  if (!blockCache || Date.now() - blockCache.at > 10_000) {
    const rows = await db.select({ ip: ipBlocks.ip }).from(ipBlocks).where(or(isNull(ipBlocks.until), gt(ipBlocks.until, new Date())));
    const entries = rows.map((r) => r.ip);
    blockCache = { at: Date.now(), list: buildList(entries), entries };
  }
  return listHas(blockCache.list, ip);
}

/**
 * Blocks an address — every request from it is refused — for a number of
 * minutes, or until removed (null), and records that as a security event.
 *
 * @param ip the address (or range) to block
 * @param minutes how long; null = until removed by hand
 * @param reason shown on the Security page
 */
export async function blockIp(ip: string, minutes: number | null, reason: string) {
  await db.insert(ipBlocks).values({ ip, reason, until: minutes ? new Date(Date.now() + minutes * 60_000) : null });
  blockCache = null;
  await recordSecurityEvent("ip_blocked", { ip, detail: `${reason}${minutes ? ` — for ${minutes} min` : " — until removed"}` });
}

// ---- events and rules --------------------------------------------------

type EventInput = { ip?: string | null; req?: Request; detail?: string; path?: string };

// Heartbeat URLs carry their credential in the path; never log it.
const maskPath = (p: string) => p.replace(/(\/api\/hb\/)[^/?#]+/i, "$1…");

/**
 * Writes one security event (failed sign-in, lockout, scan, bad token…) to
 * the log and runs the security rules on it, which may notify or block the
 * address. Long text is cut to size and heartbeat tokens are masked out of
 * the path, so the log can't be flooded or leak a credential. Never throws:
 * a logging failure must not break the request that caused it.
 *
 * @param kind the event kind (SECURITY_EVENT_KINDS)
 * @param input the address (or the request to read it from), path and detail
 */
export async function recordSecurityEvent(kind: string, input: EventInput = {}) {
  const ip = input.ip ?? (input.req ? clientIp(input.req) : null);
  const meta = own(SECURITY_EVENT_KINDS, kind) ?? { severity: "info" };
  try {
    await db.insert(securityEvents).values({
      kind,
      severity: meta.severity,
      ip,
      userAgent: input.req?.get("user-agent")?.slice(0, 300) ?? null,
      path: (() => {
        const p = input.path ?? input.req?.originalUrl;
        return p ? maskPath(p).slice(0, 300) : null;
      })(),
      detail: input.detail?.slice(0, 1000) ?? null,
    });
    await evaluateRules(kind, ip, input.detail);
  } catch (err) {
    logger.error("security", `Recording security event ${kind} failed: ${err instanceof Error ? err.message : String(err)}`, "A security event couldn't be recorded.");
  }
}

/**
 * Checks the enabled rules that watch this kind of event: when one sees its
 * threshold of events within its window (per address, or overall), it fires
 * — unless still in its cool-down — and may block the address (never the
 * admin's own or an address working agents use) and notify (notifySecurity).
 *
 * @param kind the event kind just recorded
 * @param ip its address, if known
 * @param detail the event's detail, quoted in the notification
 */
async function evaluateRules(kind: string, ip: string | null, detail?: string) {
  const rules = (await db.query.securityRules.findMany({ where: eq(securityRules.enabled, true) })).filter((r) => r.kinds.includes(kind));
  for (const rule of rules) {
    if (rule.perIp && !ip) continue;
    const since = new Date(Date.now() - rule.windowMinutes * 60_000);
    const [{ n }] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(securityEvents)
      .where(and(inArray(securityEvents.kind, rule.kinds), gte(securityEvents.createdAt, since), rule.perIp ? eq(securityEvents.ip, ip!) : undefined));
    if (n < rule.threshold) continue;
    // Cooldown is per rule (and per IP for per-IP rules, tracked in memory)
    // so one attacker doesn't produce an email per request.
    const key = `${rule.id}|${rule.perIp ? ip : "*"}`;
    const last = lastFired.get(key) ?? (rule.perIp ? 0 : rule.lastFiredAt?.getTime() ?? 0);
    if (rule.cooldownMinutes > 0 && Date.now() - last < rule.cooldownMinutes * 60_000) continue;
    lastFired.set(key, Date.now());
    await db.update(securityRules).set({ lastFiredAt: new Date() }).where(eq(securityRules.id, rule.id));
    const what = own(SECURITY_EVENT_KINDS, kind)?.label ?? kind;
    let action = "";
    if (rule.blockMinutes && ip && !(await isBlocked(ip))) {
      // Never auto-block an address you've told Looksee is yours — five
      // typos at home shouldn't lock you out for an hour. You still get the
      // notification.
      if (await isOwnAddress(ip)) action = ` ${ip} wasn't blocked because it's on your allowlist or one you've signed in from before.`;
      // Agents behind one shared (NAT) address: one agent with an old or
      // revoked key would otherwise get the address blocked and take every
      // working agent at that site — and the installer — offline with it.
      else if (kind === "bad_agent_key" && (await isAgentAddress(ip))) action = ` ${ip} wasn't blocked because working agents check in from it — an agent there is probably still using an old or revoked key (reinstall it with the endpoint's current key, or uninstall it).`;
      else {
        await blockIp(ip, rule.blockMinutes, `Rule "${rule.name}"`);
        action = ` ${ip} has been blocked for ${rule.blockMinutes} minutes.`;
      }
    }
    logger.warn("security", `Security rule "${rule.name}" fired (${n} × ${rule.kinds.join("/")} in ${rule.windowMinutes} min, ip ${ip ?? "any"})`, `Security rule "${rule.name}" fired.${action}`, { ip, rule: rule.id });
    if (rule.notify) {
      // For scanner probes, list everything this address tried in the
      // window (not just the latest), so the notification says what the
      // scanner was after.
      const tried = kind === "scan_probe" && rule.perIp && ip ? await probesFrom(ip, since) : "";
      await notifySecurity(
        `Security: ${rule.name}${ip && rule.perIp ? ` from ${ip}` : ""}`,
        `${rule.name}: ${n} event(s) in the last ${rule.windowMinutes} minute(s).\nLatest: ${what}${ip ? ` from ${ip}` : ""}${detail ? ` — ${detail}` : ""}${detail?.endsWith(".") ? "" : "."}${action}${tried}\n\nReview it on the Security page: ${dashboardUrl()}/security`
      );
    }
  }
}
const lastFired = new Map<string, number>();

/**
 * A plain-text list of the scanner probes one address made since a time:
 * each distinct path it requested and what that probe is for (the
 * event's detail, from explainScan), newest first, at most 15 lines so a
 * scanner that tried hundreds of paths can't make a huge email.
 *
 * @param ip the scanner's address
 * @param since the start of the rule's window
 * @returns the list with a heading, or "" if nothing was found
 */
async function probesFrom(ip: string, since: Date): Promise<string> {
  const rows = await db
    .select({ path: securityEvents.path, detail: securityEvents.detail })
    .from(securityEvents)
    .where(and(eq(securityEvents.kind, "scan_probe"), eq(securityEvents.ip, ip), gte(securityEvents.createdAt, since)))
    .orderBy(sql`${securityEvents.createdAt} desc`)
    .limit(200);
  // One line per distinct path (a scanner often repeats itself).
  const seen = new Map<string, string>();
  for (const r of rows) if (r.path && !seen.has(r.path)) seen.set(r.path, r.detail ?? "");
  if (!seen.size) return "";
  const lines = [...seen].slice(0, 15).map(([path, d]) => `• ${path}${d ? `\n  ${d}` : ""}`);
  const more = seen.size > 15 ? `\n…and ${seen.size - 15} more on the Security page.` : "";
  return `\n\nWhat it tried:\n${lines.join("\n")}${more}`;
}

/**
 * Sends a security notification (a fired security rule, a lockout…): by
 * email to the security address (or the admin's), and through each chosen
 * channel. The body always ends with when it happened, in the alert time
 * zone, like every other alert. Delivery failures are logged, never thrown,
 * so a broken channel can't stop the security handling that called this.
 *
 * The title and body go through defangChat first: they quote text an
 * attacker chose without signing in (a probed path, the email typed on the
 * sign-in page, an X-Forwarded-For address), which Discord or Teams would
 * otherwise render as an @everyone ping or a disguised phishing link.
 *
 * @param title the subject / notification title
 * @param body the message text
 */
export async function notifySecurity(rawTitle: string, rawBody: string) {
  const title = defangChat(rawTitle);
  const body = withTime(defangChat(rawBody), alertTime());
  const s = await getSecuritySettings();
  const to = s.notifyEmail || (await db.query.users.findFirst())?.email;
  if (to) await sendEmail({ to }, body, title).catch((err) => logger.error("security", `Security email failed: ${err instanceof Error ? err.message : String(err)}`, "A security notification email couldn't be sent — check SMTP settings on the Channels page."));
  if (s.notifyChannelIds.length) {
    const channels = await db.query.notificationChannels.findMany({ where: inArray(notificationChannels.id, s.notifyChannelIds) });
    for (const ch of channels) {
      if (!ch.enabled || ch.type === "email") continue;
      await deliverText(ch, title, body, `${dashboardUrl()}/security`).catch((err) => logger.error("security", `Security notification via ${ch.type} failed: ${err instanceof Error ? err.message : String(err)}`, `A security notification couldn't be sent through "${ch.name}".`));
    }
  }
}

// An allowlisted IP, or one any user has signed in from.
export async function isOwnAddress(ip: string): Promise<boolean> {
  const s = await getSecuritySettings();
  if (s.allowlist.length && ipInList(ip, s.allowlist)) return true;
  return Boolean(await db.query.trustedIps.findFirst({ where: eq(trustedIps.ip, ip) }));
}

/**
 * Whether a working agent has checked in from this address in the last 24
 * hours (endpoints.last_agent_ip, written by requireAgentAuth). Used only to
 * decide against auto-blocking for bad agent keys; the event is still
 * recorded and the notification still sent.
 */
export async function isAgentAddress(ip: string): Promise<boolean> {
  const since = new Date(Date.now() - 24 * 60 * 60_000);
  return Boolean(await db.query.endpoints.findFirst({ where: and(eq(endpoints.lastAgentIp, ip), gte(endpoints.lastSeenAt, since)), columns: { id: true } }));
}

// ---- lockout -----------------------------------------------------------

// Locked out when the IP, or the account (by email), has reached the
// threshold of failed sign-ins within the lockout window. The account-wide
// lockout doesn't apply from IPs the account has signed in from before —
// otherwise anyone could lock the admin out just by failing as them.
export async function lockedOut(ip: string, email: string): Promise<boolean> {
  const s = await getSecuritySettings();
  if (s.lockoutThreshold <= 0) return false;
  const since = new Date(Date.now() - s.lockoutMinutes * 60_000);
  const [{ byIp }] = await db.select({ byIp: sql<number>`count(*)::int` }).from(securityEvents).where(and(inArray(securityEvents.kind, ["login_failed", "totp_failed"]), eq(securityEvents.ip, ip), gte(securityEvents.createdAt, since)));
  const [{ byEmail }] = await db
    .select({ byEmail: sql<number>`count(*)::int` })
    .from(securityEvents)
    .where(and(inArray(securityEvents.kind, ["login_failed", "totp_failed"]), eq(securityEvents.detail, `account ${email}`), gte(securityEvents.createdAt, since)));
  if (byIp >= s.lockoutThreshold) return true;
  if (byEmail < s.lockoutThreshold) return false;
  const user = await db.query.users.findFirst({ where: eq(users.email, email) });
  const known = user ? await db.query.trustedIps.findFirst({ where: and(eq(trustedIps.userId, user.id), eq(trustedIps.ip, ip)) }) : undefined;
  return !known;
}

/** The admin account's email address (Looksee has one user), or undefined before one exists. */
export async function adminEmail(): Promise<string | undefined> {
  return (await db.select({ email: users.email }).from(users).limit(1))[0]?.email;
}

// ---- scanner / exploit probes -------------------------------------------

/**
 * One known exploit or scanner target. Nothing in Looksee lives at any of
 * these paths, so a request for one is a probe, not a typo.
 *
 * - `contains` / `endsWith`: plain lower-case text compared against the
 *   requested URL (no regexes, so checking costs the same whatever a
 *   request sends — an attacker can't make it slow).
 * - `name`: what was probed for, in a few words.
 * - `intent`: what the attacker is trying to achieve if the target existed,
 *   in plain language, naming the well-known vulnerability where there is one.
 */
type ScanSignature = { contains?: string[]; endsWith?: string[]; name: string; intent: string };

// Checked in order and the first match wins, so the specific ones (a named
// product or CVE) come before the generic ones (any .php page, any "../").
export const SCAN_SIGNATURES: ScanSignature[] = [
  { contains: ["/.env"], name: "Environment file (.env)", intent: "Looking for a leftover .env file, which usually holds database passwords, API keys and other secrets in plain text." },
  { contains: ["/.git"], name: "Git repository folder (.git)", intent: "Trying to download the site's source code and its history from an exposed .git folder, which can reveal passwords committed by mistake and how the app works." },
  { contains: ["/.aws"], name: "AWS credentials file", intent: "Looking for Amazon Web Services access keys left on the web server, which would let the attacker use (and run up bills on) the cloud account." },
  { contains: ["/.ds_store"], name: "macOS folder index (.DS_Store)", intent: "Reading a macOS metadata file that lists every file in a folder, to discover hidden files, backups and admin pages." },
  { contains: ["/vendor/phpunit"], name: "PHPUnit eval-stdin (CVE-2017-9841)", intent: "Exploiting a PHP testing tool left on a server: it runs any PHP code sent to it, which means full control of the server." },
  { contains: ["/remote/fgt_lang"], name: "Fortinet SSL-VPN file read (CVE-2018-13379)", intent: "Exploiting a FortiGate VPN flaw that reads the VPN's session file, leaking usernames and plain-text passwords." },
  { contains: ["/boaform"], name: "Boa router admin form", intent: "Targeting a command-injection flaw in cheap routers and fibre modems (Boa web server) to take the device over and add it to a botnet such as Mirai." },
  { contains: ["/hnap1"], name: "HNAP router interface (D-Link / Linksys)", intent: "Probing consumer routers' management protocol for login-bypass and command-injection flaws that IoT botnets use to take devices over." },
  { contains: ["/geoserver"], name: "GeoServer (CVE-2024-36401)", intent: "Targeting GeoServer map servers, whose known flaw lets anyone run commands on the server without signing in." },
  { contains: ["/solr/"], name: "Apache Solr admin API", intent: "Probing the Solr search server's admin interface, which has had remote-code-execution flaws (template injection, Log4Shell) and often has no password." },
  { contains: ["/actuator"], name: "Spring Boot Actuator", intent: "Looking for Spring Boot's management endpoints, which when left open leak environment variables and secrets, give memory dumps, or allow running code." },
  { contains: ["/manager/html"], name: "Apache Tomcat Manager", intent: "Trying default passwords (tomcat/tomcat, admin/admin) on Tomcat's manager page so it can upload a malicious app and take over the server." },
  { contains: ["/console/"], name: "Java admin console (WebLogic, H2…)", intent: "Looking for a Java server admin console such as Oracle WebLogic's or the H2 database's, both known for remote-code-execution flaws." },
  { contains: ["/owa/"], name: "Outlook Web Access (Microsoft Exchange)", intent: "Probing Exchange webmail for ProxyLogon/ProxyShell-type flaws (CVE-2021-26855, CVE-2021-34473) or to guess email passwords." },
  { contains: ["/server-status"], name: "Apache server-status page", intent: "Reading Apache's status page, which can expose internal addresses, the URLs other visitors are opening, and server details." },
  { contains: ["/cgi-bin"], name: "CGI scripts", intent: "Looking for old server scripts with command-execution flaws — Shellshock (CVE-2014-6271) or the Apache path flaw (CVE-2021-41773) — to run commands on the server." },
  { contains: ["xmlrpc.php"], name: "WordPress XML-RPC", intent: "Abusing WordPress's remote-publishing interface to try hundreds of passwords per request, or to use the site to attack others (pingback)." },
  { contains: ["/wp-login"], name: "WordPress login page", intent: "Checking whether this is a WordPress site so it can try to guess the admin password." },
  { contains: ["/wp-admin", "/wp-content", "/wp-includes"], name: "WordPress files", intent: "Probing for WordPress and its plugins/themes, looking for versions with known flaws, an unfinished installer, or a previous attacker's backdoor." },
  { contains: ["/phpmyadmin", "/pma/"], name: "phpMyAdmin", intent: "Looking for the phpMyAdmin database tool to try default or weak passwords and take over the database." },
  { contains: ["/etc/passwd"], name: "System file read (/etc/passwd)", intent: "Trying to read the Linux user list — the standard test for whether a file-reading or path-traversal flaw works." },
  { contains: ["../", "%2e%2e"], name: "Path traversal", intent: "Using ../ to climb out of the web folder and read files elsewhere on the server, such as passwords, keys or configuration." },
  { contains: ["/shell"], name: "Web shell", intent: "Checking for a backdoor ('web shell') left by an earlier attacker, which would let it run commands on the server." },
  { contains: ["/admin.php"], name: "Generic admin page", intent: "Hunting for an admin panel to try default or guessed passwords." },
  { endsWith: ["/config.json"], name: "Configuration file", intent: "Looking for a config.json that may hold API keys, database passwords or cloud credentials." },
  { endsWith: [".php"], name: "PHP page", intent: "Looksee has no PHP pages, so this is hunting for a vulnerable PHP app, an installer left behind, or a backdoor." },
  { endsWith: [".asp", ".aspx"], name: "ASP / ASP.NET page", intent: "Looksee has no ASP pages, so this is hunting for a Microsoft IIS / ASP.NET app with known flaws, or a backdoor." },
  { endsWith: [".jsp"], name: "Java Server Page", intent: "Looksee has no JSP pages, so this is hunting for a Java app server (Tomcat, WebLogic…) with known flaws, or a backdoor." },
];

// Well-known scanning tools, recognised from the User-Agent header (the
// name a client sends about itself — trivially faked, so this is a hint,
// never a reason to trust or distrust a request). `survey` marks
// internet-wide research scanners that map every address on the internet
// rather than targeting this server.
const SCANNER_TOOLS: { match: string; name: string; survey?: boolean }[] = [
  { match: "nuclei", name: "Nuclei (automated vulnerability scanner)" },
  { match: "nikto", name: "Nikto (web vulnerability scanner)" },
  { match: "sqlmap", name: "sqlmap (database-injection tool)" },
  { match: "wpscan", name: "WPScan (WordPress scanner)" },
  { match: "zgrab", name: "ZGrab (mass scanner)" },
  { match: "masscan", name: "masscan (mass port scanner)" },
  { match: "nmap", name: "Nmap (network scanner)" },
  { match: "gobuster", name: "Gobuster (path guesser)" },
  { match: "dirbuster", name: "DirBuster (path guesser)" },
  { match: "ffuf", name: "ffuf (path guesser)" },
  { match: "l9explore", name: "LeakIX (internet-wide leak scanner)", survey: true },
  { match: "censys", name: "Censys (internet-wide survey)", survey: true },
  { match: "shodan", name: "Shodan (internet-wide survey)", survey: true },
  { match: "expanse", name: "Palo Alto Expanse (internet-wide survey)", survey: true },
  { match: "internet-measurement", name: "internet-measurement.com (internet-wide survey)", survey: true },
  { match: "python-requests", name: "a Python script" },
  { match: "go-http-client", name: "a Go program" },
  { match: "curl/", name: "curl (command-line tool)" },
];

/** The first signature matching a URL, or undefined if it isn't a known probe. */
function matchScan(url: string): ScanSignature | undefined {
  const u = url.toLowerCase();
  return SCAN_SIGNATURES.find((s) => s.contains?.some((c) => u.includes(c)) || s.endsWith?.some((e) => u.endsWith(e)));
}

/** Whether a requested URL is a known exploit/scanner path. */
export function looksLikeScan(url: string): boolean {
  return matchScan(url) !== undefined;
}

/**
 * Explains a scanner probe in plain language, for the security log and the
 * "Vulnerability scanner" notification: what was probed for, what the
 * attacker is trying to do with it, whether it sent data (POST and friends
 * mean an actual exploit attempt, not just a look) and, when its User-Agent
 * names one, which scanning tool sent it.
 *
 * @param url the requested URL (path and query)
 * @param userAgent the request's User-Agent header, if any
 * @param method the HTTP method (GET, POST…), if known
 * @returns the explanation, or null when the URL isn't a known probe
 */
export function explainScan(url: string, userAgent?: string | null, method?: string): string | null {
  const sig = matchScan(url);
  if (!sig) return null;
  const parts = [`${sig.name} — ${sig.intent}`];
  // Anything other than GET/HEAD sends a payload: an attack, not just a check.
  if (method && !["GET", "HEAD"].includes(method.toUpperCase())) parts.push(`Sent as ${method.toUpperCase()} with data, so this was an actual exploit attempt, not just a look.`);
  const ua = userAgent?.toLowerCase() ?? "";
  const tool = ua ? SCANNER_TOOLS.find((t) => ua.includes(t.match)) : undefined;
  if (tool) parts.push(`Sent by ${tool.name}${tool.survey ? " — these scan the whole internet, so it isn't aimed at you specifically" : ""}.`);
  return parts.join(" ");
}
