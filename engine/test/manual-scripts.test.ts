// Tests for "Run it yourself" (services/manual, GET /api/checks/:id/manual):
// ready-to-paste scripts that repeat a check by hand on Linux, macOS and
// Windows. A check's settings can be edited by any signed-in user and the
// scripts are pasted into someone's terminal, so most tests here are about
// a setting never being able to run a command of its own, and a stored
// secret never appearing in a script.
//
// The quoting tests run real Bash (and PowerShell when it's installed) on
// the machine running the tests, so they prove what the shell actually does
// with the quoted text, not just what the text looks like.

import "dotenv/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import bcrypt from "bcryptjs";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { app } from "../src/app.js";
import { loginWith2fa } from "./helpers.js";
import { db } from "../src/db/index.js";
import { users, sites } from "../src/db/schema.js";
import { CHECK_TYPES } from "../src/db/checkTypes.js";
import { existsIn, readTextIn, writeTextIn } from "../src/lib/safeFs.js";
import { own } from "../src/lib/own.js";
import { SECRET_KEYS } from "../src/lib/secrets.js";
import { MANUAL_TYPES, manualScripts } from "../src/services/manual/index.js";
import { oneLine, pq, sq } from "../src/services/manual/script.js";
import { parseExpression, toPerl, toPs } from "../src/services/manual/expr.js";
import { manualChecksDoc } from "../src/services/manual/doc.js";
import { CHECK_TYPES as DASHBOARD_TYPES } from "../../dashboard/app/lib/checkTypes.js";

const SENTINEL = "Sentinel-S3cret-7f3a";

/** Every script of one check's entry, as one string (scripts, needs, notes). */
function allText(type: string, config: Record<string, unknown>, pushUrl?: string): string {
  const r = manualScripts({ type, name: "t", typeLabel: type, config, runOn: "here", preferred: "linux", pushUrl });
  expect(r, type).not.toBeNull();
  return JSON.stringify(r);
}

/** Runs a Bash script given on stdin; returns its output. */
function bash(script: string, cwd?: string) {
  return spawnSync("bash", ["-s"], { input: script, encoding: "utf8", cwd, timeout: 30_000 });
}

// Every PowerShell this machine has: pwsh (7) and Windows PowerShell (5.1).
const PSES = ["pwsh", "powershell"].filter((exe) => spawnSync(exe, ["-NoProfile", "-Command", "1"], { encoding: "utf8" }).status === 0);

describe("coverage", () => {
  it("every check type has a by-hand entry (a script, or the reason there can't be one)", () => {
    const missing = CHECK_TYPES.filter((t) => !MANUAL_TYPES().includes(t));
    expect(missing).toEqual([]);
  });
});

describe("the reference stays current", () => {
  it("docs/manual-checks.md matches what the code generates (run npx tsx scripts/manual-checks-doc.ts after changing a recipe)", () => {
    const file = fs.readFileSync(path.join(__dirname, "..", "..", "docs", "manual-checks.md"), "utf8");
    expect(file).toBe(manualChecksDoc(DASHBOARD_TYPES.map((t) => ({ type: t.type, label: t.label, category: t.category }))));
  });
});

describe("secrets never reach a script", () => {
  // Every secret setting set to a recognisable value, across the settings
  // combinations that take each kind of secret. The generator is meant to
  // ask for secrets when the script runs — if any value leaked, this finds it.
  const secrets = Object.fromEntries([...SECRET_KEYS].map((k) => [k, SENTINEL]));
  const variants: Record<string, Record<string, unknown>[]> = {
    protocol: [{ protocol: "ldap", host: "dc", bindDn: "cn=a" }, { protocol: "ldaps", host: "dc", bindDn: "cn=a" }],
    email_roundtrip: [{ smtpHost: "s", smtpUser: "u", to: "a@b.c", imapHost: "i" }],
    mqtt: [{ host: "m", username: "u" }, { host: "m", username: "u", tls: true }],
    docker_registry: [{ url: "https://r", image: "a/b", username: "u" }],
    database: ["postgres", "mysql", "mssql", "redis", "mongodb"].flatMap((engine) => [{ engine, host: "db", username: "u", metric: "connect" }, { engine, host: "db", username: "u", metric: "connections_percent" }]),
    prometheus: [{ url: "http://h/metrics", metric: "up" }],
    app_integration: ["nextcloud", "home_assistant", "plex", "jellyfin", "pihole", "custom_json"].map((app) => ({ app, url: "https://x", metric: "active_streams", entityId: "sensor.x" })),
    snmp: [{ host: "h", version: "3", username: "u", securityLevel: "authPriv", oid: "1.3.6.1.2.1.1.3.0" }],
    snmp_interfaces: [{ host: "h", version: "3", username: "u", securityLevel: "authPriv" }],
    bmc: [{ protocol: "redfish", url: "https://b", username: "u" }, { protocol: "ipmi", host: "b", username: "u" }],
    proxmox: ["node", "cluster", "vm", "storage", "backups"].map((target) => ({ url: "https://p", tokenId: "a@pve!b", target })),
    vmware: ["vm", "datastore", "host"].map((target) => ({ url: "https://v", username: "u", target })),
    agent_backup: ["borg", "restic", "veeam"].map((tool) => ({ tool, repo: "r" })),
    dns_zone: [{ zone: "example.com", server: "ns1", mode: "axfr", tsigName: "k" }],
  };
  for (const type of MANUAL_TYPES()) {
    it(`${type}: no secret value in any script`, () => {
      for (const v of [{}, ...(own(variants, type) ?? [])]) {
        expect(allText(type, { ...v, ...secrets }, "https://x/api/hb/t")).not.toContain(SENTINEL);
      }
    });
  }
});

describe("quoting: settings are always literal text", () => {
  // Values that would run a command, end a quote, or expand a variable if
  // they weren't quoted correctly.
  const nasty = ["it's", "$(touch pwned)", "`touch pwned`", "a\nb", "; touch pwned #", '"quoted" \\ back', "${HOME}", "%s %n", "'; touch pwned; echo '"];

  it("Bash reads every sq()-quoted value back exactly, and nothing runs", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "looksee-sq-"));
    for (const v of nasty) {
      const out = bash(`printf '%s' ${sq(v)}`, dir);
      expect(out.stdout).toBe(v);
    }
    // None of the "touch pwned" attempts created the file.
    expect(existsIn(dir, "pwned")).toBe(false);
  });

  it.skipIf(!PSES.length)("PowerShell (every version installed) reads every pq()-quoted value back exactly, including curly quotes and non-English letters", { timeout: 120_000 }, () => {
    const values = [...nasty, "it’s ‘curly’ ‚low‛", "Базa’; calc; '", "café ☕ 😀"];
    // One PowerShell run writes every value to its own file as UTF-8, so the
    // comparison doesn't depend on the console's code page.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "looksee-pq-"));
    // Saved as a .ps1 with no byte-order mark — the hardest case for Windows
    // PowerShell 5.1, which then reads the file as Windows-1252.
    const file = path.join(dir, "check.ps1");
    writeTextIn(dir, "check.ps1", values.map((v, i) => `[IO.File]::WriteAllText('${path.join(dir, `${i}.txt`)}', ${pq(v)})`).join("\n"));
    for (const exe of PSES) {
      const r = spawnSync(exe, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file], { encoding: "utf8", timeout: 60_000 });
      expect(r.status, `${exe}: ${r.stderr}`).toBe(0);
      values.forEach((v, i) => expect(readTextIn(dir, `${i}.txt`), `${exe}: ${JSON.stringify(v)}`).toBe(v));
    }
  });

  it("pq() output is plain ASCII, so a saved .ps1 reads the same in Windows PowerShell 5.1 (which assumes Windows-1252)", () => {
    // In Windows-1252, the byte 0x91 is a curly quote — and it appears inside
    // the UTF-8 for Cyrillic Б (D0 91). Raw, that could end the string early.
    for (const v of ["Б", "’", "😀", "a‘b"]) expect(pq(v)).toMatch(/^[\x20-\x7e]+$/);
  });

  it("every Windows script is plain ASCII even with non-English settings", () => {
    const r = manualScripts({ type: "tcp", name: "Сервер ’1’", typeLabel: "tcp", config: { host: "сервер.пример", port: 22, expectText: "ok ‘x’" }, runOn: "здесь", preferred: "windows" });
    const ps = (r!.scripts.windows as { script: string }).script;
    expect([...ps].every((ch) => ch.charCodeAt(0) < 0x80)).toBe(true);
  });

  it("comments can't be broken onto a new line (which the shell would run)", () => {
    for (const sep of ["\n", "\r", "\u2028", "\u2029", "\u0085", "\v", "\f"]) expect(oneLine(`a${sep}touch pwned`)).not.toMatch(/[\r\n\u2028\u2029\u0085\v\f]/);
    const r = manualScripts({ type: "ping", name: "x\ntouch pwned\n", typeLabel: "ping", config: { host: "h" }, runOn: "y\rtouch pwned", preferred: "linux" });
    const text = (r!.scripts.linux as { script: string }).script;
    expect(text.split("\n").filter((l) => /^\s*touch pwned/.test(l))).toEqual([]);
  });
});

describe("fuzz: a hostile value in any setting runs nothing", () => {
  // Every setting the check form has (plus the check's name and where it
  // runs) set to a value that would run a command if it were pasted into
  // the script unquoted, inside double quotes, in a comment, or across a
  // line break. Each script is then really run: "touch" (and PowerShell's
  // New-Item) are what the payload calls, so a marker file appearing means
  // a setting escaped its quoting. Every program the scripts use is a stub
  // that fails at once, so nothing real is contacted.
  const BASH_PAYLOAD = "x$(touch INJ1)`touch INJ2`\"';touch INJ3;'\ntouch INJ4\n#";
  const PS_PAYLOAD = "x$(New-Item INJ5 -ItemType File)`\"';New-Item INJ6 -ItemType File;'\nNew-Item INJ7 -ItemType File\n#";
  const fieldKeys = (type: string) => DASHBOARD_TYPES.find((t) => t.type === type)?.fields.map((f) => f.key) ?? [];
  const configWith = (type: string, payload: string) => Object.fromEntries([...fieldKeys(type), "host", "url", "path", "name"].map((k) => [k, payload]));

  it("Linux scripts", { timeout: 600_000 }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "looksee-fuzz-"));
    // Stubs as shell functions in a file every non-interactive Bash reads at
    // start (BASH_ENV), so the inner script the wrapper starts gets them too:
    // each tool fails at once, and "touch" (the payload's command) leaves a
    // marker if it ever runs.
    const tools = ["curl", "jq", "dig", "openssl", "nmap", "traceroute", "grpc_health_probe", "websocat", "snmpget", "snmpwalk", "psql", "mysql", "sqlcmd", "redis-cli", "mongosh", "ipmitool", "docker", "wg", "upsc", "apcaccess", "borg", "restic", "smartctl", "systemctl", "journalctl", "ping", "ss", "ip", "who", "chromium", "nc"];
    const stubs = [...tools.map((t) => `${t}() { return 1; }`), `touch() { echo "$@" >> '${dir.split(path.sep).join("/")}/INJECTED'; }`, `export -f ${tools.join(" ")} touch`];
    writeTextIn(dir, "stubs.sh", stubs.join("\n"));
    const secretVars = ["LOOKSEE_DB_PASSWORD", "LOOKSEE_BIND_PASSWORD", "LOOKSEE_SMTP_PASSWORD", "LOOKSEE_IMAP_PASSWORD", "LOOKSEE_MQTT_PASSWORD", "LOOKSEE_REGISTRY_PASSWORD", "LOOKSEE_BEARER_TOKEN", "LOOKSEE_APP_TOKEN", "LOOKSEE_SNMP_AUTH_KEY", "LOOKSEE_SNMP_PRIV_KEY", "LOOKSEE_BMC_PASSWORD", "LOOKSEE_PVE_TOKEN_SECRET", "LOOKSEE_VSPHERE_PASSWORD", "LOOKSEE_BACKUP_PASSPHRASE", "LOOKSEE_BACKUP_EXTRA_ENV", "LOOKSEE_MONGO_URI", "LOOKSEE_TSIG_SECRET"];
    const env = { ...process.env, BASH_ENV: path.join(dir, "stubs.sh").split(path.sep).join("/"), HOME: dir, LOOKSEE_REF: "1", LOOKSEE_A: "1", LOOKSEE_B: "1", LOOKSEE_C: "1", LOOKSEE_D: "1", ...Object.fromEntries(secretVars.map((v) => [v, "x"])) };
    for (const type of MANUAL_TYPES()) {
      const r = manualScripts({ type, name: BASH_PAYLOAD, typeLabel: type, config: configWith(type, BASH_PAYLOAD), runOn: BASH_PAYLOAD, preferred: "linux", pushUrl: `https://x/${BASH_PAYLOAD}` });
      const s = r!.scripts.linux;
      if (!("script" in s)) continue;
      spawnSync("bash", ["-c", s.script], { cwd: dir, env, encoding: "utf8", timeout: 20_000, input: "" });
      expect(existsIn(dir, "INJECTED") ? `${type}: ${readTextIn(dir, "INJECTED")}` : "", type).toBe("");
    }
  });

  it.skipIf(!PSES.length)("Windows scripts", { timeout: 600_000 }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "looksee-fuzz-ps-"));
    for (const type of MANUAL_TYPES()) {
      const r = manualScripts({ type, name: PS_PAYLOAD, typeLabel: type, config: configWith(type, PS_PAYLOAD), runOn: PS_PAYLOAD, preferred: "windows", pushUrl: `https://x/${PS_PAYLOAD}` });
      const s = r!.scripts.windows;
      if (!("script" in s)) continue;
      // The tool check is taken out so the script carries on past it and
      // uses every setting; secrets come from the environment so it never
      // waits for typing.
      const file = path.join(dir, "check.ps1");
      writeTextIn(dir, "check.ps1", s.script.split("\n").filter((l) => !/^Need /.test(l)).join("\n"));
      spawnSync(PSES[0], ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], { cwd: dir, encoding: "utf8", timeout: 30_000, env: { ...process.env, LOCALAPPDATA: dir, LOOKSEE_REF: "1", LOOKSEE_A: "1", LOOKSEE_B: "1", LOOKSEE_C: "1", LOOKSEE_D: "1", LOOKSEE_DB_PASSWORD: "x", LOOKSEE_BIND_PASSWORD: "x", LOOKSEE_SMTP_PASSWORD: "x", LOOKSEE_IMAP_PASSWORD: "x", LOOKSEE_MQTT_PASSWORD: "x", LOOKSEE_REGISTRY_PASSWORD: "x", LOOKSEE_BEARER_TOKEN: "x", LOOKSEE_APP_TOKEN: "x", LOOKSEE_SNMP_AUTH_KEY: "x", LOOKSEE_SNMP_PRIV_KEY: "x", LOOKSEE_BMC_PASSWORD: "x", LOOKSEE_PVE_TOKEN_SECRET: "x", LOOKSEE_VSPHERE_PASSWORD: "x", LOOKSEE_BACKUP_PASSPHRASE: "x", LOOKSEE_BACKUP_EXTRA_ENV: "x", LOOKSEE_MONGO_URI: "x" } });
      const hit = ["INJ5", "INJ6", "INJ7"].filter((m) => existsIn(dir, m));
      expect(hit, type).toEqual([]);
    }
  });
});

describe("state files stay in their own folder", () => {
  it("an IP-change check whose MAC tries to climb out of the state folder (../../.bashrc) writes inside it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "looksee-state-"));
    const r = manualScripts({ type: "ip_change", name: "t", typeLabel: "t", config: { mac: "/../../.bashrc" }, runOn: "here", preferred: "linux" });
    const lines = (r!.scripts.linux as { script: string }).script.split("\n");
    // Only the helper is needed: ask it where it would write.
    const helper = lines.find((l) => l.startsWith("state_file()"))!;
    const out = spawnSync("bash", ["-c", `${helper}\nstate_file '/../../.bashrc'`], { encoding: "utf8", env: { ...process.env, HOME: dir } });
    // The answer is a plain file name inside ~/.looksee-manual, with no path parts.
    expect(out.stdout.trim()).toMatch(/\/\.looksee-manual\/[A-Za-z0-9._-]+$/);
    expect(out.stdout).not.toContain("/../");
  });
});

describe("the Bash wrapper (heredoc) can't be ended early by a setting", () => {
  it("the end marker never appears inside the script, and a setting that tries to end it runs nothing", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "looksee-heredoc-"));
    // A host that tries to end the heredoc with every plausible marker and
    // then run a command in the outer shell.
    const host = "127.0.0.1\nLOOKSEE_END\n)\"\ntouch pwned\nEOF\ntouch pwned2";
    const r = manualScripts({ type: "tcp", name: "t", typeLabel: "tcp", config: { host, port: 1, timeoutSeconds: 1 }, runOn: "here", preferred: "linux" });
    const wrapped = (r!.scripts.linux as { script: string }).script;
    const marker = /<<'([A-Za-z0-9_]+)'/.exec(wrapped)![1];
    // The marker appears exactly twice: in <<'…' and as the closing line.
    expect(wrapped.split("\n").filter((l) => l === marker)).toHaveLength(1);
    const out = spawnSync("bash", ["-c", wrapped], { encoding: "utf8", cwd: dir, timeout: 30_000 });
    expect(out.stdout).toMatch(/^DOWN: /m);
    expect(existsIn(dir, "pwned")).toBe(false);
    expect(existsIn(dir, "pwned2")).toBe(false);
  });

  // Starts Bash once per check type, so it gets more than the default 5 s.
  it("every generated Linux script is valid Bash", { timeout: 60_000 }, () => {
    for (const type of MANUAL_TYPES()) {
      const r = manualScripts({ type, name: "t", typeLabel: type, config: { host: "h", url: "https://x", path: "/tmp" }, runOn: "here", preferred: "linux", pushUrl: "https://x/api/hb/t" });
      const s = r!.scripts.linux;
      if (!("script" in s)) continue;
      const out = spawnSync("bash", ["-n", "-c", s.script.split("\n").slice(1, -2).join("\n")], { encoding: "utf8" });
      expect(out.status, `${type}: ${out.stderr}`).toBe(0);
    }
  });
});

describe("Calculate expressions become code only from safe pieces", () => {
  it("refuses anything that isn't numbers, operators, known functions or allowed names", () => {
    for (const bad of ["system(1)", "value; rm -rf /", "`id`", "$(id)", "value $x", "exec(value)", "value'", "__proto__", "ref"]) {
      expect(() => parseExpression(bad, ["value"])).toThrow();
    }
  });

  it("the Perl and PowerShell it writes contain only those pieces", () => {
    const tree = parseExpression("round(used / size * 100, 1) + max(value, 2) - 3 % 2 ^ -1", ["used", "size", "value"]);
    expect(toPerl(tree)).toMatch(/^[0-9a-z_${}().,+\-*/ ]+$/);
    expect(toPs(tree)).toMatch(/^[0-9A-Za-z_$'[\]{}().:,+\-*/ ]+$/);
  });

  it("works the value out like the engine (precedence, right-associative ^, JavaScript-style rounding)", () => {
    const tree = parseExpression("2 ^ 3 ^ 2 + -2 ^ 2 + round(2.5) + 7 % 3", []);
    // 2^(3^2) = 512, -(2^2) = -4, round(2.5) = 3 (halves go up), 7 % 3 = 1 → 512
    const out = spawnSync("perl", ["-e", `use POSIX (); sub x_div { $_[0] / $_[1] } sub x_mod { POSIX::fmod($_[0], $_[1]) } sub x_round { my $p = 10 ** int($_[1] // 0); POSIX::floor($_[0] * $p + 0.5) / $p } print ${toPerl(tree)}`], { encoding: "utf8" });
    expect(Number(out.stdout)).toBe(512);
  });
});

describe("GET /api/checks/:id/manual", () => {
  const email = `test-manual-${crypto.randomUUID()}@example.com`;
  const password = "TestPass123";
  let cookie: string;
  let siteId: string;

  beforeAll(async () => {
    await db.insert(users).values({ email, passwordHash: await bcrypt.hash(password, 10) });
    cookie = await loginWith2fa(email, password);
    const [site] = await db.insert(sites).values({ name: `test-manual-${crypto.randomUUID()}` }).returning();
    siteId = site.id;
  });

  afterAll(async () => {
    await db.delete(users).where(eq(users.email, email));
    await db.delete(sites).where(eq(sites.id, siteId));
  });

  it("needs a signed-in session (401 without one)", async () => {
    const res = await request(app).get(`/api/checks/${crypto.randomUUID()}/manual`);
    expect(res.status).toBe(401);
  });

  it("is 404 for an unknown or malformed check ID", async () => {
    expect((await request(app).get(`/api/checks/${crypto.randomUUID()}/manual`).set("Cookie", cookie)).status).toBe(404);
    expect((await request(app).get("/api/checks/not-a-uuid/manual").set("Cookie", cookie)).status).toBe(404);
  });

  it("returns scripts for all three systems, with the stored password left out", async () => {
    const created = await request(app)
      .post("/api/checks")
      .set("Cookie", cookie)
      .send({ siteId, name: "ldap", type: "protocol", config: { protocol: "ldap", host: "dc.example.test", bindDn: "cn=reader", bindPassword: SENTINEL } });
    expect(created.status).toBe(201);
    const res = await request(app).get(`/api/checks/${created.body.id}/manual`).set("Cookie", cookie);
    expect(res.status).toBe(200);
    expect(res.body.available).toBe(true);
    expect(Object.keys(res.body.scripts).sort()).toEqual(["linux", "macos", "windows"]);
    expect(res.body.runOn).toMatch(/engine/);
    expect(res.body.asks).toContain("LDAP bind password");
    expect(JSON.stringify(res.body)).not.toContain(SENTINEL);
    expect(res.body.scripts.linux.script).toContain("dc.example.test");
  });

  it("a heartbeat's script calls the check's own push URL", async () => {
    const created = await request(app).post("/api/checks").set("Cookie", cookie).send({ siteId, name: "hb", type: "heartbeat", intervalSeconds: 3600, config: {} });
    expect(created.status).toBe(201);
    const check = await request(app).get(`/api/checks/${created.body.id}`).set("Cookie", cookie);
    const res = await request(app).get(`/api/checks/${created.body.id}/manual`).set("Cookie", cookie);
    expect(res.status).toBe(200);
    expect(check.body.pushUrl).toBeTruthy();
    expect(res.body.scripts.linux.script).toContain(check.body.pushUrl);
  });
});
