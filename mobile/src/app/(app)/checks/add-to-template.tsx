// Adds checks to a template: a new one (named here) or one of your own.
// Params: ids (comma-separated check IDs). Opened from a check's screen and
// from the Checks tab's Actions.
//
// Where this sits: POST /api/templates/from-checks (new) or
// /api/templates/:id/add-checks (existing), engine/src/routes/templates.ts.
// The engine copies each check's settings, credentials included, on its
// side and turns its endpoint's name and address into placeholders. The
// checks themselves don't change.

import { useCallback, useState } from "react";
import { Stack, router, useLocalSearchParams } from "expo-router";
import { api } from "../../../lib/shared";
import { useLoad } from "../../../lib/useLoad";
import { errorText } from "../../../lib/format";
import { Button, ButtonRow, Card, ErrorBox, Field, Loading, Screen, Select, T, tell } from "../../../components/ui";

/** The screen. */
export default function AddToTemplate() {
  const { ids } = useLocalSearchParams<{ ids?: string }>();
  const list = (ids ?? "").split(",").filter(Boolean);
  const load = useCallback(() => api.checkTemplates().then((all) => all.filter((t) => t.kind === "custom")), []);
  const { data, error, loading } = useLoad(load);
  // "new" = a new template; otherwise the ID of one of yours.
  const [target, setTarget] = useState("new");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function save() {
    setBusy(true);
    setErr(null);
    try {
      const r = target === "new" ? await api.templateFromChecks({ checkIds: list, name: name.trim() }) : await api.addChecksToTemplate(target, list);
      const left = r.skipped.length ? `Left out: ${r.skipped.map((s) => `${s.name} (${s.reason})`).join(", ")}` : undefined;
      tell(target === "new" ? `Saved "${r.template.name}"` : `Added to "${r.template.name}"`, left);
      router.back();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  if (loading) return <Loading />;
  return (
    <Screen>
      <Stack.Screen options={{ title: "Add to template" }} />
      <ErrorBox error={error} />
      <Card>
        <T size="s" muted>
          Copies {list.length === 1 ? "this check" : `${list.length} checks`} into a template, with settings and thresholds. Its endpoint&apos;s name and address become {"{{endpoint}}"} and {"{{address}}"}, so the template works on other endpoints. Built-in templates can&apos;t be changed; copy one on the Templates screen first.
        </T>
        <Select label="Template" options={[{ value: "new", label: "A new template…" }, ...(data ?? []).map((t) => ({ value: t.id, label: t.name, sub: `${t.items.length} check(s)` }))]} value={target} onChange={(v) => setTarget(v as string)} />
        {target === "new" ? <Field label="New template's name *" value={name} onChangeText={setName} placeholder="e.g. Web servers" /> : null}
      </Card>
      <ErrorBox error={err} />
      <ButtonRow>
        <Button title="Cancel" onPress={() => router.back()} />
        <Button variant="primary" title={target === "new" ? "Create template" : "Add to template"} busy={busy} disabled={!list.length || (target === "new" && !name.trim())} onPress={save} />
      </ButtonRow>
    </Screen>
  );
}
