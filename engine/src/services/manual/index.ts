// "Run this check by hand": turns one check's type and settings into
// ready-to-paste scripts for Linux, macOS and Windows that do what the check
// does, with every setting applied, and print UP / WARN / DOWN the same way.
// Used by GET /api/checks/:id/manual (routes/checks.ts), shown on the check
// page behind a "Run it yourself" button, and by the generated reference
// docs/manual-checks.md (scripts/manual-checks-doc.ts).
//
// Security: the scripts never contain a stored password, token or key —
// each one is asked for when the script runs (script.ts). Every setting is
// quoted for the shell it's pasted into, so a setting can't run commands of
// its own on the machine of whoever pastes the script.

import { type Cfg, type Os, type Recipe, assemble, thresholdLines } from "./script.js";
import { WEB_RECIPES } from "./recipesWeb.js";
import { NET_RECIPES } from "./recipesNet.js";
import { APP_RECIPES } from "./recipesApps.js";
import { SNMP_RECIPES } from "./recipesSnmp.js";
import { INFRA_RECIPES } from "./recipesInfra.js";
import { AGENT_RECIPES } from "./recipesAgent.js";
import { HOST_RECIPES, PUSH_RECIPES } from "./recipesHost.js";
import { deleteOwn, own } from "../../lib/own.js";

export type ManualScripts = {
  type: string;
  // Where the check really runs, so the script is run in the same place.
  runOn: string;
  // The system to show first: the one that runs the check, when known.
  preferred: Os;
  scripts: Record<Os, { script: string } | { unavailable: string }>;
  needs: Partial<Record<Os, string>>;
  notes: string[];
  // Names of the secrets the scripts ask for (never their values).
  asks: string[];
};

export type ManualInput = {
  type: string;
  name: string;
  typeLabel: string;
  config: Cfg;
  runOn: string;
  preferred: Os;
  // Heartbeat / push value checks: the check's push URL (the same one its
  // page shows), which the script calls.
  pushUrl?: string | null;
  generatedAt?: Date;
};

const RECIPES: Record<string, (c: Cfg) => Recipe> = {
  ...WEB_RECIPES,
  ...NET_RECIPES,
  ...APP_RECIPES,
  ...SNMP_RECIPES,
  ...INFRA_RECIPES,
  ...AGENT_RECIPES,
  ...HOST_RECIPES,
};

// Settings whose value is one of a fixed list of choices in the check form
// (protocol, metric, target, severity…). Recipes use these to pick a code
// path and show them in comments and messages, so — because the API accepts
// any text, not just the form's choices — each is checked to be a plain
// token first: letters, digits and _ . , : - only (a list setting may hold
// several). Anything else is dropped and the recipe uses its default, so a
// crafted choice like "smtp$(touch x)" or one with a line break can never
// reach a script.
const CHOICE_KEYS = [
  "protocol", "engine", "metric", "aggregation", "aggregate", "kind", "app", "version", "securityLevel", "authProtocol", "privProtocol",
  "preset", "mode", "valueType", "unmappedStatus", "textMatch", "textStatus", "target", "measure", "what", "expectState", "expectMode",
  "alertMatchMode", "driver", "tool", "failOn", "priority", "levels", "events", "watch", "sources", "recordType", "method", "jsonOperator",
  "severity", "changeSeverity", "operDownSeverity", "expectSeverity", "adminSeverity", "unexpectedSeverity", "maxSeverity", "eolStatus",
  "warnAt", "downAt", "field", "direction", "seasonality",
];
const TOKEN = /^[A-Za-z0-9_.,:-]*$/;

/**
 * The settings with every choice setting that isn't a plain token removed
 * (see CHOICE_KEYS). Other settings are untouched: they reach scripts only
 * through the shell quoting in script.ts.
 */
export function cleanChoices(config: Cfg): Cfg {
  const out: Cfg = { ...config };
  for (const k of CHOICE_KEYS) {
    if (!Object.hasOwn(out, k)) continue;
    const v = own(out, k);
    const ok = Array.isArray(v) ? v.every((x) => typeof x === "string" && TOKEN.test(x)) : typeof v === "string" ? TOKEN.test(v) : typeof v === "number" || typeof v === "boolean" || v == null;
    if (!ok) deleteOwn(out, k);
  }
  return out;
}

/** Every check type that has a by-hand entry (some only explain why there's no script). */
export const MANUAL_TYPES = (): string[] => [...Object.keys(RECIPES), ...Object.keys(PUSH_RECIPES)];

/**
 * The by-hand scripts for one check.
 *
 * @param input the check's type, name, settings (secrets may be masked or
 *   missing — they're never used) and where it runs
 * @returns the scripts per system, or null for a type without a recipe
 */
export function manualScripts(input: ManualInput): ManualScripts | null {
  const pushRecipe = own(PUSH_RECIPES, input.type);
  const recipe = own(RECIPES, input.type);
  if (!recipe && !pushRecipe) return null;
  const config = cleanChoices(input.config ?? {});
  const r = pushRecipe ? pushRecipe(config, input.pushUrl ?? undefined) : recipe!(config);
  return {
    type: input.type,
    runOn: input.runOn,
    preferred: input.preferred,
    scripts: assemble(r, config, { name: input.name, typeLabel: input.typeLabel, runOn: input.runOn, generatedAt: input.generatedAt ?? new Date() }),
    needs: r.needs ?? {},
    notes: r.notes ?? [],
    asks: (r.secrets ?? []).map((s) => s.prompt),
  };
}

/**
 * Just the check-specific part of each system's script — the recipe's own
 * lines and the threshold rules, without the shared helpers and wrapper —
 * for the generated reference (doc.ts), where the helpers are explained once.
 *
 * @returns the lines per system (null = not available there, with why), or
 *   null for a type without an entry
 */
export function manualOutline(type: string, config: Cfg, pushUrl?: string) {
  const pushRecipe = own(PUSH_RECIPES, type);
  const recipe = own(RECIPES, type);
  if (!recipe && !pushRecipe) return null;
  const clean = cleanChoices(config);
  const r = pushRecipe ? pushRecipe(clean, pushUrl) : recipe!(clean);
  const th = thresholdLines(clean, r);
  const lines = (body: string[] | null | undefined, extra: string[]) => (body ? [...body, ...extra] : null);
  return {
    linux: lines(r.bash, th.bash),
    macos: lines(r.mac === undefined ? r.bash : r.mac, th.bash),
    windows: lines(r.ps, th.ps),
    why: r.why ?? {},
    needs: r.needs ?? {},
    notes: r.notes ?? [],
    asks: (r.secrets ?? []).map((s) => s.prompt),
  };
}
