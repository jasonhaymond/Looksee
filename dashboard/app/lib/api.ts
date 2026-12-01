// The dashboard's only way of talking to the Looksee engine: one typed
// function per engine API route, plus the TypeScript types describing what
// each route sends back.
//
// Where this sits: every page and component imports `api` from here (e.g.
// `api.checks()` → GET /api/checks) instead of calling fetch() itself, so the
// engine's address, cookies, error handling and response clean-up live in one
// place. The routes themselves are in engine/src/routes/. The Android app
// (mobile/) imports this same file and calls configureApi() with the server
// address the user typed and its session token, so both use one API client.
//
// Security: requests carry the session cookie (`credentials: "include"`), or
// in the app a bearer session token; the engine decides what each request may
// do — nothing here is a security boundary. Secrets the engine never returns (channel tokens, passwords)
// simply don't appear in these types.
//
// Time zones: every response passes through localizeResponse
// (lib/localTime.ts), which rewrites UTC timestamps embedded in message text
// into the viewer's own time zone. Plain timestamp fields (createdAt,
// lastCheckedAt, ...) stay ISO strings; pages format those with `new
// Date(x).toLocaleString()`, which is already local.

import type { AgentRun } from "./agentRun";
import type { AuthenticationResponseJSON, PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON, RegistrationResponseJSON } from "@simplewebauthn/browser";
import { browserTimeZone, localizeResponse } from "./localTime";

// The engine's base URL. NEXT_PUBLIC_ variables are baked into the dashboard
// when it's built (`next build`), not read at runtime, so changing it needs a
// rebuild. In production it's the same origin as the dashboard (Caddy routes
// /api/* to the engine).
const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4100";

/**
 * Where requests go and how they're signed in. The dashboard uses the
 * defaults (the built-in address, and the browser's cookie); the Android app
 * replaces them through configureApi.
 * - baseUrl: the engine's address, without a trailing slash.
 * - token: returns the app's session token (sent as "Authorization: Bearer"),
 *   or null to rely on the cookie.
 * - onUnauthorized: called on any 401, so the app can show its sign-in screen.
 */
type ApiTransport = { baseUrl: string; token: () => string | null; onUnauthorized?: () => void };
const transport: ApiTransport = { baseUrl: API_URL, token: () => null };

/** Changes where requests go and how they're signed in (used by the Android app). */
export function configureApi(next: Partial<ApiTransport>) {
  Object.assign(transport, next);
  transport.baseUrl = transport.baseUrl.replace(/\/+$/, "");
}

/** The engine address requests currently go to. */
export const apiBaseUrl = () => transport.baseUrl;

/** Headers that sign a request in: the bearer token when there is one. */
function authHeaders(): Record<string, string> {
  const token = transport.token();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** An error response from the engine: its HTTP status and its error message. */
export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Calls one engine route and returns its parsed JSON body.
 *
 * @param path the route, e.g. "/api/checks?siteId=..."
 * @param options fetch options (method, body, extra headers)
 * @returns the response body (with embedded times localized), or undefined
 *          for a 204 No Content
 * @throws ApiError with the engine's own error message on any non-2xx status
 */
async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  // `await` waits for the network request to finish before continuing.
  const res = await fetch(`${transport.baseUrl}${path}`, {
    ...options,
    credentials: "include",
    headers: { "Content-Type": "application/json", ...authHeaders(), ...options.headers },
  });
  if (!res.ok) {
    if (res.status === 401) transport.onUnauthorized?.();
    const body = await res.json().catch(() => ({}));
    throw new ApiError(res.status, body.error ?? `Request to ${path} failed (${res.status})`);
  }
  if (res.status === 204) return undefined as T;
  return localizeResponse((await res.json()) as T);
}

// ---- Response and request shapes -------------------------------------------
// TypeScript `type`s describe the JSON the engine sends; they have no effect
// at runtime. Timestamps are ISO-8601 strings in UTC (e.g.
// "2026-10-13T14:05:00.000Z"); `| null` means the field can be empty.

// A check's latest result.
export type Status = "up" | "down" | "warn" | "unknown";

export type Site = {
  id: string;
  name: string;
  description: string | null;
  // The agent host that runs this site's network checks/receivers/discovery
  // (a remote site); null = the Looksee server does it.
  collectorEndpointId: string | null;
  // For devices pushing syslog/traps/flows straight to the server.
  publicIps: string[];
  // The site's own address ranges (CIDR): how events from a collector that
  // serves several sites are told apart.
  networks: string[];
  locationId: string | null;
};
export type SiteInput = { name?: string; description?: string | null; collectorEndpointId?: string | null; publicIps?: string[]; networks?: string[]; locationId?: string | null };
export type Location = { id: string; name: string; description: string | null; address: string | null; createdAt: string };
export type Endpoint = {
  id: string;
  siteId: string;
  name: string;
  hostname: string | null;
  os: string | null;
  lastSeenAt: string | null;
  // Snapshot from the agent's last report cycle, null until it's reported
  // at least once — feeds the check form's name suggestions.
  availableProcesses: string[] | null;
  availableServices: string[] | null;
  // Set from whatever the agent itself reports — reflects what's actually
  // running, not what was last pushed.
  agentVersion: string | null;
  macAddress: string | null;
  tags: string[];
  inventory: Record<string, unknown> | null;
  hasAgentKey: boolean;
  hasSnapshot: boolean;
  updateRequested: boolean;
  // Reported by the site collector this host's agent runs, when it is one.
  collectorVersion: string | null;
  collectorLastSeenAt: string | null;
  collectorError: string | null;
  // Agent diagnostics (engine 5.1+): when the agent last fetched its config,
  // why its last report couldn't be fully stored (cleared by the next good
  // one) and when, and the address its last request came from.
  lastConfigAt?: string | null;
  lastReportError?: string | null;
  lastReportErrorAt?: string | null;
  lastAgentIp?: string | null;
  processCount?: number | null;
  serviceCount?: number | null;
  inventoryUpdatedAt?: string | null;
  availableScripts?: string[] | null;
  // Watchdog agent settings (null = not a watchdog) and what its agent last
  // reported about alerts, tests and delivery errors.
  watchdog?: WatchdogSetting | null;
  watchdogStatus?: WatchdogStatus | null;
};
export type WatchdogSetting = { enabled: boolean; afterMinutes: number; emailTo: string[]; channelIds: string[]; testRequestedAt?: string | null };
export type WatchdogStatus = { alerting?: boolean; unreachableSince?: string; lastAlertAt?: string; lastRecoveryAt?: string; lastTestAt?: string; lastTestId?: string; lastError?: string; lastErrorAt?: string };
export type ProcessInfo = { pid: number; name: string; user?: string; cpuPercent?: number; memoryMb?: number; privateMb?: number; command?: string; started?: number };
export type ServiceInfo = { name: string; displayName?: string; state: string; startType?: string };
export type EndpointInventory = { processes: ProcessInfo[] | null; services: ServiceInfo[] | null; scripts: string[] | null; containers: string[] | null; updatedAt: string | null; processNames: string[] | null; serviceNames: string[] | null };
export type AddressRow = { id: string; mac: string; ip: string; source: string; firstSeenAt: string; lastSeenAt: string };
export type EndpointSnapshot = {
  agentRun?: AgentRun;
  cpu?: { percent?: number; iowait?: number; steal?: number; perCore?: number[] };
  load?: { l1: number; l5: number; l15: number; cores: number };
  mem?: {
    total: number;
    available: number;
    percent: number;
    swapTotal: number;
    swapUsed?: number;
    swapPercent: number;
    // Detail from agent 5.5+, in bytes; missing where the system doesn't provide it.
    commitUsed?: number;
    commitLimit?: number;
    kernelNonpaged?: number;
    kernelPaged?: number;
    processPrivate?: number;
    topPrivate?: { name: string; bytes: number }[];
    privateUnread?: number;
    nonProcess?: number;
    pagesInPerSec?: number;
    pagesOutPerSec?: number;
  };
  uptimeSeconds?: number;
  disks?: { mount: string; fstype?: string; total: number; free: number; percent: number; readOnly?: boolean; stale?: boolean; inodesPercent?: number }[];
  net?: { name: string; up: boolean; speedMbps?: number; rxBytesPerSec: number; txBytesPerSec: number; addrs?: string[]; mac?: string }[];
  temps?: { sensor: string; celsius: number }[];
  smart?: { device: string; model?: string; passed?: boolean; wearPercent?: number; tempC?: number }[];
  smartProblem?: string;
  raid?: { name: string; kind: string; healthy: boolean; state?: string }[];
  updates?: { total: number; security: number } | null;
  pendingReboot?: boolean;
  firewall?: { enabled: boolean; detail?: string } | null;
  encryption?: { enabled: boolean; detail?: string } | null;
  defender?: { enabled: boolean; realtime: boolean; signatureAgeDays: number } | null;
  time?: { offsetMs?: number; synced?: boolean } | null;
  // sessions is null (not []) from agents before 5.11.1 when nobody is signed in.
  users?: { count: number; detail?: boolean; sessions: EndpointSession[] | null };
  listening?: { port: number; proto: string; process?: string }[];
  availableContainers?: string[];
};
export type EndpointDetail = Endpoint & { lastSnapshot: EndpointSnapshot | null };

export type Check = {
  id: string;
  siteId: string;
  endpointId: string | null;
  probeEndpointId: string | null;
  // Set when the site's site collector runs this check.
  collectorEndpointId?: string | null;
  name: string;
  type: string;
  config: Record<string, unknown>;
  intervalSeconds: number;
  retryIntervalSeconds: number | null;
  enabled: boolean;
  tags: string[];
  lastStatus: Status | null;
  lastMessage: string | null;
  lastValue: number | null;
  lastLatencyMs: number | null;
  lastCheckedAt: string | null;
  lastStatusChangeAt: string | null;
  flapping: boolean;
  dependsOn: string[];
  inMaintenance: boolean;
  blockedBy: string | null;
  pushToken: string | null;
  pushUrl: string | null;
  locationId?: string | null;
  // Things to look at while it's failing (engine/src/services/remediation.ts).
  remediation?: string[];
};
export type CheckStats = {
  hours: number;
  bucketSeconds: number;
  results: number;
  up: number;
  warn: number;
  down: number;
  uptimePercent: number | null;
  latencyAvg: number | null;
  latencyMin: number | null;
  latencyMax: number | null;
  latencyP95: number | null;
  valueAvg: number | null;
  valueMin: number | null;
  valueMax: number | null;
  stateChanges: number;
  series: { t: string; latency: number | null; value: number | null; valueMin: number | null; valueMax: number | null; status: string; n: number }[];
  incidents: { id: string; status: string; severity: string; message: string | null; triggeredAt: string; resolvedAt: string | null }[];
};
export type AlertRulePayload = { channelIds: string[]; escalationChannelIds: string[]; consecutiveFailures: number; triggerOn: "down" | "warn"; renotifyMinutes: number | null; escalateAfterMinutes: number | null };
// One walked SNMP value. name/mib/description/display come from the
// engine's built-in OID dictionary when the OID is a known one; hint is what
// to fill in when the row is picked (counters as a rate, unit, scale).
export type WalkRow = { oid: string; type: string; value: string; name?: string; mib?: string; description?: string; display?: string; hint?: { asRate?: boolean; unit?: string; scale?: number } };
// A dictionary entry from the OID lookup.
export type OidInfo = { oid: string; name: string; mib: string; description: string; unit?: string; enum?: Record<string, string>; kind?: string; column?: boolean };
export type CheckInput = {
  name: string;
  siteId: string;
  endpointId: string | null;
  probeEndpointId: string | null;
  config: Record<string, unknown>;
  intervalSeconds: number;
  retryIntervalSeconds: number | null;
  enabled: boolean;
  tags: string[];
  dependsOn: string[];
};
export type CheckResult = {
  id: string;
  status: Status;
  latencyMs: number | null;
  message?: string | null;
  value?: number | null;
  details?: unknown;
  inMaintenance?: boolean;
  // Excluded from statistics by the admin afterwards, and why.
  excluded?: boolean;
  excludedReason?: string | null;
  checkedAt: string;
};
export type BulkResult = { affected: number; errors: { id: string; error: string }[] };
export type ChannelTemplate = { title?: string; body?: string };
// type web_push is "Notifications" (browsers with push on + the Android app).
// A channel's settings are write-only, so they never come back.
// ruleCount: how many alert rules notify it (only on the channel list).
export type Channel = { id: string; name: string; type: string; enabled: boolean; templates?: Record<string, ChannelTemplate>; ruleCount?: number };
// Everything that uses a channel (routes/channels.ts GET /:id/usage). One
// rule row per link: escalation = notified only after the rule's escalation delay.
export type ChannelRuleUse = { linkId: string; ruleId: string; checkId: string; checkName: string; checkType: string; siteId: string; siteName: string; endpointId: string | null; endpointName: string | null; escalation: boolean; ruleEnabled: boolean; triggerOn: string };
export type ChannelUsage = { rules: ChannelRuleUse[]; security: boolean; watchdogs: { endpointId: string; endpointName: string }[] };
// A bulk move/copy of a channel's uses to another channel, and what it changed.
export type ChannelMoveInput = { to: string; mode: "move" | "copy"; linkIds: string[]; security?: boolean; watchdogEndpointIds?: string[] };
export type ChannelMoveResult = { rules: number; alreadyHadTarget: number; security: boolean; securitySkipped: boolean; watchdogs: number; watchdogsSkipped: number };
// A phone running the Android app, registered for app notifications.
export type AppDevice = { id: string; name: string; appVersion: string | null; platform: string | null; lastConnectedAt: string | null; lastIp: string | null; createdAt: string; connected: boolean };
// One notification sent (or waiting to be sent) to a phone.
export type AppNotification = { id: string; title: string; body: string; status: string | null; event: string | null; checkId: string | null; createdAt: string; deliveredAt: string | null };
export type TemplateInfo = { events: string[]; defaults: Record<string, Required<ChannelTemplate>>; variables: { name: string; help: string }[] };

export type MetricDef = { key: string; label: string; group: string; kind: "number" | "boolean"; unit?: string; instance?: string; instanceRequired?: boolean; agg?: string; expect?: boolean; platforms?: string; help?: string };
export type Suggestion = { key: string; name: string; type: string; config: Record<string, unknown>; reason: string; intervalSeconds?: number; group?: string };

export type SmtpSettings = {
  id: number;
  host: string | null;
  port: number | null;
  user: string | null;
  from: string | null;
  passwordSet: boolean;
  updatedAt: string;
};
export type BackupSettings = {
  id: number;
  repoUrl: string | null;
  schedule: string | null;
  retentionCount: number | null;
  passphraseSet: boolean;
  updatedAt: string;
};
export type BackupRun = {
  id: string;
  kind: "backup" | "restore";
  archiveName: string;
  status: "running" | "success" | "error";
  message: string | null;
  startedAt: string;
  finishedAt: string | null;
};
export type Archive = { name: string; time: string };
export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogEntry = {
  id: string;
  level: LogLevel;
  source: string;
  message: string;
  humanMessage: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
};
export type CurrentOperation = { kind: "backup" | "restore"; startedAt: string } | null;
export type AlertRule = {
  id: string;
  checkId: string;
  consecutiveFailures: number;
  triggerOn: "down" | "warn";
  renotifyMinutes: number | null;
  escalateAfterMinutes: number | null;
  enabled: boolean;
  channelIds: string[];
  escalationChannelIds: string[];
};
export type AlertRuleInput = {
  consecutiveFailures?: number;
  triggerOn?: "down" | "warn";
  renotifyMinutes?: number | null;
  escalateAfterMinutes?: number | null;
  enabled?: boolean;
  channelIds?: string[];
  escalationChannelIds?: string[];
};

export type Dashboard = { id: string; name: string; refreshSeconds: number; createdAt: string };
export type WidgetType =
  | "status_tile"
  | "group_summary"
  | "endpoint_metrics"
  | "uptime_history"
  | "note"
  | "alert_history"
  | "network_bandwidth"
  | "all_endpoints"
  | "backup_status"
  | "clock"
  | "section_header"
  | "top_talkers"
  | "status_summary";
export type Widget = {
  id: string;
  dashboardId: string;
  type: WidgetType;
  config: { checkId?: string; siteId?: string; endpointId?: string; text?: string; rangeHours?: number; rangeMinutes?: number; groupBy?: string };
  x: number;
  y: number;
  w: number;
  h: number;
};
export type AlertEvent = {
  id: string;
  alertRuleId: string;
  checkId: string | null;
  checkName: string;
  status: "triggered" | "resolved";
  severity?: string;
  message?: string | null;
  triggeredAt: string;
  resolvedAt: string | null;
  siteId?: string | null;
  endpointId?: string | null;
  checkType?: string | null;
  durationMinutes?: number;
};
// siteId, locationId and endpointId take one ID or several comma-separated (any of them matches).
export type AlertEventQuery = { siteId?: string; locationId?: string; checkId?: string; endpointId?: string; status?: "open" | "resolved"; since?: string; until?: string; q?: string; limit?: number };
export type EndpointMetric = {
  id: string;
  endpointId: string;
  cpuPercent: number | null;
  memPercent: number | null;
  diskPercent: number | null;
  netRxBytes: number | null;
  netTxBytes: number | null;
  recordedAt: string;
};

export type MaintenanceWindow = {
  id: string;
  name: string;
  // What the window covers; targetIds lists IDs of that kind (group IDs for "group").
  scope: "all" | "site" | "endpoint" | "check" | "group";
  targetIds: string[];
  // One-off windows: two exact instants. Null on a repeating window.
  startsAt: string | null;
  endsAt: string | null;
  // Repeating windows: how they repeat (null on a one-off; weekly windows
  // saved before 5.6 may have null here but days of the week set).
  recurrence?: "daily" | "weekly" | "monthly_day" | "monthly_weekday" | null;
  // Every N days/weeks/months, counted from startDate.
  repeatEvery?: number;
  daysOfWeek: number[] | null;
  // monthly_day: 1–31, or -1 = last day. monthly_weekday: 1–4, or -1 = last.
  dayOfMonth?: number | null;
  weekOfMonth?: number | null;
  startTime: string | null;
  durationMinutes: number | null;
  // Optional date range ("YYYY-MM-DD") a repeating window is limited to.
  startDate?: string | null;
  endDate?: string | null;
  // The zone the times are in (the browser's, or "UTC"); null = the
  // server's zone, for windows saved before this existed.
  timeZone?: string | null;
  enabled: boolean;
  // Worked out by the engine: running right now, and when it next starts.
  active: boolean;
  next?: string | null;
};
export type StatusPage = { id: string; slug: string; title: string; description: string | null; checkIds: string[]; published: boolean };

// ---- Groups and the navigation tree (routes/groups.ts, routes/tree.ts) ----
// The kinds of object a group can hold or a filter can select.
export type MemberType = "location" | "site" | "endpoint" | "check";
export type GroupRules = { match: "all" | "any"; conditions: { field: string; op: string; value: string }[] };
// A group as listed: its definition plus what it currently contains.
export type Group = {
  id: string;
  name: string;
  description: string | null;
  kind: "manual" | "filter";
  target: MemberType | null;
  rules: GroupRules;
  createdAt: string;
  counts: { locations: number; sites: number; endpoints: number; checks: number; coveredChecks: number };
  status: Status | null;
  problems: number;
};
// One group opened: its direct members, and every check/endpoint it covers
// through the hierarchy (what bulk actions on the group act on).
export type GroupDetail = Omit<Group, "id" | "name" | "description" | "kind" | "target" | "rules" | "createdAt"> & {
  group: Pick<Group, "id" | "name" | "description" | "kind" | "target" | "rules" | "createdAt">;
  members: {
    locations: { id: string; name: string }[];
    sites: { id: string; name: string; status: Status | null }[];
    endpoints: { id: string; name: string; os: string | null; site: string | null; status: Status | null }[];
    checks: { id: string; name: string; type: string; status: Status | null; enabled: boolean; endpoint: string | null; site: string | null }[];
  };
  coveredCheckIds: string[];
  coveredEndpointIds: string[];
};
// ---- Server-role / security templates and site suggestions ----
// A template for an endpoint (engine services/roleTemplates.ts): whether it
// looks like this role, and the checks it would add that aren't there yet.
export type RoleTemplate = { id: string; label: string; kind: "role" | "security"; description: string; detected: boolean; checks: Suggestion[]; alreadyHave: number };
// A suggested check for a site, possibly for one of its endpoints.
export type SiteSuggestion = Suggestion & { endpointId?: string | null };

// ---- Check templates (engine routes/templates.ts) ----
// One check a template creates. {{endpoint}}, {{address}} and {{site}} in its
// name or settings are filled in when it's applied. Credentials in config
// come back masked (••••••••); sending the mask back keeps the stored value.
export type CheckTemplateItem = { id: string; name: string; type: string; config: Record<string, unknown>; intervalSeconds?: number; note?: string };
// starter: built in, fixed checks. role: built in, adapts to each endpoint
// (no fixed list, so items is empty). custom: your own.
export type CheckTemplate = { id: string; name: string; description: string | null; kind: "starter" | "role" | "custom"; items: CheckTemplateItem[]; needsEndpoint: boolean; builtIn: boolean; updatedAt?: string };
// A template Looksee suggests from checks several endpoints already share.
export type LearnedTemplate = { key: string; suggestedName: string; endpoints: { id: string; name: string }[]; items: { name: string; type: string }[]; sourceEndpointId: string; checkIds: string[] };
// What applying did on one endpoint or site.
export type TemplateApplyResult = { created: number; results: { target: string; endpointId: string | null; siteId: string | null; created: number; skipped: { name: string; reason: string }[]; error?: string }[] };

// ---- SNMP templates (routes/snmpTemplates.ts) ----
// One check a template creates (mirrors the snmp check's settings).
export type SnmpTemplateItem = {
  name: string;
  type?: "snmp" | "snmp_interfaces";
  preset?: string;
  oid?: string;
  mode?: string;
  asRate?: boolean;
  scale?: number;
  unit?: string;
  expression?: string;
  extraOids?: string;
  warnAbove?: number;
  criticalAbove?: number;
  warnBelow?: number;
  criticalBelow?: number;
  intervalSeconds?: number;
  note?: string;
};
export type SnmpTemplate = { id: string; name: string; description: string | null; matchSysObjectId: string | null; items: SnmpTemplateItem[]; builtIn: boolean };

// ---- Exclusions (routes/exclusions.ts, GET /api/checks/:id/exclusions) ----
// A kind of item checks can ignore: how it matches and which check types use it.
export type ExclusionKind = { id: string; label: string; match: "name" | "text"; types: string[]; help: string };
// A reusable exclusion list.
export type ExclusionList = {
  id: string;
  name: string;
  description: string | null;
  kind: string;
  items: string[];
  applyToAll: boolean;
  groupIds: string[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};
// One item a check ignores, and where it came from.
export type ExclusionItem = { value: string; kind: string; source: { type: "check" } | { type: "list"; id: string; name: string } };
export type GroupFields = { fields: Record<MemberType, { field: string; label: string; hint?: string }[]>; ops: string[] };
// Navigation tree nodes. status = worst status of the node's enabled checks;
// problems = how many of them are warn or down; checkCount = enabled checks.
export type TreeSummary = { status: Status | null; problems: number; checkCount: number };
export type TreeCheck = { id: string; name: string; type: string; status: Status | null; enabled: boolean };
export type TreeEndpoint = TreeSummary & { id: string; name: string; os: string | null; agent: boolean; collector: boolean; children: TreeCheck[] };
export type TreeSite = TreeSummary & { id: string; name: string; endpoints: TreeEndpoint[]; checks: TreeCheck[] };
export type TreeLocation = TreeSummary & { id: string; name: string; sites: TreeSite[] };
export type TreeGroup = TreeSummary & { id: string; name: string; kind: "manual" | "filter" };
export type Tree = { locations: TreeLocation[]; unassignedSites: TreeSite[]; groups: TreeGroup[] };
export type PublicStatus = {
  title: string;
  description: string | null;
  overall: "operational" | "degraded" | "down";
  // The zone the daily bars were cut in — the visitor's, or "UTC" if theirs
  // wasn't usable.
  timeZone?: string;
  generatedAt: string;
  checks: { name: string; status: Status; lastCheckedAt: string | null; uptime90: number | null; days: { day: string; uptime: number | null }[] }[];
};
export type SlaRow = {
  checkId: string;
  name: string;
  type: string;
  siteId: string;
  uptimePercent: number | null;
  downtimeMinutes: number;
  degradedMinutes: number;
  maintenanceMinutes: number;
  incidents: number;
  avgLatencyMs: number | null;
  results: number;
};
export type EventRow = { id: string; source: "snmp_trap" | "syslog"; siteId: string | null; sourceIp: string; severity: number | null; facility: number | null; message: string; data: Record<string, unknown> | null; receivedAt: string };
export type FlowRow = { label: string; bytes: number; packets: number; avgMbps: number };
export type SuggestedCheck = { type: string; name: string; config: Record<string, unknown> };
export type DiscoveredDevice = {
  ip: string;
  hostname: string | null;
  mac: string | null;
  pingable: boolean;
  openPorts: { port: number; service: string }[];
  snmp: { sysName?: string; sysDescr?: string; sysObjectId?: string } | null;
  knownEndpointId: string | null;
  suggestedChecks: SuggestedCheck[];
  // SNMP templates matching the device's sysObjectID, best first.
  snmpTemplates?: { id: string; name: string }[];
};
export type LoginStep = { challengeId: string; step: "enroll" | "totp"; emailCode: boolean; enroll?: { secret: string; uri: string }; passkey?: PublicKeyCredentialRequestOptionsJSON | null };
export type WatchdogView = { enabled: boolean; urlSet: boolean; url: string | null; failUrlSet: boolean; failUrl: string | null; intervalSeconds: number; lastPingAt: string | null; lastResult: string | null; lastError: string | null; selfCheck: { ok: boolean; reason: string } };
export type Passkey = { id: string; name: string; deviceType: string | null; backedUp: boolean; createdAt: string; lastUsedAt: string | null; transports: string[] };
export type SecuritySettings = {
  allowlistEnabled: boolean;
  allowlist: string[];
  allowlistAgents: boolean;
  newIpConfirmation: boolean;
  lockoutThreshold: number;
  lockoutMinutes: number;
  sessionHours: number;
  idleTimeoutMinutes: number | null;
  minPasswordLength: number;
  notifyEmail: string | null;
  notifyChannelIds: string[];
  detectScans: boolean;
  updatedAt: string;
};
export type SecurityOverview = { settings: SecuritySettings; yourIp: string; totpEnabled: boolean; recoveryCodesLeft: number; passwordChangedAt: string | null; kinds: { kind: string; label: string; severity: string }[]; trustProxy: string };
export type SecurityEvent = { id: string; kind: string; severity: string; ip: string | null; userAgent: string | null; path: string | null; detail: string | null; createdAt: string };
export type SecurityRule = { id: string; name: string; enabled: boolean; kinds: string[]; threshold: number; windowMinutes: number; perIp: boolean; notify: boolean; blockMinutes: number | null; cooldownMinutes: number; lastFiredAt: string | null };
export type IpBlock = { id: string; ip: string; reason: string | null; until: string | null; createdAt: string };
export type TrustedIp = { id: string; ip: string; firstSeenAt: string; lastSeenAt: string };
/** One signed-in user on an endpoint. State and the rest come from Windows agents 5.4+. */
export type EndpointSession = { user: string; terminal?: string; host?: string; started?: number; id?: number; state?: string; kind?: string; clientName?: string; idleSeconds?: number; disconnectedAt?: number };
/** An endpoint's installed software and the history of changes to it. */
export type EndpointSoftware = {
  updatedAt: string | null;
  collectedAt: number | null;
  errors: string[];
  packages: { name: string; version: string; source: string; path: string | null }[];
  history: { id: string; action: string; name: string; source: string; fromVersion: string | null; toVersion: string | null; detectedAt: string }[];
};
/** Everything the Data retention page shows. */
export type RetentionStatus = {
  rolloverEnabled: boolean;
  minFreeMode: string;
  minFreeGb: number;
  minFreePercent: number;
  minKeepHours: number;
  storagePath: string | null;
  effectivePath: string;
  disk: { freeBytes: number; totalBytes: number } | null;
  diskError: string | null;
  limitBytes: number | null;
  reusableBytes: number;
  databaseBytes: number;
  lastRolloverAt: string | null;
  lastRolloverMessage: string | null;
  kinds: { key: string; label: string; help: string; rollover: boolean; days: number; saved: number | null; defaultDays: number; minDays: number; bytes: number; oldest: string | null }[];
};
export type SessionRow = { id: string; ip: string | null; userAgent: string | null; createdAt: string; lastSeenAt: string | null; expiresAt: string; current: boolean };
export type DiscoveryScan = { id: string; cidr: string; siteId: string | null; status: "queued" | "running" | "done" | "error"; results: DiscoveredDevice[]; error: string | null; startedAt: string; finishedAt: string | null };

// ---- Request helpers -------------------------------------------------------

/** fetch options for a POST with a JSON body. */
const json = (body: unknown) => ({ method: "POST", body: JSON.stringify(body) });
/** fetch options for a PATCH (partial update) with a JSON body. */
const patch = (body: unknown) => ({ method: "PATCH", body: JSON.stringify(body) });
/** fetch options for a DELETE. */
const del = { method: "DELETE" };
/**
 * Builds a query string from an object, skipping empty values:
 * qs({ limit: 50, q: "" }) → "?limit=50". URLSearchParams handles escaping,
 * so user-typed search text can't break the URL.
 */
const qs = (params: Record<string, unknown>) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : "";
};

// ---- The API ---------------------------------------------------------------
// One function per engine route. Each takes the route's inputs and returns a
// promise of its response type; the route path in each line says which engine
// file handles it (/api/checks → engine/src/routes/checks.ts, and so on).

/** One system's "Run it yourself" script, or why there isn't one. */
export type ManualScript = { script: string } | { unavailable: string };

/**
 * GET /api/checks/:id/manual: ready-to-paste scripts that do what the check
 * does (engine services/manual). Secrets are never in them — "asks" names
 * what each script asks for when it runs.
 */
export type ManualScripts =
  | { available: false }
  | {
      available: true;
      type: string;
      runOn: string;
      preferred: "linux" | "macos" | "windows";
      scripts: Record<"linux" | "macos" | "windows", ManualScript>;
      needs: Partial<Record<"linux" | "macos" | "windows", string>>;
      notes: string[];
      asks: string[];
    };

export const api = {
  // Sign-in, two-factor, passkeys and password (routes/auth.ts), and the
  // outbound watchdog (routes/watchdog.ts).
  login: (email: string, password: string) => request<LoginStep>("/api/auth/login", json({ email, password })),
  // client "app" (the Android app) gets sessionToken in the answer instead of a cookie.
  verifyLogin: (input: { challengeId: string; code?: string; emailCode?: string; recoveryCode?: string; passkey?: AuthenticationResponseJSON; client?: "app" }) =>
    request<{ id: string; email: string; expiresAt: string; sessionToken?: string; recoveryCodes?: string[] }>("/api/auth/login/verify", json(input)),
  watchdog: () => request<WatchdogView>("/api/watchdog"),
  updateWatchdog: (input: { enabled?: boolean; url?: string | null; failUrl?: string | null; intervalSeconds?: number }) => request<WatchdogView>("/api/watchdog", patch(input)),
  testWatchdog: () => request<{ sent: boolean; healthy: boolean; detail: string }>("/api/watchdog/test", { method: "POST" }),
  passkeys: () => request<Passkey[]>("/api/auth/passkeys"),
  passkeyOptions: (code: string) => request<{ challengeId: string; options: PublicKeyCredentialCreationOptionsJSON }>("/api/auth/passkeys/options", json({ code })),
  addPasskey: (input: { challengeId: string; name: string; response: RegistrationResponseJSON }) => request<{ id: string; name: string }>("/api/auth/passkeys", json(input)),
  removePasskey: (id: string) => request<void>(`/api/auth/passkeys/${id}`, del),
  changePassword: (input: { currentPassword: string; newPassword: string; code: string }) => request<{ ok: true }>("/api/auth/password", json(input)),
  regenerateRecoveryCodes: (code: string) => request<{ recoveryCodes: string[] }>("/api/auth/recovery-codes", json({ code })),
  rotateTotp: (code: string) => request<{ challengeId: string; secret: string; uri: string }>("/api/auth/totp/rotate", json({ code })),
  confirmRotateTotp: (challengeId: string, code: string) => request<{ ok: true }>("/api/auth/totp/rotate/confirm", json({ challengeId, code })),

  // System → Security: settings, the security log, rules, blocked and
  // trusted IPs, sessions (routes/security.ts).
  securityOverview: () => request<SecurityOverview>("/api/security/overview"),
  updateSecuritySettings: (input: Partial<SecuritySettings>) => request<SecuritySettings>("/api/security/settings", patch(input)),
  testSecurityNotification: () => request<{ sent: true }>("/api/security/test-notification", { method: "POST" }),
  securityEvents: (params: { kind?: string; ip?: string; severity?: string; q?: string; hours?: number; limit?: number }) => request<SecurityEvent[]>(`/api/security/events${qs(params)}`),
  securityRules: () => request<SecurityRule[]>("/api/security/rules"),
  createSecurityRule: (input: Partial<SecurityRule>) => request<SecurityRule>("/api/security/rules", json(input)),
  updateSecurityRule: (id: string, input: Partial<SecurityRule>) => request<SecurityRule>(`/api/security/rules/${id}`, patch(input)),
  deleteSecurityRule: (id: string) => request<void>(`/api/security/rules/${id}`, del),
  ipBlocks: () => request<IpBlock[]>("/api/security/blocks"),
  blockIp: (input: { ip: string; minutes?: number | null; reason?: string }) => request<{ ok: true }>("/api/security/blocks", json(input)),
  unblockIp: (id: string) => request<void>(`/api/security/blocks/${id}`, del),
  trustedIps: () => request<TrustedIp[]>("/api/security/trusted-ips"),
  forgetTrustedIp: (id: string) => request<void>(`/api/security/trusted-ips/${id}`, del),
  sessions: () => request<SessionRow[]>("/api/security/sessions"),
  revokeSession: (id: string) => request<{ revoked: number }>(`/api/security/sessions/${id}`, del),

  // Locations (routes/locations.ts), sign-out/current user, and the health check.
  locations: () => request<Location[]>("/api/locations"),
  createLocation: (input: { name: string; description?: string | null; address?: string | null; siteIds?: string[] }) => request<Location>("/api/locations", json(input)),
  updateLocation: (id: string, input: { name?: string; description?: string | null; address?: string | null; siteIds?: string[] }) => request<Location>(`/api/locations/${id}`, patch(input)),
  deleteLocation: (id: string) => request<void>(`/api/locations/${id}`, del),
  locationMaintenance: (id: string, minutes: number) => request<{ sites: number; checks: number }>(`/api/locations/${id}/maintenance`, json({ minutes })),
  logout: () => request<{ ok: true }>("/api/auth/logout", { method: "POST" }),
  me: () => request<{ id: string; email: string }>("/api/auth/me"),
  health: () => request<{ status: string; db: string; version: string; agentVersion: string | null }>("/api/health"),

  // Sites = networks/sites (routes/sites.ts).
  sites: () => request<Site[]>("/api/sites"),
  createSite: (input: SiteInput & { name: string }) => request<Site>("/api/sites", json(input)),
  updateSite: (id: string, input: SiteInput) => request<Site>(`/api/sites/${id}`, patch(input)),
  // Makes an endpoint's agent the collector for exactly these sites.
  setCollectorSites: (endpointId: string, siteIds: string[]) => request<Site[]>(`/api/endpoints/${endpointId}/collector-sites`, { ...json({ siteIds }), method: "PUT" }),
  deleteSite: (id: string) => request<void>(`/api/sites/${id}`, del),
  bulkSites: (ids: string[], action: string, params: Record<string, unknown> = {}) => request<BulkResult>("/api/sites/bulk", json({ ids, action, ...params })),

  // Endpoints, agent keys, inventory, suggested checks, Wake-on-LAN and host
  // metrics (routes/endpoints.ts).
  endpoints: (siteId?: string) => request<Endpoint[]>(`/api/endpoints${qs({ siteId })}`),
  endpoint: (id: string) => request<EndpointDetail>(`/api/endpoints/${id}`),
  createEndpoint: (input: { siteId: string; name: string; hostname?: string; os?: string; macAddress?: string; tags?: string[] }) => request<Endpoint>("/api/endpoints", json(input)),
  updateEndpoint: (id: string, input: { name?: string; hostname?: string | null; os?: string | null; macAddress?: string | null; siteId?: string; tags?: string[] }) =>
    request<Endpoint>(`/api/endpoints/${id}`, patch(input)),
  deleteEndpoint: (endpointId: string) => request<void>(`/api/endpoints/${endpointId}`, del),
  // A new endpoint set up like this one (its checks too unless copyChecks is false).
  duplicateEndpoint: (endpointId: string, input: { name: string; hostname?: string; siteId?: string; copyChecks?: boolean }) =>
    request<{ endpoint: Endpoint; checksCopied: number }>(`/api/endpoints/${endpointId}/duplicate`, json(input)),
  issueAgentKey: (endpointId: string) => request<{ agentApiKey: string; installCommands: { unix: string; windows: string; android?: string } }>(`/api/endpoints/${endpointId}/agent-key`, { method: "POST" }),
  setWatchdog: (endpointId: string, input: { enabled: boolean; afterMinutes: number; emailTo: string[] | string; channelIds: string[] }) => request<Endpoint>(`/api/endpoints/${endpointId}/watchdog`, { ...json(input), method: "PUT" }),
  testWatchdogAgent: (endpointId: string) => request<{ requested: boolean }>(`/api/endpoints/${endpointId}/watchdog/test`, { method: "POST" }),
  requestEndpointUpdate: (endpointId: string) => request<{ requested: boolean }>(`/api/endpoints/${endpointId}/request-update`, { method: "POST" }),
  endpointMetricCatalog: () => request<MetricDef[]>("/api/endpoints/metric-catalog"),
  endpointSuggestions: (id: string) => request<Suggestion[]>(`/api/endpoints/${id}/suggestions`),
  applySuggestions: (id: string, keys: string[], opts: { alertRule?: AlertRulePayload | null; overrides?: Record<string, { name?: string; intervalSeconds?: number }> } = {}) => request<{ created: number }>(`/api/endpoints/${id}/suggestions/apply`, json({ keys, ...opts })),
  endpointInventory: (id: string) => request<EndpointInventory>(`/api/endpoints/${id}/inventory`),
  endpointAddresses: (id: string) => request<AddressRow[]>(`/api/endpoints/${id}/addresses`),
  endpointSoftware: (id: string) => request<EndpointSoftware>(`/api/endpoints/${id}/software`),
  retention: () => request<RetentionStatus>("/api/retention"),
  saveRetention: (body: Record<string, unknown>) => request<RetentionStatus>("/api/retention", { method: "PATCH", body: JSON.stringify(body) }),
  runRetention: () => request<{ outcome: { action: string; message: string }; status: RetentionStatus }>("/api/retention/run", { method: "POST" }),
  wakeEndpoint: (id: string) => request<{ sent: boolean; viaCollector?: boolean }>(`/api/endpoints/${id}/wake`, { method: "POST" }),
  bulkEndpoints: (ids: string[], action: string, params: Record<string, unknown> = {}) => request<BulkResult>("/api/endpoints/bulk", json({ ids, action, ...params })),
  endpointMetrics: (endpointId: string, limit = 30, since?: string) => request<EndpointMetric[]>(`/api/endpoints/${endpointId}/metrics${qs({ limit, since })}`),

  // Checks: create (one or many targets), edit, run now, results, statistics,
  // SNMP walks and bulk actions (routes/checks.ts).
  checks: (siteId?: string) => request<Check[]>(`/api/checks${qs({ siteId })}`),
  createCheck: (input: Partial<CheckInput> & { siteId: string; type: string; name: string; alertRule?: AlertRulePayload | null }) => request<Check>("/api/checks", json(input)),
  createChecksBatch: (input: Partial<CheckInput> & { type: string; name: string; alertRule?: AlertRulePayload | null; targets: { siteId?: string; endpointId?: string }[] }) =>
    request<{ created: Check[]; errors: { target: string; error: string }[] }>("/api/checks/batch", json(input)),
  check: (id: string) => request<Check>(`/api/checks/${id}`),
  checkStats: (id: string, hours: number) => request<CheckStats>(`/api/checks/${id}/stats${qs({ hours })}`),
  // "Run it yourself": scripts that repeat this check by hand (routes/checks.ts GET /:id/manual).
  checkManual: (id: string) => request<ManualScripts>(`/api/checks/${id}/manual`),
  snmpWalk: (input: { config: Record<string, unknown>; siteId?: string; checkId?: string }) => request<{ rows: WalkRow[]; truncated: boolean } | { jobId: string }>("/api/checks/snmp-walk", json(input)),
  snmpOids: (q: string) => request<OidInfo[]>(`/api/checks/snmp-oids?q=${encodeURIComponent(q)}`),
  snmpWalkJob: (jobId: string) => request<{ rows: WalkRow[]; truncated: boolean } | { pending: true }>(`/api/checks/snmp-walk/${jobId}`),
  updateCheck: (id: string, input: Partial<CheckInput>) => request<Check>(`/api/checks/${id}`, patch(input)),
  deleteCheck: (id: string) => request<void>(`/api/checks/${id}`, del),
  // A check run by a site collector comes back { queued, message } instead.
  runCheck: (id: string) => request<CheckResult | { queued: true; message: string }>(`/api/checks/${id}/run`, { method: "POST" }),
  // A new secret URL: for heartbeat/push checks where results are pushed; for
  // any other check a "recovery URL" that marks it recovered when called.
  regeneratePushToken: (id: string) => request<Check>(`/api/checks/${id}/regenerate-token`, { method: "POST" }),
  removeCheckToken: (id: string) => request<Check>(`/api/checks/${id}/remove-token`, { method: "POST" }),
  // Marks a failing check recovered by hand (with an optional note).
  // Excludes results from statistics (or counts them again): specific ones, or a time range.
  excludeResults: (id: string, input: { resultIds?: string[]; from?: string; to?: string; exclude?: boolean; reason?: string }) => request<{ changed: number }>(`/api/checks/${id}/results/exclude`, json(input)),
  resolveCheck: (id: string, note?: string) => request<{ resolved: true }>(`/api/checks/${id}/resolve`, json({ note })),
  bulkChecks: (ids: string[], action: string, params: Record<string, unknown> = {}) => request<BulkResult>("/api/checks/bulk", json({ ids, action, ...params })),
  checkResults: (checkId: string, limit = 50, since?: string) => request<CheckResult[]>(`/api/checks/${checkId}/results${qs({ limit, since })}`),

  // Notification channels and their message templates (routes/channels.ts).
  channels: () => request<Channel[]>("/api/channels"),
  createChannel: (input: { name: string; type: string; config: Record<string, unknown>; templates?: Record<string, ChannelTemplate> }) => request<Channel>("/api/channels", json(input)),
  updateChannel: (id: string, input: { name?: string; config?: Record<string, unknown>; enabled?: boolean; templates?: Record<string, ChannelTemplate> }) => request<Channel>(`/api/channels/${id}`, patch(input)),
  channelTemplates: () => request<TemplateInfo>("/api/channels/templates"),
  previewTemplates: (templates: Record<string, ChannelTemplate>) => request<Record<string, { title: string; body: string }>>("/api/channels/preview", json({ templates })),
  testChannel: (id: string) => request<{ sent: true }>(`/api/channels/${id}/test`, { method: "POST" }),
  deleteChannel: (id: string) => request<void>(`/api/channels/${id}`, del),
  // What uses a channel, and moving or copying those uses to another one.
  channelUsage: (id: string) => request<ChannelUsage>(`/api/channels/${id}/usage`),
  moveChannelUses: (id: string, input: ChannelMoveInput) => request<ChannelMoveResult>(`/api/channels/${id}/move`, json(input)),

  // Phones running the Android app (routes/app.ts).
  appDevices: () => request<AppDevice[]>("/api/app/devices"),
  registerAppDevice: (input: { name: string; appVersion?: string; platform?: string }) => request<{ device: AppDevice; token: string }>("/api/app/devices", json(input)),
  renameAppDevice: (id: string, name: string) => request<AppDevice>(`/api/app/devices/${id}`, patch({ name })),
  removeAppDevice: (id: string) => request<void>(`/api/app/devices/${id}`, del),
  testAppDevice: (id: string) => request<{ sent: true; connected: boolean }>(`/api/app/devices/${id}/test`, { method: "POST" }),
  appDeviceNotifications: (id: string) => request<AppNotification[]>(`/api/app/devices/${id}/notifications`),

  // Outgoing email server settings (routes/smtp.ts).
  smtpSettings: () => request<{ settings: SmtpSettings }>("/api/smtp/settings"),
  updateSmtpSettings: (input: { host?: string | null; port?: number | null; user?: string | null; password?: string; from?: string | null }) =>
    request<{ settings: SmtpSettings }>("/api/smtp/settings", patch(input)),
  sendTestEmail: (to: string) => request<{ sent: boolean }>("/api/smtp/test", json({ to })),

  // Alert rules per check and the alert history (routes/alertRules.ts).
  alertRules: (checkId: string) => request<AlertRule[]>(`/api/alert-rules${qs({ checkId })}`),
  createAlertRule: (input: AlertRuleInput & { checkId: string }) => request<AlertRule>("/api/alert-rules", json(input)),
  updateAlertRule: (id: string, input: AlertRuleInput) => request<AlertRule>(`/api/alert-rules/${id}`, patch(input)),
  deleteAlertRule: (id: string) => request<void>(`/api/alert-rules/${id}`, del),
  alertEvents: (params?: AlertEventQuery) => request<AlertEvent[]>(`/api/alert-rules/events${qs(params ?? {})}`),

  // Browser push notifications (routes/push.ts).
  vapidPublicKey: () => request<{ publicKey: string }>("/api/push/vapid-public-key"),
  subscribePush: (subscription: PushSubscriptionJSON) => request<{ ok: true }>("/api/push/subscribe", json(subscription)),

  // Borg backups and restore (routes/backups.ts), and the engine log viewer (routes/logs.ts).
  backupSettings: () => request<{ settings: BackupSettings; borgAvailable: boolean; borgVersion: string | null }>("/api/backups/settings"),
  updateBackupSettings: (input: { repoUrl?: string; passphrase?: string; schedule?: string | null; retentionCount?: number | null }) =>
    request<{ settings: BackupSettings }>("/api/backups/settings", patch(input)),
  backupSshPublicKey: () => request<{ publicKey: string }>("/api/backups/ssh-public-key"),
  backupStatus: () => request<{ borgAvailable: boolean; borgVersion: string | null; currentOperation: CurrentOperation }>("/api/backups/status"),
  backupRuns: () => request<{ runs: BackupRun[] }>("/api/backups/runs"),
  backupArchives: () => request<{ archives: Archive[] }>("/api/backups/archives"),
  runBackup: () => request<{ started: true }>("/api/backups/run", { method: "POST" }),
  restoreBackup: (input: { archiveName: string; confirmArchiveName: string; restoreDb: boolean; restoreConfig: boolean }) => request<{ started: true }>("/api/backups/restore", json(input)),
  logs: (params?: { level?: LogLevel; limit?: number; endpointId?: string }) => request<LogEntry[]>(`/api/logs${qs(params ?? {})}`),

  // Dashboards and their widgets (routes/dashboards.ts).
  dashboards: () => request<Dashboard[]>("/api/dashboards"),
  createDashboard: (name: string) => request<Dashboard>("/api/dashboards", json({ name })),
  renameDashboard: (id: string, name: string) => request<Dashboard>(`/api/dashboards/${id}`, patch({ name })),
  updateDashboardRefresh: (id: string, refreshSeconds: number) => request<Dashboard>(`/api/dashboards/${id}`, patch({ refreshSeconds })),
  deleteDashboard: (id: string) => request<void>(`/api/dashboards/${id}`, del),
  widgets: (dashboardId: string) => request<Widget[]>(`/api/dashboards/${dashboardId}/widgets`),
  createWidget: (dashboardId: string, input: { type: WidgetType; config: Widget["config"]; x: number; y: number; w: number; h: number }) => request<Widget>(`/api/dashboards/${dashboardId}/widgets`, json(input)),
  updateWidget: (widgetId: string, input: Partial<Pick<Widget, "x" | "y" | "w" | "h" | "config">>) => request<Widget>(`/api/dashboards/widgets/${widgetId}`, patch(input)),
  deleteWidget: (widgetId: string) => request<void>(`/api/dashboards/widgets/${widgetId}`, del),

  // Groups and the navigation tree (routes/groups.ts, routes/tree.ts).
  tree: () => request<Tree>("/api/tree"),
  groups: () => request<Group[]>("/api/groups"),
  group: (id: string) => request<GroupDetail>(`/api/groups/${id}`),
  groupFields: () => request<GroupFields>("/api/groups/fields"),
  groupPreview: (target: MemberType, rules: GroupRules) => request<{ total: number; matches: { id: string; name: string }[] }>("/api/groups/preview", json({ target, rules })),
  groupsOf: (type: MemberType, id: string) => request<{ id: string; name: string; kind: "manual" | "filter" }[]>(`/api/groups/of/${type}/${id}`),
  createGroup: (input: { name: string; description?: string | null; kind: "manual" | "filter"; target?: MemberType; rules?: GroupRules; members?: { type: MemberType; id: string }[] }) => request<Group>("/api/groups", json(input)),
  updateGroup: (id: string, input: { name?: string; description?: string | null; target?: MemberType; rules?: GroupRules }) => request<Group>(`/api/groups/${id}`, patch(input)),
  deleteGroup: (id: string) => request<void>(`/api/groups/${id}`, del),
  groupMembers: (id: string, change: { add?: { type: MemberType; id: string }[]; remove?: { type: MemberType; id: string }[] }) =>
    request<{ added: number; removed: number; members: number }>(`/api/groups/${id}/members`, json(change)),

  // Role/security templates for endpoints and suggestions for sites.
  roleTemplates: (endpointId: string) => request<RoleTemplate[]>(`/api/endpoints/${endpointId}/role-templates`),
  applyRoleTemplate: (endpointId: string, templateId: string, opts: { keys?: string[]; alertRule?: AlertRulePayload | null } = {}) => request<{ created: number }>(`/api/endpoints/${endpointId}/role-templates/${encodeURIComponent(templateId)}/apply`, json(opts)),
  siteSuggestions: (siteId: string) => request<SiteSuggestion[]>(`/api/sites/${siteId}/suggestions`),
  applySiteSuggestions: (siteId: string, keys: string[], alertRule?: AlertRulePayload | null) => request<{ created: number }>(`/api/sites/${siteId}/suggestions/apply`, json({ keys, alertRule })),

  // Check templates of any type (routes/templates.ts).
  checkTemplates: () => request<CheckTemplate[]>("/api/templates"),
  learnedTemplates: () => request<LearnedTemplate[]>("/api/templates/learned"),
  createCheckTemplate: (input: { name: string; description?: string | null; items: Omit<CheckTemplateItem, "id">[] | CheckTemplateItem[] }) => request<CheckTemplate>("/api/templates", json(input)),
  updateCheckTemplate: (id: string, input: { name?: string; description?: string | null; items?: CheckTemplateItem[] }) => request<CheckTemplate>(`/api/templates/${encodeURIComponent(id)}`, patch(input)),
  copyCheckTemplate: (id: string, name?: string) => request<CheckTemplate>(`/api/templates/${encodeURIComponent(id)}/copy`, json({ name })),
  deleteCheckTemplate: (id: string) => request<void>(`/api/templates/${encodeURIComponent(id)}`, del),
  templateFromEndpoint: (input: { endpointId: string; name: string; description?: string | null; checkIds?: string[] }) => request<{ template: CheckTemplate; skipped: { name: string; reason: string }[] }>("/api/templates/from-endpoint", json(input)),
  templateFromChecks: (input: { checkIds: string[]; name: string; description?: string | null }) => request<{ template: CheckTemplate; skipped: { name: string; reason: string }[] }>("/api/templates/from-checks", json(input)),
  addChecksToTemplate: (id: string, checkIds: string[]) => request<{ template: CheckTemplate; added: number; skipped: { name: string; reason: string }[] }>(`/api/templates/${encodeURIComponent(id)}/add-checks`, json({ checkIds })),
  applyCheckTemplate: (id: string, input: { targets: ({ endpointId: string } | { siteId: string })[]; itemIds?: string[]; alertRule?: AlertRulePayload | null }) => request<TemplateApplyResult>(`/api/templates/${encodeURIComponent(id)}/apply`, json(input)),
  // SNMP templates (routes/snmpTemplates.ts).
  snmpTemplates: () => request<SnmpTemplate[]>("/api/snmp-templates"),
  createSnmpTemplate: (input: Omit<SnmpTemplate, "id" | "builtIn">) => request<SnmpTemplate>("/api/snmp-templates", json(input)),
  updateSnmpTemplate: (id: string, input: Partial<Omit<SnmpTemplate, "id" | "builtIn">>) => request<SnmpTemplate>(`/api/snmp-templates/${encodeURIComponent(id)}`, patch(input)),
  deleteSnmpTemplate: (id: string) => request<void>(`/api/snmp-templates/${encodeURIComponent(id)}`, del),
  applySnmpTemplate: (id: string, input: { siteId: string; endpointId?: string | null; device: Record<string, unknown>; namePrefix?: string; intervalSeconds?: number; items?: number[]; alertRule?: AlertRulePayload | null }) =>
    request<{ created: { id: string; name: string }[] }>(`/api/snmp-templates/${encodeURIComponent(id)}/apply`, json(input)),

  // Reusable exclusion lists (routes/exclusions.ts), and what one check ignores.
  exclusionKinds: () => request<ExclusionKind[]>("/api/exclusion-lists/kinds"),
  exclusionLists: () => request<ExclusionList[]>("/api/exclusion-lists"),
  createExclusionList: (input: Partial<Omit<ExclusionList, "items">> & { items?: string[] | string }) => request<ExclusionList>("/api/exclusion-lists", json(input)),
  updateExclusionList: (id: string, input: Partial<Omit<ExclusionList, "items">> & { items?: string[] | string }) => request<ExclusionList>(`/api/exclusion-lists/${id}`, patch(input)),
  deleteExclusionList: (id: string) => request<void>(`/api/exclusion-lists/${id}`, del),
  checkExclusions: (checkId: string) => request<ExclusionItem[]>(`/api/checks/${checkId}/exclusions`),

  // Maintenance windows (routes/maintenance.ts).
  maintenance: () => request<MaintenanceWindow[]>("/api/maintenance"),
  createMaintenance: (input: Partial<MaintenanceWindow>) => request<MaintenanceWindow>("/api/maintenance", json(input)),
  updateMaintenance: (id: string, input: Partial<MaintenanceWindow>) => request<MaintenanceWindow>(`/api/maintenance/${id}`, patch(input)),
  endMaintenance: (id: string) => request<MaintenanceWindow>(`/api/maintenance/${id}/end`, { method: "POST" }),
  deleteMaintenance: (id: string) => request<void>(`/api/maintenance/${id}`, del),

  // Status pages: managing them (routes/statusPages.ts) and the public view
  // (routes/public.ts). The public view sends the visitor's time zone so each
  // daily uptime bar covers the visitor's own calendar day.
  statusPages: () => request<StatusPage[]>("/api/status-pages"),
  createStatusPage: (input: Partial<StatusPage>) => request<StatusPage>("/api/status-pages", json(input)),
  updateStatusPage: (id: string, input: Partial<StatusPage>) => request<StatusPage>(`/api/status-pages/${id}`, patch(input)),
  deleteStatusPage: (id: string) => request<void>(`/api/status-pages/${id}`, del),
  publicStatus: (slug: string) => request<PublicStatus>(`/api/public/status/${encodeURIComponent(slug)}${qs({ tz: browserTimeZone() })}`),

  // Reports, received events (syslog/traps), top talkers and discovery (routes/insights.ts).

  slaReport: (days: number, siteId?: string) => request<{ days: number; checks: SlaRow[] }>(`/api/insights/reports/sla${qs({ days, siteId })}`),
  // Fetched as a blob (not a plain link) so the session cookie travels with
  // it in the dev setup, where the API is on a different origin.
  slaCsv: async (days: number, siteId?: string) => {
    const res = await fetch(`${transport.baseUrl}/api/insights/reports/sla${qs({ days, siteId, format: "csv" })}`, { credentials: "include", headers: authHeaders() });
    if (!res.ok) throw new ApiError(res.status, "CSV export failed");
    return res.blob();
  },
  events: (params: { source?: string; sourceIp?: string; q?: string; maxSeverity?: string; site?: string; limit?: number }) => request<EventRow[]>(`/api/insights/events${qs(params)}`),
  topFlows: (params: { minutes: number; by: string; exporter?: string; site?: string; limit?: number }) => request<FlowRow[]>(`/api/insights/flows/top${qs(params)}`),
  flowExporters: () => request<{ exporter: string; last: string }[]>("/api/insights/flows/exporters"),
  discoveryScans: () => request<DiscoveryScan[]>("/api/insights/discovery/scans"),
  discoveryScan: (id: string) => request<DiscoveryScan>(`/api/insights/discovery/scans/${id}`),
  startDiscovery: (cidr: string, community?: string, siteId?: string) => request<DiscoveryScan>("/api/insights/discovery/scans", json({ cidr, community, siteId })),
  addDiscovered: (scanId: string, input: { siteId: string; alertRule?: AlertRulePayload | null; devices: { ip: string; name?: string; mac?: string | null; createEndpoint: boolean; checks: SuggestedCheck[] }[] }) =>
    request<{ endpointsCreated: number; checksCreated: number }>(`/api/insights/discovery/scans/${scanId}/add`, json(input)),
};
