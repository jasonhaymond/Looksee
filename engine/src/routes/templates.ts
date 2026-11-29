// API routes for check templates: /api/templates — list (starter, role and
// your own), suggestions learned from checks endpoints already share,
// create, copy, save from an endpoint's checks or from chosen checks, add
// chosen checks to a template, edit, delete, and apply to endpoints or sites
// (which creates their checks).
//
// Where this sits: called by the dashboard's Templates page and endpoint
// panel, and the Android app's Templates screen. Your own templates are in
// table check_templates; starter templates are in services/checkTemplates.ts
// and role templates in services/roleTemplates.ts (both read-only — copy a
// starter to change it). SNMP device templates keep their own routes
// (routes/snmpTemplates.ts) because they're applied with a device's SNMP
// credentials.
//
// Security:
//   - every route requires a signed-in session (requireAuth);
//   - every item is validated before it's stored (services/checkTemplates.ts:
//     known check type, plain settings object of limited size);
//   - credentials in item settings are write-only: masked in every response,
//     and an edit that sends the mask back keeps the stored value. Copying a
//     template or saving one from an endpoint copies credentials on the
//     server, so they never travel back to the browser;
//   - IDs from the request are checked to be UUIDs before any query, and an
//     apply target that doesn't exist is reported, not created.

import { Router } from "express";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import crypto from "node:crypto";
import { db } from "../db/index.js";
import { checkTemplates, checks, endpoints } from "../db/schema.js";
import { requireAuth } from "../middleware/auth.js";
import { isUuid } from "../lib/ids.js";
import { logger } from "../lib/logger.js";
import { MASK, SECRET_KEYS } from "../lib/secrets.js";
import { own } from "../lib/own.js";
import { fillPlaceholders, hasPlaceholder } from "../lib/placeholders.js";
import { ENDPOINT_SCOPED_CHECK_TYPES } from "../db/checkTypes.js";
import { createAlertRule, parseAlertRule } from "../services/alertRuleFactory.js";
import { primaryAddress, suggestionKey } from "../services/suggestions.js";
import { ROLE_TEMPLATES, hostFacts, templatesFor } from "../services/roleTemplates.js";
import {
  STARTER_TEMPLATES,
  cleanItems,
  itemKey,
  itemsFromChecks,
  learnedTemplates,
  maskItems,
  mergeItemSecrets,
  needsEndpoint,
  usesEndpointPlaceholder,
  type CheckTemplate,
  type CheckTemplateItem,
} from "../services/checkTemplates.js";

export const templatesRouter = Router();
// Without a session nobody can read, change or apply templates.
templatesRouter.use(requireAuth);

const ENDPOINT_SCOPED = new Set<string>(ENDPOINT_SCOPED_CHECK_TYPES);
// Check types that get a secret push URL token when created (routes/checks.ts).
const PUSH_TYPES = new Set(["heartbeat", "push_value"]);

type Row = typeof checkTemplates.$inferSelect;

/** A stored template in the API's shape, credentials masked. */
const view = (t: Row): CheckTemplate => {
  const items = t.items as CheckTemplateItem[];
  return { id: t.id, name: t.name, description: t.description, kind: "custom", builtIn: false, items: maskItems(items), needsEndpoint: needsEndpoint(items), updatedAt: t.updatedAt.toISOString() };
};

/** The role templates in the list's shape: no fixed checks, endpoints only. */
const roleViews = (): CheckTemplate[] =>
  ROLE_TEMPLATES.map((t) => ({ id: `role:${t.id}`, name: t.label, description: t.description, kind: "role", builtIn: true, items: [], needsEndpoint: true }));

/**
 * Finds a template by ID with its real (unmasked) items: "starter:…",
 * "role:…" or a stored UUID.
 */
async function find(id: string): Promise<CheckTemplate | null> {
  if (id.startsWith("starter:")) return STARTER_TEMPLATES.find((t) => t.id === id) ?? null;
  if (id.startsWith("role:")) return roleViews().find((t) => t.id === id) ?? null;
  if (!isUuid(id)) return null;
  const row = await db.query.checkTemplates.findFirst({ where: eq(checkTemplates.id, id) });
  return row ? { ...view(row), items: row.items as CheckTemplateItem[] } : null;
}

/** An item made from a real check, without the note of which check it came from (not stored). */
const withoutSource = (item: CheckTemplateItem & { fromCheckId?: string }): CheckTemplateItem => {
  const copy = { ...item };
  delete copy.fromCheckId;
  return copy;
};

/** Drops credentials sent as the mask on a create (there's nothing stored to keep). */
const dropMasked = (items: CheckTemplateItem[]) =>
  items.map((i) => ({ ...i, config: Object.fromEntries(Object.entries(i.config).filter(([k, v]) => !(SECRET_KEYS.has(k) && v === MASK))) }));

/**
 * A template name from the request: control characters (line breaks, tabs
 * and the like, code points 0–31 and 127) turned into spaces, trimmed, 1–120
 * characters, or null. The name goes into log lines and the created checks'
 * `template:<name>` tag; without this a name with a line break could add a
 * forged line to the server log.
 */
const cleanName = (v: unknown) => {
  const name = [...String(v ?? "")]
    .map((ch) => (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? " " : ch))
    .join("")
    .trim()
    .slice(0, 120);
  return name || null;
};
const cleanDescription = (v: unknown) => (v ? String(v).slice(0, 1000) : null);

// GET /api/templates — starter templates, then role templates, then yours by name.
templatesRouter.get("/", async (_req, res) => {
  const rows = await db.query.checkTemplates.findMany({ orderBy: asc(checkTemplates.name) });
  res.json([...STARTER_TEMPLATES, ...roleViews(), ...rows.map(view)]);
});

// GET /api/templates/learned — templates suggested from checks several
// endpoints already share, minus what existing templates already cover.
templatesRouter.get("/learned", async (_req, res) => {
  const [eps, allChecks, rows] = await Promise.all([db.query.endpoints.findMany(), db.query.checks.findMany({ where: (c, { isNotNull }) => isNotNull(c.endpointId) }), db.query.checkTemplates.findMany()]);
  const byEndpoint = new Map<string, typeof allChecks>();
  for (const c of allChecks) byEndpoint.set(c.endpointId!, [...(byEndpoint.get(c.endpointId!) ?? []), c]);
  // Each existing template's checks: a suggestion entirely inside one of them isn't new.
  const covered = [...STARTER_TEMPLATES.map((t) => t.items), ...rows.map((r) => r.items as CheckTemplateItem[])].map((items) => new Set(items.map(itemKey)));
  const list = eps
    .filter((e) => byEndpoint.has(e.id))
    .map((e) => ({ id: e.id, name: e.name, os: e.os, hostname: e.hostname, addresses: [primaryAddress((e.lastSnapshot ?? {}) as never)].filter((a): a is string => Boolean(a)), checks: byEndpoint.get(e.id)! }));
  res.json(learnedTemplates(list, covered));
});

// GET /api/templates/:id — one template.
templatesRouter.get("/:id", async (req, res) => {
  const t = await find(req.params.id);
  if (!t) {
    res.status(404).json({ error: "Template not found" });
    return;
  }
  res.json({ ...t, items: maskItems(t.items) });
});

// POST /api/templates { name, description?, items } — create one.
templatesRouter.post("/", async (req, res) => {
  const name = cleanName(req.body?.name);
  const { items, error } = cleanItems(req.body?.items);
  if (!name || error || !items) {
    res.status(400).json({ error: !name ? "name is required" : error });
    return;
  }
  const [row] = await db.insert(checkTemplates).values({ name, description: cleanDescription(req.body?.description), items: dropMasked(items) }).returning();
  logger.info("checks", `Created check template "${name}" (${items.length} checks)`, `A check template "${name}" was created.`);
  res.status(201).json(view(row));
});

// POST /api/templates/:id/copy { name? } — copy a starter or your own
// template into a new one of yours (credentials copied on the server).
templatesRouter.post("/:id/copy", async (req, res) => {
  const t = await find(req.params.id);
  if (!t) {
    res.status(404).json({ error: "Template not found" });
    return;
  }
  if (t.kind === "role") {
    res.status(400).json({ error: "Role templates adapt to each endpoint, so they have no fixed checks to copy. Apply one to an endpoint, then save that endpoint's checks as a template." });
    return;
  }
  const name = cleanName(req.body?.name) ?? `${t.name} (copy)`.slice(0, 120);
  // Fresh item IDs: the copy is its own template from now on.
  const items = t.items.map((i) => ({ ...i, id: crypto.randomBytes(8).toString("hex") }));
  const [row] = await db.insert(checkTemplates).values({ name, description: t.description, items }).returning();
  res.status(201).json(view(row));
});

// POST /api/templates/from-endpoint { endpointId, name, description?,
//   checkIds? } — save an endpoint's checks (all, or the chosen ones) as a
// new template. Its name and addresses become placeholders.
templatesRouter.post("/from-endpoint", async (req, res) => {
  const endpointId = String(req.body?.endpointId ?? "");
  const ep = isUuid(endpointId) ? await db.query.endpoints.findFirst({ where: eq(endpoints.id, endpointId) }) : undefined;
  if (!ep) {
    res.status(400).json({ error: "Choose an endpoint" });
    return;
  }
  const name = cleanName(req.body?.name);
  if (!name) {
    res.status(400).json({ error: "name is required" });
    return;
  }
  let rows = await db.query.checks.findMany({ where: eq(checks.endpointId, ep.id), orderBy: asc(checks.name) });
  // Only the chosen checks, when given (IDs that aren't this endpoint's are ignored).
  if (Array.isArray(req.body?.checkIds)) {
    const wanted = new Set((req.body.checkIds as unknown[]).map(String));
    rows = rows.filter((c) => wanted.has(c.id));
  }
  const { items, skipped } = itemsFromChecks(rows, { name: ep.name, hostname: ep.hostname, addresses: [primaryAddress((ep.lastSnapshot ?? {}) as never)].filter((a): a is string => Boolean(a)) });
  if (!items.length) {
    res.status(400).json({ error: "That endpoint has no checks that can go in a template" });
    return;
  }
  const clean = cleanItems(items.map(withoutSource));
  if (clean.error || !clean.items) {
    res.status(400).json({ error: clean.error });
    return;
  }
  const [row] = await db.insert(checkTemplates).values({ name, description: cleanDescription(req.body?.description), items: clean.items }).returning();
  logger.info("checks", `Saved ${clean.items.length} checks of endpoint ${ep.name} as template "${name}"`, `The checks of "${ep.name}" were saved as the template "${name}".`);
  res.status(201).json({ template: view(row), skipped });
});

/**
 * Turns chosen checks (any endpoints, or site-level) into template items,
 * each generalized against its own endpoint: that endpoint's name and
 * address become placeholders. Settings are read from the database, so
 * credentials are copied on the server and never sent to the browser.
 *
 * @param ids check IDs from the request (non-UUIDs and unknown IDs are ignored)
 * @returns the items and the checks left out (with why)
 */
async function itemsForCheckIds(ids: unknown): Promise<{ items: CheckTemplateItem[]; skipped: { name: string; reason: string }[] }> {
  const wanted = (Array.isArray(ids) ? ids : []).map(String).filter(isUuid).slice(0, 500);
  if (!wanted.length) return { items: [], skipped: [] };
  const rows = await db.query.checks.findMany({ where: inArray(checks.id, wanted), orderBy: asc(checks.name) });
  const epIds = [...new Set(rows.map((c) => c.endpointId).filter((x): x is string => Boolean(x)))];
  const eps = new Map((epIds.length ? await db.query.endpoints.findMany({ where: inArray(endpoints.id, epIds) }) : []).map((e) => [e.id, e]));
  const items: CheckTemplateItem[] = [];
  const skipped: { name: string; reason: string }[] = [];
  for (const c of rows) {
    const ep = c.endpointId ? eps.get(c.endpointId) : undefined;
    // A site-level check has no endpoint name or address to generalize.
    const ref = ep ? { name: ep.name, hostname: ep.hostname, addresses: [primaryAddress((ep.lastSnapshot ?? {}) as never)].filter((a): a is string => Boolean(a)) } : { name: "" };
    const out = itemsFromChecks([c], ref);
    items.push(...out.items.map(withoutSource));
    skipped.push(...out.skipped);
  }
  return { items, skipped };
}

// POST /api/templates/from-checks { checkIds, name, description? } — a new
// template made from chosen existing checks (from any endpoints).
templatesRouter.post("/from-checks", async (req, res) => {
  const name = cleanName(req.body?.name);
  if (!name) {
    res.status(400).json({ error: "name is required" });
    return;
  }
  const { items, skipped } = await itemsForCheckIds(req.body?.checkIds);
  const clean = cleanItems(items);
  if (clean.error || !clean.items) {
    res.status(400).json({ error: items.length ? clean.error : "None of those checks can go in a template" });
    return;
  }
  const [row] = await db.insert(checkTemplates).values({ name, description: cleanDescription(req.body?.description), items: clean.items }).returning();
  logger.info("checks", `Saved ${clean.items.length} check(s) as template "${name}"`, `Checks were saved as the template "${name}".`);
  res.status(201).json({ template: view(row), skipped });
});

// POST /api/templates/:id/add-checks { checkIds } — add chosen existing
// checks to one of your templates (appended after its current checks; a
// check the template already has, by the same settings, isn't added twice).
templatesRouter.post("/:id/add-checks", async (req, res) => {
  if (req.params.id.startsWith("starter:") || req.params.id.startsWith("role:")) {
    res.status(400).json({ error: "Built-in templates can't be changed — copy it and add to the copy" });
    return;
  }
  const existing = isUuid(req.params.id) ? await db.query.checkTemplates.findFirst({ where: eq(checkTemplates.id, req.params.id) }) : undefined;
  if (!existing) {
    res.status(404).json({ error: "Template not found" });
    return;
  }
  const { items, skipped } = await itemsForCheckIds(req.body?.checkIds);
  const current = existing.items as CheckTemplateItem[];
  const have = new Set(current.map(itemKey));
  const added: CheckTemplateItem[] = [];
  for (const i of items) {
    const k = itemKey(i);
    if (have.has(k)) {
      skipped.push({ name: i.name, reason: "the template already has this check" });
      continue;
    }
    have.add(k);
    added.push(i);
  }
  const clean = cleanItems([...current, ...added]);
  if (clean.error || !clean.items) {
    res.status(400).json({ error: clean.error });
    return;
  }
  const [row] = await db.update(checkTemplates).set({ items: clean.items, updatedAt: new Date() }).where(eq(checkTemplates.id, existing.id)).returning();
  res.json({ template: view(row), added: added.length, skipped });
});

// PATCH /api/templates/:id { name?, description?, items? } — change one of
// your templates. Checks already created from it don't change.
templatesRouter.patch("/:id", async (req, res) => {
  const builtIn = req.params.id.startsWith("starter:") || req.params.id.startsWith("role:");
  if (builtIn) {
    res.status(400).json({ error: "Built-in templates can't be changed — copy it and change the copy" });
    return;
  }
  if (!isUuid(req.params.id)) {
    res.status(404).json({ error: "Template not found" });
    return;
  }
  const existing = await db.query.checkTemplates.findFirst({ where: eq(checkTemplates.id, req.params.id) });
  if (!existing) {
    res.status(404).json({ error: "Template not found" });
    return;
  }
  const set: Partial<typeof checkTemplates.$inferInsert> = { updatedAt: new Date() };
  if (req.body?.name !== undefined) {
    const name = cleanName(req.body.name);
    if (!name) {
      res.status(400).json({ error: "name is required" });
      return;
    }
    set.name = name;
  }
  if (req.body?.description !== undefined) set.description = cleanDescription(req.body.description);
  if (req.body?.items !== undefined) {
    const { items, error } = cleanItems(req.body.items);
    if (error || !items) {
      res.status(400).json({ error });
      return;
    }
    set.items = mergeItemSecrets(items, existing.items as CheckTemplateItem[]);
  }
  const [row] = await db.update(checkTemplates).set(set).where(eq(checkTemplates.id, existing.id)).returning();
  res.json(view(row));
});

// DELETE /api/templates/:id — delete one of your templates. Checks already
// created from it stay.
templatesRouter.delete("/:id", async (req, res) => {
  if (req.params.id.startsWith("starter:") || req.params.id.startsWith("role:")) {
    res.status(400).json({ error: "Built-in templates can't be deleted" });
    return;
  }
  if (isUuid(req.params.id)) await db.delete(checkTemplates).where(eq(checkTemplates.id, req.params.id));
  res.status(204).end();
});

/** What happened on one apply target. */
type TargetResult = { target: string; endpointId: string | null; siteId: string | null; created: number; skipped: { name: string; reason: string }[]; error?: string };

// POST /api/templates/:id/apply { targets: [{ endpointId } | { siteId }],
//   itemIds?, alertRule? }
// Creates the template's checks on each target (up to 500), skipping checks
// a target already has and checks that need an endpoint on a bare site.
// Returns what happened per target.
templatesRouter.post("/:id/apply", async (req, res) => {
  const t = await find(req.params.id);
  if (!t) {
    res.status(404).json({ error: "Template not found" });
    return;
  }
  const targets: Record<string, unknown>[] = Array.isArray(req.body?.targets) ? (req.body.targets as unknown[]).slice(0, 500).filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === "object") : [];
  if (!targets.length) {
    res.status(400).json({ error: "Choose at least one endpoint or site" });
    return;
  }
  // Only the chosen items, when given.
  const itemIds = Array.isArray(req.body?.itemIds) ? new Set((req.body.itemIds as unknown[]).map(String)) : null;
  const items = itemIds ? t.items.filter((i) => itemIds.has(i.id)) : t.items;
  if (t.kind !== "role" && !items.length) {
    res.status(400).json({ error: "Choose at least one check" });
    return;
  }
  const rule = parseAlertRule(req.body?.alertRule);
  const endpointIds = targets.map((x) => String(own(x, "endpointId") ?? "")).filter(isUuid);
  const siteIds = targets.map((x) => String(own(x, "siteId") ?? "")).filter(isUuid);
  const epById = new Map((endpointIds.length ? await db.query.endpoints.findMany({ where: inArray(endpoints.id, endpointIds) }) : []).map((e) => [e.id, e]));
  const allSites = new Map((await db.query.sites.findMany()).map((s) => [s.id, s]));
  const results: TargetResult[] = [];
  const tag = `template:${t.name}`.slice(0, 60);

  for (const target of targets) {
    const ep = epById.get(String(own(target, "endpointId") ?? ""));
    const site = ep ? allSites.get(ep.siteId) : allSites.get(String(own(target, "siteId") ?? ""));
    if (!site || (own(target, "endpointId") && !ep) || (!ep && !siteIds.includes(site.id))) {
      results.push({ target: String(own(target, "endpointId") ?? own(target, "siteId") ?? "?").slice(0, 60), endpointId: null, siteId: null, created: 0, skipped: [], error: "Endpoint or site not found" });
      continue;
    }
    const result: TargetResult = { target: ep?.name ?? site.name, endpointId: ep?.id ?? null, siteId: site.id, created: 0, skipped: [] };
    // What this target already has: an endpoint's own checks, or a site's
    // checks that aren't tied to an endpoint.
    const existing = await db.query.checks.findMany({ where: ep ? eq(checks.endpointId, ep.id) : and(eq(checks.siteId, site.id), isNull(checks.endpointId)) });
    const have = new Set(existing.map((c) => suggestionKey({ type: c.type, config: (c.config ?? {}) as Record<string, unknown> })));
    const toCreate: (typeof checks.$inferInsert)[] = [];

    if (t.kind === "role") {
      // Role templates work out their checks from what this endpoint runs.
      if (!ep) {
        result.skipped.push({ name: t.name, reason: "role templates need an endpoint" });
      } else {
        const role = templatesFor(hostFacts(ep, primaryAddress((ep.lastSnapshot ?? {}) as never)), existing).find((r) => `role:${r.id}` === t.id);
        for (const c of role?.checks ?? []) toCreate.push({ name: c.name, siteId: site.id, endpointId: ep.id, type: c.type as typeof checks.$inferInsert.type, config: c.config, intervalSeconds: c.intervalSeconds ?? 60, tags: [tag] });
        if (!role?.checks.length) result.skipped.push({ name: t.name, reason: "nothing to add: it has every check this role suggests, or doesn't run this role" });
      }
    } else {
      // The values placeholders become for this target.
      const address = ep ? ep.hostname || primaryAddress((ep.lastSnapshot ?? {}) as never) || ep.name : "";
      const vars = { endpoint: ep?.name ?? "", host: ep?.name ?? "", address, site: site.name };
      for (const item of items) {
        if (ENDPOINT_SCOPED.has(item.type) && !ep) {
          result.skipped.push({ name: item.name, reason: "needs an endpoint" });
          continue;
        }
        const config = fillPlaceholders(item.config, vars);
        // A site has no address or endpoint name to fill in.
        if (!ep && usesEndpointPlaceholder(item)) {
          result.skipped.push({ name: item.name, reason: "uses the endpoint's address or name" });
          continue;
        }
        const key = suggestionKey({ type: item.type, config });
        if (have.has(key)) {
          result.skipped.push({ name: item.name, reason: "already has this check" });
          continue;
        }
        have.add(key);
        // "<endpoint or site>: <item>", unless the item's name places them itself.
        const name = hasPlaceholder(item.name) ? fillPlaceholders(item.name, vars) : `${ep?.name ?? site.name}: ${item.name}`;
        toCreate.push({
          name: name.slice(0, 200),
          siteId: site.id,
          endpointId: ep?.id ?? null,
          type: item.type as typeof checks.$inferInsert.type,
          config,
          intervalSeconds: item.intervalSeconds ?? (PUSH_TYPES.has(item.type) ? 3600 : 60),
          tags: [tag],
          pushToken: PUSH_TYPES.has(item.type) ? crypto.randomBytes(18).toString("base64url") : null,
        });
      }
    }
    if (toCreate.length) {
      const created = await db.insert(checks).values(toCreate).returning({ id: checks.id });
      if (rule) for (const c of created) await createAlertRule(c.id, rule);
      result.created = created.length;
    }
    results.push(result);
  }
  const total = results.reduce((n, r) => n + r.created, 0);
  logger.info("checks", `Applied template "${t.name}" to ${results.length} target(s): ${total} check(s) created`, `Created ${total} checks from the "${t.name}" template.`);
  res.status(201).json({ created: total, results });
});
