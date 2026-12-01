// "Run it yourself": a hidden-by-default panel that shows a ready-to-paste
// script repeating this check by hand — Linux, macOS or Windows — with every
// setting of the check applied, and a Copy button.
//
// Where this sits: on a check's page (app/checks/[id]/page.tsx) and in the
// inline check detail on the Checks list (CheckDetail.tsx). The scripts come
// from the engine (GET /api/checks/:id/manual → services/manual), fetched
// only when the panel is opened.
//
// Security: the scripts never contain a stored password, token or key — the
// engine builds them from the check's masked settings, and each script asks
// for its secrets when it runs ("Asks for" lists them). The script is shown
// as text inside <pre> (React escapes it), never as HTML.
//
// "use client" makes this a React component that runs in the browser;
// useState holds what's on screen and re-draws when it changes.

"use client";

import { useState } from "react";
import { api, type ManualScripts } from "../lib/api";
import { own } from "../lib/own";

type Os = "linux" | "macos" | "windows";
const OS_LABEL: Record<Os, string> = { linux: "Linux", macos: "macOS", windows: "Windows" };

/**
 * The "Run it yourself" button and panel for one check.
 *
 * @param checkId the check whose scripts to show
 */
export function RunItYourself({ checkId }: { checkId: string }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<ManualScripts | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [os, setOs] = useState<Os | null>(null);
  const [copied, setCopied] = useState(false);

  // Opens the panel, fetching the scripts the first time (they're built from
  // the check's current settings, so re-opening after an edit refetches).
  async function toggle() {
    if (open) {
      setOpen(false);
      return;
    }
    setOpen(true);
    setError(null);
    try {
      const d = await api.checkManual(checkId);
      setData(d);
      if (d.available) setOs(d.preferred);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const ready = data && data.available ? data : null;
  const current = ready && os ? own(ready.scripts, os) : null;
  const script = current && "script" in current ? current.script : null;

  return (
    <div className="text-xs">
      <button type="button" onClick={toggle} aria-expanded={open} className="rounded border border-[var(--border)] px-2 py-0.5 text-[var(--muted)] hover:text-[var(--text)]">
        {open ? "Hide" : "Run it yourself"} <span aria-hidden>{open ? "▴" : "▾"}</span>
      </button>
      {open && (
        <div className="mt-2 space-y-2 rounded-md border border-[var(--border)] p-2">
          {error && <p className="text-[var(--down)]">Couldn&apos;t load the scripts: {error}</p>}
          {!error && !data && <p className="text-[var(--muted)]">Loading…</p>}
          {data && !data.available && <p className="text-[var(--muted)]">There&apos;s no by-hand version of this kind of check.</p>}
          {ready && (
            <>
              <p className="text-[var(--muted)]">
                A script that does what this check does, with all its settings. It prints UP, WARN or DOWN and why, and exits 0 / 1 / 2.{" "}
                <a className="underline" href={`/help/manual-checks#${ready.type}`} target="_blank" rel="noreferrer">
                  More about these scripts
                </a>
              </p>
              {/* One tab per system; the one the check runs on is picked first. */}
              <div role="tablist" aria-label="System" className="flex flex-wrap gap-1">
                {(["linux", "macos", "windows"] as const).map((o) => (
                  <button
                    key={o}
                    type="button"
                    role="tab"
                    aria-selected={os === o}
                    onClick={() => {
                      setOs(o);
                      setCopied(false);
                    }}
                    className={`rounded-full border px-3 py-0.5 ${os === o ? "border-[var(--accent)] bg-[var(--accent)]/15 text-[var(--text)]" : "border-[var(--border)] text-[var(--muted)] hover:text-[var(--text)]"}`}
                  >
                    {own(OS_LABEL, o)}
                    {"unavailable" in own(ready.scripts, o)! ? " —" : ""}
                  </button>
                ))}
              </div>
              <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5">
                <dt className="text-[var(--muted)]">Run it on</dt>
                <dd className="break-words">{ready.runOn}</dd>
                {os && own(ready.needs, os) && (
                  <>
                    <dt className="text-[var(--muted)]">Needs</dt>
                    <dd className="break-words">{own(ready.needs, os)}</dd>
                  </>
                )}
                {ready.asks.length > 0 && (
                  <>
                    <dt className="text-[var(--muted)]">Asks for</dt>
                    <dd className="break-words">{ready.asks.join(", ")} — typed when it runs (or set as an environment variable), never stored in the script</dd>
                  </>
                )}
              </dl>
              {ready.notes.length > 0 && (
                <ul className="list-disc space-y-0.5 pl-4 text-[var(--muted)]">
                  {ready.notes.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                </ul>
              )}
              {current && "unavailable" in current && <p className="rounded bg-[var(--code-bg)] p-2">{current.unavailable}</p>}
              {script && (
                <div className="relative">
                  <button
                    type="button"
                    onClick={async () => {
                      await navigator.clipboard.writeText(script);
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1500);
                    }}
                    className="absolute right-1 top-1 rounded border border-[var(--border)] bg-[var(--panel)] px-2 py-0.5 text-[10px] text-[var(--muted)] hover:text-[var(--text)]"
                  >
                    {copied ? "Copied" : "Copy"}
                  </button>
                  <pre className="max-h-96 overflow-auto rounded bg-[var(--code-bg)] p-2 pr-14 text-[11px] leading-snug" aria-label={`${own(OS_LABEL, os!)} script`}>
                    <code>{script}</code>
                  </pre>
                  <p className="mt-1 text-[var(--muted)]">
                    {os === "windows" ? "Paste into PowerShell (5.1 or 7), or save as check.ps1." : "Paste into a terminal, or save the part between the cat <<'…' lines as check.sh and run: bash check.sh"}
                  </p>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
