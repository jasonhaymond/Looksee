// The "Used by" dialog on the Channels page (/channels): every alert rule,
// security notification setting and watchdog agent that sends to one channel,
// with checkboxes to move or copy the chosen ones to another channel (for
// example from an email channel to Notifications) in one step.
//
// Reads GET /api/channels/:id/usage and sends POST /api/channels/:id/move
// (engine routes/channels.ts → services/channelUsage.ts). The engine checks
// that every chosen item really uses this channel, so the dialog can't change
// anything else. "use client" makes this a React component that runs in the
// browser.

"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { api, type Channel, type ChannelUsage } from "../lib/api";
import { typeLabel } from "../lib/checkTypes";
import { Button, Label, Modal, inputClass } from "./ui";
import { CHANNEL_TYPE_LABEL } from "./ChannelConfigFields";
import { own } from "../lib/own";

// Channel types a watchdog agent can deliver itself (mirrors the engine's
// WATCHDOG_CHANNEL_TYPES); the engine leaves watchdogs alone for other types.
const WATCHDOG_TYPES = ["telegram", "slack", "teams", "webhook"];

/** A channel's name with its type, e.g. "Ops Slack (Slack)", for pickers. */
const channelLabel = (c: Channel) => `${c.name} (${own(CHANNEL_TYPE_LABEL, c.type) ?? c.type})${c.enabled ? "" : " — disabled"}`;

/**
 * The dialog itself.
 *
 * @param channel the channel whose uses are shown
 * @param channels every channel (the move/copy target is picked from these)
 * @param onClose closes the dialog
 * @param onChanged called after a move/copy so the page reloads its counts
 * @param toast shows a short message at the bottom of the page
 */
export function ChannelUsageDialog({
  channel,
  channels,
  onClose,
  onChanged,
  toast,
}: {
  channel: Channel;
  channels: Channel[];
  onClose: () => void;
  onChanged: () => void;
  toast: (m: string, k?: "info" | "error") => void;
}) {
  const [usage, setUsage] = useState<ChannelUsage | null>(null);
  const [error, setError] = useState<string | null>(null);
  // What's ticked: alert-rule link IDs, the security setting, watchdog endpoint IDs.
  const [links, setLinks] = useState<Set<string>>(new Set());
  const [security, setSecurity] = useState(false);
  const [dogs, setDogs] = useState<Set<string>>(new Set());
  const [to, setTo] = useState("");
  const [mode, setMode] = useState<"move" | "copy">("move");
  const [busy, setBusy] = useState(false);

  /** Loads the uses and ticks nothing (the user chooses what to move). */
  const load = () =>
    api
      .channelUsage(channel.id)
      .then((u) => {
        setUsage(u);
        setLinks(new Set());
        setSecurity(false);
        setDogs(new Set());
      })
      .catch((err) => setError(err instanceof Error ? err.message : "Couldn't load"));

  useEffect(() => {
    load();
    // Reload only when a different channel is opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channel.id]);

  // Alert rules grouped by site, so a long list reads like the rest of Looksee.
  const bySite = useMemo(() => {
    const groups = new Map<string, { siteName: string; rows: ChannelUsage["rules"] }>();
    for (const r of usage?.rules ?? []) {
      const g = groups.get(r.siteId) ?? { siteName: r.siteName, rows: [] };
      g.rows.push(r);
      groups.set(r.siteId, g);
    }
    return [...groups.entries()];
  }, [usage]);

  const targets = channels.filter((c) => c.id !== channel.id);
  const target = targets.find((c) => c.id === to);
  const total = (usage?.rules.length ?? 0) + (usage?.security ? 1 : 0) + (usage?.watchdogs.length ?? 0);
  const chosen = links.size + (security ? 1 : 0) + dogs.size;
  const allChosen = total > 0 && chosen === total;
  // Ticked watchdogs that won't move because the target type can't be sent by an agent.
  const dogsBlocked = Boolean(target && dogs.size && !WATCHDOG_TYPES.includes(target.type));

  /** Ticks or unticks one ID in a set held in state. */
  const flip = (set: Set<string>, id: string, apply: (s: Set<string>) => void) => {
    const next = new Set(set);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    apply(next);
  };

  /** Ticks everything, or nothing when everything is already ticked. */
  const toggleAll = () => {
    if (!usage) return;
    setLinks(allChosen ? new Set() : new Set(usage.rules.map((r) => r.linkId)));
    setSecurity(!allChosen && usage.security);
    setDogs(allChosen ? new Set() : new Set(usage.watchdogs.map((w) => w.endpointId)));
  };

  /** Sends the move/copy after a plain-language confirmation. */
  async function run() {
    if (!target || !chosen) return;
    const verb = mode === "move" ? "Move" : "Copy";
    const what = mode === "move" ? `They will stop sending to “${channel.name}”.` : `They will keep sending to “${channel.name}” as well.`;
    if (!confirm(`${verb} ${chosen} item${chosen === 1 ? "" : "s"} to “${target.name}”? ${what}`)) return;
    setBusy(true);
    try {
      const r = await api.moveChannelUses(channel.id, { to: target.id, mode, linkIds: [...links], security, watchdogEndpointIds: [...dogs] });
      // Say exactly what happened, including anything that couldn't move.
      const parts = [
        r.rules ? `${r.rules} alert rule${r.rules === 1 ? "" : "s"}` : "",
        r.security ? "security notifications" : "",
        r.watchdogs ? `${r.watchdogs} watchdog${r.watchdogs === 1 ? "" : "s"}` : "",
      ].filter(Boolean);
      const notes = [
        r.alreadyHadTarget ? `${r.alreadyHadTarget} already used “${target.name}”` : "",
        r.securitySkipped ? "security notifications left as is (they're emailed to the Security page's address, not through email channels)" : "",
        r.watchdogsSkipped ? `${r.watchdogsSkipped} watchdog${r.watchdogsSkipped === 1 ? "" : "s"} left as is (agents can't send ${own(CHANNEL_TYPE_LABEL, target.type) ?? target.type})` : "",
      ].filter(Boolean);
      toast(`${mode === "move" ? "Moved" : "Copied"} ${parts.join(", ") || "nothing"} to “${target.name}”.${notes.length ? ` ${notes.join("; ")}.` : ""}`);
      onChanged();
      await load();
    } catch (err) {
      toast(err instanceof Error ? err.message : "That didn't work", "error");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={`Used by — ${channel.name}`} onClose={onClose} wide>
      <div className="space-y-3 text-sm">
        {error && <p className="text-[var(--down)]">{error}</p>}
        {!usage && !error && <p className="text-[var(--muted)]">Loading…</p>}
        {usage && total === 0 && <p className="text-[var(--muted)]">Nothing sends to this channel yet. Add it to a check&apos;s alert rule, the Security page or a watchdog.</p>}
        {usage && total > 0 && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-[var(--muted)]">
                {usage.rules.length} alert rule{usage.rules.length === 1 ? "" : "s"}
                {usage.security ? " · security notifications" : ""}
                {usage.watchdogs.length ? ` · ${usage.watchdogs.length} watchdog${usage.watchdogs.length === 1 ? "" : "s"}` : ""}
              </span>
              <Button variant="ghost" className="!px-0 text-xs underline" onClick={toggleAll}>
                {allChosen ? "Clear selection" : "Select all"}
              </Button>
            </div>
            <div className="max-h-[45vh] space-y-3 overflow-y-auto rounded-md border border-[var(--border)] p-2">
              {bySite.map(([siteId, g]) => (
                <div key={siteId}>
                  <div className="mb-1 text-xs font-medium text-[var(--muted)]">{g.siteName}</div>
                  <ul className="space-y-1">
                    {g.rows.map((r) => (
                      <li key={r.linkId} className="flex items-start gap-2">
                        <input type="checkbox" aria-label={`Choose ${r.checkName}`} className="mt-1" checked={links.has(r.linkId)} onChange={() => flip(links, r.linkId, setLinks)} />
                        <span className="min-w-0">
                          <Link href={`/checks/${r.checkId}`} className="font-medium underline-offset-2 hover:underline">
                            {r.checkName}
                          </Link>
                          <span className="block text-xs text-[var(--muted)]">
                            {[r.endpointName, typeLabel(r.checkType), r.triggerOn === "warn" ? "on warning or down" : "on down", r.escalation ? "escalation only" : "", r.ruleEnabled ? "" : "rule off"].filter(Boolean).join(" · ")}
                          </span>
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
              {usage.security && (
                <div>
                  <div className="mb-1 text-xs font-medium text-[var(--muted)]">Security</div>
                  <label className="flex items-start gap-2">
                    <input type="checkbox" className="mt-1" checked={security} onChange={() => setSecurity(!security)} />
                    <span>
                      <Link href="/security" className="font-medium underline-offset-2 hover:underline">
                        Security notifications
                      </Link>
                      <span className="block text-xs text-[var(--muted)]">Sign-in alerts, blocks and scans (Security page)</span>
                    </span>
                  </label>
                </div>
              )}
              {usage.watchdogs.length > 0 && (
                <div>
                  <div className="mb-1 text-xs font-medium text-[var(--muted)]">Watchdog agents</div>
                  <ul className="space-y-1">
                    {usage.watchdogs.map((w) => (
                      <li key={w.endpointId} className="flex items-start gap-2">
                        <input type="checkbox" aria-label={`Choose watchdog ${w.endpointName}`} className="mt-1" checked={dogs.has(w.endpointId)} onChange={() => flip(dogs, w.endpointId, setDogs)} />
                        <Link href="/watchdog" className="font-medium underline-offset-2 hover:underline">
                          {w.endpointName}
                        </Link>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            <div className="grid gap-2 sm:grid-cols-[1fr_auto]">
              <Label label="Send the chosen items to">
                <select value={to} onChange={(e) => setTo(e.target.value)} className={inputClass}>
                  <option value="">Choose a channel…</option>
                  {targets.map((c) => (
                    <option key={c.id} value={c.id}>
                      {channelLabel(c)}
                    </option>
                  ))}
                </select>
              </Label>
              <fieldset className="flex items-end gap-3 pb-1.5 text-sm">
                <label className="inline-flex items-center gap-1">
                  <input type="radio" name="mode" checked={mode === "move"} onChange={() => setMode("move")} /> Move
                </label>
                <label className="inline-flex items-center gap-1">
                  <input type="radio" name="mode" checked={mode === "copy"} onChange={() => setMode("copy")} /> Copy (keep this one too)
                </label>
              </fieldset>
            </div>
            {target && !target.enabled && <p className="text-xs text-[var(--warn)]">“{target.name}” is disabled, so nothing will be sent through it until it&apos;s turned on.</p>}
            {target && security && target.type === "email" && <p className="text-xs text-[var(--warn)]">Security notifications don&apos;t go through email channels (they&apos;re emailed to the address on the Security page), so they&apos;ll stay on “{channel.name}”.</p>}
            {dogsBlocked && <p className="text-xs text-[var(--warn)]">Watchdog agents can only post to Telegram, Slack, Teams or webhook channels, so the chosen watchdogs will stay on “{channel.name}”.</p>}
            {!targets.length && <p className="text-xs text-[var(--muted)]">Add another channel first, then come back to move these to it.</p>}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={onClose}>
                Close
              </Button>
              <Button variant="primary" disabled={busy || !target || !chosen} onClick={run}>
                {mode === "move" ? "Move" : "Copy"}
                {chosen ? ` ${chosen} ${chosen === 1 ? "item" : "items"}` : ""}
              </Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
