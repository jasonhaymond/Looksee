// Check templates: a named set of checks of any type — agent health,
// network reachability, websites, SNMP, logs — applied to endpoints or
// sites in one step ("give this new Linux server the usual checks").
//
// Three kinds, listed together by routes/templates.ts:
//   - starter: built-in, defined below (STARTER_TEMPLATES). Read-only, but
//     they can be copied into your own and changed;
//   - role: the built-in server-role and security templates
//     (services/roleTemplates.ts). They adapt to each endpoint (only the
//     services it really runs), so they have no fixed list of checks;
//   - custom: your own (table check_templates) — written by hand, copied,
//     saved from an endpoint's checks, or saved from a suggestion "learned"
//     from checks several endpoints already share (learnedTemplates below).
//
// Applying copies the template's checks once (they're ordinary checks from
// then on; editing the template later doesn't change them). {{endpoint}},
// {{address}} and {{site}} in an item's name or settings are filled in for
// each target (lib/placeholders.ts), and a check the target already has is
// skipped, matched the same way suggestions are (suggestionKey).
//
// Security: item settings may hold credentials (an SNMP community, an HTTP
// token) when a template is saved from real checks. They're stored like
// check settings and masked on every read (lib/secrets.ts); an edit that
// sends the mask back keeps the stored value. Every item is validated here
// before it's stored: a known check type, a plain-JSON settings object of
// limited size, no references to specific other checks.

import crypto from "node:crypto";
import { ENDPOINT_SCOPED_CHECK_TYPES, isCheckType } from "../db/checkTypes.js";
import { SECRET_KEYS, maskConfig, mergeSecrets } from "../lib/secrets.js";
import { deleteOwn, own } from "../lib/own.js";

/** One check a template creates. */
export type CheckTemplateItem = {
  // Stable within its template, so an edit can keep each item's stored secrets.
  id: string;
  name: string;
  type: string;
  config: Record<string, unknown>;
  intervalSeconds?: number;
  note?: string;
};

/** A template as the API returns it. */
export type CheckTemplate = {
  id: string;
  name: string;
  description: string | null;
  kind: "starter" | "role" | "custom";
  // starter/custom: the checks it creates. role: empty (they depend on the endpoint).
  items: CheckTemplateItem[];
  // Whether it can only be applied to endpoints (some item needs one), not to a bare site.
  needsEndpoint: boolean;
  builtIn: boolean;
  updatedAt?: string;
};

// Types whose settings point at other, specific checks by ID (a calculated
// value, an anomaly baseline). Copied to another endpoint they'd still watch
// the original endpoint's checks, so templates leave them out.
export const UNTEMPLATABLE_TYPES = new Set(["calculated", "anomaly"]);
// Settings that name a specific other check; dropped for the same reason.
const CHECK_REFERENCE_KEYS = ["recoverWithCheckId", "sourceCheckId"];

const ENDPOINT_SCOPED = new Set<string>(ENDPOINT_SCOPED_CHECK_TYPES);

/** Whether an item's settings use the endpoint's name or address ({{address}}, {{endpoint}} or {{host}}). */
export const usesEndpointPlaceholder = (item: { config: Record<string, unknown> }) => /\{\{\s*(address|endpoint|host)\s*\}\}/.test(JSON.stringify(item.config));

/**
 * Whether a set of items can only be applied to endpoints: true unless at
 * least one item can be created on a bare site (a type that doesn't need an
 * endpoint, with settings that don't use the endpoint's name or address).
 */
export const needsEndpoint = (items: { type: string; config: Record<string, unknown> }[]) => !items.some((i) => !ENDPOINT_SCOPED.has(i.type) && !usesEndpointPlaceholder(i));

/** A new random item ID (16 hex characters). */
export const newItemId = () => crypto.randomBytes(8).toString("hex");

/**
 * Whether a client-sent item ID is acceptable: 1–40 letters, digits or
 * hyphens (e.g. "linux-server-3" or "9f2c4a1b0d3e5f67"). Anything else
 * gets a new ID.
 */
function isItemId(id: string): boolean {
  if (id.length < 1 || id.length > 40) return false;
  for (const ch of id) if (!((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch === "-")) return false;
  return true;
}

// ---- Built-in starter templates ----

type StarterItem = Omit<CheckTemplateItem, "id">;
/** Shorthand for one starter item. */
const it = (name: string, type: string, config: Record<string, unknown>, intervalSeconds?: number, note?: string): StarterItem => ({ name, type, config, ...(intervalSeconds ? { intervalSeconds } : {}), ...(note ? { note } : {}) });

// Every agent-reporting machine: the agent is alive, no surprise reboots,
// CPU, memory and the fullest disk (no disk named, so it works on any
// machine: the busiest disk is the one that counts).
const AGENT_BASICS: StarterItem[] = [
  it("agent online", "agent_heartbeat", { maxSilenceSeconds: 180 }, undefined, "Down if the agent stops reporting: machine off, agent crashed or network cut."),
  it("unexpected reboot", "host_reboot", { holdMinutes: 15, severity: "warn" }),
  it("CPU", "host_metric", { metric: "cpu.percent", warnAbove: 85, criticalAbove: 97 }),
  it("memory", "host_metric", { metric: "mem.percent", warnAbove: 90, criticalAbove: 97 }),
  it("fullest disk", "host_metric", { metric: "disk.used_percent", warnAbove: 85, criticalAbove: 95 }, undefined, "Whichever disk is fullest."),
];

/** Builds a starter template, giving each item a stable ID ("<template>-<n>"). */
function starter(id: string, name: string, description: string, items: StarterItem[]): CheckTemplate {
  return { id: `starter:${id}`, name, description, kind: "starter", builtIn: true, items: items.map((item, n) => ({ id: `${id}-${n + 1}`, ...item })), needsEndpoint: needsEndpoint(items) };
}

export const STARTER_TEMPLATES: CheckTemplate[] = [
  starter("linux-server", "Linux server", "Agent online, reboots, CPU, memory, load, fullest disk, read-only filesystems, failed services, security updates, pending reboot and clock sync.", [
    ...AGENT_BASICS,
    it("load (5 min)", "host_metric", { metric: "load.5", warnAbove: 1.5, criticalAbove: 3 }, undefined, "Run-queue length per core."),
    it("filesystem read-only", "host_metric", { metric: "disk.read_only", severity: "down" }, undefined, "Linux remounts a filesystem read-only after disk errors."),
    it("failed services", "agent_services_overview", {}, undefined, "Any failed systemd unit."),
    it("security updates", "host_packages", { failOn: "security", severity: "warn" }, 3600),
    it("reboot pending", "host_metric", { metric: "reboot.pending", severity: "warn" }, 3600),
    it("clock sync", "host_metric", { metric: "time.synced", severity: "warn" }),
  ]),
  starter("windows-server", "Windows server", "Agent online, reboots, CPU, memory and commit, fullest disk, stopped services, unexpected shutdowns, updates, pending reboot, clock sync, Defender and failed logins.", [
    ...AGENT_BASICS,
    it("system commit", "host_metric", { metric: "mem.commit_percent", warnAbove: 85, criticalAbove: 95 }, undefined, "Programs start failing when commit reaches its limit, even with RAM free."),
    it("stopped services", "agent_services_overview", {}, undefined, "Any automatic-start service that isn't running."),
    it("unexpected shutdowns", "agent_eventlog", { logName: "System", eventIds: "41,6008", severity: "warn" }, undefined, "Event 41 (Kernel-Power) and 6008: the machine went down without shutting down cleanly."),
    it("security updates", "host_packages", { failOn: "security", severity: "warn" }, 3600),
    it("reboot pending", "host_metric", { metric: "reboot.pending", severity: "warn" }, 3600),
    it("clock sync", "host_metric", { metric: "time.synced", severity: "warn" }),
    it("Defender real-time", "host_metric", { metric: "defender.realtime", severity: "down" }),
    it("Defender signatures", "host_metric", { metric: "defender.signature_age_days", warnAbove: 3, criticalAbove: 7 }, 3600),
    it("failed logins", "host_metric", { metric: "logins.failed", warnAbove: 10, criticalAbove: 50 }),
  ]),
  starter("windows-pc", "Windows PC or laptop", "Agent online, CPU, memory, fullest disk, updates, Defender, firewall, BitLocker and battery.", [
    ...AGENT_BASICS.filter((i) => i.type !== "host_reboot"),
    it("security updates", "host_packages", { failOn: "security", severity: "warn" }, 3600),
    it("Defender real-time", "host_metric", { metric: "defender.realtime", severity: "down" }),
    it("Defender signatures", "host_metric", { metric: "defender.signature_age_days", warnAbove: 3, criticalAbove: 7 }, 3600),
    it("firewall", "host_metric", { metric: "firewall.enabled", severity: "warn" }, 3600),
    it("BitLocker", "host_metric", { metric: "encryption.enabled", severity: "warn" }, 3600),
    it("battery", "host_metric", { metric: "battery.percent", warnBelow: 30, criticalBelow: 10 }, undefined, "Shows no data on desktops without a battery."),
  ]),
  starter("mac", "Mac", "Agent online, CPU, memory, fullest disk, updates, FileVault and the firewall.", [
    ...AGENT_BASICS.filter((i) => i.type !== "host_reboot"),
    it("updates", "host_packages", { failOn: "any", severity: "warn" }, 3600),
    it("FileVault", "host_metric", { metric: "encryption.enabled", severity: "warn" }, 3600),
    it("firewall", "host_metric", { metric: "firewall.enabled", severity: "warn" }, 3600),
  ]),
  starter("network-device", "Network device (no agent)", "Ping with packet-loss thresholds: switches, access points, cameras, anything with an address.", [
    it("ping", "ping", { host: "{{address}}", count: 3, lossWarnPercent: 20, lossCriticalPercent: 50 }),
  ]),
  starter("website", "Website", "The site answers over HTTPS, its certificate isn't about to expire, and its domain registration.", [
    it("website", "http", { url: "https://{{address}}/", method: "GET" }),
    it("TLS certificate", "ssl_cert", { host: "{{address}}", port: 443, warnDays: 14, criticalDays: 3 }, 3600),
    it("domain registration", "domain_expiry", { domain: "{{address}}", warnDays: 30, criticalDays: 7 }, 21600, "Uses the endpoint's address. For a subdomain (www.example.com), change it to the registered domain (example.com)."),
  ]),
  starter("internet", "Internet connection", "For a site: the internet is reachable, DNS answers, and the public IP address hasn't changed.", [
    it("internet reachable", "ping", { host: "1.1.1.1", count: 3, lossWarnPercent: 20, lossCriticalPercent: 50 }),
    it("DNS answers", "dns", { hostname: "example.com", recordType: "A" }),
    it("public IP", "public_ip", { url: "https://api.ipify.org", changeSeverity: "warn" }, 900),
  ]),
];

// ---- Validation ----

// Generous limits that no real check needs to exceed: they stop a template
// from being used to store large blobs.
const MAX_ITEMS = 100;
const MAX_CONFIG_BYTES = 16_000;

/**
 * Validates one item, returning a clean copy (unknown fields dropped) or an
 * error message.
 *
 * @param raw the item from the request
 * @param index its position, for the error message
 */
export function cleanItem(raw: unknown, index: number): { item?: CheckTemplateItem; error?: string } {
  const at = `Check ${index + 1}`;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: `${at} isn't an object` };
  const r = raw as Record<string, unknown>;
  const name = String(own(r, "name") ?? "").trim().slice(0, 160);
  if (!name) return { error: `${at} needs a name` };
  const type = own(r, "type");
  if (!isCheckType(type)) return { error: `${at}: "${String(type ?? "").slice(0, 40)}" isn't a check type` };
  if (UNTEMPLATABLE_TYPES.has(type)) return { error: `${at}: ${type} checks point at other specific checks, so they can't go in a template` };
  const rawConfig = own(r, "config") ?? {};
  if (typeof rawConfig !== "object" || Array.isArray(rawConfig) || rawConfig === null) return { error: `${at}: settings must be an object` };
  // A JSON round trip keeps only plain data (no functions, prototypes or
  // undefined values) and gives the size to check against the limit.
  const json = JSON.stringify(rawConfig);
  if (json.length > MAX_CONFIG_BYTES) return { error: `${at}: settings are too large` };
  const config = JSON.parse(json) as Record<string, unknown>;
  for (const key of CHECK_REFERENCE_KEYS) deleteOwn(config, key);
  const rawId = own(r, "id");
  const item: CheckTemplateItem = { id: typeof rawId === "string" && isItemId(rawId) ? rawId : newItemId(), name, type, config };
  const interval = own(r, "intervalSeconds");
  if (interval !== undefined && interval !== null && interval !== "") {
    const n = Number(interval);
    if (!Number.isFinite(n)) return { error: `${at}: intervalSeconds must be a number` };
    item.intervalSeconds = Math.min(86_400, Math.max(5, Math.round(n)));
  }
  const note = own(r, "note");
  if (note) item.note = String(note).slice(0, 300);
  return { item };
}

/**
 * Validates a whole item list (1–100 items) and gives repeated IDs new ones.
 *
 * @returns the clean items, or the first error
 */
export function cleanItems(raw: unknown): { items?: CheckTemplateItem[]; error?: string } {
  if (!Array.isArray(raw) || !raw.length) return { error: "A template needs at least one check" };
  if (raw.length > MAX_ITEMS) return { error: `At most ${MAX_ITEMS} checks` };
  const items: CheckTemplateItem[] = [];
  const seen = new Set<string>();
  for (const [i, r] of raw.entries()) {
    const { item, error } = cleanItem(r, i);
    if (error || !item) return { error };
    if (seen.has(item.id)) item.id = newItemId();
    seen.add(item.id);
    items.push(item);
  }
  return { items };
}

/** A template's items with every credential replaced by the mask, for API responses. */
export const maskItems = (items: CheckTemplateItem[]) => items.map((i) => ({ ...i, config: maskConfig(i.config) }));

/**
 * Keeps stored credentials on an edit: for each incoming item, a secret sent
 * back as the mask (or left out) takes the value stored for the item with
 * the same ID. A new item, or one whose type changed, keeps nothing.
 *
 * @param incoming the cleaned items from the request
 * @param stored the template's items as stored
 */
export function mergeItemSecrets(incoming: CheckTemplateItem[], stored: CheckTemplateItem[]): CheckTemplateItem[] {
  const byId = new Map(stored.map((s) => [s.id, s]));
  return incoming.map((i) => {
    const prev = byId.get(i.id);
    return { ...i, config: mergeSecrets(i.config, prev && prev.type === i.type ? prev.config : {}) };
  });
}

// ---- Turning real checks into template items ----

type EndpointRef = { name: string; hostname?: string | null; addresses?: string[] };
type CheckRow = { id: string; name: string; type: string; config: unknown; intervalSeconds: number };

/** Whether a character can be part of a hostname or IP address (letter, digit, ".", "_" or "-"). */
const isHostChar = (ch: string | undefined) => ch !== undefined && ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch === "." || ch === "_" || ch === "-");

/**
 * Replaces every whole occurrence of `from` in `s` with `to`, ignoring
 * case. "Whole" means not glued to more hostname characters, so "web1"
 * doesn't match inside "web10" and "10.0.0.5" not inside "10.0.0.50".
 * Plain string search, no regular expression built from the text.
 */
function replaceWhole(s: string, from: string, to: string): string {
  const hay = s.toLowerCase();
  const needle = from.toLowerCase();
  let out = "";
  let pos = 0;
  for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + 1)) {
    if (at < pos) continue;
    if (isHostChar(s[at - 1]) || isHostChar(s[at + from.length])) continue;
    out += s.slice(pos, at) + to;
    pos = at + from.length;
  }
  return out + s.slice(pos);
}

/**
 * Replaces an endpoint's own addresses and name with placeholders, in a
 * string or every string inside an object, so a check made for that
 * endpoint becomes one for "whichever endpoint this is applied to".
 *
 * @param value a setting or a whole config object
 * @param ep the endpoint (name, hostname, IP addresses)
 */
export function generalizeValue<T>(value: T, ep: EndpointRef): T {
  // Longest first, so "web1.lan" is replaced before "web1". Very short
  // names (under 3 characters) are left alone: too likely to be a word.
  const swaps: [string, string][] = [
    ...[ep.hostname ?? "", ...(ep.addresses ?? [])].filter((a) => a.length >= 3).map((a): [string, string] => [a, "{{address}}"]),
    ...(ep.name.length >= 3 ? [[ep.name, "{{endpoint}}"] as [string, string]] : []),
  ].sort((a, b) => b[0].length - a[0].length);
  const swap = (s: string) => swaps.reduce((acc, [from, to]) => replaceWhole(acc, from, to), s);
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return swap(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}

/**
 * A check's name without the "<endpoint>: " prefix Looksee adds when it
 * creates checks for an endpoint — applying adds the new endpoint's prefix.
 */
export function stripEndpointPrefix(name: string, endpointName: string): string {
  for (const sep of [": ", " — ", " - "]) if (name.toLowerCase().startsWith(`${endpointName.toLowerCase()}${sep}`)) return name.slice(endpointName.length + sep.length).trim() || name;
  return name;
}

/**
 * Turns an endpoint's checks into template items: its own name and
 * addresses become placeholders, the name prefix is dropped, and checks that
 * point at other specific checks are left out.
 *
 * @param rows the endpoint's checks (with their real, unmasked settings)
 * @param ep the endpoint
 * @returns the items (each with the ID of the check it came from), and the
 *   names of checks left out with why
 */
export function itemsFromChecks(rows: CheckRow[], ep: EndpointRef): { items: (CheckTemplateItem & { fromCheckId: string })[]; skipped: { name: string; reason: string }[] } {
  const items: (CheckTemplateItem & { fromCheckId: string })[] = [];
  const skipped: { name: string; reason: string }[] = [];
  for (const c of rows) {
    if (UNTEMPLATABLE_TYPES.has(c.type)) {
      skipped.push({ name: c.name, reason: "watches other specific checks" });
      continue;
    }
    const config = generalizeValue({ ...((c.config ?? {}) as Record<string, unknown>) }, ep);
    for (const key of CHECK_REFERENCE_KEYS) deleteOwn(config, key);
    items.push({ id: newItemId(), name: generalizeValue(stripEndpointPrefix(c.name, ep.name), ep), type: c.type, config, intervalSeconds: c.intervalSeconds, fromCheckId: c.id });
  }
  return { items, skipped };
}

/**
 * What makes two template items "the same check" regardless of endpoint:
 * the type plus every setting (after generalizing), with credentials left
 * out so a template's key never depends on a secret's value.
 */
export function itemKey(item: { type: string; config: Record<string, unknown> }): string {
  const stable = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(stable);
    if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().filter((k) => !SECRET_KEYS.has(k)).map((k) => [k, stable(own(v as Record<string, unknown>, k))]));
    return v;
  };
  return `${item.type}|${JSON.stringify(stable(item.config))}`;
}

// ---- Learned from your setup ----

/** A template Looksee suggests from checks several endpoints already share. */
export type LearnedTemplate = {
  // Stable for the same endpoints, so the dashboard can tell suggestions apart.
  key: string;
  suggestedName: string;
  endpoints: { id: string; name: string }[];
  items: { name: string; type: string }[];
  // The endpoint whose checks a save copies, and which of its checks.
  sourceEndpointId: string;
  checkIds: string[];
};

type EndpointWithChecks = EndpointRef & { id: string; os?: string | null; checks: CheckRow[] };

/**
 * Finds groups of endpoints that already share the same set of checks (at
 * least 3 identical checks on at least 2 endpoints, after replacing each
 * endpoint's own name and address with placeholders) and that no existing
 * single template already contains. Those are worth saving as a template, so the next
 * similar endpoint gets them in one step.
 *
 * How: every check becomes a key (itemKey). For each key, note which
 * endpoints have it. Each distinct set of endpoints that shares a key is a
 * candidate group, and its template is every key all of those endpoints
 * have. Bigger groups and more checks rank first; at most `limit` results.
 *
 * @param list endpoints with their checks
 * @param covered each existing template's item keys (a suggestion whose checks
 *   are all in one template isn't new)
 * @param limit the most suggestions to return
 */
export function learnedTemplates(list: EndpointWithChecks[], covered: Set<string>[], limit = 8): LearnedTemplate[] {
  // Each endpoint's checks by key (the first check per key, if it has several).
  const keyed = list.map((ep) => {
    const { items } = itemsFromChecks(ep.checks, ep);
    const byKey = new Map<string, { item: CheckTemplateItem; checkId: string }>();
    for (const item of items) {
      const k = itemKey(item);
      if (!byKey.has(k)) byKey.set(k, { item, checkId: item.fromCheckId });
    }
    return { ep, byKey };
  });
  // Which endpoints have each key.
  const owners = new Map<string, number[]>();
  keyed.forEach(({ byKey }, idx) => {
    for (const k of byKey.keys()) owners.set(k, [...(owners.get(k) ?? []), idx]);
  });
  // Candidate groups: each distinct set of 2+ endpoints sharing some key.
  const groups = new Map<string, number[]>();
  for (const idxs of owners.values()) if (idxs.length >= 2) groups.set(idxs.join(","), idxs);
  const out: (LearnedTemplate & { score: number })[] = [];
  const seenItemSets = new Set<string>();
  for (const idxs of groups.values()) {
    // The template: every key all endpoints in the group have.
    // (Indexes come from `keyed` itself, so .at() always finds the entry.)
    const group = idxs.map((i) => keyed.at(i)!);
    const first = group[0];
    const shared = [...first.byKey.keys()].filter((k) => group.every((g) => g.byKey.has(k)));
    if (shared.length < 3 || covered.some((tpl) => shared.every((k) => tpl.has(k)))) continue;
    // The same checks shared by a bigger group is the better suggestion.
    const itemSet = [...shared].sort().join("\n");
    if (seenItemSets.has(itemSet)) continue;
    seenItemSets.add(itemSet);
    const eps = group.map((g) => g.ep);
    const os = eps.every((e) => (e.os ?? "") === (eps[0].os ?? "")) && eps[0].os ? `${eps[0].os.split(" ")[0]} ` : "";
    out.push({
      key: crypto.createHash("sha256").update(itemSet).digest("hex").slice(0, 16),
      suggestedName: `${os}checks shared by ${eps.slice(0, 2).map((e) => e.name).join(", ")}${eps.length > 2 ? ` and ${eps.length - 2} more` : ""}`.replace(/^./, (c) => c.toUpperCase()),
      endpoints: eps.map((e) => ({ id: e.id, name: e.name })),
      items: shared.map((k) => ({ name: first.byKey.get(k)!.item.name, type: first.byKey.get(k)!.item.type })),
      sourceEndpointId: first.ep.id,
      checkIds: shared.map((k) => first.byKey.get(k)!.checkId),
      score: eps.length * shared.length,
    });
  }
  // Best first: more endpoints times more checks. A smaller group of
  // endpoints that shares more checks is a separate suggestion (its shared
  // set is bigger), so both can appear.
  return out
    .sort((a, b) => b.score - a.score || b.endpoints.length - a.endpoints.length)
    .slice(0, limit)
    .map((t) => {
      // The score only orders the list; it isn't part of the response.
      const rest: LearnedTemplate & { score?: number } = { ...t };
      delete rest.score;
      return rest;
    });
}
