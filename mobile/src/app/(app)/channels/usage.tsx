// "Used by" for one notification channel: every alert rule, the security
// notifications and any watchdog agents that send to it, with tap-to-choose
// and a bulk move or copy to another channel (e.g. from email to
// Notifications). Params: id (the channel ID).
//
// The same engine routes as the dashboard's dialog: GET /api/channels/:id/usage
// and POST /api/channels/:id/move. The engine only changes items that really
// use this channel, so nothing else can be rewired from here.

import { useCallback, useMemo, useState } from "react";
import { Ionicons } from "@expo/vector-icons";
import { Stack, router, useLocalSearchParams } from "expo-router";
import { api, own, typeLabel, type Channel, type ChannelUsage } from "../../../lib/shared";
import { useLoad } from "../../../lib/useLoad";
import { errorText } from "../../../lib/format";
import { useTheme } from "../../../lib/theme";
import { Button, ButtonRow, Card, Chip, Chips, Empty, ErrorBox, Loading, Note, Row, Screen, Select, T, confirm, tell } from "../../../components/ui";
import { CHANNEL_LABEL } from "./edit";

// Channel types a watchdog agent can deliver itself (the engine's
// WATCHDOG_CHANNEL_TYPES); other targets leave watchdogs as they are.
const WATCHDOG_TYPES = ["telegram", "slack", "teams", "webhook"];

/** The screen. */
export default function ChannelUsageScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { colors } = useTheme();
  // The channel list (for its name and the move target) and its uses, together.
  const load = useCallback(async () => {
    const [channels, usage] = await Promise.all([api.channels(), api.channelUsage(String(id))]);
    return { channels, usage };
  }, [id]);
  const { data, error, loading, refreshing, reload } = useLoad<{ channels: Channel[]; usage: ChannelUsage }>(load);
  // What's chosen: "r:<linkId>" for alert rules, "s" for security, "w:<endpointId>" for watchdogs.
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [to, setTo] = useState("");
  const [mode, setMode] = useState<"move" | "copy">("move");
  const [busy, setBusy] = useState(false);

  const channel = data?.channels.find((c) => c.id === id);
  const usage = data?.usage;
  const targets = (data?.channels ?? []).filter((c) => c.id !== id);
  const target = targets.find((c) => c.id === to);
  // Every choosable key, to tell whether everything is chosen.
  const allKeys = useMemo(
    () => (usage ? [...usage.rules.map((r) => `r:${r.linkId}`), ...(usage.security ? ["s"] : []), ...usage.watchdogs.map((w) => `w:${w.endpointId}`)] : []),
    [usage]
  );
  const allChosen = allKeys.length > 0 && chosen.size === allKeys.length;
  const dogsChosen = [...chosen].some((k) => k.startsWith("w:"));

  /** Chooses or un-chooses one item. */
  const flip = (key: string) =>
    setChosen((s) => {
      const next = new Set(s);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  /** A row's left-hand tick box, filled when chosen. */
  const box = (key: string) => <Ionicons name={chosen.has(key) ? "checkbox" : "square-outline"} size={22} color={chosen.has(key) ? colors.accent : colors.muted} />;

  /** Sends the move/copy (after the system confirmation dialog) and reports the outcome. */
  function run() {
    if (!target || !chosen.size || !channel) return;
    const n = chosen.size;
    confirm(
      `${mode === "move" ? "Move" : "Copy"} ${n} item${n === 1 ? "" : "s"} to "${target.name}"?`,
      mode === "move" ? `They will stop sending to "${channel.name}".` : `They will keep sending to "${channel.name}" as well.`,
      async () => {
        setBusy(true);
        try {
          const keys = [...chosen];
          const r = await api.moveChannelUses(String(id), {
            to: target.id,
            mode,
            linkIds: keys.filter((k) => k.startsWith("r:")).map((k) => k.slice(2)),
            security: chosen.has("s"),
            watchdogEndpointIds: keys.filter((k) => k.startsWith("w:")).map((k) => k.slice(2)),
          });
          const notes = [
            r.alreadyHadTarget ? `${r.alreadyHadTarget} already used "${target.name}".` : "",
            r.securitySkipped ? "Security notifications left as is: they're emailed to the Security page's address, not through email channels." : "",
            r.watchdogsSkipped ? `${r.watchdogsSkipped} watchdog${r.watchdogsSkipped === 1 ? "" : "s"} left as is: agents can't send to that channel type.` : "",
          ].filter(Boolean);
          tell(`${mode === "move" ? "Moved" : "Copied"} to "${target.name}"`, [`${r.rules} alert rule${r.rules === 1 ? "" : "s"}${r.security ? ", security notifications" : ""}${r.watchdogs ? `, ${r.watchdogs} watchdog${r.watchdogs === 1 ? "" : "s"}` : ""}.`, ...notes].join("\n"));
          setChosen(new Set());
          await reload();
        } catch (e) {
          tell("That didn't work", errorText(e));
        } finally {
          setBusy(false);
        }
      },
      mode === "move" ? "Move" : "Copy"
    );
  }

  if (loading) return <Loading />;
  return (
    <Screen refreshing={refreshing} onRefresh={reload}>
      <Stack.Screen options={{ title: channel ? `Used by: ${channel.name}` : "Used by" }} />
      <ErrorBox error={error} />
      {usage && !allKeys.length ? <Empty>Nothing sends to this channel yet.</Empty> : null}
      {usage && allKeys.length ? (
        <>
          <ButtonRow>
            <Button small title={allChosen ? "Clear selection" : "Select all"} onPress={() => setChosen(allChosen ? new Set() : new Set(allKeys))} />
          </ButtonRow>
          {usage.rules.length ? (
            <Card title={`Alert rules (${usage.rules.length})`}>
              {usage.rules.map((r, i) => (
                <Row
                  key={r.linkId}
                  first={i === 0}
                  left={box(`r:${r.linkId}`)}
                  selected={chosen.has(`r:${r.linkId}`)}
                  title={r.checkName}
                  subtitle={[r.siteName, r.endpointName, typeLabel(r.checkType), r.escalation ? "escalation only" : "", r.ruleEnabled ? "" : "rule off"].filter(Boolean).join(" · ")}
                  onPress={() => flip(`r:${r.linkId}`)}
                  // Long-press opens the check instead of choosing it.
                  onLongPress={() => router.push({ pathname: "/checks/[id]", params: { id: r.checkId } })}
                  right={<></>}
                />
              ))}
              <T size="s" muted>Tap to choose. Long-press to open the check.</T>
            </Card>
          ) : null}
          {usage.security ? (
            <Card title="Security">
              <Row first left={box("s")} selected={chosen.has("s")} title="Security notifications" subtitle="Sign-in alerts, blocks and scans" onPress={() => flip("s")} right={<></>} />
            </Card>
          ) : null}
          {usage.watchdogs.length ? (
            <Card title="Watchdog agents">
              {usage.watchdogs.map((w, i) => (
                <Row key={w.endpointId} first={i === 0} left={box(`w:${w.endpointId}`)} selected={chosen.has(`w:${w.endpointId}`)} title={w.endpointName} onPress={() => flip(`w:${w.endpointId}`)} right={<></>} />
              ))}
            </Card>
          ) : null}
          <Card title="Send the chosen items to">
            <Select
              label="Channel"
              options={targets.map((c) => ({ value: c.id, label: c.name, sub: `${own(CHANNEL_LABEL, c.type) ?? c.type}${c.enabled ? "" : " · disabled"}` }))}
              value={to}
              onChange={(v) => setTo(v)}
            />
            <Chips>
              <Chip label="Move" on={mode === "move"} onPress={() => setMode("move")} />
              <Chip label="Copy (keep this one too)" on={mode === "copy"} onPress={() => setMode("copy")} />
            </Chips>
            {target && !target.enabled ? <Note tone="warn">"{target.name}" is disabled, so nothing will be sent through it until it's turned on.</Note> : null}
            {target && chosen.has("s") && target.type === "email" ? <Note tone="warn">Security notifications don't go through email channels (they're emailed to the address on the Security page), so they'll stay where they are.</Note> : null}
            {target && dogsChosen && !WATCHDOG_TYPES.includes(target.type) ? <Note tone="warn">Watchdog agents can only post to Telegram, Slack, Teams or webhook channels, so the chosen watchdogs will stay where they are.</Note> : null}
            {!targets.length ? <Note>Add another channel first.</Note> : null}
            <Button variant="primary" title={`${mode === "move" ? "Move" : "Copy"}${chosen.size ? ` ${chosen.size} ${chosen.size === 1 ? "item" : "items"}` : ""}`} disabled={!target || !chosen.size} busy={busy} onPress={run} />
          </Card>
        </>
      ) : null}
    </Screen>
  );
}
