// "Run it by hand" recipes for server hardware and virtualization: BMCs
// (Redfish and IPMI), Proxmox VE and VMware ESXi / vCenter. Each mirrors
// the engine's probe (services/probes/infra.ts) with the check's settings:
// the same API calls, the same health rules and the same messages.
//
// Security: settings reach a script only through sq()/pq() quoting. The BMC
// password, Proxmox token secret and vSphere password are asked for when
// the script runs and handed to curl through a config file read with -K
// (or ipmitool through IPMI_PASSWORD), never on a command line where other
// users of the machine could see them. The vSphere login is sent as an XML
// body from a file, with the username and password XML-escaped so a < or &
// in them can't change the request.

import { type Cfg, type Recipe, type Secret, flag, int, pq, sq, str } from "./script.js";
import { CURL_AUTH_BASH, CURL_HEADER_BASH } from "./recipesNet.js";
import { own } from "../../lib/own.js";

const JQ_NEEDS = { linux: "curl and jq", macos: "curl and jq (built into macOS 15+, or brew install jq)" };

// ---- Server hardware: Redfish / IPMI (probes/infra.ts probeBmc) --------------------

function bmc(c: Cfg): Recipe {
  const user = str(c, "username");
  const pw: Secret = { env: "LOOKSEE_BMC_PASSWORD", ps: "bmcPassword", prompt: `BMC password${user ? ` for ${user}` : ""}`.slice(0, 80) };
  const powered = flag(c, "requirePoweredOn", true);
  if (str(c, "protocol", "redfish") === "ipmi") {
    // ipmitool reads the password from IPMI_PASSWORD with -E; "sdr elist"
    // lists every sensor as name | id | status | entity | reading.
    return {
      value: { unit: "°C" },
      latency: true,
      secrets: [pw],
      needs: { linux: "ipmitool (apt install ipmitool)", macos: "ipmitool (brew install ipmitool)", windows: "ipmitool.exe on the PATH" },
      notes: ["Status codes: ok and ns (no reading) are fine; cr / nr (critical, non-recoverable) are DOWN; anything else is WARN — the same as the check."],
      bash: [
        `target=${sq(str(c, "host"))}  # BMC host`,
        `user=${sq(user)}  # Username`,
        "start=$(now_ms)",
        'out=$(IPMI_PASSWORD="$LOOKSEE_BMC_PASSWORD" with_timeout 30 ipmitool -I lanplus -H "$target" -U "$user" -E sdr elist 2>&1) || verdict DOWN "$(printf \'%s\\n\' "$out" | tail -n 1)"',
        "latency_ms=$(( $(now_ms) - start ))",
        "# name | id | status | entity | reading → judged like the check.",
        "res=$(printf '%s\\n' \"$out\" | awk -F'|' 'NF >= 5 { for (i = 1; i <= NF; i++) gsub(/^ +| +$/, \"\", $i); n++; if (match($5, /[0-9.]+ degrees C/)) { t = substr($5, RSTART, RLENGTH) + 0; if (!seen || t > max) max = t; seen = 1 } if ($3 != \"ok\" && $3 != \"ns\") { bad++; if ($3 == \"cr\" || $3 == \"nr\") crit++; if (bad <= 5) m = m (m ? \"; \" : \"\") $1 \": \" $3 \" (\" $5 \")\" } } END { printf \"%s|%s|%s\\n\", crit ? \"DOWN\" : bad ? \"WARN\" : n ? \"UP\" : \"NONE\", seen ? max : \"\", bad ? m : n \" sensors OK, max \" (seen ? max : \"n/a\") \"°C\" }')",
        "IFS='|' read -r st val why <<< \"$res\"",
        '[ "$st" != NONE ] || verdict WARN "ipmitool returned no sensors"',
        '[ -n "$val" ] && value=$val',
        'if [ "$st" = UP ]; then say "$why"; else bad "$st" "$why"; fi',
      ],
      ps: [
        `$target = ${pq(str(c, "host"))}  # BMC host`,
        `$user = ${pq(user)}  # Username`,
        "$env:IPMI_PASSWORD = $bmcPassword; $sw = [Diagnostics.Stopwatch]::StartNew()",
        "$out = @(Native ipmitool.exe -I lanplus -H $target -U $user -E sdr elist); $ok = $LASTEXITCODE -eq 0",
        "$latencyMs = $sw.ElapsedMilliseconds; Remove-Item Env:IPMI_PASSWORD",
        "if (-not $ok) { Verdict 'DOWN' $out[-1] }",
        "# name | id | status | entity | reading -> judged like the check.",
        "$sensors = foreach ($ln in $out) { $p = @($ln -split '\\|' | ForEach-Object { $_.Trim() }); if ($p.Count -ge 5) { [pscustomobject]@{ Name = $p[0]; Status = $p[2]; Reading = $p[4] } } }",
        "if (-not $sensors) { Verdict 'WARN' 'ipmitool returned no sensors' }",
        "$temps = @($sensors | ForEach-Object { if ($_.Reading -match '([\\d.]+) degrees C') { [double]$Matches[1] } }); if ($temps) { $value = ($temps | Measure-Object -Maximum).Maximum }",
        "$badS = @($sensors | Where-Object { $_.Status -notin 'ok', 'ns' }); $crit = @($badS | Where-Object { $_.Status -in 'cr', 'nr' })",
        "$why = ($badS | Select-Object -First 5 | ForEach-Object { \"$($_.Name): $($_.Status) ($($_.Reading))\" }) -join '; '",
        "if ($crit) { Bad 'DOWN' $why } elseif ($badS) { Bad 'WARN' $why } else { Say \"$(@($sensors).Count) sensors OK, max $(if ($temps) { $value } else { 'n/a' }) C\" }",
      ],
    };
  }
  const insecure = flag(c, "insecureSkipVerify", true);
  const base = str(c, "url").replace(/\/$/, "");
  // Redfish: every system's health and power, then every chassis's
  // temperatures, fans and power supplies; Warning = WARN, Critical = DOWN.
  return {
    value: { unit: "°C" },
    latency: true,
    secrets: user ? [pw] : [],
    needs: JQ_NEEDS,
    bash: [
      ...(user ? CURL_AUTH_BASH : []),
      `base=${sq(base)}  # BMC URL`,
      ...(user ? [`user=${sq(user)}  # Username`] : []),
      'tmp=$(mktemp); trap \'rm -f "$tmp"\' EXIT; start=$(now_ms)',
      `get() { local code; code=$(curl -s -o "$tmp"${insecure ? " -k" : ""} --max-time 15 -H 'Accept: application/json'${user ? ' -K <(curl_auth "$user" "$LOOKSEE_BMC_PASSWORD")' : ""} -w '%{http_code}' "$base$1") || verdict DOWN "Couldn't reach $base$1"; [ "$code" != 401 ] || verdict DOWN "Redfish authentication failed (HTTP 401)"; [ "$code" = 200 ] || { [ -n "\${2:-}" ] && return 1; verdict DOWN "GET $1 returned HTTP $code"; }; cat "$tmp"; }`,
      "# health STATUS WHAT: Warning = WARN, Critical = DOWN (anything else is fine), like the check.",
      'health() { case "$1" in Critical) bad DOWN "$2: $1" ;; Warning) bad WARN "$2: $1" ;; esac; }',
      "temps=0; fans=0; psus=0; max=''",
      "for sys in $(get /redfish/v1/Systems | jq -r '.Members[][\"@odata.id\"]'); do",
      "  get \"$sys\" > \"$tmp.s\"",
      "  health \"$(jq -r '.Status.HealthRollup // .Status.Health // empty' \"$tmp.s\")\" \"$(jq -r '\"System \" + (.Id // \"\")' \"$tmp.s\" | sed 's/ $//')\"",
      ...(powered ? ["  power=$(jq -r '.PowerState // empty' \"$tmp.s\")  # Fail if the server is powered off", '  [ -z "$power" ] || [ "$power" = On ] || bad DOWN "System power is $power"'] : []),
      "done",
      "for ch in $(get /redfish/v1/Chassis | jq -r '.Members[][\"@odata.id\"]'); do",
      "  get \"$ch\" > \"$tmp.c\"",
      "  thermal=$(jq -r '.Thermal[\"@odata.id\"] // empty' \"$tmp.c\"); power=$(jq -r '.Power[\"@odata.id\"] // empty' \"$tmp.c\")",
      '  if [ -n "$thermal" ] && get "$thermal" soft > "$tmp.t"; then',
      "    # Temperatures that have a reading and fans that are present; each one's health counts.",
      "    while IFS='|' read -r kind name reading h; do",
      '      [ "$kind" = T ] && { temps=$((temps + 1)); if [ -z "$max" ] || above "$reading" "$max"; then max=$reading; fi; }',
      '      [ "$kind" = F ] && fans=$((fans + 1))',
      '      health "$h" "$name"',
      "    done < <(jq -r '(.Temperatures // [])[] | select(.ReadingCelsius != null and .Status.State != \"Absent\") | \"T|\\(.Name)|\\(.ReadingCelsius)|\\(.Status.Health // \"\")\"', '(.Fans // [])[] | select(.Status.State != \"Absent\") | \"F|\\(.Name // .FanName)|\\(.Reading // \"\")|\\(.Status.Health // \"\")\"' \"$tmp.t\")",
      "  fi",
      '  if [ -n "$power" ] && get "$power" soft > "$tmp.p"; then',
      "    while IFS='|' read -r name h; do psus=$((psus + 1)); health \"$h\" \"$name\"; done < <(jq -r '(.PowerSupplies // [])[] | select(.Status.State != \"Absent\") | \"\\(.Name)|\\(.Status.Health // \"\")\"' \"$tmp.p\")",
      "  fi",
      "done",
      'rm -f "$tmp".?; latency_ms=$(( $(now_ms) - start )); value=$max',
      '[ "$status" != UP ] || say "All healthy — $temps temps (max ${max:-n/a}°C), $fans fans, $psus PSUs"',
    ],
    ps: [
      ...(user ? [`$auth = 'Basic ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(${pq(user)} + ':' + $bmcPassword))  # Username + password`] : []),
      `$base = ${pq(base)}  # BMC URL`,
      "$sw = [Diagnostics.Stopwatch]::StartNew()",
      `function Get-Rf([string]$Path, [switch]$Soft) { $h = @{ Accept = 'application/json' }${user ? "; $h.Authorization = $auth" : ""}; $r = Invoke-Http -Url $(if ($Path -like 'http*') { $Path } else { $base + $Path }) -Headers $h -Timeout 15${insecure ? " -Insecure" : ""}; if ($r.Status -eq 401) { Verdict 'DOWN' 'Redfish authentication failed (HTTP 401)' }; if ($r.Status -ne 200) { if ($Soft) { return $null }; Verdict 'DOWN' "GET $Path returned HTTP $($r.Status)" }; $r.Body | ConvertFrom-Json }`,
      "# Health: Warning = WARN, Critical = DOWN (anything else is fine), like the check.",
      "function Health($h, $what) { if ($h -eq 'Critical') { Bad 'DOWN' \"${what}: $h\" } elseif ($h -eq 'Warning') { Bad 'WARN' \"${what}: $h\" } }",
      "$temps = @(); $fans = 0; $psus = 0",
      "foreach ($m in (Get-Rf '/redfish/v1/Systems').Members) {",
      "  $sys = Get-Rf $m.'@odata.id'; Health $(if ($sys.Status.HealthRollup) { $sys.Status.HealthRollup } else { $sys.Status.Health }) \"System $($sys.Id)\".Trim()",
      ...(powered ? ["  if ($sys.PowerState -and $sys.PowerState -ne 'On') { Bad 'DOWN' \"System power is $($sys.PowerState)\" }  # Fail if the server is powered off"] : []),
      "}",
      "foreach ($m in (Get-Rf '/redfish/v1/Chassis').Members) {",
      "  $ch = Get-Rf $m.'@odata.id'",
      "  if ($ch.Thermal.'@odata.id' -and ($th = Get-Rf $ch.Thermal.'@odata.id' -Soft)) {",
      "    foreach ($t in $th.Temperatures) { if ($null -eq $t.ReadingCelsius -or $t.Status.State -eq 'Absent') { continue }; $temps += [double]$t.ReadingCelsius; Health $t.Status.Health $t.Name }",
      "    foreach ($f in $th.Fans) { if ($f.Status.State -eq 'Absent') { continue }; $fans++; Health $f.Status.Health $(if ($f.Name) { $f.Name } else { $f.FanName }) }",
      "  }",
      "  if ($ch.Power.'@odata.id' -and ($pw = Get-Rf $ch.Power.'@odata.id' -Soft)) { foreach ($p in $pw.PowerSupplies) { if ($p.Status.State -eq 'Absent') { continue }; $psus++; Health $p.Status.Health $p.Name } }",
      "}",
      "$latencyMs = $sw.ElapsedMilliseconds; if ($temps) { $value = ($temps | Measure-Object -Maximum).Maximum }",
      "if ($LookseeRun.Status -eq 'UP') { Say \"All healthy - $($temps.Count) temps (max $(if ($temps) { $value } else { 'n/a' }) C), $fans fans, $psus PSUs\" }",
    ],
    helpers: ["http"],
  };
}

// ---- Proxmox VE (probes/infra.ts probeProxmox) ---------------------------------------

function proxmox(c: Cfg): Recipe {
  const base = str(c, "url").replace(/\/$/, "");
  const target = str(c, "target", "node");
  const name = str(c, "name");
  const insecure = flag(c, "insecureSkipVerify", true);
  const metric = str(c, "metric", "cpu_percent");
  const expected = str(c, "expectedStatus", "running");
  const maxAge = int(c, "maxAgeHours", 26, 0, 100000);
  const k = insecure ? " -k" : "";
  // Per target: the jq program that judges the API's answer and prints
  // STATUS|VALUE|MESSAGE, and the same in PowerShell.
  const jq: Record<string, string> = {
    cluster:
      '(map(select(.type == "cluster")) | .[0]) as $c | map(select(.type == "node")) as $n | ($n | map(select((.online // 0) == 0))) as $off | if $c and (($c.quorate // 0) == 0) then "DOWN||Cluster has lost quorum" elif ($off | length) > 0 then "DOWN|\\($off | length)|Node(s) offline: \\($off | map(.name) | join(", "))" else "UP|0|\\($n | length) node(s) online\\(if $c then ", quorate" else "" end)" end',
    node:
      '(if $name == "" then .[0] else (map(select(.node == $name)) | .[0]) end) as $x | if $x == null then "DOWN||Node \\($name) not found" elif $x.status != "online" then "DOWN||Node \\($x.node) is \\($x.status)" else "UP|\\((if $metric == "memory_percent" then $x.mem / $x.maxmem * 100 else $x.cpu * 100 end) * 10 | round / 10)|\\($x.node): CPU \\($x.cpu * 1000 | round / 10)%, RAM \\($x.mem / $x.maxmem * 1000 | round / 10)%" end',
    vm:
      'if $name == "" or $name == "*" then (map(select(.status != "running" and ((.template // 0) == 0)))) as $s | "UP|\\($s | length)|\\(length - ($s | length))/\\(length) guests running" else (map(select((.vmid | tostring) == $name or .name == $name)) | .[0]) as $v | if $v == null then "DOWN||Guest \\($name) not found" else "\\(if $v.status == $exp then "UP" else "DOWN" end)||\\($v.type) \\($v.vmid) (\\($v.name)) on \\($v.node): \\($v.status)" end end',
    storage:
      'map(select($name == "" or .storage == $name)) as $m | if ($m | length) == 0 then "DOWN||Storage \\($name) not found" elif ($m | map(select(.status != "available")) | length) > 0 then "DOWN||Unavailable: \\($m | map(select(.status != "available") | "\\(.storage)@\\(.node)") | join(", "))" else ($m | max_by(.disk / .maxdisk)) as $w | "UP|\\($w.disk / $w.maxdisk * 1000 | round / 10)|\\($w.storage)@\\($w.node) \\($w.disk / $w.maxdisk * 1000 | round / 10)% used" end',
    backups:
      'map(select(.type == "vzdump" and .endtime and ($name == "" or .id == $name or .id == ""))) as $d | if ($d | length) == 0 then "DOWN||No finished backup (vzdump) tasks in the cluster task log" else ($d | max_by(.endtime)) as $l | (($now - $l.endtime) / 3600) as $age | ($l.endtime | strftime("%Y-%m-%d %H:%M")) as $when | if $l.status != "OK" then "DOWN|\\($age)|Last backup on \\($l.node) failed: \\($l.status)" elif $age > $max then "DOWN|\\($age)|Last backup finished \\($age * 10 | round / 10)h ago (\\($when) UTC)" else "UP|\\($age * 10 | round / 10)|Last backup OK at \\($when) UTC on \\($l.node)" end end',
  };
  const path: Record<string, string> = { cluster: "/cluster/status", node: "/nodes", vm: "/cluster/resources?type=vm", storage: "/cluster/resources?type=storage", backups: "/cluster/tasks" };
  // Looked up with own(): a target like "constructor" must not find Object's built-ins.
  const jqProg = own(jq, target);
  const apiPath = own(path, target);
  if (!jqProg || !apiPath) return { bash: [`verdict WARN ${sq(`Unknown Proxmox target: ${target}`)}`], ps: [`Verdict 'WARN' ${pq(`Unknown Proxmox target: ${target}`)}`] };
  const psJudge: Record<string, string[]> = {
    cluster: [
      "$cl = $d | Where-Object { $_.type -eq 'cluster' } | Select-Object -First 1; $nodes = @($d | Where-Object { $_.type -eq 'node' }); $off = @($nodes | Where-Object { -not $_.online })",
      "if ($cl -and -not $cl.quorate) { Verdict 'DOWN' 'Cluster has lost quorum' }",
      "if ($off) { $value = $off.Count; Verdict 'DOWN' \"Node(s) offline: $($off.name -join ', ')\" }",
      "$value = 0; Say \"$($nodes.Count) node(s) online$(if ($cl) { ', quorate' })\"",
    ],
    node: [
      "$x = if (-not $name) { @($d)[0] } else { $d | Where-Object { $_.node -eq $name } | Select-Object -First 1 }",
      "if (-not $x) { Verdict 'DOWN' \"Node $name not found\" }; if ($x.status -ne 'online') { Verdict 'DOWN' \"Node $($x.node) is $($x.status)\" }",
      `$value = [math]::Round(${metric === "memory_percent" ? "$x.mem / $x.maxmem * 100" : "$x.cpu * 100"}, 1)  # Metric: ${metric}`,
      "Say ('{0}: CPU {1:0.0}%, RAM {2:0.0}%' -f $x.node, ($x.cpu * 100), ($x.mem / $x.maxmem * 100))",
    ],
    vm: [
      "if (-not $name -or $name -eq '*') { $s = @($d | Where-Object { $_.status -ne 'running' -and -not $_.template }); $value = $s.Count; Say \"$(@($d).Count - $s.Count)/$(@($d).Count) guests running\" }",
      "else { $v = $d | Where-Object { \"$($_.vmid)\" -eq $name -or $_.name -eq $name } | Select-Object -First 1; if (-not $v) { Verdict 'DOWN' \"Guest $name not found\" }",
      "  $line = \"$($v.type) $($v.vmid) ($($v.name)) on $($v.node): $($v.status)\"; if ($v.status -eq $expected) { Say $line } else { Bad 'DOWN' $line } }",
    ],
    storage: [
      "$m = @($d | Where-Object { -not $name -or $_.storage -eq $name }); if (-not $m) { Verdict 'DOWN' \"Storage $name not found\" }",
      "$un = @($m | Where-Object { $_.status -ne 'available' }); if ($un) { Verdict 'DOWN' \"Unavailable: $(($un | ForEach-Object { \"$($_.storage)@$($_.node)\" }) -join ', ')\" }",
      "$w = $m | Sort-Object { $_.disk / $_.maxdisk } -Descending | Select-Object -First 1; $value = [math]::Round($w.disk / $w.maxdisk * 100, 1); Say \"$($w.storage)@$($w.node) $value% used\"",
    ],
    backups: [
      "$dumps = @($d | Where-Object { $_.type -eq 'vzdump' -and $_.endtime -and (-not $name -or $_.id -eq $name -or $_.id -eq '') }); if (-not $dumps) { Verdict 'DOWN' 'No finished backup (vzdump) tasks in the cluster task log' }",
      "$l = $dumps | Sort-Object endtime -Descending | Select-Object -First 1; $age = ([DateTimeOffset]::UtcNow.ToUnixTimeSeconds() - $l.endtime) / 3600; $when = [DateTimeOffset]::FromUnixTimeSeconds($l.endtime).UtcDateTime.ToString('yyyy-MM-dd HH:mm')",
      "$value = [math]::Round($age, 1); if ($l.status -ne 'OK') { Verdict 'DOWN' \"Last backup on $($l.node) failed: $($l.status)\" }",
      `if ($age -gt ${maxAge}) { Verdict 'DOWN' "Last backup finished $([math]::Round($age, 1))h ago ($when UTC)" }  # Max hours since last OK backup`,
      "Say \"Last backup OK at $when UTC on $($l.node)\"",
    ],
  };
  return {
    value: {},
    latency: true,
    secrets: [{ env: "LOOKSEE_PVE_TOKEN_SECRET", ps: "tokenSecret", prompt: "Proxmox API token secret" }],
    needs: JQ_NEEDS,
    bash: [
      ...CURL_HEADER_BASH,
      `base=${sq(base)}  # API URL`,
      `token_id=${sq(str(c, "tokenId"))}  # Token ID`,
      `name=${sq(name)}  # Node / VMID / storage name (Check: ${target})`,
      'tmp=$(mktemp); trap \'rm -f "$tmp"\' EXIT; start=$(now_ms)',
      `code=$(curl -s -o "$tmp"${k} --max-time 15 -K <(curl_header "Authorization: PVEAPIToken=$token_id=$LOOKSEE_PVE_TOKEN_SECRET") -w '%{http_code}' "$base/api2/json${apiPath}") || verdict DOWN "Couldn't reach $base"`,
      "latency_ms=$(( $(now_ms) - start ))",
      '[ "$code" != 401 ] || verdict DOWN "Proxmox rejected the API token (HTTP 401)"',
      `[ "$code" = 200 ] || verdict DOWN ${sq(`GET ${apiPath} returned HTTP `)}"$code"`,
      `res=$(jq -r --arg name "$name" --arg metric ${sq(metric)} --arg exp ${sq(expected)} --argjson max ${maxAge} --argjson now "$(date +%s)" ${sq(`.data | ${jqProg}`)} "$tmp")`,
      "IFS='|' read -r st val why <<< \"$res\"",
      '[ -n "$val" ] && value=$val',
      'if [ "$st" = UP ]; then say "$why"; else bad "$st" "$why"; fi',
    ],
    ps: [
      `$base = ${pq(base)}  # API URL`,
      `$tokenId = ${pq(str(c, "tokenId"))}  # Token ID`,
      `$name = ${pq(name)}  # Node / VMID / storage name (Check: ${target})`,
      ...(target === "vm" ? [`$expected = ${pq(expected)}  # Expected state`] : []),
      `$r = Invoke-Http -Url ($base + '/api2/json${apiPath}') -Headers @{ Authorization = "PVEAPIToken=$tokenId=$tokenSecret" } -Timeout 15${insecure ? " -Insecure" : ""}`,
      "$latencyMs = $r.Ms",
      "if ($r.Status -eq 401) { Verdict 'DOWN' 'Proxmox rejected the API token (HTTP 401)' }",
      `if ($r.Status -ne 200) { Verdict 'DOWN' "GET ${apiPath} returned HTTP $($r.Status)" }`,
      "$d = ($r.Body | ConvertFrom-Json).data",
      ...(own(psJudge, target) ?? []),
    ],
    helpers: ["http"],
  };
}

// ---- VMware ESXi / vCenter (probes/infra.ts probeVmware) -----------------------------

function vmware(c: Cfg): Recipe {
  const base = str(c, "url").replace(/\/$/, "");
  const target = str(c, "target", "vm");
  const name = str(c, "name");
  const insecure = flag(c, "insecureSkipVerify", true);
  const type = target === "datastore" ? "Datastore" : target === "host" ? "HostSystem" : "VirtualMachine";
  const paths = type === "Datastore" ? ["name", "summary.capacity", "summary.freeSpace", "summary.accessible"] : type === "HostSystem" ? ["name", "overallStatus", "runtime.connectionState", "runtime.inMaintenanceMode"] : ["name", "runtime.powerState", "guest.toolsRunningStatus"];
  const env = (b: string) => `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:vim25"><soapenv:Body>${b}</soapenv:Body></soapenv:Envelope>`;
  // The SOAP requests, the same as the engine's. Morefs (SM, PC, VM, RF,
  // VIEW) are filled in from earlier answers.
  const req = {
    sc: env('<urn:RetrieveServiceContent><urn:_this type="ServiceInstance">ServiceInstance</urn:_this></urn:RetrieveServiceContent>'),
    view: env(`<urn:CreateContainerView><urn:_this type="ViewManager">@VM@</urn:_this><urn:container type="Folder">@RF@</urn:container><urn:type>${type}</urn:type><urn:recursive>true</urn:recursive></urn:CreateContainerView>`),
    props: env(
      `<urn:RetrievePropertiesEx><urn:_this type="PropertyCollector">@PC@</urn:_this><urn:specSet><urn:propSet><urn:type>${type}</urn:type>${paths.map((p) => `<urn:pathSet>${p}</urn:pathSet>`).join("")}</urn:propSet><urn:objectSet><urn:obj type="ContainerView">@VIEW@</urn:obj><urn:skip>true</urn:skip><urn:selectSet xsi:type="urn:TraversalSpec" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><urn:name>traverseEntities</urn:name><urn:type>ContainerView</urn:type><urn:path>view</urn:path><urn:skip>false</urn:skip></urn:selectSet></urn:objectSet></urn:specSet><urn:options/></urn:RetrievePropertiesEx>`,
    ),
    logout: env('<urn:Logout><urn:_this type="SessionManager">@SM@</urn:_this></urn:Logout>'),
  };
  const k = insecure ? " -k" : "";
  // Perl: judge the RetrievePropertiesEx answer like the engine
  // (parseVimObjects, then the per-type rules); prints STATUS|VALUE|MESSAGE.
  const judge = String.raw`
my ($xml, $name, $type) = (do { local $/; <STDIN> }, $ENV{NAME}, $ENV{TYPE}); my @o;
while ($xml =~ m{<objects>(.*?)</objects>}gs) { my $b = $1; my %p; while ($b =~ m{<propSet>\s*<name>([^<]+)</name>\s*<val[^>]*>([^<]*)</val>\s*</propSet>}g) { $p{$1} = $2 } push @o, \%p }
my @m = grep { $name eq "" || $name eq "*" || ($_->{name} // "") eq $name } @o;
sub out { print join("|", @_), "\n"; exit 0 }
out("DOWN", "", $name ne "" ? "$type \"$name\" not found" : "No $type objects returned") unless @m;
if ($type eq "VirtualMachine") { my @off = grep { ($_->{"runtime.powerState"} // "") ne "poweredOn" } @m; out(@off ? "DOWN" : "UP", "", "$m[0]{name}: $m[0]{'runtime.powerState'}") if $name ne "" && $name ne "*"; out("UP", scalar @off, (@m - @off) . "/" . scalar(@m) . " VMs powered on") }
if ($type eq "Datastore") { my @r = map { my ($c, $f) = ($_->{"summary.capacity"}, $_->{"summary.freeSpace"}); [$_->{name}, $c > 0 ? int(($c - $f) / $c * 1000 + 0.5) / 10 : 0, int($f / 1e9 + 0.5), ($_->{"summary.accessible"} // "") ne "false"] } @m;
  my @in = grep { !$_->[3] } @r; out("DOWN", "", "Inaccessible: " . join(", ", map { $_->[0] } @in)) if @in; my ($f) = sort { $b->[1] <=> $a->[1] } @r; out("UP", $f->[1], "$f->[0] $f->[1]% used ($f->[2] GB free)") }
my ($st, @is) = ("UP"); for (@m) { my ($ov, $cn) = ($_->{overallStatus} // "", $_->{"runtime.connectionState"} // ""); if ($cn ne "" && $cn ne "connected") { $st = "DOWN"; push @is, "$_->{name} $cn" } elsif ($ov eq "red") { $st = "DOWN"; push @is, "$_->{name} status red" } elsif ($ov eq "yellow") { $st = "WARN" if $st eq "UP"; push @is, "$_->{name} status yellow" } }
out($st, "", @is ? join("; ", @is) : scalar(@m) . " host(s) green and connected");
`;
  return {
    value: {},
    latency: true,
    secrets: [{ env: "LOOKSEE_VSPHERE_PASSWORD", ps: "vspherePassword", prompt: "vSphere password" }],
    needs: { linux: "curl and perl" },
    notes: ["The script logs in to vSphere, reads the properties in one call and logs out again, like the check."],
    bash: [
      `base=${sq(base)}  # Endpoint / vCenter URL`,
      `user=${sq(str(c, "username"))}  # Username`,
      `name=${sq(name)}  # Name (blank or * = all; Check: ${target})`,
      'tmp=$(mktemp -d); trap \'rm -rf "$tmp"\' EXIT; start=$(now_ms)',
      "# soap BODY_FILE: POST one SOAP request to /sdk, keeping the session cookie; fails on a SOAP fault.",
      `soap() { curl -s${k} --max-time 20 -b "$tmp/jar" -c "$tmp/jar" -H 'Content-Type: text/xml; charset=utf-8' -H 'SOAPAction: urn:vim25/8.0' --data-binary @"$1" "$base/sdk" > "$tmp/out" || verdict DOWN "Couldn't reach $base/sdk"; f=$(sed -n 's:.*<faultstring>\\([^<]*\\)</faultstring>.*:\\1:p' "$tmp/out"); [ -z "$f" ] || verdict DOWN "$f"; cat "$tmp/out"; }`,
      "tag() { sed -n \"s:.*<$1[^>]*>\\([^<]*\\)</$1>.*:\\1:p\" | head -n 1; }",
      `printf '%s' ${sq(req.sc)} > "$tmp/sc"; sc=$(soap "$tmp/sc")`,
      "sm=$(printf '%s' \"$sc\" | tag sessionManager); pc=$(printf '%s' \"$sc\" | tag propertyCollector); vm=$(printf '%s' \"$sc\" | tag viewManager); rf=$(printf '%s' \"$sc\" | tag rootFolder)",
      "# Log in: the username and password are XML-escaped into a request file.",
      "esc() { printf '%s' \"$1\" | sed -e 's/&/\\&amp;/g' -e 's/</\\&lt;/g' -e 's/>/\\&gt;/g' -e 's/\"/\\&quot;/g'; }",
      `printf ${sq(env('<urn:Login><urn:_this type="SessionManager">%s</urn:_this><urn:userName>%s</urn:userName><urn:password>%s</urn:password></urn:Login>'))} "$sm" "$(esc "$user")" "$(esc "$LOOKSEE_VSPHERE_PASSWORD")" > "$tmp/login"; soap "$tmp/login" > /dev/null`,
      `printf '%s' ${sq(req.view)} | sed -e "s/@VM@/$vm/" -e "s/@RF@/$rf/" > "$tmp/view"; view=$(soap "$tmp/view" | tag returnval)`,
      `printf '%s' ${sq(req.props)} | sed -e "s/@PC@/$pc/" -e "s/@VIEW@/$view/" > "$tmp/props"; soap "$tmp/props" > "$tmp/result"`,
      `printf '%s' ${sq(req.logout)} | sed -e "s/@SM@/$sm/" > "$tmp/logout"; soap "$tmp/logout" > /dev/null 2>&1`,
      "latency_ms=$(( $(now_ms) - start ))",
      `res=$(NAME="$name" TYPE=${type} perl -e ${sq(judge)} < "$tmp/result")`,
      "IFS='|' read -r st val why <<< \"$res\"",
      '[ -n "$val" ] && value=$val',
      'if [ "$st" = UP ]; then say "$why"; else bad "$st" "$why"; fi',
    ],
    ps: [
      `$base = ${pq(base)}  # Endpoint / vCenter URL`,
      `$user = ${pq(str(c, "username"))}  # Username`,
      `$name = ${pq(name)}  # Name (blank or * = all; Check: ${target})`,
      "$sw = [Diagnostics.Stopwatch]::StartNew(); $cookie = $null",
      "# Soap BODY: POST one SOAP request to /sdk, keeping the session cookie; fails on a SOAP fault.",
      `function Soap([string]$Body) { $h = @{ 'Content-Type' = 'text/xml; charset=utf-8'; SOAPAction = 'urn:vim25/8.0' }; if ($cookie) { $h.Cookie = $cookie }; $r = Invoke-Http -Url "$base/sdk" -Method POST -Headers $h -Body $Body -Timeout 20${insecure ? " -Insecure" : ""}; $vals = $null; if ($r.Response.Headers.TryGetValues('Set-Cookie', [ref]$vals)) { Set-Variable cookie (@($vals)[0].Split(';')[0]) -Scope 1 }; if ($r.Body -match '<faultstring>([^<]*)</faultstring>') { Verdict 'DOWN' $Matches[1] }; if ($r.Status -ne 200) { Verdict 'DOWN' "vSphere SOAP returned HTTP $($r.Status)" }; $r.Body }`,
      "function Tag([string]$Xml, [string]$Name) { if ($Xml -match \"<$Name[^>]*>([^<]*)</$Name>\") { $Matches[1] } }",
      `$sc = Soap ${pq(req.sc)}`,
      "$sm = Tag $sc 'sessionManager'; $pc = Tag $sc 'propertyCollector'; $vmgr = Tag $sc 'viewManager'; $rf = Tag $sc 'rootFolder'",
      "# Log in: the username and password are XML-escaped.",
      "$esc = { param($s) [Security.SecurityElement]::Escape($s) }",
      `[void](Soap (${pq(env('<urn:Login><urn:_this type="SessionManager">@SM@</urn:_this><urn:userName>@USER@</urn:userName><urn:password>@PASS@</urn:password></urn:Login>'))}.Replace('@SM@', $sm).Replace('@USER@', (& $esc $user)).Replace('@PASS@', (& $esc $vspherePassword))))`,
      `$view = Tag (Soap (${pq(req.view)}.Replace('@VM@', $vmgr).Replace('@RF@', $rf))) 'returnval'`,
      `$result = Soap (${pq(req.props)}.Replace('@PC@', $pc).Replace('@VIEW@', $view))`,
      `try { [void](Soap (${pq(req.logout)}.Replace('@SM@', $sm))) } catch { }`,
      "$latencyMs = $sw.ElapsedMilliseconds",
      "# Judge the properties like the check.",
      "$objs = foreach ($m in [regex]::Matches($result, '<objects>([\\s\\S]*?)</objects>')) { $p = @{}; foreach ($q in [regex]::Matches($m.Groups[1].Value, '<propSet>\\s*<name>([^<]+)</name>\\s*<val[^>]*>([^<]*)</val>\\s*</propSet>')) { $p[$q.Groups[1].Value] = $q.Groups[2].Value }; $p }",
      "$mt = @($objs | Where-Object { -not $name -or $name -eq '*' -or $_.name -eq $name })",
      `if (-not $mt) { Verdict 'DOWN' $(if ($name) { "${type} \`"$name\`" not found" } else { 'No ${type} objects returned' }) }`,
      ...(type === "VirtualMachine"
        ? [
            "$off = @($mt | Where-Object { $_['runtime.powerState'] -ne 'poweredOn' })",
            "if ($name -and $name -ne '*') { $line = \"$($mt[0].name): $($mt[0]['runtime.powerState'])\"; if ($off) { Bad 'DOWN' $line } else { Say $line } }",
            "else { $value = $off.Count; Say \"$($mt.Count - $off.Count)/$($mt.Count) VMs powered on\" }",
          ]
        : type === "Datastore"
          ? [
              "$rows = $mt | ForEach-Object { $cap = [double]$_['summary.capacity']; $free = [double]$_['summary.freeSpace']; [pscustomobject]@{ Name = $_.name; Used = $(if ($cap -gt 0) { [math]::Floor(($cap - $free) / $cap * 1000 + 0.5) / 10 } else { 0 }); FreeGb = [math]::Round($free / 1e9); Ok = $_['summary.accessible'] -ne 'false' } }",
              "$in = @($rows | Where-Object { -not $_.Ok }); if ($in) { Verdict 'DOWN' \"Inaccessible: $($in.Name -join ', ')\" }",
              "$f = $rows | Sort-Object Used -Descending | Select-Object -First 1; $value = $f.Used; Say \"$($f.Name) $($f.Used)% used ($($f.FreeGb) GB free)\"",
            ]
          : [
              "foreach ($o in $mt) { $cn = $o['runtime.connectionState']; if ($cn -and $cn -ne 'connected') { Bad 'DOWN' \"$($o.name) $cn\" } elseif ($o.overallStatus -eq 'red') { Bad 'DOWN' \"$($o.name) status red\" } elseif ($o.overallStatus -eq 'yellow') { Bad 'WARN' \"$($o.name) status yellow\" } }",
              "if ($LookseeRun.Status -eq 'UP') { Say \"$($mt.Count) host(s) green and connected\" }",
            ]),
    ],
    helpers: ["http"],
  };
}

export const INFRA_RECIPES: Record<string, (c: Cfg) => Recipe> = { bmc, proxmox, vmware };
