// The Templates page (/templates): sets of checks of any type you apply to
// endpoints or sites in one step. Four groups:
//   - suggested from your setup: checks several endpoints already share,
//     offered as a template (engine services/checkTemplates.ts, learnedTemplates);
//   - your templates: create, edit, copy, delete, apply;
//   - built-in starters (Linux server, Windows server, website, …): apply or copy;
//   - built-in server roles and security baselines: apply (they adapt to
//     each endpoint, so there's nothing fixed to edit or copy).
// SNMP device templates have their own page (/snmp-templates), linked here.
//
// Where this sits: everything comes from the engine's /api/templates routes
// (engine/src/routes/templates.ts). Applying copies the checks once; editing
// a template later doesn't change checks already made from it.
//
// "use client" makes this a React component that runs in the browser. The
// engine refuses every call without a session; usePageAuth sends a
// signed-out visitor to the sign-in page. Credentials in template items come
// back masked and are kept by the engine when the mask is sent back.

"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, type Check, type CheckTemplate, type CheckTemplateItem, type Endpoint, type LearnedTemplate, type Site } from "../lib/api";
import { typeLabel } from "../lib/checkTypes";
import { PageHelp } from "../components/PageHelp";
import { Button, ConfirmDialog, Label, Modal, inputClass, useToast } from "../components/ui";
import { usePageAuth } from "../components/usePageAuth";
import { CheckForm, TypePicker } from "../components/CheckForm";
import { ApplyTemplateDialog, SaveChecksAsTemplateDialog, describeTemplateItem } from "../components/TemplateDialogs";

// Learned suggestions the user dismissed, remembered in this browser only.
const DISMISSED_KEY = "looksee.dismissedTemplateSuggestions";
/** Reads the dismissed suggestion keys (empty if storage is unavailable). */
function readDismissed(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? "[]");
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

/** The page. */
export default function TemplatesPage() {
  const authed = usePageAuth();
  const [templates, setTemplates] = useState<CheckTemplate[] | null>(null);
  const [learned, setLearned] = useState<LearnedTemplate[]>([]);
  // Read once on first render (this page renders nothing until signed in,
  // so there's no server-rendered list for it to disagree with).
  const [dismissed, setDismissed] = useState<string[]>(readDismissed);
  const [editing, setEditing] = useState<CheckTemplate | "new" | null>(null);
  const [applying, setApplying] = useState<CheckTemplate | null>(null);
  const [deleting, setDeleting] = useState<CheckTemplate | null>(null);
  const [savingEndpoint, setSavingEndpoint] = useState(false);
  const [savingLearned, setSavingLearned] = useState<LearnedTemplate | null>(null);
  const toast = useToast();

  const load = useCallback(() => {
    api.checkTemplates().then(setTemplates);
    api.learnedTemplates().then(setLearned).catch(() => setLearned([]));
  }, []);
  useEffect(() => {
    if (!authed) return;
    load();
  }, [authed, load]);

  if (!authed) return null;
  const list = templates ?? [];
  const own = list.filter((t) => t.kind === "custom");
  const starters = list.filter((t) => t.kind === "starter");
  const roles = list.filter((t) => t.kind === "role");
  const suggestions = learned.filter((l) => !dismissed.includes(l.key));

  /** Copies a starter or one of yours into a new template of yours. */
  async function copy(t: CheckTemplate) {
    try {
      const c = await api.copyCheckTemplate(t.id);
      load();
      setEditing(c);
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "Couldn't copy", "error");
    }
  }

  /** Hides a learned suggestion in this browser. */
  function dismiss(key: string) {
    const next = [...dismissed, key];
    setDismissed(next);
    try {
      localStorage.setItem(DISMISSED_KEY, JSON.stringify(next));
    } catch {
      // Storage blocked (private window): the suggestion just comes back next visit.
    }
  }

  const card = (t: CheckTemplate) => (
    <li key={t.id} className="surface space-y-1.5 rounded-xl p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{t.name}</span>
        {t.kind === "role" && <span className="rounded-full border border-[var(--border)] px-2 py-0.5 text-xs text-[var(--muted)]">adapts to each endpoint</span>}
        {t.needsEndpoint ? null : <span className="rounded-full border border-[var(--border)] px-2 py-0.5 text-xs text-[var(--muted)]">works on sites too</span>}
        <span className="ml-auto flex flex-wrap gap-3 text-xs">
          <button className="underline" onClick={() => setApplying(t)}>
            Apply…
          </button>
          {t.kind !== "role" && (
            <button className="text-[var(--muted)] underline" onClick={() => copy(t)}>
              Copy
            </button>
          )}
          {t.kind === "custom" && (
            <>
              <button className="text-[var(--muted)] underline" onClick={() => setEditing(t)}>
                Edit
              </button>
              <button className="text-[var(--down)] underline" onClick={() => setDeleting(t)}>
                Delete
              </button>
            </>
          )}
        </span>
      </div>
      {t.description && <p className="text-xs text-[var(--muted)]">{t.description}</p>}
      {t.items.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer text-[var(--muted)]">
            {t.items.length} check{t.items.length === 1 ? "" : "s"}
          </summary>
          <ul className="mt-1 space-y-0.5 pl-4">
            {t.items.map((i) => (
              <li key={i.id}>
                <strong>{i.name}</strong> — <span className="text-[var(--muted)]">{describeTemplateItem(i)}</span>
                {i.note && <span className="text-[var(--muted)]"> ({i.note})</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </li>
  );

  return (
    <main className="mx-auto max-w-5xl p-4 sm:p-6">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-lg font-medium">Templates</h1>
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => setSavingEndpoint(true)}>Save an endpoint&apos;s checks…</Button>
          <Button variant="primary" onClick={() => setEditing("new")}>
            + New template
          </Button>
        </div>
      </div>
      <nav className="mb-3 flex gap-4 border-b border-[var(--border)] text-sm">
        <span className="-mb-px border-b-2 border-[var(--accent)] pb-1.5 font-medium">Check templates</span>
        <Link href="/snmp-templates" className="pb-1.5 text-[var(--muted)] hover:text-[var(--text)]">
          SNMP device templates
        </Link>
      </nav>
      <PageHelp anchor="templates">
        A template is a set of checks you give to an endpoint (or a site) in one step: for example, everything a Linux server should have. Applying it copies the checks, so you can still change each one afterwards, and editing the template later doesn&apos;t touch checks already made. {"{{address}}"} and {"{{endpoint}}"} in a template are filled in with each endpoint&apos;s own address and name. To add one existing check to a template, open it and use Add to template.
      </PageHelp>

      {suggestions.length > 0 && (
        <>
          <h2 className="mb-2 mt-4 text-sm font-medium">Suggested from your setup</h2>
          <ul className="space-y-2">
            {suggestions.map((l) => (
              <li key={l.key} className="surface space-y-1.5 rounded-xl p-3 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{l.suggestedName}</span>
                  <span className="ml-auto flex gap-3 text-xs">
                    <button className="underline" onClick={() => setSavingLearned(l)}>
                      Save as template…
                    </button>
                    <button className="text-[var(--muted)] underline" onClick={() => dismiss(l.key)}>
                      Dismiss
                    </button>
                  </span>
                </div>
                <p className="text-xs text-[var(--muted)]">
                  {l.items.length} checks that {l.endpoints.map((e) => e.name).join(", ")} all have: {l.items.map((i) => i.name).join(", ")}.
                </p>
              </li>
            ))}
          </ul>
        </>
      )}

      <h2 className="mb-2 mt-4 text-sm font-medium">Your templates</h2>
      {own.length ? <ul className="space-y-2">{own.map(card)}</ul> : <p className="text-sm text-[var(--muted)]">None yet. Copy a built-in one below, save an endpoint&apos;s checks, or start a new one.</p>}
      <h2 className="mb-2 mt-6 text-sm font-medium">Built-in</h2>
      <ul className="space-y-2">{starters.map(card)}</ul>
      <h2 className="mb-2 mt-6 text-sm font-medium">Server roles and security baselines</h2>
      <p className="mb-2 text-xs text-[var(--muted)]">These look at what each endpoint runs and add only the checks that fit, so they have no fixed list. To make one your own, apply it to an endpoint, then save that endpoint&apos;s checks as a template.</p>
      <ul className="space-y-2">{roles.map(card)}</ul>

      {editing && (
        <TemplateEditor
          template={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            load();
            toast.show("Template saved.");
          }}
        />
      )}
      {applying && (
        <ApplyTemplateDialog
          template={applying}
          onClose={() => setApplying(null)}
          onDone={(n) => {
            setApplying(null);
            toast.show(`Created ${n} check(s).`);
          }}
        />
      )}
      {savingEndpoint && (
        <SaveChecksAsTemplateDialog
          onClose={() => setSavingEndpoint(false)}
          onSaved={(t) => {
            setSavingEndpoint(false);
            load();
            toast.show(`Saved “${t.name}”.`);
          }}
        />
      )}
      {savingLearned && (
        <SaveLearnedDialog
          suggestion={savingLearned}
          onClose={() => setSavingLearned(null)}
          onSaved={(t) => {
            setSavingLearned(null);
            load();
            toast.show(`Saved “${t.name}”.`);
          }}
        />
      )}
      {deleting && (
        <ConfirmDialog
          title="Delete template"
          message={`Delete "${deleting.name}"? Checks already created from it stay.`}
          actionLabel="Delete"
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            await api.deleteCheckTemplate(deleting.id);
            setDeleting(null);
            load();
          }}
        />
      )}
      {toast.node}
    </main>
  );
}

/** Names and saves a learned suggestion (the source endpoint's matching checks). */
function SaveLearnedDialog({ suggestion, onClose, onSaved }: { suggestion: LearnedTemplate; onClose: () => void; onSaved: (t: CheckTemplate) => void }) {
  const [name, setName] = useState(suggestion.suggestedName);
  const [error, setError] = useState<string | null>(null);
  async function save() {
    setError(null);
    try {
      const r = await api.templateFromEndpoint({ endpointId: suggestion.sourceEndpointId, name: name.trim(), checkIds: suggestion.checkIds });
      onSaved(r.template);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save");
    }
  }
  return (
    <Modal title="Save as template" onClose={onClose}>
      <div className="space-y-3 text-sm">
        <Label label="Name *">
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} className={inputClass} />
        </Label>
        <p className="text-xs text-[var(--muted)]">
          {suggestion.items.length} checks, taken from {suggestion.endpoints.find((e) => e.id === suggestion.sourceEndpointId)?.name}: {suggestion.items.map((i) => `${i.name} (${typeLabel(i.type)})`).join(", ")}.
        </p>
        {error && <p className="text-[var(--down)]">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={save} disabled={!name.trim()}>
            Save template
          </Button>
        </div>
      </div>
    </Modal>
  );
}

/**
 * Creates or edits one of your templates: name, description, and its checks.
 * Each check is added or changed with the same form as a real check
 * (CheckForm in template mode); nothing is saved until "Save template".
 *
 * @param template the template to edit, or null for a new one
 */
function TemplateEditor({ template, onClose, onSaved }: { template: CheckTemplate | null; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(template?.name ?? "");
  const [description, setDescription] = useState(template?.description ?? "");
  // Items without an ID are new; the engine gives them one when saved.
  const [items, setItems] = useState<(Omit<CheckTemplateItem, "id"> & { id?: string })[]>(template?.items ?? []);
  // Which item the check form is open for: an index, "new" (type picker first), or none.
  const [itemForm, setItemForm] = useState<number | "new" | null>(null);
  const [newType, setNewType] = useState<string | null>(null);
  const [sites, setSites] = useState<Site[]>([]);
  const [endpoints, setEndpoints] = useState<Endpoint[]>([]);
  const [checks, setChecks] = useState<Check[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    Promise.all([api.sites(), api.endpoints(), api.checks()]).then(([s, e, c]) => {
      setSites(s);
      setEndpoints(e);
      setChecks(c);
    });
  }, []);

  async function save() {
    setError(null);
    const input = { name: name.trim(), description: description.trim() || null, items: items as CheckTemplateItem[] };
    try {
      if (template) await api.updateCheckTemplate(template.id, input);
      else await api.createCheckTemplate(input);
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't save");
    }
  }

  // The check form, for one item (or a new one once its type is picked).
  if (itemForm !== null) {
    const item = typeof itemForm === "number" ? (items.at(itemForm) ?? null) : null;
    const type = item?.type ?? newType;
    const close = () => (setItemForm(null), setNewType(null));
    return (
      <Modal title={item ? `Edit “${item.name}”` : "Add a check to the template"} onClose={close} wide>
        {!type ? (
          <TypePicker onPick={setNewType} onCancel={close} />
        ) : (
          <CheckForm
            type={type}
            sites={sites}
            endpoints={endpoints}
            checks={checks}
            templateItem={item ? ({ id: item.id ?? "", ...item } as CheckTemplateItem) : null}
            onTemplateItem={(next) => {
              setItems((list) => (typeof itemForm === "number" ? list.map((x, k) => (k === itemForm ? { ...next, id: x.id } : x)) : [...list, next]));
              close();
            }}
            onCancel={close}
            onChangeType={item ? undefined : () => setNewType(null)}
          />
        )}
      </Modal>
    );
  }

  return (
    <Modal title={template ? "Edit template" : "New template"} onClose={onClose} wide>
      <div className="space-y-3 text-sm">
        <div className="grid gap-3 sm:grid-cols-2">
          <Label label="Name *">
            <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Web servers" className={inputClass} />
          </Label>
          <Label label="Description">
            <input value={description} onChange={(e) => setDescription(e.target.value)} className={inputClass} />
          </Label>
        </div>
        <div>
          <div className="mb-1 text-xs text-[var(--muted)]">Checks</div>
          {items.length ? (
            <ul className="divide-y divide-[var(--border)] rounded-lg border border-[var(--border)]">
              {items.map((i, n) => (
                <li key={i.id ?? `new-${n}`} className="flex flex-wrap items-center gap-2 p-2">
                  <span className="min-w-0 flex-1">
                    <span className="font-medium">{i.name}</span> <span className="break-words text-xs text-[var(--muted)]">{describeTemplateItem(i)}</span>
                  </span>
                  <span className="flex gap-3 text-xs">
                    <button className="underline" onClick={() => setItemForm(n)}>
                      Edit
                    </button>
                    <button className="text-[var(--down)] underline" onClick={() => setItems((list) => list.filter((_, k) => k !== n))}>
                      Remove
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-[var(--muted)]">No checks yet.</p>
          )}
          <Button className="mt-2" onClick={() => setItemForm("new")}>
            + Add a check
          </Button>
          <p className="mt-1 text-xs text-[var(--muted)]">Or open any existing check and use Add to template.</p>
        </div>
        {error && <p className="text-[var(--down)]">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" onClick={save} disabled={!name.trim() || !items.length}>
            Save template
          </Button>
        </div>
      </div>
    </Modal>
  );
}
