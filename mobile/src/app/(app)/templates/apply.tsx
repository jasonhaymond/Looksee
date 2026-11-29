// Applies a check template: pick endpoints (and sites, when the template
// works without an endpoint) and which checks, then shows what was created
// and skipped on each. Params: id (the template), endpointId (pre-selected).
//
// Where this sits: POST /api/templates/:id/apply (engine/src/routes/
// templates.ts). Checks a target already has are skipped by the engine.

import { useCallback, useState } from "react";
import { View } from "react-native";
import { Stack, router, useLocalSearchParams } from "expo-router";
import { api, typeLabel, type TemplateApplyResult } from "../../../lib/shared";
import { useLoad } from "../../../lib/useLoad";
import { errorText } from "../../../lib/format";
import { Button, ButtonRow, Card, ErrorBox, Loading, Screen, Select, T, Toggle } from "../../../components/ui";

/** The screen. */
export default function ApplyTemplate() {
  const { id, endpointId } = useLocalSearchParams<{ id: string; endpointId?: string }>();
  const load = useCallback(() => Promise.all([api.checkTemplates(), api.endpoints(), api.sites()]), []);
  const { data, error, loading } = useLoad(load);
  const [endpointIds, setEndpointIds] = useState<string[]>(endpointId ? [endpointId] : []);
  const [siteIds, setSiteIds] = useState<string[]>([]);
  // IDs of the checks to leave out (everything is created unless unticked).
  const [unpicked, setUnpicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [result, setResult] = useState<TemplateApplyResult | null>(null);

  if (loading) return <Loading />;
  const [templates, endpoints, sites] = data ?? [[], [], []];
  const t = templates.find((x) => x.id === id);
  if (!t) return <ErrorBox error={error ?? "Template not found"} />;
  const itemIds = t.items.map((i) => i.id).filter((i) => !unpicked.includes(i));
  const targets = [...endpointIds.map((e) => ({ endpointId: e })), ...siteIds.map((s) => ({ siteId: s }))];

  async function apply() {
    setBusy(true);
    setErr(null);
    try {
      setResult(await api.applyCheckTemplate(id, { targets, itemIds: t!.kind === "role" ? undefined : itemIds }));
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen>
      <Stack.Screen options={{ title: `Apply ${t.name}` }} />
      {result ? (
        <Card title={`Created ${result.created} check(s)`}>
          {result.results.map((r, n) => (
            <View key={n} style={{ gap: 2 }}>
              <T bold>{r.target}: {r.error ?? `${r.created} created${r.skipped.length ? `, ${r.skipped.length} skipped` : ""}`}</T>
              {r.skipped.map((s, k) => (
                <T key={k} size="s" muted>
                  • {s.name}: {s.reason}
                </T>
              ))}
            </View>
          ))}
          <ButtonRow>
            <Button variant="primary" title="Done" onPress={() => router.back()} />
          </ButtonRow>
        </Card>
      ) : (
        <>
          <Card>
            <Select label="Endpoints" multi options={endpoints.map((e) => ({ value: e.id, label: e.name, sub: e.hostname ?? undefined }))} value={endpointIds} onChange={(v) => setEndpointIds(v as string[])} placeholder="Choose endpoints…" />
            {!t.needsEndpoint ? <Select label="Sites" help="Only the checks that don't need an endpoint." multi options={sites.map((s) => ({ value: s.id, label: s.name }))} value={siteIds} onChange={(v) => setSiteIds(v as string[])} placeholder="Choose sites…" /> : null}
            {t.kind === "role" ? <T size="s" muted>Adds the checks this role suggests for each endpoint that it doesn&apos;t have yet.</T> : null}
          </Card>
          {t.items.length ? (
            <Card title="Checks to create">
              {t.items.map((i) => (
                <Toggle key={i.id} label={i.name} help={typeLabel(i.type)} value={!unpicked.includes(i.id)} onChange={(on) => setUnpicked((u) => (on ? u.filter((x) => x !== i.id) : [...u, i.id]))} />
              ))}
            </Card>
          ) : null}
          <ErrorBox error={err} />
          <ButtonRow>
            <Button title="Cancel" onPress={() => router.back()} />
            <Button variant="primary" title={`Apply to ${targets.length}`} busy={busy} disabled={!targets.length || (t.kind !== "role" && !itemIds.length)} onPress={apply} />
          </ButtonRow>
        </>
      )}
    </Screen>
  );
}
