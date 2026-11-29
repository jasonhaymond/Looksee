// Placeholders in check names and settings: {{endpoint}} (the device's name;
// {{host}} is its pre-5.0 spelling), {{address}} (its hostname or IP) and
// {{site}} (the site's name), filled in per target. Used when one form
// creates the same check on several endpoints (routes/checks.ts, batch) and
// when a check template is applied (services/checkTemplates.ts).
//
// Plain text substitution only: the values are endpoint and site names the
// signed-in user already sees, and the result is stored as check settings
// exactly like a hand-typed value. Nothing here is run as code or a regex.

import { own } from "./own.js";

/** The values placeholders are filled in with, keyed by placeholder name. */
export type PlaceholderVars = { endpoint: string; host: string; address: string; site: string };

// Matches {{endpoint}}, {{ address }}, {{site}} or {{host}} (spaces inside
// the braces allowed), e.g. "https://{{address}}/" → "address".
const PLACEHOLDER = /\{\{\s*(host|address|endpoint|site)\s*\}\}/g;

/**
 * Fills placeholders in a string, or in every string inside an array or
 * object (recursively). Other values are returned unchanged.
 *
 * @param value a name, a setting, or a whole config object
 * @param vars what each placeholder becomes (missing ones become "")
 * @returns a copy with placeholders replaced
 */
export function fillPlaceholders<T>(value: T, vars: Record<string, string>): T {
  if (typeof value === "string") return value.replace(PLACEHOLDER, (_m, k: string) => own(vars, k) ?? "") as T;
  if (Array.isArray(value)) return value.map((v) => fillPlaceholders(v, vars)) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillPlaceholders(v, vars)])) as T;
  return value;
}

// The same pattern without the "g" flag, for a yes/no test (a "g" regex
// remembers its last position between calls).
const ANY_PLACEHOLDER = /\{\{\s*(host|address|endpoint|site)\s*\}\}/;

/** Whether a string contains any placeholder. */
export const hasPlaceholder = (s: string) => ANY_PLACEHOLDER.test(s);
