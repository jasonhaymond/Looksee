// Tests for check templates (/api/templates): starter, role and your own
// templates; validation; credentials staying write-only; saving an
// endpoint's checks as a template; templates learned from checks endpoints
// share; and applying a template to endpoints and sites. Runs against the
// real local test database; each test comment says what it proves.
// Everything created here is removed in afterAll.

import "dotenv/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import bcrypt from "bcryptjs";
import { eq, inArray } from "drizzle-orm";
import { app } from "../src/app.js";
import { loginWith2fa } from "./helpers.js";
import { db } from "../src/db/index.js";
import { checkTemplates, checks, endpoints, sites, users } from "../src/db/schema.js";
import { MASK } from "../src/lib/secrets.js";
import { generalizeValue, stripEndpointPrefix } from "../src/services/checkTemplates.js";

const email = `test-ctpl-${crypto.randomUUID()}@example.com`;
const password = "TestPass123";
let cookie: string;
let siteId: string;
let web1: string; // endpoint "web1-<run>", hostname web1-<run>.lan
let web2: string; // endpoint "web2-<run>", hostname web2-<run>.lan
let blank: string; // endpoint with no checks
const run = crypto.randomUUID().slice(0, 8);
const templateIds: string[] = [];

type Tpl = { id: string; name: string; kind: string; builtIn: boolean; needsEndpoint: boolean; items: { id: string; name: string; type: string; config: Record<string, unknown>; intervalSeconds?: number }[] };
type ApplyResult = { created: number; results: { target: string; endpointId: string | null; created: number; skipped: { name: string; reason: string }[]; error?: string }[] };

const api = () => ({
  get: (p: string) => request(app).get(p).set("Cookie", cookie),
  post: (p: string, b: unknown) => request(app).post(p).set("Cookie", cookie).send(b as object),
  patch: (p: string, b: unknown) => request(app).patch(p).set("Cookie", cookie).send(b as object),
  del: (p: string) => request(app).delete(p).set("Cookie", cookie),
});

/** Creates a template through the API and remembers it for cleanup. */
async function create(body: unknown): Promise<Tpl> {
  const res = await api().post("/api/templates", body);
  expect(res.status).toBe(201);
  templateIds.push(res.body.id);
  return res.body as Tpl;
}

beforeAll(async () => {
  await db.insert(users).values({ email, passwordHash: await bcrypt.hash(password, 10) });
  cookie = await loginWith2fa(email, password);
  siteId = (await db.insert(sites).values({ name: `ctpl-${run}` }).returning())[0].id;
  [web1, web2, blank] = (
    await db
      .insert(endpoints)
      .values([
        { siteId, name: `web1-${run}`, hostname: `web1-${run}.lan`, os: "Ubuntu 26.04" },
        { siteId, name: `web2-${run}`, hostname: `web2-${run}.lan`, os: "Ubuntu 26.04" },
        { siteId, name: `blank-${run}`, hostname: `blank-${run}.lan` },
      ])
      .returning()
  ).map((e) => e.id);
  // web1 and web2 share the same four checks (each naming its own host),
  // plus one each that's different, and web1 has a calculated check.
  const shared = (ep: string, host: string) => [
    { siteId, endpointId: ep, name: `${host}: website`, type: "http" as const, config: { url: `https://${host}.lan/health`, method: "GET" } },
    { siteId, endpointId: ep, name: `${host}: TLS`, type: "ssl_cert" as const, config: { host: `${host}.lan`, port: 443, warnDays: 14 } },
    { siteId, endpointId: ep, name: `${host}: CPU`, type: "host_metric" as const, config: { metric: "cpu.percent", warnAbove: 80 } },
    { siteId, endpointId: ep, name: `${host}: nginx`, type: "agent_service" as const, config: { serviceName: "nginx" } },
  ];
  await db.insert(checks).values([
    ...shared(web1, `web1-${run}`),
    ...shared(web2, `web2-${run}`),
    { siteId, endpointId: web1, name: `web1-${run}: api token`, type: "http", config: { url: `https://web1-${run}.lan/api`, bearerToken: "s3cret-token" } },
    { siteId, endpointId: web1, name: `web1-${run}: ratio`, type: "calculated", config: { expression: "1" } },
  ]);
});

afterAll(async () => {
  if (templateIds.length) await db.delete(checkTemplates).where(inArray(checkTemplates.id, templateIds));
  await db.delete(sites).where(eq(sites.id, siteId));
  await db.delete(users).where(eq(users.email, email));
});

describe("check templates", () => {
  // Proves templates can't be read, changed or applied without signing in
  // (applying creates checks, and templates can hold credentials).
  it("requires a session", async () => {
    expect((await request(app).get("/api/templates")).status).toBe(401);
    expect((await request(app).get("/api/templates/learned")).status).toBe(401);
    expect((await request(app).post("/api/templates").send({ name: "x", items: [] })).status).toBe(401);
    expect((await request(app).post("/api/templates/starter:linux-server/apply").send({ targets: [{ endpointId: web1 }] })).status).toBe(401);
  });

  // Proves the list has starter, role and your own templates, and built-in
  // ones can't be changed or deleted.
  it("lists starter and role templates, read-only", async () => {
    const list = (await api().get("/api/templates")).body as Tpl[];
    const linux = list.find((t) => t.id === "starter:linux-server")!;
    expect(linux.kind).toBe("starter");
    expect(linux.needsEndpoint).toBe(true);
    expect(linux.items.length).toBeGreaterThan(5);
    expect(list.find((t) => t.id === "starter:internet")?.needsEndpoint).toBe(false);
    // Every Website check uses the endpoint's address, so it can't go on a bare site.
    expect(list.find((t) => t.id === "starter:website")?.needsEndpoint).toBe(true);
    expect(list.find((t) => t.id === "role:web")?.kind).toBe("role");
    expect((await api().patch("/api/templates/starter:linux-server", { name: "x" })).status).toBe(400);
    expect((await api().patch("/api/templates/role:web", { name: "x" })).status).toBe(400);
    expect((await api().del("/api/templates/starter:linux-server")).status).toBe(400);
    expect((await api().get("/api/templates/not-a-uuid")).status).toBe(404);
  });

  // Proves bad items are refused: no checks, an unknown type, a type that
  // points at other specific checks, settings that aren't an object, and
  // oversized settings (templates aren't a place to store large blobs).
  it("validates your own templates", async () => {
    const bad = (items: unknown) => api().post("/api/templates", { name: "bad", items });
    expect((await bad([])).status).toBe(400);
    expect((await bad([{ name: "x", type: "rm -rf" }])).status).toBe(400);
    expect((await bad([{ name: "x", type: "constructor" }])).status).toBe(400);
    expect((await bad([{ name: "x", type: "calculated", config: {} }])).status).toBe(400);
    expect((await bad([{ name: "x", type: "ping", config: "host=1.2.3.4" }])).status).toBe(400);
    expect((await bad([{ name: "x", type: "ping", config: { host: "a".repeat(20_000) } }])).status).toBe(400);
    expect((await bad([{ name: "", type: "ping", config: {} }])).status).toBe(400);
    expect((await api().post("/api/templates", { name: " ", items: [{ name: "x", type: "ping" }] })).status).toBe(400);
  });

  // Proves a template name can't carry line breaks or other control
  // characters into the server log (a forged log line) or into the
  // `template:<name>` tag of the checks it creates: they become spaces.
  it("strips control characters from template names", async () => {
    const res = await api().post("/api/templates", { name: "Web\n[2026-01-01T00:00:00Z] [INFO] [auth] fake\r\tline", items: [{ name: "x", type: "ping", config: { host: "{{address}}" } }] });
    expect(res.status).toBe(201);
    expect(res.body.name).toBe("Web [2026-01-01T00:00:00Z] [INFO] [auth] fake  line");
    expect(res.body.name).not.toMatch(/[\r\n\t]/);
    await api().del(`/api/templates/${res.body.id}`);
  });

  // Proves applying fills {{address}} with each endpoint's own hostname,
  // names the check after the endpoint, tags it, and applying again skips
  // what the endpoint already has instead of duplicating it.
  it("applies a starter to endpoints and skips duplicates", async () => {
    const first = (await api().post("/api/templates/starter:network-device/apply", { targets: [{ endpointId: blank }] })).body as ApplyResult;
    expect(first.created).toBe(1);
    const [ping] = await db.query.checks.findMany({ where: eq(checks.endpointId, blank) });
    expect(ping.type).toBe("ping");
    expect((ping.config as Record<string, unknown>).host).toBe(`blank-${run}.lan`);
    expect(ping.name).toBe(`blank-${run}: ping`);
    expect(ping.tags).toEqual(["template:Network device (no agent)"]);
    const again = (await api().post("/api/templates/starter:network-device/apply", { targets: [{ endpointId: blank }] })).body as ApplyResult;
    expect(again.created).toBe(0);
    expect(again.results[0].skipped[0].reason).toBe("already has this check");
  });

  // Proves a site (no endpoint) gets only the checks that make sense
  // without one: agent checks and checks using an endpoint's address are
  // skipped with a reason, never created half-filled.
  it("applies to a site, skipping what needs an endpoint", async () => {
    const internet = (await api().post("/api/templates/starter:internet/apply", { targets: [{ siteId }] })).body as ApplyResult;
    expect(internet.created).toBe(3);
    const website = (await api().post("/api/templates/starter:website/apply", { targets: [{ siteId }] })).body as ApplyResult;
    expect(website.created).toBe(0);
    expect(website.results[0].skipped.map((s) => s.reason)).toContain("uses the endpoint's address or name");
    const linux = (await api().post("/api/templates/starter:linux-server/apply", { targets: [{ siteId }] })).body as ApplyResult;
    expect(linux.created).toBe(0);
    expect(linux.results[0].skipped.every((s) => s.reason === "needs an endpoint")).toBe(true);
    // A target that doesn't exist is reported, not created.
    const missing = (await api().post("/api/templates/starter:internet/apply", { targets: [{ siteId: crypto.randomUUID() }, { endpointId: "nope" }] })).body as ApplyResult;
    expect(missing.created).toBe(0);
    expect(missing.results.every((r) => r.error === "Endpoint or site not found")).toBe(true);
  });

  // Proves credentials in a template are write-only: masked when read,
  // kept when an edit sends the mask back, and copied for real into the
  // checks it creates. Without this, anyone signed in could read a stored
  // token from the Templates page.
  it("keeps credentials write-only", async () => {
    const t = await create({ name: `secret ${run}`, items: [{ name: "api", type: "http", config: { url: "https://{{address}}/api", bearerToken: "tok-123" } }] });
    expect(t.items[0].config.bearerToken).toBe(MASK);
    expect(((await api().get(`/api/templates/${t.id}`)).body as Tpl).items[0].config.bearerToken).toBe(MASK);
    expect(JSON.stringify((await api().get("/api/templates")).body)).not.toContain("tok-123");
    // Edit: the mask sent back (as the dashboard does) keeps the stored token.
    const edited = await api().patch(`/api/templates/${t.id}`, { items: [{ ...t.items[0], name: "api v2" }] });
    expect(edited.status).toBe(200);
    const row = await db.query.checkTemplates.findFirst({ where: eq(checkTemplates.id, t.id) });
    expect((row!.items as Tpl["items"])[0].config.bearerToken).toBe("tok-123");
    expect((row!.items as Tpl["items"])[0].name).toBe("api v2");
    // Apply: the created check has the real token.
    expect(((await api().post(`/api/templates/${t.id}/apply`, { targets: [{ endpointId: web2 }] })).body as ApplyResult).created).toBe(1);
    const made = (await db.query.checks.findMany({ where: eq(checks.endpointId, web2) })).find((c) => c.name === `web2-${run}: api v2`)!;
    expect((made.config as Record<string, unknown>).bearerToken).toBe("tok-123");
    expect((made.config as Record<string, unknown>).url).toBe(`https://web2-${run}.lan/api`);
    // A copy keeps the token on the server; its response is masked.
    const copy = await api().post(`/api/templates/${t.id}/copy`, {});
    templateIds.push(copy.body.id);
    expect(copy.body.items[0].config.bearerToken).toBe(MASK);
    const copied = await db.query.checkTemplates.findFirst({ where: eq(checkTemplates.id, copy.body.id) });
    expect((copied!.items as Tpl["items"])[0].config.bearerToken).toBe("tok-123");
    // A new template can't store the mask itself as a "secret".
    const masked = await create({ name: `masked ${run}`, items: [{ name: "x", type: "http", config: { url: "https://a/", bearerToken: MASK } }] });
    const maskedRow = await db.query.checkTemplates.findFirst({ where: eq(checkTemplates.id, masked.id) });
    expect((maskedRow!.items as Tpl["items"])[0].config).not.toHaveProperty("bearerToken");
  });

  // Proves saving an endpoint's checks as a template turns its own name and
  // address into placeholders, drops its name prefix, leaves out checks
  // pointing at other specific checks, and that applying the result to
  // another endpoint targets that endpoint's address.
  it("saves an endpoint's checks as a template", async () => {
    const res = await api().post("/api/templates/from-endpoint", { endpointId: web1, name: `from web1 ${run}` });
    expect(res.status).toBe(201);
    templateIds.push(res.body.template.id);
    const t = res.body.template as Tpl;
    expect(res.body.skipped).toEqual([{ name: `web1-${run}: ratio`, reason: "watches other specific checks" }]);
    const website = t.items.find((i) => i.name === "website")!;
    expect(website.config.url).toBe("https://{{address}}/health");
    expect(t.items.find((i) => i.name === "TLS")!.config.host).toBe("{{address}}");
    expect(t.items.find((i) => i.name === "api token")!.config.bearerToken).toBe(MASK);
    const applied = (await api().post(`/api/templates/${t.id}/apply`, { targets: [{ endpointId: blank }] })).body as ApplyResult;
    expect(applied.created).toBe(5);
    const made = await db.query.checks.findMany({ where: eq(checks.endpointId, blank) });
    expect((made.find((c) => c.name === `blank-${run}: website`)!.config as Record<string, unknown>).url).toBe(`https://blank-${run}.lan/health`);
    // The token was copied server-side into the new check.
    expect((made.find((c) => c.name === `blank-${run}: api token`)!.config as Record<string, unknown>).bearerToken).toBe("s3cret-token");
    expect((await api().post("/api/templates/from-endpoint", { endpointId: "x", name: "n" })).status).toBe(400);
  });

  // Proves Looksee suggests a template from checks several endpoints share,
  // and stops suggesting it once a template covers those checks.
  it("learns templates from checks endpoints share", async () => {
    type Learned = { key: string; endpoints: { id: string }[]; items: { name: string }[]; sourceEndpointId: string; checkIds: string[] };
    const findOurs = (list: Learned[]) => list.find((l) => l.endpoints.some((e) => e.id === web2) && l.endpoints.some((e) => e.id === web1) && l.items.some((i) => i.name === "nginx"));
    // Remove the templates earlier tests saved (one covers web1's checks),
    // so the suggestion isn't already covered.
    await db.delete(checkTemplates).where(inArray(checkTemplates.id, templateIds));
    const learned = (await api().get("/api/templates/learned")).body as Learned[];
    const ours = findOurs(learned)!;
    expect(ours).toBeTruthy();
    // At least the four checks both were given (earlier tests here applied
    // templates to these endpoints too, so they may share more).
    expect(ours.items.map((i) => i.name)).toEqual(expect.arrayContaining(["CPU", "TLS", "nginx", "website"]));
    expect(ours.checkIds).toHaveLength(ours.items.length);
    // Saving it (the source endpoint's chosen checks) makes the suggestion go away.
    const saved = await api().post("/api/templates/from-endpoint", { endpointId: ours.sourceEndpointId, name: `learned ${run}`, checkIds: ours.checkIds });
    expect(saved.status).toBe(201);
    templateIds.push(saved.body.template.id);
    expect(saved.body.template.items).toHaveLength(ours.items.length);
    expect(findOurs((await api().get("/api/templates/learned")).body as Learned[])).toBeUndefined();
  });

  // Proves existing checks from different endpoints can start a new
  // template or be added to one: each is generalized against its own
  // endpoint, credentials are copied on the server, a check the template
  // already has isn't added twice, and built-in templates can't be changed.
  it("turns chosen checks into a new or existing template", async () => {
    const all = await db.query.checks.findMany({ where: inArray(checks.endpointId, [web1, web2]) });
    const w1Site = all.find((c) => c.name === `web1-${run}: website`)!;
    const w2Tls = all.find((c) => c.name === `web2-${run}: TLS`)!;
    const w1Token = all.find((c) => c.name === `web1-${run}: api token`)!;
    const made = await api().post("/api/templates/from-checks", { name: `picked ${run}`, checkIds: [w1Site.id, w2Tls.id] });
    expect(made.status).toBe(201);
    templateIds.push(made.body.template.id);
    const t = made.body.template as Tpl;
    expect(t.items.map((i) => i.config.url ?? i.config.host).sort()).toEqual(["https://{{address}}/health", "{{address}}"]);
    // Add web1's token check, plus a check the template already has (web2's
    // website is the same check as web1's once generalized).
    const w2Site = all.find((c) => c.name === `web2-${run}: website`)!;
    const added = await api().post(`/api/templates/${t.id}/add-checks`, { checkIds: [w1Token.id, w2Site.id, "not-a-uuid"] });
    expect(added.status).toBe(200);
    expect(added.body.added).toBe(1);
    expect(added.body.skipped).toEqual([{ name: "website", reason: "the template already has this check" }]);
    expect(added.body.template.items).toHaveLength(3);
    expect(JSON.stringify(added.body)).not.toContain("s3cret-token");
    const row = await db.query.checkTemplates.findFirst({ where: eq(checkTemplates.id, t.id) });
    expect((row!.items as Tpl["items"]).find((i) => i.name === "api token")!.config.bearerToken).toBe("s3cret-token");
    expect((await api().post("/api/templates/starter:website/add-checks", { checkIds: [w1Token.id] })).status).toBe(400);
    expect((await api().post("/api/templates/from-checks", { name: "none", checkIds: [] })).status).toBe(400);
  });

  // Proves role templates apply through the same route: on a bare site
  // they're skipped with a reason (they need an endpoint's services).
  it("applies role templates to endpoints only", async () => {
    const res = (await api().post("/api/templates/role:web/apply", { targets: [{ siteId }] })).body as ApplyResult;
    expect(res.created).toBe(0);
    expect(res.results[0].skipped[0].reason).toBe("role templates need an endpoint");
    expect((await api().post("/api/templates/role:web/copy", {})).status).toBe(400);
  });

  // Proves a settings key named __proto__ is stored as plain data and can't
  // change the prototype of every object in the engine (prototype pollution).
  it("isn't open to prototype pollution", async () => {
    const t = await create({ name: `proto ${run}`, items: [JSON.parse('{"name":"p","type":"ping","config":{"host":"{{address}}","__proto__":{"polluted":true}}}')] });
    await api().post(`/api/templates/${t.id}/apply`, { targets: [{ endpointId: web2 }] });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("generalizing checks", () => {
  // Proves only whole names and addresses become placeholders, so a longer
  // host or IP that merely starts the same way is left alone.
  it("replaces whole names and addresses only", () => {
    const ep = { name: "web1", hostname: "web1.lan", addresses: ["10.0.0.5"] };
    expect(generalizeValue("https://web1.lan/x", ep)).toBe("https://{{address}}/x");
    expect(generalizeValue("10.0.0.5", ep)).toBe("{{address}}");
    expect(generalizeValue("10.0.0.50", ep)).toBe("10.0.0.50");
    expect(generalizeValue("web10.lan", ep)).toBe("web10.lan");
    expect(generalizeValue("backup of WEB1 done", ep)).toBe("backup of {{endpoint}} done");
    expect(generalizeValue({ a: ["web1.lan"], n: 3 }, ep)).toEqual({ a: ["{{address}}"], n: 3 });
    expect(stripEndpointPrefix("web1: CPU", "web1")).toBe("CPU");
    expect(stripEndpointPrefix("CPU on web1", "web1")).toBe("CPU on web1");
  });
});
