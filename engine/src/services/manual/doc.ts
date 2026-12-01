// Builds docs/manual-checks.md — "Run a check by hand": for every check
// type, where to run it, what each system needs, and the command-line
// version of the check with every setting it has, shown for an example
// configuration. Written by scripts/manual-checks-doc.ts; a test
// (test/manual-scripts.test.ts) fails when the file is out of date, so the
// reference can't drift from what the "Run it yourself" button produces.
//
// The examples use made-up names and private addresses only (the repo is
// public): example.com, *.example.test, 10.0.0.x.

import { MANUAL_TYPES, manualOutline } from "./index.js";
import { CHECK_TYPE_META } from "../../db/checkTypes.js";
import { own } from "../../lib/own.js";

/** An example configuration per type, with as many settings set as makes sense. */
export const DOC_SAMPLES: Record<string, Record<string, unknown>> = {
  ping: { host: "10.0.0.1", count: 5, lossWarnPercent: 20, lossCriticalPercent: 50, jitterWarnMs: 30, latencyWarnMs: 100 },
  tcp: { host: "mail.example.test", port: 25, timeoutSeconds: 5, sendText: "EHLO looksee\\r\\n", expectText: "250" },
  udp: { host: "10.0.0.20", port: 161, sendHex: "302602010104067075626c6963a019020101020100020100300e300c06082b060102010101000500", expectText: "public", timeoutSeconds: 3 },
  http: { url: "https://app.example.test/api/health", method: "POST", body: '{"probe":true}', headers: "Content-Type: application/json\nX-Api-Version: 2", expectedStatus: "200-299", bodyContains: "ok", bodyNotContains: "error", jsonPath: "$.checks[0].status", jsonOperator: "equals", jsonExpected: "pass", maxRedirectsAllowed: 2, timeoutSeconds: 10, latencyWarnMs: 800 },
  browser: { url: "https://shop.example.test/", waitForSelector: "#cart", expectText: "Checkout", timeoutSeconds: 30, failOnJsErrors: true },
  dns: { hostname: "www.example.com", recordType: "A", server: "10.0.0.53", expectedValue: "203.0.113.10", timeoutSeconds: 5, tries: 2 },
  dns_zone: { zone: "example.test", server: "ns1.example.test", mode: "names", names: "www\nmail\n@", watchTtl: false },
  ssl_cert: { host: "www.example.com", port: 443, warnDays: 30, criticalDays: 7 },
  domain_expiry: { domain: "example.com", warnDays: 30, criticalDays: 7 },
  websocket: { url: "wss://ws.example.test/socket", sendText: "ping", expectText: "pong" },
  protocol: { protocol: "ldap", host: "dc1.example.test", bindDn: "cn=monitor,dc=example,dc=test", bindPassword: "(stored)", expect: "", timeoutSeconds: 8 },
  email_roundtrip: { smtpHost: "smtp.example.test", smtpPort: 587, smtpUser: "monitor@example.test", smtpPassword: "(stored)", from: "monitor@example.test", to: "monitor@example.test", imapHost: "imap.example.test", imapPort: 993, imapPassword: "(stored)", timeoutSeconds: 120 },
  ntp: { host: "pool.ntp.org", offsetWarnMs: 100, offsetCriticalMs: 1000, maxStratum: 4 },
  dhcp: { server: "255.255.255.255", expectedServer: "10.0.0.1", timeoutSeconds: 5 },
  grpc: { host: "10.0.0.5", port: 50051, service: "orders.v1.Orders", tls: true },
  mqtt: { host: "10.0.0.5", tls: true, username: "monitor", password: "(stored)" },
  docker_registry: { url: "https://registry.example.test", image: "team/api", tag: "stable", username: "ci", password: "(stored)" },
  traceroute: { host: "1.1.1.1", maxHops: 30, expectedHop: "10.0.0.1", requireReach: true, changeSeverity: "warn" },
  public_ip: { url: "https://api.ipify.org", expectedIp: "203.0.113.7", changeSeverity: "down", holdMinutes: 15 },
  arp_presence: { ip: "10.0.0.40", mac: "aa:bb:cc:dd:ee:ff" },
  ip_change: { mac: "aa:bb:cc:dd:ee:ff", severity: "warn", holdMinutes: 60 },
  database: { engine: "postgres", host: "db.example.test", username: "monitor", password: "(stored)", database: "app", metric: "long_queries", longQuerySeconds: 60, tls: true, warnAbove: 0 },
  prometheus: { url: "http://10.0.0.9:9100/metrics", metric: "node_filesystem_avail_bytes", labels: 'mountpoint="/", fstype!="tmpfs"', aggregation: "min", warnBelow: 10e9 },
  webserver_status: { kind: "nginx", url: "http://127.0.0.1/nginx_status", metric: "active_connections", warnAbove: 500 },
  app_integration: { app: "home_assistant", url: "https://ha.example.test", token: "(stored)", entityId: "sensor.outdoor_temp", expectedState: "" },
  snmp: { host: "10.0.0.20", version: "2c", community: "public", oid: "1.3.6.1.2.1.2.2.1.10", mode: "walk_max", asRate: true, indexFilter: "^(1|2|3)$", scale: 8, unit: " b/s", warnAbove: 800e6 },
  snmp_interfaces: { host: "10.0.0.2", version: "3", username: "monitor", securityLevel: "authPriv", authProtocol: "sha256", authKey: "(stored)", privProtocol: "aes", privKey: "(stored)", interfaceFilter: "^(Gi|Te)", utilWarnPercent: 80, utilCriticalPercent: 95, errorsWarnPerSec: 1, exclude: "Vlan1" },
  trap_match: { sourceIp: "10.0.0.2", pattern: "linkDown", windowMinutes: 5 },
  syslog_match: { sourceIp: "10.0.0.2", pattern: "failed", maxSeverity: "3", windowMinutes: 5 },
  bmc: { protocol: "redfish", url: "https://10.0.0.30", username: "monitor", password: "(stored)", requirePoweredOn: true, insecureSkipVerify: true },
  proxmox: { url: "https://pve.example.test:8006", tokenId: "monitor@pve!looksee", tokenSecret: "(stored)", target: "backups", name: "", maxAgeHours: 26, insecureSkipVerify: true },
  vmware: { url: "https://esxi.example.test", username: "monitor", password: "(stored)", target: "datastore", name: "*", insecureSkipVerify: true, warnAbove: 85 },
  agent_hyperv: { vmName: "*", ignore: "test-*", severity: "down" },
  agent_docker: { container: "*", measure: "status", ignoreStopped: false, exclude: "*-migrate", severity: "down" },
  host_metric: { metric: "disk.free_gb", instance: "/", exclude: "/snap/*", warnBelow: 20 },
  host_cpu: { warnPercent: 80, criticalPercent: 95 },
  host_memory: { warnPercent: 85, criticalPercent: 95 },
  host_disk: { warnPercent: 80, criticalPercent: 90 },
  disk_forecast: { mount: "/", lookbackDays: 7, warnDays: 14, criticalDays: 3 },
  host_reboot: { severity: "warn", holdMinutes: 15 },
  host_change: { what: "listening_ports", severity: "warn", holdMinutes: 15 },
  agent_heartbeat: { maxSilenceSeconds: 180 },
  agent_service: { serviceName: "nginx", maxRestarts: 3, expectState: "running", severity: "down" },
  agent_process: { serviceName: "postgres", measure: "count", minCount: 2, maxCount: 40 },
  agent_services_overview: { exclude: "snapd.*\ngupdate*", includeCleanStops: false, severity: "down" },
  agent_scheduled_task: { taskName: "backup.timer", maxAgeHours: 26 },
  agent_script: { script: "check_queue.sh", args: "--queue orders --max 100", expectMode: "contains", expectText: "OK", expectIgnoreCase: true, expectExitCode: 0, warnIfMatches: "DEGRADED", downIfMatches: "ERROR", timeoutSeconds: 30 },
  agent_file: { path: "/srv/backups", mode: "age", pattern: "*.tar.gz", recursive: false, maxAgeMinutes: 1560 },
  agent_disk_tree: { path: "/var", top: 10, depth: 3, maxSeconds: 300 },
  agent_log: { path: "/var/log/app/*.log", pattern: "ERROR|FATAL", ignoreCase: true, exclude: "healthcheck", severity: "down" },
  agent_journal: { unit: "nginx.service", priority: "err", pattern: "", severity: "down" },
  agent_eventlog: { logName: "System", eventIds: "41,6008", levels: "critical,error", exclude: "10016", severity: "down" },
  agent_perfcounter: { counter: "\\Processor(_Total)\\% Processor Time", aggregation: "max", warnAbove: 90 },
  agent_vpn: { kind: "wireguard", interface: "wg0", maxHandshakeAgeSeconds: 300 },
  agent_ups: { driver: "nut", upsName: "ups@localhost" },
  agent_backup: { tool: "restic", repo: "sftp:backup@nas.example.test:/restic", passphrase: "(stored)", maxAgeHours: 26 },
  host_rdp_sessions: { allowedUsers: "alice\nCORP\\admin-*", unexpectedSeverity: "down", disconnectedMaxMinutes: 120, severity: "warn" },
  agent_users: { watch: "added,removed,changed", severity: "warn", adminSeverity: "down", exclude: "svc-backup" },
  host_packages: { failOn: "security", severity: "warn", exclude: "linux-image-*" },
  host_software: { severity: "warn", exclude: "google-chrome-*" },
  host_vulnerable: { warnAt: "medium", downAt: "high" },
  heartbeat: { graceSeconds: 60 },
  push_value: { graceSeconds: 60 },
  calculated: { expression: "a / 100 * b", varA: "ups-load", varB: "ups-capacity", unit: " W" },
  anomaly: { sourceCheckId: "x", sensitivity: 3 },
};

/** "## Category" sections in the same order as the check settings reference. */
type TypeInfo = { type: string; label: string; category: string };

const OS = [
  ["linux", "Linux"],
  ["macos", "macOS"],
  ["windows", "Windows"],
] as const;

/**
 * The whole reference as Markdown.
 *
 * @param types every check type with its form label and category (from the
 *   dashboard's list), in display order
 */
export function manualChecksDoc(types: TypeInfo[]): string {
  const out: string[] = [];
  const categories = [...new Set(types.map((t) => t.category))];
  out.push(
    "# Run a check by hand",
    "",
    "<!-- Generated by engine/scripts/manual-checks-doc.ts from the same code as the Run it yourself button. Don't edit by hand: run `npx tsx scripts/manual-checks-doc.ts` in engine/. -->",
    "",
    "Every check can be repeated from a command line — to confirm a failure yourself, to try a",
    "setting before saving it, or to understand exactly what Looksee does. This page shows how,",
    "for every check type and every setting.",
    "",
    "The quickest way is on the check itself: open it and press **Run it yourself**. That gives a",
    "ready-to-paste script for **Linux, macOS or Windows** built from *that check's* settings, with",
    "a **Copy** button. The sections below show the same scripts for an example of each type, so you",
    "can see which part of the command each setting changes.",
    "",
    "Related: [check reference](check-reference.md) (what each check does) ·",
    "[check settings](check-settings.md) (every setting and its default) ·",
    "[user guide](user-guide.md).",
    "",
    "## Contents",
    "",
    "- [How the scripts work](#how-the-scripts-work)",
    ...categories.map((c) => `- [${c}](#${c.toLowerCase().replace(/[^a-z0-9 -]/g, "").trim().replace(/ +/g, "-")}): ${types.filter((t) => t.category === c).map((t) => `[${t.label}](#${t.type})`).join(", ")}`),
    "",
    "## How the scripts work",
    "",
    "1. **Where to run it.** Run the script where the check runs: the Looksee server (or any",
    "   machine on its network) for most network checks; the site collector or the agent the",
    "   check is pinned to when **Run from** is set; the endpoint itself for agent and endpoint",
    "   checks — from an elevated prompt (`sudo`, or *Run as Administrator*), because the agent",
    "   runs as root / SYSTEM. The Run it yourself panel says where, for each check.",
    "2. **Paste or save.** *Linux / macOS:* paste the whole script into a terminal (bash or zsh),",
    "   or save the part between the `cat <<'LOOKSEE_END_…'` lines as `check.sh` and run",
    "   `bash check.sh`. *Windows:* paste into PowerShell 5.1 or 7, or save as `check.ps1` and run",
    "   `powershell -ExecutionPolicy Bypass -File check.ps1`.",
    "3. **What it prints.** One line, like the check's result: `UP: …`, `WARN: …` or `DOWN: …`",
    "   and why. The exit code is **0** UP, **1** WARN, **2** DOWN, **3** UNKNOWN (the Nagios",
    "   convention), so the script can also feed another tool or a cron job.",
    "4. **Passwords and tokens are never in the script.** Looksee never shows a stored secret",
    "   again, so the script asks for each one when it runs (typing is hidden). To run it",
    "   unattended, set the environment variable it names first (e.g. `LOOKSEE_DB_PASSWORD`).",
    "   Secrets go to the tools through environment variables or temporary files, not their",
    "   command lines, so other users of the machine can't see them in the process list.",
    "5. **Thresholds.** The check's *warn / critical above / below* value thresholds and",
    "   response-time thresholds are applied at the end, exactly as Looksee applies them after",
    "   every check (they can only make the result worse).",
    "6. **Checks that compare with last time** (rates, \"new\" log lines or events, changes,",
    "   restarts) compare with the script's own previous run on the same machine, kept in a",
    "   small file under `~/.looksee-manual/` (Windows: `%LOCALAPPDATA%\\LookseeManual\\`). The",
    "   first run records a starting point, as the check does.",
    "7. **Missing tools.** Each script checks first for the programs it uses (curl, jq, dig,",
    "   Net-SNMP…) and stops with `UNKNOWN: … isn't installed` instead of a confusing error.",
    "   *Needs* in each section below lists them.",
    "8. **Safe to paste.** Every setting is quoted so the shell treats it as plain text — a",
    "   setting can't run a command of its own. Windows scripts are plain ASCII (any other",
    "   character is spelled out as `[char]0x…`), so they read the same in PowerShell 5.1 and 7",
    "   however they're saved.",
    "",
    "**The helpers every script has** (defined at its top, not repeated below):",
    "",
    "| Linux / macOS | Windows | What it does |",
    "|---|---|---|",
    "| `verdict STATUS \"why\"` | `Verdict 'STATUS' \"why\"` | Print the result and stop |",
    "| `bad STATUS \"why\"` | `Bad 'STATUS' \"why\"` | Note a problem and carry on; the worst status wins |",
    "| `say \"text\"` | `Say \"text\"` | Add to the message printed at the end |",
    "| `value=…` / `latency_ms=…` | `$value` / `$latencyMs` | The value and response time thresholds judge |",
    "| `above` / `below A B` | — | Compare decimal numbers (Bash itself can't) |",
    "| `now_ms`, `with_timeout S CMD` | — | Time in milliseconds; stop a command after S seconds |",
    "| `state_file NAME` | `State-File NAME` | Where the previous run is remembered |",
    "| `need TOOL…` | `Need 'TOOL'…` | Stop with UNKNOWN when a program isn't installed |",
    "| `tcp_talk` / `tls_talk` | `Tcp-Talk` | Connect, send bytes, read the reply (network checks) |",
    "| — | `Invoke-Http` | One HTTP request, following redirects like Looksee (web checks) |",
    "| — | `Native` / `NativeOut` | Run a program without PowerShell 5.1 stopping on its error output |",
    "",
  );
  for (const cat of categories) {
    out.push(`## ${cat}`, "");
    for (const t of types.filter((x) => x.category === cat)) {
      out.push(`<a id="${t.type}"></a>`, "", `### ${t.label}`, "");
      if (!MANUAL_TYPES().includes(t.type)) {
        out.push("No by-hand version yet.", "");
        continue;
      }
      const sample = own(DOC_SAMPLES, t.type) ?? {};
      const o = manualOutline(t.type, sample, "https://looksee.example.test/api/hb/<this check's token>")!;
      const meta = own(CHECK_TYPE_META as Record<string, { executor: string; local?: boolean }>, t.type);
      const where = !meta ? "" : meta.executor === "agent" || meta.executor === "report" ? "the endpoint (elevated prompt)" : meta.local ? "nowhere else — it judges data Looksee keeps" : "the Looksee server, or the collector / agent it runs from";
      const avail = OS.filter(([k]) => own(o, k)).map(([, l]) => l);
      if (!avail.length) {
        out.push(`**No by-hand version.** ${o.why.linux ?? o.why.windows ?? ""}`, "", `See the [check reference](check-reference.md#${t.type}) for what the check does.`, "");
        continue;
      }
      out.push(`**Run it on:** ${where}. **Available on:** ${avail.join(", ")}.${OS.filter(([k]) => !own(o, k)).map(([k, l]) => ` *${l}:* ${own(o.why, k) ?? "not available"}`).join("")}`, "");
      const needs = OS.filter(([k]) => own(o.needs, k)).map(([k, l]) => `*${l}:* ${own(o.needs, k)}`);
      if (needs.length) out.push(`**Needs:** ${needs.join(" · ")}`, "");
      if (o.asks.length) out.push(`**Asks for when run:** ${o.asks.join(", ")}.`, "");
      for (const n of o.notes) out.push(`- ${n}`);
      if (o.notes.length) out.push("");
      out.push("Example (settings shown in the comments; the button gives the full script for your check):", "");
      // macOS is shown only where it differs from Linux.
      const showMac = o.macos && o.linux && o.macos.join("\n") !== o.linux.join("\n");
      for (const [k, label, lang] of [
        ["linux", showMac ? "Linux" : "Linux / macOS", "bash"],
        ...(showMac ? [["macos", "macOS", "bash"] as const] : []),
        ["windows", "Windows", "powershell"],
      ] as const) {
        const body = own(o, k) as string[] | null | undefined;
        if (!body) continue;
        out.push(`*${label}:*`, "", "```" + lang, ...body, "```", "");
      }
    }
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}
