// Saves an endpoint's checks (all, or the ones left ticked) as a new
// template. Params (all optional, from a "suggested from your setup" card):
// endpointId, checkIds (comma-separated, pre-ticked), name.
//
// Where this sits: POST /api/templates/from-endpoint (engine/src/routes/
// templates.ts). The engine turns the endpoint's name and address into
// placeholders and copies credentials on its side.

import { useCallback, useState } from "react";
import { Stack, router, useLocalSearchParams } from "expo-router";
import { api, typeLabel } from "../../../lib/shared";
import { useLoad } from "../../../lib/useLoad";
import { errorText } from "../../../lib/format";
import { Button, ButtonRow, Card, ErrorBox, Field, Loading, Screen, Select, T, Toggle, tell } from "../../../components/ui";

/** The screen. */
export default function SaveEndpointChecks() {
  const params = useLocalSearchParams<{ endpointId?: string; checkIds?: string; name?: string }>();
  const load = useCallback(() => Promise.all([api.endpoints(), api.checks()]), []);
  const { data, error, loading } = useLoad(load);
  const [endpointId, setEndpointId] = useState(params.endpointId ?? "");
  const [name, setName] = useState(params.name ?? "");
  // Ticked check IDs; null = every check of the endpoint.
  const [picked, setPicked] = useState<string[] | null>(params.checkIds ? params.checkIds.split(",").filter(Boolean) : null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  if (loading) return <Loading />;
  const [endpoints, checks] = data ?? [[], []];
  const mine = checks.filter((c) => c.endpointId === endpointId);
  const chosen = picked ?? mine.map((c) => c.id);

  async function save() {
    setBusy(true);
    setErr(null);
    try {
      const r = await api.templateFromEndpoint({ endpointId, name: name.trim(), checkIds: chosen });
      tell(`Saved "${r.template.name}"`, r.skipped.length ? `Left out: ${r.skipped.map((s) => `${s.name} (${s.reason})`).join(", ")}` : undefined);
      router.back();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Screen>
      <Stack.Screen options={{ title: "Save checks as template" }} />
      <ErrorBox error={error} />
      <Card>
        <Select
          label="Endpoint *"
          options={endpoints.map((e) => ({ value: e.id, label: e.name }))}
          value={endpointId}
          onChange={(v) => {
            // A different endpoint: tick all its checks; suggest a name.
            const next = endpoints.find((e) => e.id === v);
            setEndpointId(v as string);
            setPicked(null);
            if (next && !name) setName(`Like ${next.name}`);
          }}
        />
        <Field label="Template name *" value={name} onChangeText={setName} />
        <T size="s" muted>The endpoint&apos;s name and address become {"{{endpoint}}"} and {"{{address}}"}. Credentials are copied on the server and never shown.</T>
      </Card>
      {endpointId ? (
        <Card title={`Checks (${chosen.length} of ${mine.length})`}>
          {mine.map((c) => (
            <Toggle key={c.id} label={c.name} help={typeLabel(c.type)} value={chosen.includes(c.id)} onChange={(on) => setPicked(on ? [...chosen, c.id] : chosen.filter((x) => x !== c.id))} />
          ))}
        </Card>
      ) : null}
      <ErrorBox error={err} />
      <ButtonRow>
        <Button title="Cancel" onPress={() => router.back()} />
        <Button variant="primary" title="Save template" busy={busy} disabled={!endpointId || !name.trim() || !chosen.length} onPress={save} />
      </ButtonRow>
    </Screen>
  );
}
