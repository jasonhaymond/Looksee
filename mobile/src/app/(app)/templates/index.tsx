// Templates: sets of checks of any type given to endpoints or sites in one
// step. Lists suggestions learned from checks several endpoints share, your
// own templates (new, edit, copy, delete), the built-in starters and the
// server-role / security templates, each with Apply. SNMP device templates
// have their own screen, linked at the top.
//
// Where this sits: the engine's /api/templates routes (engine/src/routes/
// templates.ts). Your own templates are edited as JSON here (one object per
// check: name, type, config, intervalSeconds), checked by the engine before
// saving; the dashboard has a full form editor. Credentials show as
// ••••••••; leaving that in place keeps the stored value.

import { useCallback, useState } from "react";
import { View } from "react-native";
import { Stack, router } from "expo-router";
import { api, typeLabel, type CheckTemplate, type CheckTemplateItem } from "../../../lib/shared";
import { useLoad } from "../../../lib/useLoad";
import { errorText } from "../../../lib/format";
import { Button, ButtonRow, Card, Empty, ErrorBox, Field, Heading, Loading, Screen, T, confirm, tell } from "../../../components/ui";

type Draft = { id: string | null; name: string; description: string; items: string };

// A starting point for a new template: one ping to the endpoint's address.
const EXAMPLE: Omit<CheckTemplateItem, "id">[] = [{ name: "ping", type: "ping", config: { host: "{{address}}" } }];
const toDraft = (t: CheckTemplate | null): Draft => ({ id: t?.id ?? null, name: t?.name ?? "", description: t?.description ?? "", items: JSON.stringify(t?.items ?? EXAMPLE, null, 2) });

/** The screen. */
export default function Templates() {
  const load = useCallback(() => Promise.all([api.checkTemplates(), api.learnedTemplates().catch(() => [])]), []);
  const { data, error, loading, refreshing, reload } = useLoad(load);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function save() {
    if (!draft) return;
    setErr(null);
    let items: CheckTemplateItem[];
    try {
      items = JSON.parse(draft.items);
      if (!Array.isArray(items) || items.some((i) => !i || typeof i !== "object" || !i.name || !i.type)) throw new Error("Checks must be a list of objects, each with a name and a type.");
    } catch (e) {
      return setErr(`Checks aren't valid: ${errorText(e)}`);
    }
    const input = { name: draft.name.trim(), description: draft.description.trim() || null, items };
    try {
      if (draft.id) await api.updateCheckTemplate(draft.id, input);
      else await api.createCheckTemplate(input);
      setDraft(null);
      await reload();
    } catch (e) {
      setErr(errorText(e));
    }
  }

  async function copy(t: CheckTemplate) {
    try {
      const c = await api.copyCheckTemplate(t.id);
      await reload();
      setDraft(toDraft(c));
    } catch (e) {
      tell("That didn't work", errorText(e));
    }
  }

  if (loading) return <Loading />;
  const [templates, learned] = data ?? [[], []];
  const own = templates.filter((t) => t.kind === "custom");
  const starters = templates.filter((t) => t.kind === "starter");
  const roles = templates.filter((t) => t.kind === "role");

  const card = (t: CheckTemplate) => (
    <Card key={t.id} title={t.name}>
      <T size="s" muted>
        {t.kind === "role" ? "Adapts to each endpoint" : `${t.items.length} check(s)`}
        {t.needsEndpoint ? "" : " · works on sites too"}
      </T>
      {t.description ? <T size="s">{t.description}</T> : null}
      {open === t.id ? (
        <View style={{ gap: 2 }}>
          {t.items.map((i) => (
            <T key={i.id} size="s">
              • {i.name} ({typeLabel(i.type)})
            </T>
          ))}
        </View>
      ) : null}
      <ButtonRow>
        <Button small variant="primary" title="Apply…" onPress={() => router.push({ pathname: "/templates/apply", params: { id: t.id } })} />
        {t.items.length ? <Button small title={open === t.id ? "Hide checks" : "Show checks"} onPress={() => setOpen(open === t.id ? null : t.id)} /> : null}
        {t.kind !== "role" ? <Button small title="Copy" onPress={() => void copy(t)} /> : null}
        {t.kind === "custom" ? <Button small title="Edit" onPress={() => setDraft(toDraft(t))} /> : null}
        {t.kind === "custom" ? (
          <Button
            small
            variant="danger"
            title="Delete"
            onPress={() =>
              confirm(`Delete "${t.name}"?`, "Checks already created from it are kept.", async () => {
                await api.deleteCheckTemplate(t.id).catch((e) => tell("That didn't work", errorText(e)));
                void reload();
              })
            }
          />
        ) : null}
      </ButtonRow>
    </Card>
  );

  return (
    <Screen refreshing={refreshing} onRefresh={reload}>
      <Stack.Screen options={{ title: "Templates" }} />
      <ErrorBox error={error} />
      <T size="s" muted>
        Sets of checks you give to an endpoint or site in one step. Applying copies the checks; editing a template later doesn&apos;t change them. {"{{address}}"} and {"{{endpoint}}"} become each endpoint&apos;s own address and name. To add a check to a template, open the check and tap Add to template.
      </T>
      <ButtonRow>
        <Button small icon="hardware-chip-outline" title="SNMP device templates" onPress={() => router.push("/snmp-templates")} />
        <Button small title="Save an endpoint's checks…" onPress={() => router.push("/templates/from-endpoint")} />
      </ButtonRow>
      {draft ? (
        <Card title={draft.id ? "Edit template" : "New template"}>
          <Field label="Name *" value={draft.name} onChangeText={(t) => setDraft({ ...draft, name: t })} />
          <Field label="Description" value={draft.description} onChangeText={(t) => setDraft({ ...draft, description: t })} />
          <Field label="Checks (JSON)" value={draft.items} onChangeText={(t) => setDraft({ ...draft, items: t })} multiline autoCapitalize="none" autoCorrect={false} style={{ fontFamily: "monospace", fontSize: 12, minHeight: 220 }} help='Each: {"name", "type", "config", "intervalSeconds"}. The dashboard has a form for this.' />
          <ErrorBox error={err} />
          <ButtonRow>
            <Button title="Cancel" onPress={() => setDraft(null)} />
            <Button variant="primary" title="Save" onPress={save} />
          </ButtonRow>
        </Card>
      ) : (
        <Button icon="add" variant="primary" title="New template" onPress={() => setDraft(toDraft(null))} />
      )}

      {learned.length ? <Heading>Suggested from your setup</Heading> : null}
      {learned.map((l) => (
        <Card key={l.key} title={l.suggestedName}>
          <T size="s">
            {l.items.length} checks that {l.endpoints.map((e) => e.name).join(", ")} all have: {l.items.map((i) => i.name).join(", ")}.
          </T>
          <ButtonRow>
            <Button small variant="primary" title="Save as template…" onPress={() => router.push({ pathname: "/templates/from-endpoint", params: { endpointId: l.sourceEndpointId, checkIds: l.checkIds.join(","), name: l.suggestedName } })} />
          </ButtonRow>
        </Card>
      ))}

      <Heading>Your templates</Heading>
      {own.length ? own.map(card) : <Empty>None yet. Copy a built-in one, save an endpoint&apos;s checks, or start a new one.</Empty>}
      <Heading>Built-in</Heading>
      {starters.map(card)}
      <Heading>Server roles and security baselines</Heading>
      {roles.map(card)}
    </Screen>
  );
}
