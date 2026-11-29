// Dialogs for check templates, shared by the Templates page, a check's own
// page and panel, the Checks page's Actions menu and the endpoint panel:
//   - AddToTemplateDialog / AddToTemplateButton: put existing checks into a
//     new template or one of yours;
//   - ApplyTemplateDialog: create a template's checks on endpoints or sites;
//   - SaveChecksAsTemplateDialog: save an endpoint's checks as a template.
//
// Where this sits: every call goes to the engine's /api/templates routes
// (engine/src/routes/templates.ts). The engine copies checks' settings —
// including any credentials — on its side, so secrets never pass through
// the browser; template items come back with credentials masked.
//
// "use client" makes these React components that run in the browser.

"use client";

import { useEffect, useMemo, useState } from "react";
import {
  api,
  type Channel,
  type Check,
  type CheckTemplate,
  type CheckTemplateItem,
  type Endpoint,
  type Site,
  type TemplateApplyResult,
} from "../lib/api";
import { typeLabel } from "../lib/checkTypes";
import {
  AlertOptions,
  Button,
  Label,
  Modal,
  MultiPicker,
  alertRulePayload,
  emptyAlertOptions,
  inputClass,
  type AlertOptionsValue,
} from "./ui";

/**
 * One short line saying what a template item watches, e.g.
 * "Endpoint metric · cpu.percent · warn > 85" or "Website (HTTP) · https://{{address}}/".
 */
export function describeTemplateItem(
  i: Pick<CheckTemplateItem, "type" | "config" | "intervalSeconds">,
): string {
  const c = i.config;
  // The setting that best says what's watched, whichever this type has.
  const what = [
    c.metric,
    c.url,
    c.host,
    c.hostname,
    c.domain,
    c.serviceName,
    c.processName,
    c.logName && `${c.logName}${c.eventIds ? ` ${c.eventIds}` : ""}`,
    c.path,
    c.unit,
    c.taskName,
    c.container,
  ].find((v) => typeof v === "string" && v);
  const limits = [
    c.warnAbove != null && `warn > ${c.warnAbove}`,
    c.criticalAbove != null && `critical > ${c.criticalAbove}`,
    c.warnBelow != null && `warn < ${c.warnBelow}`,
    c.criticalBelow != null && `critical < ${c.criticalBelow}`,
  ]
    .filter(Boolean)
    .join(", ");
  return [
    typeLabel(i.type),
    what,
    limits,
    i.intervalSeconds && i.intervalSeconds !== 60
      ? `every ${i.intervalSeconds >= 3600 ? `${i.intervalSeconds / 3600} h` : `${i.intervalSeconds} s`}`
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** A list of "check — reason" lines for checks that were left out. */
function Skipped({ list }: { list: { name: string; reason: string }[] }) {
  if (!list.length) return null;
  return (
    <ul className="mt-1 space-y-0.5 pl-4 text-xs text-[var(--muted)]">
      {list.map((s, n) => (
        <li key={n}>
          {s.name} — {s.reason}
        </li>
      ))}
    </ul>
  );
}

/**
 * Puts existing checks into a template: a new one (named here) or one of
 * your own. Each check's endpoint name and address become placeholders, so
 * the template works on other endpoints.
 *
 * @param checkIds the checks to add
 * @param onDone called with a short message once saved
 */
export function AddToTemplateDialog({
  checkIds,
  onClose,
  onDone,
}: {
  checkIds: string[];
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const [templates, setTemplates] = useState<CheckTemplate[] | null>(null);
  // "" = a new template; otherwise the ID of one of yours.
  const [target, setTarget] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [skipped, setSkipped] = useState<
    { name: string; reason: string }[] | null
  >(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api
      .checkTemplates()
      .then((list) => setTemplates(list.filter((t) => t.kind === "custom")));
  }, []);

  async function save() {
    setError(null);
    setBusy(true);
    try {
      const r = target
        ? await api.addChecksToTemplate(target, checkIds)
        : await api.templateFromChecks({ checkIds, name: name.trim() });
      const label = target
        ? templates?.find((t) => t.id === target)?.name
        : r.template.name;
      const count = "added" in r ? r.added : r.template.items.length;
      // Show what was left out before closing, so it isn't missed.
      if (r.skipped.length) setSkipped(r.skipped);
      else
        onDone(
          `${count} check(s) ${target ? "added to" : "saved as"} “${label}”.`,
        );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={`Add ${checkIds.length === 1 ? "this check" : `${checkIds.length} checks`} to a template`}
      onClose={onClose}
    >
      <div className="space-y-3 text-sm">
        {skipped ? (
          <>
            <p>Saved. These were left out:</p>
            <Skipped list={skipped} />
            <div className="flex justify-end">
              <Button
                variant="primary"
                onClick={() => onDone("Template saved.")}
              >
                Done
              </Button>
            </div>
          </>
        ) : (
          <>
            <Label label="Template">
              <select
                value={target}
                onChange={(e) => setTarget(e.target.value)}
                className={inputClass}
                disabled={!templates}
              >
                <option value="">A new template…</option>
                {(templates ?? []).map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name} ({t.items.length} check
                    {t.items.length === 1 ? "" : "s"})
                  </option>
                ))}
              </select>
            </Label>
            {!target && (
              <Label label="New template's name *">
                <input
                  autoFocus
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Web servers"
                  className={inputClass}
                />
              </Label>
            )}
            <p className="text-xs text-[var(--muted)]">
              The check is copied into the template with its settings and
              thresholds. Its endpoint&apos;s name and address become{" "}
              {"{{endpoint}}"} and {"{{address}}"}, so the template works on any
              endpoint. The check itself doesn&apos;t change. Built-in templates
              can&apos;t be changed; copy one on the Templates page first.
            </p>
            {error && <p className="text-[var(--down)]">{error}</p>}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={onClose}>
                Cancel
              </Button>
              <Button
                variant="primary"
                onClick={save}
                disabled={busy || (!target && !name.trim())}
              >
                {busy
                  ? "Saving…"
                  : target
                    ? "Add to template"
                    : "Create template"}
              </Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

/** A button that opens AddToTemplateDialog for the given checks, with its own confirmation message. */
export function AddToTemplateButton({
  checkIds,
  className,
}: {
  checkIds: string[];
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  return (
    <>
      <Button
        className={className}
        onClick={() => (setMessage(null), setOpen(true))}
      >
        Add to template…
      </Button>
      {message && (
        <span className="self-center text-xs text-[var(--muted)]">
          {message}
        </span>
      )}
      {open && (
        <AddToTemplateDialog
          checkIds={checkIds}
          onClose={() => setOpen(false)}
          onDone={(m) => (setOpen(false), setMessage(m))}
        />
      )}
    </>
  );
}

/**
 * Applies a template: pick endpoints (and, when the template allows it,
 * sites), which checks, and optionally an alert rule for every check made.
 * Afterwards it shows what was created and skipped on each target.
 *
 * @param template the template (role templates have no item list to pick from)
 * @param endpointId pre-selects that endpoint
 */
export function ApplyTemplateDialog({
  template,
  endpointId,
  onClose,
  onDone,
}: {
  template: CheckTemplate;
  endpointId?: string;
  onClose: () => void;
  onDone: (created: number) => void;
}) {
  const [sites, setSites] = useState<Site[]>([]);
  const [endpoints, setEndpoints] = useState<Endpoint[]>([]);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [endpointIds, setEndpointIds] = useState<string[]>(
    endpointId ? [endpointId] : [],
  );
  const [siteIds, setSiteIds] = useState<string[]>([]);
  const [picked, setPicked] = useState<string[]>(
    template.items.map((i) => i.id),
  );
  const [alert, setAlert] = useState<AlertOptionsValue>(emptyAlertOptions());
  const [result, setResult] = useState<TemplateApplyResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    Promise.all([api.sites(), api.endpoints(), api.channels()]).then(
      ([s, e, c]) => {
        setSites(s);
        setEndpoints(e);
        setChannels(c);
      },
    );
  }, []);
  const siteName = useMemo(
    () => new Map(sites.map((s) => [s.id, s.name])),
    [sites],
  );
  const targets = [
    ...endpointIds.map((id) => ({ endpointId: id })),
    ...siteIds.map((id) => ({ siteId: id })),
  ];

  async function apply() {
    setError(null);
    setBusy(true);
    try {
      setResult(
        await api.applyCheckTemplate(template.id, {
          targets,
          itemIds: template.kind === "role" ? undefined : picked,
          alertRule: alertRulePayload(alert),
        }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't apply");
    } finally {
      setBusy(false);
    }
  }

  if (result)
    return (
      <Modal
        title={`Applied “${template.name}”`}
        onClose={() => onDone(result.created)}
        wide
      >
        <div className="space-y-2 text-sm">
          <p>
            Created {result.created} check{result.created === 1 ? "" : "s"}.
          </p>
          <ul className="space-y-1.5">
            {result.results.map((r, n) => (
              <li key={n}>
                <strong>{r.target}</strong>:{" "}
                {r.error ??
                  `${r.created} created${r.skipped.length ? `, ${r.skipped.length} skipped` : ""}`}
                <Skipped list={r.skipped} />
              </li>
            ))}
          </ul>
          <div className="flex justify-end">
            <Button variant="primary" onClick={() => onDone(result.created)}>
              Done
            </Button>
          </div>
        </div>
      </Modal>
    );

  return (
    <Modal title={`Apply “${template.name}”`} onClose={onClose} wide>
      <div className="space-y-3 text-sm">
        <div>
          <div className="mb-1 text-xs text-[var(--muted)]">
            Endpoints — the checks are created on each one
            {template.kind === "role"
              ? " (only those its role suggests and it doesn't have yet)"
              : ""}
          </div>
          <MultiPicker
            items={endpoints.map((e) => ({
              id: e.id,
              label: e.name,
              sub: e.hostname ?? undefined,
              group: siteName.get(e.siteId),
            }))}
            selected={endpointIds}
            onChange={setEndpointIds}
            placeholder="Search endpoints…"
            height="max-h-40"
            groupLabel="Site"
          />
        </div>
        {!template.needsEndpoint && (
          <div>
            <div className="mb-1 text-xs text-[var(--muted)]">
              Sites — for checks that aren&apos;t about one endpoint (checks
              using an endpoint&apos;s address are skipped)
            </div>
            <MultiPicker
              items={sites.map((s) => ({ id: s.id, label: s.name }))}
              selected={siteIds}
              onChange={setSiteIds}
              placeholder="Search sites…"
              height="max-h-32"
            />
          </div>
        )}
        {template.kind !== "role" && (
          <div>
            <span className="text-xs text-[var(--muted)]">
              Create these checks (ones a target already has are skipped):
            </span>
            <ul className="mt-1 space-y-0.5">
              {template.items.map((i) => (
                <li key={i.id}>
                  <label className="flex items-start gap-2">
                    <input
                      type="checkbox"
                      className="mt-1 accent-[var(--up)]"
                      checked={picked.includes(i.id)}
                      onChange={() =>
                        setPicked((p) =>
                          p.includes(i.id)
                            ? p.filter((x) => x !== i.id)
                            : [...p, i.id],
                        )
                      }
                    />
                    <span>
                      {i.name}{" "}
                      <span className="text-xs text-[var(--muted)]">
                        {describeTemplateItem(i)}
                      </span>
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </div>
        )}
        <details>
          <summary className="cursor-pointer text-xs text-[var(--muted)]">
            Alerts (optional)
          </summary>
          <div className="mt-2">
            <AlertOptions
              channels={channels}
              value={alert}
              onChange={setAlert}
            />
          </div>
        </details>
        {error && <p className="text-[var(--down)]">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={apply}
            disabled={
              busy ||
              !targets.length ||
              (template.kind !== "role" && !picked.length)
            }
          >
            {busy
              ? "Creating…"
              : targets.length ? `Apply to ${targets.length} target${targets.length === 1 ? "" : "s"}` : "Apply"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/**
 * Saves an endpoint's checks (all, or the ones ticked) as a new template.
 *
 * @param endpointId pre-selects that endpoint
 * @param onSaved called once the template exists
 */
export function SaveChecksAsTemplateDialog({
  endpointId: initial,
  onClose,
  onSaved,
}: {
  endpointId?: string;
  onClose: () => void;
  onSaved: (t: CheckTemplate) => void;
}) {
  const [endpoints, setEndpoints] = useState<Endpoint[]>([]);
  const [allChecks, setAllChecks] = useState<Check[]>([]);
  const [endpointId, setEndpointId] = useState(initial ?? "");
  const [picked, setPicked] = useState<string[] | null>(null);
  const [name, setName] = useState("");
  const [skipped, setSkipped] = useState<
    { name: string; reason: string }[] | null
  >(null);
  const [saved, setSaved] = useState<CheckTemplate | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    Promise.all([api.endpoints(), api.checks()]).then(([e, c]) => {
      setEndpoints(e);
      setAllChecks(c);
      const first = e.find((x) => x.id === initial);
      if (first) setName((n) => n || `Like ${first.name}`);
    });
  }, [initial]);
  const mine = allChecks.filter((c) => c.endpointId === endpointId);
  // Everything ticked until the user changes it.
  const chosen = picked ?? mine.map((c) => c.id);

  async function save() {
    setError(null);
    try {
      const r = await api.templateFromEndpoint({
        endpointId,
        name: name.trim(),
        checkIds: chosen,
      });
      if (r.skipped.length) {
        setSkipped(r.skipped);
        setSaved(r.template);
      } else onSaved(r.template);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save");
    }
  }

  return (
    <Modal
      title="Save an endpoint's checks as a template"
      onClose={onClose}
      wide
    >
      <div className="space-y-3 text-sm">
        {skipped && saved ? (
          <>
            <p>Saved “{saved.name}”. These were left out:</p>
            <Skipped list={skipped} />
            <div className="flex justify-end">
              <Button variant="primary" onClick={() => onSaved(saved)}>
                Done
              </Button>
            </div>
          </>
        ) : (
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              <Label label="Endpoint *">
                <select
                  value={endpointId}
                  onChange={(e) => {
                    // A different endpoint: tick all its checks again, and
                    // suggest a name if none was typed.
                    const next = endpoints.find((x) => x.id === e.target.value);
                    setEndpointId(e.target.value);
                    setPicked(null);
                    if (next && !name) setName(`Like ${next.name}`);
                  }}
                  className={inputClass}
                >
                  <option value="">Choose…</option>
                  {endpoints.map((e) => (
                    <option key={e.id} value={e.id}>
                      {e.name}
                    </option>
                  ))}
                </select>
              </Label>
              <Label label="Template name *">
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className={inputClass}
                />
              </Label>
            </div>
            {endpointId && (
              <div>
                <span className="text-xs text-[var(--muted)]">
                  Checks to include (
                  {mine.length
                    ? `${chosen.length} of ${mine.length}`
                    : "this endpoint has none"}
                  ):
                </span>
                <ul className="mt-1 max-h-64 space-y-0.5 overflow-y-auto">
                  {mine.map((c) => (
                    <li key={c.id}>
                      <label className="flex items-start gap-2">
                        <input
                          type="checkbox"
                          className="mt-1 accent-[var(--up)]"
                          checked={chosen.includes(c.id)}
                          onChange={() =>
                            setPicked(
                              chosen.includes(c.id)
                                ? chosen.filter((x) => x !== c.id)
                                : [...chosen, c.id],
                            )
                          }
                        />
                        <span>
                          {c.name}{" "}
                          <span className="text-xs text-[var(--muted)]">
                            {typeLabel(c.type)}
                          </span>
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <p className="text-xs text-[var(--muted)]">
              The endpoint&apos;s name and address become {"{{endpoint}}"} and{" "}
              {"{{address}}"}. Credentials are copied into the template on the
              server and never shown again.
            </p>
            {error && <p className="text-[var(--down)]">{error}</p>}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={onClose}>
                Cancel
              </Button>
              <Button
                variant="primary"
                onClick={save}
                disabled={!endpointId || !name.trim() || !chosen.length}
              >
                Save template
              </Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
