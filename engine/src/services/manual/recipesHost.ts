// "Run it by hand" recipes for the check types the engine judges from data
// it already has, rather than by probing something:
//   - endpoint report types (CPU, memory, disk, endpoint metrics, reboots,
//     change detection, upgradable packages, installed software, RDP
//     sessions) — the agent reports the numbers and the engine judges them
//     (routes/agent.ts, services/endpointMetrics.ts, software.ts,
//     rdpSessions.ts). The scripts read the same numbers with the system's
//     own commands, on the endpoint, and judge them the same way.
//   - push types (heartbeat, push value) — the script makes the call your
//     job makes, with the check's own push URL.
//   - calculated values — the script works the expression out from values
//     you give it (each referenced check's latest value, from its page).
//   - types that only judge history Looksee keeps (SNMP traps, syslog,
//     anomaly baselines, agent check-ins, disk forecasts, vulnerability
//     lookups) have no by-hand equivalent; their entry says why.
//
// Security: settings reach a script only through sq()/pq() quoting or
// int()/num(). The push URL is the same one the check page already shows
// whoever can see the check. The calculated expression becomes code only
// through expr.ts (numbers, operators, known functions, a b c d).

import { type Cfg, type Recipe, int, lines, num, oneLine, pq, sq, str } from "./script.js";
import { PERL_EXPR_SUBS, PS_EXPR_FUNCS, parseExpression, toPerl, toPs } from "./expr.js";
import { own } from "../../lib/own.js";

const sevOf = (c: Cfg, key = "severity", d = "warn") => (str(c, key, d) === "down" ? "DOWN" : "WARN");
const none = (why: string): Recipe => ({ bash: null, mac: null, ps: null, why: { linux: why, macos: why, windows: why } });

// ---- CPU / memory / disk (routes/agent.ts evaluateReportChecks) ------------------------

/** Percent checks with Warn / Critical at N % (at or above, like the engine). */
function percentCheck(c: Cfg, what: string, read: { bash: string[]; mac: string[]; ps: string[] }): Recipe {
  const w = num(c, "warnPercent");
  const cr = num(c, "criticalPercent");
  const tailB = [
    ...(cr != null ? [`if ! below "$value" ${cr}; then bad DOWN "${what} \${value}%"  # Critical at ${cr}%`] : []),
    ...(w != null ? [`${cr != null ? "elif" : "if"} ! below "$value" ${w}; then bad WARN "${what} \${value}%"  # Warn at ${w}%`] : []),
    ...(cr != null || w != null ? ["fi"] : []),
    '[ "$status" != UP ] || say "' + what + ' ${value}%"',
  ];
  const tailP = [
    ...(cr != null ? [`if ($value -ge ${cr}) { Bad 'DOWN' "${what} $value%" }  # Critical at ${cr}%`] : []),
    ...(w != null ? [`${cr != null ? "elseif" : "if"} ($value -ge ${w}) { Bad 'WARN' "${what} $value%" }  # Warn at ${w}%`] : []),
    `if ($LookseeRun.Status -eq 'UP') { Say "${what} $value%" }`,
  ];
  return { value: { unit: "%" }, bash: [...read.bash, ...tailB], mac: [...read.mac, ...tailB], ps: [...read.ps, ...tailP] };
}

const CPU = {
  bash: ["# CPU busy % over one second, from /proc/stat (the same counters the agent reads).", "read -r _ a1 b1 c1 d1 e1 f1 g1 h1 _ < /proc/stat; sleep 1; read -r _ a2 b2 c2 d2 e2 f2 g2 h2 _ < /proc/stat", "busy=$(( (a2+b2+c2+f2+g2+h2) - (a1+b1+c1+f1+g1+h1) )); idle=$(( (d2+e2) - (d1+e1) ))", "value=$(awk -v b=\"$busy\" -v i=\"$idle\" 'BEGIN { printf \"%.1f\", b * 100 / (b + i) }')"],
  mac: ["# CPU busy % over one second (top's second sample).", "value=$(top -l 2 -n 0 -s 1 | grep 'CPU usage' | tail -n 1 | awk '{ gsub(\"%\", \"\"); printf \"%.1f\", $3 + $5 }')"],
  ps: ["# CPU busy % over one second.", "$value = [math]::Round(((Get-Counter '\\Processor(_Total)\\% Processor Time' -SampleInterval 1 -MaxSamples 1).CounterSamples[0].CookedValue), 1)"],
};
const MEM = {
  bash: ["# Memory used %: (total - available) / total, from /proc/meminfo (cache that can be freed counts as available).", "value=$(awk '/^MemTotal:/ { t = $2 } /^MemAvailable:/ { a = $2 } END { printf \"%.1f\", (t - a) * 100 / t }' /proc/meminfo)"],
  mac: ["# Memory used %: pages in use (active + wired + compressed) of the total.", "pg=$(sysctl -n hw.pagesize); total=$(sysctl -n hw.memsize)", "value=$(vm_stat | awk -v p=\"$pg\" -v t=\"$total\" '/Pages active/ { a = $3 } /Pages wired/ { w = $4 } /occupied by compressor/ { c = $5 } END { printf \"%.1f\", (a + w + c) * p * 100 / t }')"],
  ps: ["# Memory used %: (total - free) / total.", "$os = Get-CimInstance Win32_OperatingSystem; $value = [math]::Round(($os.TotalVisibleMemorySize - $os.FreePhysicalMemory) * 100 / $os.TotalVisibleMemorySize, 1)"],
};
const DISK = {
  bash: ["# Disk used % of / (the agent's default --disk-path).", "value=$(df -P / | awk 'NR == 2 { gsub(\"%\", \"\", $5); print $5 }')"],
  mac: ["# Disk used % of / (the agent's default --disk-path).", "value=$(df -P / | awk 'NR == 2 { gsub(\"%\", \"\", $5); print $5 }')"],
  ps: ["# Disk used % of C:\\ (the agent's default --disk-path).", "$d = Get-PSDrive C; $value = [math]::Round($d.Used * 100 / ($d.Used + $d.Free), 1)"],
};

// ---- Endpoint metric (services/endpointMetrics.ts evaluateEndpointMetric) ---------------------

type MetricRead = { label: string; unit?: string; kind?: "boolean"; expect?: boolean; agg?: "max" | "min" | "sum"; instance?: string; bash?: string; mac?: string; ps?: string };

// Each metric's reader prints "name|value" lines (one per disk, interface…;
// value 1/0 for yes/no metrics). Only metrics that a standard system
// command can read the same way are listed; the rest come from the agent's
// own collectors and have no single equivalent command.
const METRICS: Record<string, MetricRead> = {
  "cpu.percent": { label: "CPU usage", unit: "%", bash: `${CPU.bash.slice(1).join("; ")}; echo "|$value"`, mac: `${CPU.mac.slice(1).join("; ")}; echo "|$value"`, ps: `${CPU.ps.slice(1).join("; ")}; "|$value"` },
  "load.1": { label: "Load average 1 min (per core)", bash: "awk -v c=\"$(getconf _NPROCESSORS_ONLN)\" '{ printf \"|%.2f\\n\", $1 / c }' /proc/loadavg", mac: "sysctl -n vm.loadavg | awk -v c=\"$(sysctl -n hw.ncpu)\" '{ printf \"|%.2f\\n\", $2 / c }'" },
  "load.5": { label: "Load average 5 min (per core)", bash: "awk -v c=\"$(getconf _NPROCESSORS_ONLN)\" '{ printf \"|%.2f\\n\", $2 / c }' /proc/loadavg", mac: "sysctl -n vm.loadavg | awk -v c=\"$(sysctl -n hw.ncpu)\" '{ printf \"|%.2f\\n\", $3 / c }'" },
  "load.15": { label: "Load average 15 min (per core)", bash: "awk -v c=\"$(getconf _NPROCESSORS_ONLN)\" '{ printf \"|%.2f\\n\", $3 / c }' /proc/loadavg", mac: "sysctl -n vm.loadavg | awk -v c=\"$(sysctl -n hw.ncpu)\" '{ printf \"|%.2f\\n\", $4 / c }'" },
  "mem.percent": { label: "Memory used", unit: "%", bash: `${MEM.bash[1]}; echo "|$value"`, mac: `${MEM.mac.slice(1).join("; ")}; echo "|$value"`, ps: `${MEM.ps[1]}; "|$value"` },
  "mem.available_mb": { label: "Memory available", unit: " MB", bash: "awk '/^MemAvailable:/ { printf \"|%.0f\\n\", $2 / 1024 }' /proc/meminfo", ps: "'|' + [math]::Round((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1024)" },
  "swap.percent": { label: "Swap / page file used", unit: "%", bash: "awk '/^SwapTotal:/ { t = $2 } /^SwapFree:/ { f = $2 } END { if (t) printf \"|%.1f\\n\", (t - f) * 100 / t }' /proc/meminfo", ps: "$pf = @(Get-CimInstance Win32_PageFileUsage); if ($pf) { '|' + [math]::Round(($pf | Measure-Object CurrentUsage -Sum).Sum * 100 / ($pf | Measure-Object AllocatedBaseSize -Sum).Sum, 1) }" },
  "procs.total": { label: "Process count", bash: "echo \"|$(ps -A --no-headers | wc -l)\"", mac: "echo \"|$(ps -A | tail -n +2 | wc -l | tr -d ' ')\"", ps: "'|' + @(Get-Process).Count" },
  "procs.zombies": { label: "Zombie processes", bash: "echo \"|$(ps -A -o stat= | grep -c '^Z')\"", mac: "echo \"|$(ps -A -o stat= | grep -c '^Z')\"" },
  "uptime.hours": { label: "Uptime", unit: " h", bash: "awk '{ printf \"|%.1f\\n\", $1 / 3600 }' /proc/uptime", mac: "echo \"|$(( ($(date +%s) - $(sysctl -n kern.boottime | sed 's/.*sec = \\([0-9]*\\).*/\\1/')) / 3600 ))\"", ps: "'|' + [math]::Round(((Get-Date) - (Get-CimInstance Win32_OperatingSystem).LastBootUpTime).TotalHours, 1)" },
  "reboot.pending": {
    label: "Reboot pending",
    kind: "boolean",
    expect: false,
    bash: "if [ -f /var/run/reboot-required ] || { command -v needs-restarting >/dev/null && ! needs-restarting -r >/dev/null 2>&1; }; then echo '|1'; else echo '|0'; fi",
    ps: "$p = (Test-Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Component Based Servicing\\RebootPending') -or (Test-Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\WindowsUpdate\\Auto Update\\RebootRequired') -or [bool](Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager' -Name PendingFileRenameOperations -ErrorAction SilentlyContinue); '|' + [int]$p",
  },
  "users.count": { label: "Logged-in sessions", bash: "echo \"|$(who | wc -l | tr -d ' ')\"", mac: "echo \"|$(who | wc -l | tr -d ' ')\"", ps: "'|' + @((quser 2>$null) | Select-Object -Skip 1).Count" },
  "disk.used_percent": { label: "Disk used", unit: "%", agg: "max", instance: "mount", bash: "df -P -x tmpfs -x devtmpfs -x squashfs -x overlay 2>/dev/null | awk 'NR > 1 { gsub(\"%\", \"\", $5); print $6 \"|\" $5 }'", mac: "df -P -l | awk 'NR > 1 && $1 ~ /^\\/dev/ { gsub(\"%\", \"\", $5); print $6 \"|\" $5 }'", ps: "Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Used -gt 0 } | ForEach-Object { $_.Root + '|' + [math]::Round($_.Used * 100 / ($_.Used + $_.Free), 1) }" },
  "disk.free_gb": { label: "Disk free space", unit: " GB", agg: "min", instance: "mount", bash: "df -P -k -x tmpfs -x devtmpfs -x squashfs -x overlay 2>/dev/null | awk 'NR > 1 { printf \"%s|%.1f\\n\", $6, $4 * 1024 / 1e9 }'", mac: "df -P -k -l | awk 'NR > 1 && $1 ~ /^\\/dev/ { printf \"%s|%.1f\\n\", $6, $4 * 1024 / 1e9 }'", ps: "Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Used -gt 0 } | ForEach-Object { $_.Root + '|' + [math]::Round($_.Free / 1e9, 1) }" },
  "disk.inodes_percent": { label: "Inodes used", unit: "%", agg: "max", instance: "mount", bash: "df -P -i -x tmpfs -x devtmpfs -x squashfs -x overlay 2>/dev/null | awk 'NR > 1 && $5 != \"-\" { gsub(\"%\", \"\", $5); print $6 \"|\" $5 }'" },
  "disk.read_only": { label: "Filesystem went read-only", kind: "boolean", expect: false, instance: "mount", bash: "awk '$3 !~ /^(tmpfs|proc|sysfs|squashfs|overlay|cgroup2?|devtmpfs|devpts|securityfs|pstore|bpf|debugfs|tracefs|mqueue|hugetlbfs|configfs|fusectl|autofs|ramfs)$/ { print $2 \"|\" ($4 ~ /(^|,)ro(,|$)/ ? 1 : 0) }' /proc/mounts" },
  "disk.mounted": { label: "Mount present and responsive", kind: "boolean", expect: true, instance: "mount", bash: 'm=${instance:-/}; if with_timeout 5 stat "$m" >/dev/null 2>&1 && grep -q " $m " /proc/mounts; then echo "$m|1"; else echo "$m|0"; fi', ps: "$m = if ($instance) { $instance } else { 'C:\\' }; \"$m|\" + [int](Test-Path -LiteralPath $m)" },
  "net.up": { label: "Interface is up", kind: "boolean", expect: true, instance: "interface", bash: 'for i in /sys/class/net/*; do n=${i##*/}; [ "$(cat "$i/operstate")" = up ] && echo "$n|1" || echo "$n|0"; done', ps: "[Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | ForEach-Object { $_.Name + '|' + [int]($_.OperationalStatus -eq 'Up') }" },
  "port.listening": { label: "Port is listening locally", kind: "boolean", expect: true, instance: "port", bash: '(ss -ltnuH 2>/dev/null || netstat -ltnu) | awk -v p="$instance" \'{ n = split($5 $4, a, ":"); if (a[n] == p) f = 1 } END { print "port " p "|" (f ? 1 : 0) }\'', mac: 'echo "port $instance|$(lsof -nP -iTCP:"$instance" -sTCP:LISTEN >/dev/null 2>&1 && echo 1 || echo 0)"', ps: "\"port $instance|\" + [int]([bool](Get-NetTCPConnection -State Listen -LocalPort $instance -ErrorAction SilentlyContinue) -or [bool](Get-NetUDPEndpoint -LocalPort $instance -ErrorAction SilentlyContinue))" },
  "tcp.established": { label: "TCP connections established", bash: "echo \"|$(ss -tnH state established 2>/dev/null | wc -l)\"", ps: "'|' + @(Get-NetTCPConnection -State Established -ErrorAction SilentlyContinue).Count" },
  "tcp.time_wait": { label: "TCP connections in TIME_WAIT", bash: "echo \"|$(ss -tnH state time-wait 2>/dev/null | wc -l)\"", ps: "'|' + @(Get-NetTCPConnection -State TimeWait -ErrorAction SilentlyContinue).Count" },
  "tcp.close_wait": { label: "TCP connections in CLOSE_WAIT", bash: "echo \"|$(ss -tnH state close-wait 2>/dev/null | wc -l)\"", ps: "'|' + @(Get-NetTCPConnection -State CloseWait -ErrorAction SilentlyContinue).Count" },
  "defender.enabled": { label: "Defender antivirus enabled", kind: "boolean", expect: true, ps: "'|' + [int](Get-MpComputerStatus).AntivirusEnabled" },
  "defender.realtime": { label: "Defender real-time protection on", kind: "boolean", expect: true, ps: "'|' + [int](Get-MpComputerStatus).RealTimeProtectionEnabled" },
  "defender.signature_age_days": { label: "Defender signature age", unit: " days", ps: "'|' + (Get-MpComputerStatus).AntivirusSignatureAge" },
  "firewall.enabled": { label: "Firewall enabled", kind: "boolean", expect: true, bash: "if ufw status 2>/dev/null | grep -q 'Status: active' || firewall-cmd --state 2>/dev/null | grep -q running || nft list ruleset 2>/dev/null | grep -q 'hook input'; then echo '|1'; else echo '|0'; fi", mac: "echo \"|$(/usr/libexec/ApplicationFirewall/socketfilterfw --getglobalstate | grep -q enabled && echo 1 || echo 0)\"", ps: "'|' + [int](-not (Get-NetFirewallProfile | Where-Object { -not $_.Enabled }))" },
  "time.synced": { label: "Clock is NTP-synchronized", kind: "boolean", expect: true, bash: "echo \"|$(timedatectl show -p NTPSynchronized --value 2>/dev/null | grep -q yes && echo 1 || echo 0)\"", ps: "'|' + [int]((w32tm /query /status 2>$null | Select-String 'Source:' | Select-String -NotMatch 'Local CMOS|Free-running') -ne $null)" },
  "battery.percent": { label: "Battery charge", unit: "%", bash: "for b in /sys/class/power_supply/BAT*; do [ -f \"$b/capacity\" ] && echo \"${b##*/}|$(cat \"$b/capacity\")\"; done", mac: "pmset -g batt | grep -o '[0-9]*%' | head -n 1 | tr -d '%' | sed 's/^/|/'", ps: "Get-CimInstance Win32_Battery | ForEach-Object { '|' + $_.EstimatedChargeRemaining }" },
  "smart.healthy": { label: "SMART health passed", kind: "boolean", expect: true, instance: "device", bash: "for d in $(smartctl --scan | awk '{ print $1 }'); do smartctl -H \"$d\" | grep -qE 'PASSED|OK$' && echo \"$d|1\" || echo \"$d|0\"; done", mac: "for d in $(smartctl --scan | awk '{ print $1 }'); do smartctl -H \"$d\" | grep -qE 'PASSED|OK$' && echo \"$d|1\" || echo \"$d|0\"; done", ps: "Get-PhysicalDisk | ForEach-Object { $_.FriendlyName + '|' + [int]($_.HealthStatus -eq 'Healthy') }" },
};

function hostMetric(c: Cfg): Recipe {
  const key = str(c, "metric");
  const m = own(METRICS, key);
  if (!m) return none(`"${key || "(none)"}" comes from the agent's own collectors (performance data, hardware sensors, I/O counters…); there's no single system command that reads it the same way. The check page shows the agent's latest reading.`);
  const instance = str(c, "instance");
  const excl = lines(c, "exclude", true);
  const bool = m.kind === "boolean";
  const exp = c.expect == null || c.expect === "" ? (m.expect ?? true) : c.expect === true || c.expect === "true";
  const s = sevOf(c, "severity", "down");
  const agg = m.agg ?? "max";
  // Picking the readings: an exact instance name wins, otherwise names
  // containing it (case ignored); exclusions are left out; then
  // max / min / sum, or every yes/no reading compared with the expected one.
  const judge = String.raw`
my ($inst, @ex) = (lc($ENV{INST} // ""), grep { length } map { s/^\s+|\s+$//gr } split /\n/, ($ENV{EXCL} // "")); my @r = grep { length($_->[1]) } map { [split /\|/, $_, 2] } grep { /\|/ } split /\n/, ($ENV{ROWS} // "");
sub g { my $p = quotemeta shift; $p =~ s/\\\*/.*/g; $p =~ s/\\\?/./g; qr/^$p$/i } my @exr = map { g($_) } @ex; @r = grep { my $n = $_->[0]; !grep { $n =~ $_ } @exr } @r if $ENV{HASINST};
my @x = grep { lc($_->[0]) eq $inst } @r; @r = @x ? @x : grep { $inst eq "" || $inst eq "*" || index(lc $_->[0], $inst) >= 0 } @r;
print("NONE||\n"), exit unless @r;
if ($ENV{BOOL}) { my @bad = grep { ($_->[1] != 0) != ($ENV{EXPECT} eq "1") } @r; print @bad ? "BAD|" . scalar(@bad) . "|$ENV{LABEL}: " . (join(", ", grep { length } map { $_->[0] } @bad) || ($ENV{EXPECT} eq "1" ? "no" : "yes")) . "\n" : "UP|0|$ENV{LABEL}: " . ($ENV{EXPECT} eq "1" ? "yes" : "no") . (@r > 1 ? " (" . scalar(@r) . ")" : "") . "\n"; exit }
my $c; if ($ENV{AGG} eq "sum") { my $s = 0; $s += $_->[1] for @r; $c = [ "total", $s ] } else { ($c) = sort { $ENV{AGG} eq "min" ? $a->[1] <=> $b->[1] : $b->[1] <=> $a->[1] } @r }
my $v = $c->[1] + 0; my $f = abs($v) >= 100 ? sprintf("%.0f", $v) : sprintf("%.2f", $v) + 0; print "UP|$v|$ENV{LABEL}: $f$ENV{UNIT}" . ((@r > 1 || (length $c->[0] && $ENV{HASINST})) ? " ($c->[0])" : "") . "\n";
`;
  const unavailable = (os: string) => `${m.label} isn't read by a standard command on ${os} — the agent reads it with its own collector there.`;
  const bodyB = (reader: string) => [
    `instance=${sq(instance)}  # ${m.instance ? `${m.instance[0].toUpperCase()}${m.instance.slice(1)}` : "Instance"} (blank = all)`,
    `# ${m.label}: one "name|value" line per ${m.instance ?? "reading"}${bool ? " (1 = yes, 0 = no)" : ""}.`,
    `rows=$(${reader})`,
    `res=$(ROWS="$rows" INST="$instance" EXCL=${sq(excl.join("\n"))} LABEL=${sq(m.label)} UNIT=${sq(m.unit ?? "")} AGG=${agg}${bool ? ` BOOL=1 EXPECT=${exp ? 1 : 0}` : ""}${m.instance ? " HASINST=1" : ""} perl -e ${sq(judge)})`,
    "IFS='|' read -r st val why <<< \"$res\"",
    `[ "$st" != NONE ] || verdict UNKNOWN "${m.label} isn't reported by this endpoint\${instance:+ (no ${m.instance ?? "match"} matching $instance)}"`,
    ...(bool ? [`value=$val; if [ "$st" = BAD ]; then bad ${s} "$why"; else say "$why"; fi  # Status when it isn't ${exp ? "yes" : "no"}: ${s}`] : ['value=$val; say "$why"']),
  ];
  return {
    value: { unit: bool ? "" : (m.unit ?? "") },
    why: { linux: m.bash ? undefined : unavailable("Linux"), macos: (m.mac ?? (m.bash && !m.bash.includes("/proc") && !m.bash.includes("/sys/") && !m.bash.includes("ss ") ? m.bash : undefined)) ? undefined : unavailable("macOS"), windows: m.ps ? undefined : unavailable("Windows") },
    bash: m.bash ? bodyB(m.bash) : null,
    mac: m.mac ? bodyB(m.mac) : m.bash && !m.bash.includes("/proc") && !m.bash.includes("/sys/") && !m.bash.includes("ss ") ? bodyB(m.bash) : null,
    ps: m.ps
      ? [
          `$instance = ${pq(instance)}  # ${m.instance ?? "Instance"} (blank = all)`,
          `$excl = @(${excl.map(pq).join(", ")})  # Exclude`,
          `# ${m.label}: one "name|value" line per ${m.instance ?? "reading"}${bool ? " (1 = yes, 0 = no)" : ""}.`,
          `$rows = @(& { ${m.ps} } | Where-Object { $_ -match '\\|' } | ForEach-Object { $n, $v = "$_" -split '\\|', 2; if ($v -ne '') { [pscustomobject]@{ Name = $n; Value = [double]$v } } })`,
          ...(m.instance ? ["$rows = @($rows | Where-Object { $nm = $_.Name; -not ($excl | Where-Object { $nm -like $_ }) })"] : []),
          "$exact = @($rows | Where-Object { $instance -and $_.Name -eq $instance }); $rows = if ($exact) { $exact } else { @($rows | Where-Object { -not $instance -or $instance -eq '*' -or $_.Name.ToLower().Contains($instance.ToLower()) }) }",
          `if (-not $rows) { Verdict 'UNKNOWN' "${m.label} isn't reported by this endpoint$(if ($instance) { ' (no ${m.instance ?? "match"} matching ' + $instance + ')' })" }`,
          ...(bool
            ? [
                `$badR = @($rows | Where-Object { [bool]$_.Value -ne $${exp} }); $value = $badR.Count`,
                `if ($badR) { Bad '${s}' "${m.label}: $(if (($badR.Name | Where-Object { $_ }) ) { ($badR.Name | Where-Object { $_ }) -join ', ' } else { '${exp ? "no" : "yes"}' })" } else { Say "${m.label}: ${exp ? "yes" : "no"}$(if ($rows.Count -gt 1) { " ($($rows.Count))" })" }  # Status when it isn't ${exp ? "yes" : "no"}: ${s}`,
              ]
            : [
                `$pick = ${agg === "sum" ? "[pscustomobject]@{ Name = 'total'; Value = ($rows | Measure-Object Value -Sum).Sum }" : `$rows | Sort-Object Value${agg === "min" ? "" : " -Descending"} | Select-Object -First 1`}; $value = $pick.Value`,
                `Say "${m.label}: $([math]::Round($value, 2))${m.unit ?? ""}$(if ($rows.Count -gt 1${m.instance ? " -or $pick.Name" : ""}) { " ($($pick.Name))" })"`,
              ]),
        ]
      : null,
  };
}

// ---- Reboot detection / change detection (endpointMetrics.ts) ---------------------------------

function hostReboot(c: Cfg): Recipe {
  const hold = int(c, "holdMinutes", 15, 0, 100000);
  const s = sevOf(c);
  const tailB = [
    "# Remembered between runs: the previous boot time and when a reboot was seen.",
    'f=$(state_file reboot); read -r prev seen < "$f" 2>/dev/null; now=$(date +%s)',
    '[ -n "$prev" ] && [ $((boot - prev)) -gt 60 ] && seen=$now; echo "$boot ${seen:-0}" > "$f"',
    "value=$(awk -v b=\"$boot\" -v n=\"$now\" 'BEGIN { printf \"%.1f\", (n - b) / 3600 }'); when=$(date -u -d \"@$boot\" '+%Y-%m-%d %H:%M' 2>/dev/null || date -u -r \"$boot\" '+%Y-%m-%d %H:%M')",
    `[ "\${seen:-0}" -gt 0 ] && [ $((now - seen)) -lt ${hold * 60} ] && verdict ${s} "Rebooted at $when UTC"  # Hold the alert ${hold} min`,
    'say "Up since $when UTC"',
  ];
  return {
    value: { unit: " h" },
    notes: ["A reboot is seen by comparing the boot time with the previous run of this script on the same machine."],
    bash: ["boot=$(( $(date +%s) - $(cut -d. -f1 /proc/uptime) ))", ...tailB],
    mac: ["boot=$(sysctl -n kern.boottime | sed 's/.*sec = \\([0-9]*\\).*/\\1/')", ...tailB],
    ps: [
      "$boot = [DateTimeOffset]::new((Get-CimInstance Win32_OperatingSystem).LastBootUpTime).ToUnixTimeSeconds(); $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()",
      "# Remembered between runs: the previous boot time and when a reboot was seen.",
      "$f = State-File 'reboot'; $prev, $seen = if (Test-Path $f) { (Get-Content $f -Raw).Trim() -split ' ' } else { $null, 0 }",
      "if ($prev -and $boot - [long]$prev -gt 60) { $seen = $now }; Set-Content $f \"$boot $seen\"",
      "$value = [math]::Round(($now - $boot) / 3600, 1); $when = [DateTimeOffset]::FromUnixTimeSeconds($boot).UtcDateTime.ToString('yyyy-MM-dd HH:mm')",
      `if ([long]$seen -gt 0 -and $now - [long]$seen -lt ${hold * 60}) { Verdict '${s}' "Rebooted at $when UTC" }  # Hold the alert ${hold} min`,
      'Say "Up since $when UTC"',
    ],
  };
}

function hostChange(c: Cfg): Recipe {
  const what = str(c, "what", "sessions");
  const s = sevOf(c);
  const label = what.replace(/_/g, " ");
  // How each list is read: one item per line, the same kind of items the
  // agent reports.
  const read: Record<string, { bash: string; mac: string; ps: string }> = {
    sessions: { bash: "who | awk '{ print $1 \"@\" $2 ($5 ? \" from \" $5 : \"\") }' | tr -d '()'", mac: "who | awk '{ print $1 \"@\" $2 ($6 ? \" from \" $6 : \"\") }' | tr -d '()'", ps: "(quser 2>$null | Select-Object -Skip 1) | ForEach-Object { $p = ($_.Trim() -replace '^>', '') -split '\\s+'; \"$($p[0])@$($p[1])\" }" },
    listening_ports: { bash: "ss -ltnuHp 2>/dev/null | awk '{ n = split($5, a, \":\"); p = \"\"; if (match($0, /\"[^\"]+\"/)) p = \" (\" substr($0, RSTART + 1, RLENGTH - 2) \")\"; print $1 \"/\" a[n] p }'", mac: "lsof -nP -iTCP -sTCP:LISTEN -iUDP | awk 'NR > 1 { n = split($9, a, \":\"); print tolower($8) \"/\" a[n] \" (\" $1 \")\" }'", ps: "@(Get-NetTCPConnection -State Listen | ForEach-Object { \"tcp/$($_.LocalPort) ($((Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName))\" }) + @(Get-NetUDPEndpoint | ForEach-Object { \"udp/$($_.LocalPort) ($((Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName))\" })" },
    interfaces: { bash: "ip -o addr show | awk '{ split($4, a, \"/\"); ad[$2] = ad[$2] (ad[$2] ? \",\" : \"\") a[1] } END { for (i in ad) { m = \"\"; f = \"/sys/class/net/\" i \"/address\"; getline m < f; print i \" \" m \" \" ad[i] } }'", mac: "ifconfig | awk '/^[a-z]/ { n = $1; sub(\":\", \"\", n) } /ether/ { m[n] = $2 } /inet / { a[n] = a[n] (a[n] ? \",\" : \"\") $2 } END { for (i in a) print i \" \" m[i] \" \" a[i] }'", ps: "Get-NetAdapter | ForEach-Object { \"$($_.Name) $($_.MacAddress.Replace('-', ':').ToLower()) $((Get-NetIPAddress -InterfaceIndex $_.ifIndex -ErrorAction SilentlyContinue).IPAddress -join ',')\" }" },
    mounts: { bash: "df -P -T -x tmpfs -x devtmpfs -x squashfs -x overlay | awk 'NR > 1 { print $7 \" (\" $2 \")\" }'", mac: "mount | awk '{ print $3 \" (\" substr($4, 2, length($4) - 2) \")\" }' | sed 's/,.*)/)/'", ps: "Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Used -gt 0 } | ForEach-Object { \"$($_.Root) ($((Get-Volume -DriveLetter $_.Name -ErrorAction SilentlyContinue).FileSystemType))\" }" },
    inventory: { bash: "{ echo \"os: $(. /etc/os-release && echo \"$PRETTY_NAME\")\"; echo \"kernel: $(uname -r)\"; echo \"cpu: $(awk -F': ' '/model name/ { print $2; exit }' /proc/cpuinfo)\"; echo \"memory: $(awk '/MemTotal/ { print $2 }' /proc/meminfo) kB\"; echo \"hostname: $(hostname)\"; }", mac: "{ echo \"os: $(sw_vers -productVersion)\"; echo \"kernel: $(uname -r)\"; echo \"cpu: $(sysctl -n machdep.cpu.brand_string)\"; echo \"memory: $(sysctl -n hw.memsize)\"; echo \"hostname: $(hostname)\"; }", ps: "$o = Get-CimInstance Win32_OperatingSystem; \"os: $($o.Caption) $($o.Version)\"; \"cpu: $((Get-CimInstance Win32_Processor | Select-Object -First 1).Name)\"; \"memory: $($o.TotalVisibleMemorySize) kB\"; \"hostname: $env:COMPUTERNAME\"" },
  };
  const r = own(read, what) ?? read.sessions;
  const tailB = [
    "# Compare with the previous run's list; for sessions only new ones count (people logging off is normal).",
    `f=$(state_file ${sq(`change-${what}`)}); prev=$(cat "$f" 2>/dev/null); printf '%s\\n' "$now" > "$f"; value=$(printf '%s\\n' "$now" | grep -c .)`,
    `[ -n "$prev" ] || verdict UP "Baseline recorded ($value ${label})"`,
    "added=$(comm -23 <(printf '%s\\n' \"$now\") <(printf '%s\\n' \"$prev\") | paste -sd, -); removed=$(comm -13 <(printf '%s\\n' \"$now\") <(printf '%s\\n' \"$prev\") | paste -sd, -)",
    ...(what === "sessions" ? ["removed=''"] : []),
    `[ -z "$added$removed" ] || verdict ${s} "${label} changed: \${added:++ $added}\${removed:+  - $removed}"`,
    `say "No change ($value ${label})"`,
  ];
  return {
    value: {},
    notes: ["Changes are found by comparing with the previous run of this script on the same machine; the check also holds its alert for the hold time."],
    bash: [`now=$(${r.bash} | sort -u)`, ...tailB],
    mac: [`now=$(${r.mac} | sort -u)`, ...tailB],
    ps: [
      `$now = @(& { ${r.ps} } | ForEach-Object { "$_".Trim() } | Where-Object { $_ } | Sort-Object -Unique); $value = $now.Count`,
      "# Compare with the previous run's list; for sessions only new ones count (people logging off is normal).",
      `$f = State-File ${pq(`change-${what}`)}; $prev = if (Test-Path $f) { @(Get-Content $f) }; Set-Content $f $now`,
      `if ($null -eq $prev) { Verdict 'UP' "Baseline recorded ($value ${label})" }`,
      `$added = @($now | Where-Object { $prev -notcontains $_ }); $removed = ${what === "sessions" ? "@()" : "@($prev | Where-Object { $now -notcontains $_ })"}`,
      `if ($added -or $removed) { Verdict '${s}' ("${label} changed: " + $(if ($added) { '+ ' + ($added -join ', ') }) + $(if ($removed) { '  - ' + ($removed -join ', ') })) }`,
      `Say "No change ($value ${label})"`,
    ],
  };
}

// ---- Upgradable packages / installed software (software.ts) --------------------------------

function hostPackages(c: Cfg): Recipe {
  const failOn = str(c, "failOn", "security");
  const s = sevOf(c);
  const secOnly = c.securityOnly === true || c.securityOnly === "true";
  const excl = lines(c, "exclude", true);
  const thresholds = ["warnAbove", "warnBelow", "criticalAbove", "criticalBelow"].some((k) => num(c, k) != null);
  const judgeB = [
    `excl=${sq(excl.join("\n"))}  # Exclude packages`,
    "# Drop excluded packages (whole names, * wildcards, case ignored).",
    'list=$(printf \'%s\\n\' "$list" | while IFS=\'|\' read -r name sec; do [ -n "$name" ] || continue; skip=0; while IFS= read -r p; do [ -n "$p" ] && case "$(echo "$name" | tr A-Z a-z)" in $(echo "$p" | tr A-Z a-z)) skip=1 ;; esac; done <<< "$excl"; [ "$skip" = 1 ] || echo "$name|$sec"; done)',
    ...(secOnly ? ["list=$(printf '%s\\n' \"$list\" | grep '|1$')  # Only count security updates"] : []),
    "value=$(printf '%s\\n' \"$list\" | grep -c .); security=$(printf '%s\\n' \"$list\" | grep -c '|1$')",
    'shown=$(printf \'%s\\n\' "$list" | cut -d\'|\' -f1 | head -n 10 | paste -sd, - | sed \'s/,/, /g\')',
    'if [ "$value" -gt 0 ]; then why="$value upgradable$([ "$security" -gt 0 ] && echo " ($security security)"): $shown"; else why="Up to date"; fi',
    ...(thresholds ? ['say "$why"'] : [`if ${failOn === "any" ? '[ "$value" -gt 0 ]' : failOn === "security" ? '[ "$security" -gt 0 ]' : "false"}; then bad ${s} "$why"; else say "$why"; fi  # Fail when: ${failOn}`]),
  ];
  return {
    value: {},
    notes: ["Ubuntu phased updates are listed by apt as 'deferred due to phasing' and left out here, as the check does unless told otherwise."],
    bash: [
      "# Waiting updates as name|security (1 = from a security repository): apt, dnf/yum or pacman.",
      "if command -v apt >/dev/null; then list=$(apt list --upgradable 2>/dev/null | awk -F'/' 'NR > 1 && NF > 1 { print $1 \"|\" ($2 ~ /-security/ ? 1 : 0) }')",
      "elif command -v dnf >/dev/null; then sec=$(dnf -q updateinfo list --security 2>/dev/null | awk '{ print $3 }' | sed 's/-[0-9].*//' | sort -u); list=$(dnf -q check-update 2>/dev/null | awk 'NF == 3 { sub(/\\.[^.]*$/, \"\", $1); print $1 }' | while read -r n; do echo \"$n|$(printf '%s\\n' \"$sec\" | grep -qx \"$n\" && echo 1 || echo 0)\"; done)",
      "elif command -v pacman >/dev/null; then list=$(checkupdates 2>/dev/null | awk '{ print $1 \"|0\" }')",
      "else verdict UNKNOWN \"No apt, dnf or pacman here\"; fi",
      ...judgeB,
    ],
    mac: ["# Waiting macOS updates (softwareupdate); none are marked as security-only.", "list=$(softwareupdate -l 2>/dev/null | sed -n 's/^\\* Label: \\(.*\\)/\\1|0/p')", ...judgeB],
    ps: [
      "# Waiting Windows updates, from the Windows Update agent; Security Updates count as security.",
      "$s = (New-Object -ComObject Microsoft.Update.Session).CreateUpdateSearcher(); $res = $s.Search(\"IsInstalled=0 and IsHidden=0\")",
      `$excl = @(${excl.map(pq).join(", ")})  # Exclude packages`,
      "$list = @(foreach ($u in $res.Updates) { if ($excl | Where-Object { $u.Title -like $_ }) { continue }; [pscustomobject]@{ Name = $u.Title; Security = [bool]($u.Categories | Where-Object { $_.Name -eq 'Security Updates' }) } })",
      ...(secOnly ? ["$list = @($list | Where-Object Security)  # Only count security updates"] : []),
      "$value = $list.Count; $security = @($list | Where-Object Security).Count",
      "$why = if ($value) { \"$value upgradable$(if ($security) { \" ($security security)\" }): $(($list | Select-Object -First 10).Name -join ', ')\" } else { 'Up to date' }",
      ...(thresholds ? ["Say $why"] : [`if (${failOn === "any" ? "$value -gt 0" : failOn === "security" ? "$security -gt 0" : "$false"}) { Bad '${s}' $why } else { Say $why }  # Fail when: ${failOn}`]),
    ],
  };
}

function hostSoftware(c: Cfg): Recipe {
  const s = sevOf(c);
  const excl = lines(c, "exclude", true);
  const tailB = [
    `excl=${sq(excl.join("\n"))}  # Exclude packages`,
    'now=$(printf \'%s\\n\' "$now" | while IFS=\'|\' read -r n v; do skip=0; while IFS= read -r p; do [ -n "$p" ] && case "$n" in $p) skip=1 ;; esac; done <<< "$excl"; [ "$skip" = 1 ] || echo "$n|$v"; done | sort -u)',
    "# Compare with the previous run's list: installed, removed, or a new version.",
    'f=$(state_file software); prev=$(cat "$f" 2>/dev/null); printf \'%s\\n\' "$now" > "$f"; value=$(printf \'%s\\n\' "$now" | grep -c .)',
    '[ -n "$prev" ] || verdict UP "$value packages installed — baseline recorded"',
    "changes=$(join -t'|' -a1 -a2 -e '-' -o 0,1.2,2.2 <(printf '%s\\n' \"$now\") <(printf '%s\\n' \"$prev\") | awk -F'|' '$2 != $3 { if ($3 == \"-\") print \"installed \" $1 \" \" $2; else if ($2 == \"-\") print \"removed \" $1; else print \"updated \" $1 \" \" $3 \" -> \" $2 }')",
    `[ -z "$changes" ] || verdict ${s} "$(printf '%s\\n' "$changes" | wc -l | tr -d ' ') change(s): $(printf '%s\\n' "$changes" | head -n 5 | paste -sd ';' - | sed 's/;/; /g')"`,
    'say "$value packages installed, no changes"',
  ];
  return {
    value: {},
    notes: ["Lists the OS's packages (the main source the check watches) and compares with the previous run of this script; the check can also watch npm, pip, Composer, runtimes and lock files."],
    bash: ["# Installed packages as name|version (dpkg, rpm, apk or pacman).", "if command -v dpkg-query >/dev/null; then now=$(dpkg-query -W -f '${Package}|${Version}\\n'); elif command -v rpm >/dev/null; then now=$(rpm -qa --qf '%{NAME}|%{VERSION}-%{RELEASE}\\n'); elif command -v apk >/dev/null; then now=$(apk info -v 2>/dev/null | sed 's/-\\([0-9][^-]*-r[0-9]*\\)$/|\\1/'); else now=$(pacman -Q | tr ' ' '|'); fi", ...tailB],
    mac: ["# Installed apps as name|version (system_profiler).", "now=$(system_profiler SPApplicationsDataType -detailLevel mini 2>/dev/null | awk '/^    [^ ].*:$/ { sub(/^ +/, \"\"); sub(/:$/, \"\"); n = $0 } /Version:/ { print n \"|\" $2 }')", ...tailB],
    ps: [
      "# Installed programs as name|version, from the uninstall registry keys (what Apps & features lists).",
      "$keys = 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'",
      `$excl = @(${excl.map(pq).join(", ")})  # Exclude packages`,
      "$now = @(Get-ItemProperty $keys -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName } | Where-Object { $n = $_.DisplayName; -not ($excl | Where-Object { $n -like $_ }) } | ForEach-Object { \"$($_.DisplayName)|$($_.DisplayVersion)\" } | Sort-Object -Unique); $value = $now.Count",
      "$f = State-File 'software'; if (-not (Test-Path $f)) { Set-Content $f $now; Verdict 'UP' \"$value packages installed - baseline recorded\" }",
      "$prev = @{}; foreach ($ln in Get-Content $f) { $n, $v = $ln -split '\\|', 2; $prev[$n] = $v }; Set-Content $f $now; $cur = @{}; foreach ($ln in $now) { $n, $v = $ln -split '\\|', 2; $cur[$n] = $v }",
      "$changes = @(foreach ($n in $cur.Keys) { if (-not $prev.ContainsKey($n)) { \"installed $n $($cur[$n])\" } elseif ($prev[$n] -ne $cur[$n]) { \"updated $n $($prev[$n]) -> $($cur[$n])\" } }) + @(foreach ($n in $prev.Keys) { if (-not $cur.ContainsKey($n)) { \"removed $n\" } })",
      `if ($changes) { Verdict '${s}' "$($changes.Count) change(s): $(($changes | Select-Object -First 5) -join '; ')" }`,
      'Say "$value packages installed, no changes"',
    ],
  };
}

// ---- RDP sessions (services/rdpSessions.ts) -----------------------------------------------

function hostRdpSessions(c: Cfg): Recipe {
  const allowed = lines(c, "allowedUsers");
  const maxMin = num(c, "disconnectedMaxMinutes");
  const console = c.includeConsole === true || c.includeConsole === "true";
  const unexpected = sevOf(c, "unexpectedSeverity", "down");
  const stale = sevOf(c);
  return {
    value: {},
    why: { linux: "RDP sessions are a Windows feature.", macos: "RDP sessions are a Windows feature." },
    bash: null,
    mac: null,
    ps: [
      "# Sessions from quser: user, session, state (Active / Disc), idle time.",
      "$rows = @((quser 2>$null) | Select-Object -Skip 1 | ForEach-Object { $ln = $_.Substring(1); $u = $ln.Substring(0, 22).Trim(); $sess = $ln.Substring(22, 18).Trim(); $rest = $ln.Substring(40).Trim() -split '\\s+'; $state = if ($rest[1] -eq 'Disc' -or $rest[0] -eq 'Disc') { 'disconnected' } else { 'active' }; [pscustomobject]@{ User = $u; Session = $sess; State = $state; Idle = if ($state -eq 'disconnected') { $rest[1] } else { $rest[2] } } })",
      ...(console ? ["# Also count the local console: on"] : ["$rows = @($rows | Where-Object { $_.Session -ne 'console' })  # The local console isn't a remote session"]),
      "$value = $rows.Count",
      "$summary = if ($rows) { \"$($rows.Count) session(s): $(($rows | ForEach-Object { \"$($_.User) ($($_.State))\" }) -join '; ')\" } else { 'No RDP sessions' }",
      ...(allowed.length
        ? [
            `$allowed = @(${allowed.map(pq).join(", ")})  # Expected users (case ignored, * wildcards, domain optional)`,
            "$odd = @($rows | Where-Object { $u = $_.User; $bare = ($u -split '\\\\')[-1]; -not ($allowed | Where-Object { $u -like $_ -or $bare -like $_ }) })",
            `if ($odd) { Bad '${unexpected}' "unexpected user: $(($odd.User | Select-Object -Unique) -join ', ')" }`,
          ]
        : []),
      ...(maxMin != null && maxMin > 0
        ? [
            "# Disconnected for over N minutes: quser's idle time for a disconnected session is how long it's been disconnected (d+h:mm, h:mm or minutes).",
            "function Mins([string]$t) { if ($t -match '^(\\d+)\\+(\\d+):(\\d+)$') { [int]$Matches[1] * 1440 + [int]$Matches[2] * 60 + [int]$Matches[3] } elseif ($t -match '^(\\d+):(\\d+)$') { [int]$Matches[1] * 60 + [int]$Matches[2] } elseif ($t -match '^\\d+$') { [int]$t } else { 0 } }",
            `$old = @($rows | Where-Object { $_.State -eq 'disconnected' -and (Mins $_.Idle) -gt ${maxMin} }); if ($old) { Bad '${stale}' "disconnected over ${maxMin} min: $($old.User -join ', ')" }`,
          ]
        : []),
      "Say $summary",
    ],
  };
}

// ---- Push and smart types ---------------------------------------------------------------------

/**
 * Heartbeat / push value: the call your job makes. The push URL is the
 * check's own (also shown on its page); ?value=, &status= and &msg= are
 * what the engine reads (routes/public.ts).
 */
function push(type: "heartbeat" | "push_value") {
  return (c: Cfg, pushUrl?: string): Recipe => {
    if (!pushUrl) return none("This check has no push URL yet — open the check and create one.");
    const v = type === "push_value";
    return {
      notes: [
        "This is the call your job makes, not a test of it: running it records a check-in (or a value) on the check.",
        `Status words: up / ok / success / 0, warn / warning / 1, down / fail / failure / error / 2. Grace period: ${int(c, "graceSeconds", 60)} s after the expected interval.`,
        "The push URL works like a password for this check — anyone who has it can check in. Treat the script accordingly.",
      ],
      bash: [
        `url=${sq(pushUrl)}  # The check's push URL`,
        ...(v ? ['value=${1:-42}  # The number to send (bash check.sh 17 sends 17)'] : []),
        "# Optional: status (up / warn / down) and a message, e.g. status=down msg='backup failed'.",
        `out=$(curl -fsS --max-time 15 --get ${v ? '--data-urlencode "value=$value" ' : ""}\${status:+--data-urlencode "status=$status"} \${msg:+--data-urlencode "msg=$msg"} "$url" 2>&1) || verdict DOWN "Push failed: $out"`,
        'say "Looksee answered: $out"',
      ],
      ps: [
        `$url = ${pq(pushUrl)}  # The check's push URL`,
        ...(v ? ["$value = 42  # The number to send"] : []),
        "# Optional: set $status (up / warn / down) and $msg before running.",
        `$q = @(${v ? "'value=' + [Uri]::EscapeDataString(\"$value\")" : ""}); if ($status) { $q += 'status=' + [Uri]::EscapeDataString($status) }; if ($msg) { $q += 'msg=' + [Uri]::EscapeDataString($msg) }`,
        "$r = Invoke-Http -Url ($url + $(if ($q) { '?' + ($q -join '&') })) -Timeout 15",
        "if ($r.Status -ne 200) { Verdict 'DOWN' \"Push failed: HTTP $($r.Status) $($r.Body)\" }",
        'Say "Looksee answered: $($r.Body)"',
      ],
      helpers: ["http"],
    };
  };
}

/** Calculated value: the expression with a, b, c, d typed in (each referenced check's latest value). */
function calculated(c: Cfg): Recipe {
  const expression = str(c, "expression");
  const vars = (["a", "b", "c", "d"] as const).filter((k) => str(c, `var${k.toUpperCase()}`));
  let tree;
  try {
    tree = parseExpression(expression, [...vars]);
  } catch (err) {
    const why = `Calculation failed: ${(err as Error).message}`;
    return { bash: [`verdict WARN ${sq(why)}`], ps: [`Verdict 'WARN' ${pq(why)}`] };
  }
  const unit = str(c, "unit").replace(/[^\p{L}\p{N} %°/._-]/gu, "").slice(0, 20);
  return {
    value: { unit },
    notes: ["Looksee takes a, b, c and d from the referenced checks' latest values (when newer than the age limit). The script asks for them — copy each from its check's page — or reads LOOKSEE_A … LOOKSEE_D."],
    bash: [
      `# Expression: ${oneLine(expression)}`,
      ...vars.map((k) => `[ -n "\${LOOKSEE_${k.toUpperCase()}:-}" ] || read -rp ${sq(`${k} = the latest value of the check it refers to: `)} LOOKSEE_${k.toUpperCase()} </dev/tty`),
      `value=$(${vars.map((k) => `${k.toUpperCase()}="$LOOKSEE_${k.toUpperCase()}"`).join(" ")} perl -e ${sq(`${PERL_EXPR_SUBS}\nmy %v = (${vars.map((k) => `${k} => $ENV{${k.toUpperCase()}}`).join(", ")}); for (keys %v) { die "$_ isn't a number\\n" unless $v{$_} =~ /^\\s*-?(\\d+\\.?\\d*|\\.\\d+)([eE][-+]?\\d+)?\\s*$/ } my $r = eval { ${toPerl(tree)} }; die "Calculation failed: $@" unless defined $r; printf "%.10g\\n", $r;`)} 2>&1) || verdict WARN "$value"`,
      `say "$value${unit}"`,
    ],
    ps: [
      `# Expression: ${oneLine(expression)}`,
      ...PS_EXPR_FUNCS,
      "$v = @{}",
      ...vars.map((k) => `$raw = if ($env:LOOKSEE_${k.toUpperCase()}) { $env:LOOKSEE_${k.toUpperCase()} } else { Read-Host '${k} = the latest value of the check it refers to' }; $n = 0.0; if (-not [double]::TryParse($raw, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$n)) { Verdict 'WARN' "${k} isn't a number" }; $v['${k}'] = $n`),
      `try { $value = ${toPs(tree)} } catch { Verdict 'WARN' "Calculation failed: $($_.Exception.Message)" }`,
      `Say "$([math]::Round($value, 2))${unit}"`,
    ],
  };
}

// The types with no by-hand equivalent, and why.
const HISTORY_ONLY: Record<string, string> = {
  trap_match: "This check counts SNMP traps that devices sent to the Looksee engine and that it stored — there's nothing to run elsewhere. To see traps arrive, run snmptrapd -f -Lo on a machine the device sends to.",
  syslog_match: "This check counts syslog messages that devices sent to the Looksee engine and that it stored — there's nothing to run elsewhere. To see messages arrive, watch the sender's log or run a syslog listener.",
  anomaly: "This check compares another check's latest value with that check's own history in Looksee (same hour of day / week) — that history only exists in Looksee's database.",
  agent_heartbeat: "This check measures how long ago the endpoint's agent last reported to Looksee — only the engine knows that. On the endpoint, check the agent service is running (systemctl status looksee-agent, or Get-Service looksee-agent).",
  disk_forecast: "This check fits a trend to the disk-usage history Looksee has stored from the agent's reports; a single reading can't forecast. On the endpoint, df -h / Get-PSDrive shows today's usage.",
  host_vulnerable: "This check sends the endpoint's software list (from the agent) to OSV.dev and endoflife.date and judges the answers. The closest by-hand tool is osv-scanner (github.com/google/osv-scanner) run on the endpoint.",
};

export const HOST_RECIPES: Record<string, (c: Cfg) => Recipe> = {
  host_cpu: (c) => percentCheck(c, "CPU", CPU),
  host_memory: (c) => percentCheck(c, "Memory", MEM),
  host_disk: (c) => percentCheck(c, "Disk", DISK),
  host_metric: hostMetric,
  host_reboot: hostReboot,
  host_change: hostChange,
  host_packages: hostPackages,
  host_software: hostSoftware,
  host_rdp_sessions: hostRdpSessions,
  calculated,
  ...Object.fromEntries(Object.entries(HISTORY_ONLY).map(([k, why]) => [k, () => none(why)])),
};

/** Push types need the check's push URL, which isn't part of its settings. */
export const PUSH_RECIPES: Record<string, (c: Cfg, pushUrl?: string) => Recipe> = {
  heartbeat: push("heartbeat"),
  push_value: push("push_value"),
};
