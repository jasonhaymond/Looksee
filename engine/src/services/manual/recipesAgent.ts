// "Run it by hand" recipes for the check types the Looksee agent runs on the
// endpoint itself: OS services, processes, failed services, files and
// folders, log files, the systemd journal, the Windows Event Log, custom
// scripts, scheduled tasks, Docker, Hyper-V, performance counters, VPN
// tunnels, UPSes, backup jobs, local user accounts and the largest
// folders. Each uses the same system commands the agent uses
// (agent/internal/checks) and judges the result the same way, including
// the engine-side rules applied to agent results (routes/agent.ts,
// services/scriptOutput.ts). Run them on the endpoint.
//
// Checks that count "new" things (log lines, journal entries, events,
// restarts, folder changes) compare with the previous run of the script on
// the same machine, kept in a small state file — the agent does the same
// between its reports. The first run records a starting point.
//
// Security: settings reach a script only through sq()/pq() quoting or
// int()/num(). Regular expressions from settings are passed to Perl or
// .NET as data (an environment variable or a quoted string), never pasted
// into code. The backup passphrase and extra environment are asked for when
// the script runs and handed to borg/restic through environment variables.

import { type Cfg, type Recipe, type Secret, flag, int, lines, num, oneLine, pq, sq, str } from "./script.js";
import { own } from "../../lib/own.js";

const LINUX_ONLY = (what: string) => ({ macos: `${what} — the agent only checks this on Linux.`, windows: `${what} — the agent only checks this on Linux.` });
const WINDOWS_ONLY = (what: string) => ({ linux: `${what} — Windows only.`, macos: `${what} — Windows only.` });
const sev = (c: Cfg, d = "down") => (str(c, "severity", d) === "warn" ? "WARN" : str(c, "severity", d) === "down" ? "DOWN" : d.toUpperCase());

/** True when the check has value thresholds — then counts don't fail on their own (countOrFail). */
const hasThresholds = (c: Cfg) => ["warnAbove", "warnBelow", "criticalAbove", "criticalBelow"].some((k) => num(c, k) != null);

/**
 * Bash / PowerShell lines for a count the agent judges with countOrFail:
 * any count above zero fails with the check's severity, unless thresholds
 * are set (then the thresholds judge the value instead).
 */
function countOrFail(c: Cfg, d = "down"): { bash: string[]; ps: string[] } {
  if (hasThresholds(c)) return { bash: ['say "$why"'], ps: ["Say $why"] };
  const s = sev(c, d);
  return {
    bash: [`if [ "$value" -gt 0 ]; then bad ${s} "$why"; else say "$why"; fi  # Status when triggered: ${s}`],
    ps: [`if ($value -gt 0) { Bad '${s}' $why } else { Say $why }  # Status when triggered: ${s}`],
  };
}

/** Whole-name exclusions with * and ? wildcards, case ignored (agent exclude.go). */
const EXCL_BASH = [
  "# excluded NAME: whether NAME matches one of the exclusions (whole name, case ignored, * and ? wildcards).",
  'excluded() { local n p; n=$(printf \'%s\' "$1" | tr \'[:upper:]\' \'[:lower:]\'); while IFS= read -r p; do [ -n "$p" ] || continue; p=$(printf \'%s\' "$p" | tr \'[:upper:]\' \'[:lower:]\'); case "$n" in $p) return 0 ;; esac; done <<< "$excl"; return 1; }',
];
const EXCL_PS = ["# Excluded NAME: whether NAME matches one of the exclusions (whole name, case ignored, * and ? wildcards).", "function Excluded([string]$n) { foreach ($p in $excl) { if ($n -like $p) { return $true } }; $false }"];
const exclList = (c: Cfg, key = "exclude", commas = true) => lines(c, key, commas);

// ---- OS service (agent services.go runService + routes/agent.ts restarts) ------------

function agentService(c: Cfg): Recipe {
  const name = str(c, "serviceName");
  const stopped = str(c, "expectState", "running") === "stopped";
  const s = sev(c);
  const maxR = num(c, "maxRestarts");
  return {
    why: { macos: "The agent doesn't check services on macOS." },
    notes: maxR != null ? ["Restarts per hour (systemd): counted from NRestarts against this script's earlier runs in the last hour, like the check counts between reports."] : [],
    bash: [
      `svc=${sq(name)}  # Service`,
      "state=$(systemctl is-active \"$svc\" 2>/dev/null); [ -n \"$state\" ] || verdict DOWN \"Couldn't ask systemd about $svc\"",
      ...(stopped
        ? ['[ "$state" != active ] || verdict ' + s + ' "$svc is running but should be stopped"  # Should be: stopped', 'say "$svc is stopped, as expected"']
        : [
            `[ "$state" = active ] || verdict ${s} "$svc is not running"  # Status when triggered: ${s}`,
            'say "$svc is running"',
            ...(maxR != null
              ? [
                  "# Restarts in the last hour: NRestarts now vs the readings this script kept from earlier runs.",
                  'n=$(systemctl show -p NRestarts --value "$svc"); f=$(state_file "restarts-$svc"); now=$(date +%s)',
                  'first=$(awk -v t=$((now - 3600)) \'$1 >= t { print $2; exit }\' "$f" 2>/dev/null); echo "$now $n" >> "$f"',
                  'value=$(( n - ${first:-$n} )); [ "$value" -ge 0 ] || value=0',
                  `[ "$value" -le ${maxR} ] || bad WARN "Restarted $value time(s) in the last hour (systemd)"  # Warn above ${maxR} restarts / hour`,
                ]
              : []),
          ]),
    ],
    mac: null,
    ps: [
      `$svc = ${pq(name)}  # Service`,
      "$st = [string](Get-Service -Name $svc -ErrorAction SilentlyContinue).Status",
      ...(stopped
        ? [`if ($st -eq 'Running') { Verdict '${s}' "$svc is running but should be stopped" }  # Should be: stopped`, 'Say "$svc is stopped, as expected"']
        : [`if ($st -ne 'Running') { Verdict '${s}' "$svc is not running" }  # Status when triggered: ${s}`, 'Say "$svc is running"']),
    ],
  };
}

// ---- Process (agent services.go runProcess) ----------------------------------------

function agentProcess(c: Cfg): Recipe {
  const name = str(c, "serviceName").toLowerCase();
  const min = int(c, "minCount", 1, 0);
  const max = num(c, "maxCount");
  const measure = str(c, "measure", "count");
  const tail = (b: boolean) =>
    b
      ? [
          `[ "$count" -ge ${min} ] || { value=$count; verdict DOWN "$count $name process(es) running, expected at least ${min}"; }  # At least N running`,
          ...(max != null && max >= 0 ? [`[ "$count" -le ${max} ] || { value=$count; verdict WARN "$count $name process(es) running, expected at most ${max}"; }  # At most N running`] : []),
          `value=${measure === "memory_mb" ? "$mb" : measure === "cpu_percent" ? "$cpu" : "$count"}  # Measure: ${measure}`,
          'say "$count running, ${mb} MB${cpu:+, ${cpu}% CPU}"',
        ]
      : [
          `if ($count -lt ${min}) { $value = $count; Verdict 'DOWN' "$count $name process(es) running, expected at least ${min}" }  # At least N running`,
          ...(max != null && max >= 0 ? [`if ($count -gt ${max}) { $value = $count; Verdict 'WARN' "$count $name process(es) running, expected at most ${max}" }  # At most N running`] : []),
          `$value = ${measure === "memory_mb" ? "$mb" : measure === "cpu_percent" ? "$cpu" : "$count"}  # Measure: ${measure}`,
          "Say \"$count running, $mb MB$(if ($null -ne $cpu) { \", $cpu% CPU\" })\"",
        ];
  // CPU %: the agent compares CPU time between two reports; the script
  // takes two readings two seconds apart instead.
  const cpuB =
    measure === "cpu_percent"
      ? ["# CPU %: CPU time used over two seconds (the agent measures between its reports).", "t1=$(cputime); sleep 2; t2=$(cputime); cpu=$(awk -v a=\"$t1\" -v b=\"$t2\" 'BEGIN { printf \"%.1f\", (b - a) / 2 * 100 }')"]
      : [];
  return {
    value: { unit: measure === "memory_mb" ? " MB" : measure === "cpu_percent" ? "%" : "" },
    notes: [
      "Matches processes whose name contains the text (case ignored), like the agent.",
      "The agent runs as root / SYSTEM, so it sees every process's memory and CPU time; run this from an elevated prompt (sudo / Run as Administrator) to see the same, or other users' processes count as using nothing.",
    ],
    bash: [
      `name=${sq(name)}  # Process name (part of it, case ignored)`,
      "# ps lists every process: name, memory (RSS, KB) and CPU time (seconds).",
      "list() { ps -A -o comm= -o rss= -o times= 2>/dev/null | awk -v n=\"$name\" '{ c = $1; sub(/.*\\//, \"\", c); if (index(tolower(c), n)) print }'; }",
      "cputime() { list | awk '{ s += $3 } END { print s + 0 }'; }",
      "count=$(list | wc -l | tr -d ' '); mb=$(list | awk '{ s += $2 } END { printf \"%.0f\", s / 1024 }')",
      ...cpuB,
      ...tail(true),
    ],
    mac: [
      `name=${sq(name)}  # Process name (part of it, case ignored)`,
      "# ps lists every process: name, memory (RSS, KB) and CPU time (m:ss).",
      "list() { ps -A -o comm= -o rss= -o time= | awk -v n=\"$name\" '{ c = $1; sub(/.*\\//, \"\", c); if (index(tolower(c), n)) { split($3, t, \":\"); print c, $2, t[1] * 60 + t[2] } }'; }",
      "cputime() { list | awk '{ s += $3 } END { print s + 0 }'; }",
      "count=$(list | wc -l | tr -d ' '); mb=$(list | awk '{ s += $2 } END { printf \"%.0f\", s / 1024 }')",
      ...cpuB,
      ...tail(true),
    ],
    ps: [
      `$name = ${pq(name)}  # Process name (part of it, case ignored)`,
      "function List { @(Get-Process | Where-Object { $_.ProcessName.ToLower().Contains($name) }) }",
      "$p = List; $count = $p.Count; $mb = [math]::Round(($p | Measure-Object WorkingSet64 -Sum).Sum / 1MB)",
      ...(measure === "cpu_percent" ? ["# CPU %: CPU time used over two seconds (the agent measures between its reports).", "$t1 = ((List) | ForEach-Object { $_.TotalProcessorTime.TotalSeconds } | Measure-Object -Sum).Sum; Start-Sleep 2", "$t2 = ((List) | ForEach-Object { $_.TotalProcessorTime.TotalSeconds } | Measure-Object -Sum).Sum; $cpu = [math]::Round(($t2 - $t1) / 2 * 100, 1)"] : ["$cpu = $null"]),
      ...tail(false),
    ],
  };
}

// ---- Failed / stopped services (agent services.go runServicesOverview) -------------------

function servicesOverview(c: Cfg): Recipe {
  const excl = exclList(c);
  const tail = countOrFail(c);
  return {
    value: {},
    why: { macos: "The agent checks this on Linux (systemd) and Windows only." },
    bash: [
      `excl=${sq(excl.join("\n"))}  # Ignore`,
      ...EXCL_BASH,
      "# Every failed systemd unit, except the ignored ones.",
      "bad=(); while read -r unit _; do [ -n \"$unit\" ] || continue; excluded \"$unit\" || excluded \"${unit%.service}\" || bad+=(\"$unit\"); done < <(systemctl list-units --state=failed --no-legend --plain --no-pager)",
      'value=${#bad[@]}; if [ "$value" = 0 ]; then why="none — all good"; else why="$value failed unit(s): $(printf \'%s, \' "${bad[@]:0:8}" | sed \'s/, $//\')"; fi',
      ...tail.bash,
    ],
    mac: null,
    ps: [
      `$excl = @(${excl.map(pq).join(", ")})  # Ignore`,
      ...EXCL_PS,
      `$clean = $${flag(c, "includeCleanStops")}  # Also count services that stopped cleanly (exit code 0)`,
      "# Automatic-start services that aren't running (trigger-start services, which only run on demand, are left out).",
      "$bad = @(Get-CimInstance Win32_Service -Filter \"StartMode='Auto' AND State<>'Running'\" | Where-Object { -not (Test-Path ('HKLM:\\SYSTEM\\CurrentControlSet\\Services\\' + $_.Name + '\\TriggerInfo')) } | Where-Object { -not (Excluded $_.Name) -and -not (Excluded $_.DisplayName) -and ($_.ExitCode -ne 0 -or $clean) } | ForEach-Object { $_.Name })",
      "$value = $bad.Count; $why = if ($value -eq 0) { 'none - all good' } else { \"$value stopped automatic service(s): $(($bad | Select-Object -First 8) -join ', ')\" }",
      ...tail.ps,
    ],
  };
}

// ---- Scheduled task / timer (agent script.go runScheduledTask) ------------------------------

function scheduledTask(c: Cfg): Recipe {
  const name = str(c, "taskName");
  const max = num(c, "maxAgeHours");
  return {
    value: { unit: " h" },
    why: { macos: "The agent checks Windows Task Scheduler and systemd timers only." },
    bash: [
      `unit=${sq(name)}  # Task / unit`,
      "# A timer is judged by the service it starts: foo.timer → foo.service.",
      'unit=${unit%.timer}; case "$unit" in *.*) ;; *) unit="$unit.service" ;; esac',
      'props=$(systemctl show "$unit" -p Result -p ExecMainStatus -p ExecMainExitTimestamp -p LoadState --timestamp=unix)',
      "get() { printf '%s\\n' \"$props\" | sed -n \"s/^$1=//p\"; }",
      '[ "$(get LoadState)" != not-found ] || verdict DOWN "$unit not found"',
      "ts=$(get ExecMainExitTimestamp); ts=${ts#@}; [ -n \"$ts\" ] && [ \"$ts\" != 0 ] || verdict WARN \"$unit has never run\"",
      "value=$(awk -v t=\"$ts\" -v n=\"$(date +%s)\" 'BEGIN { printf \"%.2f\", (n - t) / 3600 }')",
      'line="$unit last finished ${value}h ago: $(get Result) (exit $(get ExecMainStatus))"',
      '[ "$(get Result)" = success ] || bad DOWN "$line"',
      ...(max != null ? [`! above "$value" ${max} || bad DOWN "$line"  # Fail if it hasn't run for ${max} hours`] : []),
      '[ "$status" != UP ] || say "$line"',
    ],
    mac: null,
    ps: [
      `$name = ${pq(name)}  # Task (with its folder, e.g. \\Backup\\Nightly)`,
      "$i = $name.LastIndexOf('\\'); $path = if ($i -ge 0) { $name.Substring(0, $i + 1) } else { '\\' }; $task = $name.Substring($i + 1)",
      "try { $info = Get-ScheduledTask -TaskName $task -TaskPath $path -ErrorAction Stop | Get-ScheduledTaskInfo } catch { Verdict 'DOWN' \"task not found: $($_.Exception.Message)\" }",
      "# 0x41303 = has never run.",
      "if ($info.LastTaskResult -eq 0x41303 -or $info.LastRunTime.Year -lt 2000) { Verdict 'WARN' 'task has never run' }",
      "$age = (Get-Date) - $info.LastRunTime; $value = [math]::Round($age.TotalHours, 2)",
      "$line = 'last run {0:0.0}h ago, result 0x{1:X}' -f $age.TotalHours, $info.LastTaskResult",
      "# 0 = success, 0x41301 = still running.",
      "if ($info.LastTaskResult -ne 0 -and $info.LastTaskResult -ne 0x41301) { Bad 'DOWN' $line }",
      ...(max != null ? [`if ($age.TotalHours -gt ${max}) { Bad 'DOWN' ('hasn''t run for {0:0.0}h (expected every ${max}h)' -f $age.TotalHours) }  # Fail if it hasn't run for ${max} hours`] : []),
      "if ($LookseeRun.Status -eq 'UP') { Say $line }",
    ],
  };
}

// ---- Custom script (agent script.go runScript + services/scriptOutput.ts) ---------------------

function agentScript(c: Cfg): Recipe {
  const script = str(c, "script");
  const args = str(c, "args");
  const mode = str(c, "expectMode");
  const text = str(c, "expectText");
  const ic = flag(c, "expectIgnoreCase");
  const wantExit = num(c, "expectExitCode");
  const warnP = str(c, "warnIfMatches");
  const downP = str(c, "downIfMatches");
  const re = str(c, "alertMatchMode", "contains") === "regex";
  const aic = flag(c, "alertIgnoreCase");
  const fail = str(c, "expectSeverity", "down") === "warn" ? "WARN" : "DOWN";
  const t = int(c, "timeoutSeconds", 30, 1, 3600);
  const parse = flag(c, "parseValue", true);
  if (!/^[A-Za-z0-9._-]+$/.test(script) || script === "." || script === "..") {
    const why = "The script must be a plain file name inside the agent's script_dir.";
    return { bash: [`verdict UNKNOWN ${sq(why)}`], ps: [`Verdict 'UNKNOWN' ${pq(why)}`] };
  }
  // Perl does the judging so regexes and case rules behave like the engine:
  // exit code 0/1/2 = UP/WARN/DOWN (other = UNKNOWN), the first line (before
  // a | perfdata part) is the message, perfdata or the first number is the
  // value, then the expected output and warn/down text rules.
  const judge = String.raw`
my ($out, $code) = (do { local $/; open(my $h, "<", $ENV{OUT}); <$h> // "" }, $ENV{CODE}); $out =~ s/\r\n/\n/g;
my ($first) = grep { /\S/ } split /\n/, $out; $first //= ""; my ($msg, $val) = ($first, "");
if ((my $i = index($first, "|")) >= 0) { $msg = substr($first, 0, $i) =~ s/^\s+|\s+$//gr; $val = $2 if substr($first, $i + 1) =~ /'?([^'=]+)'?=(-?[\d.]+)/ }
$val = $1 if $val eq "" && $ENV{PARSE} && $msg =~ /(-?\d+(?:\.\d+)?)/;
my $st = { 0 => "UP", 1 => "WARN", 2 => "DOWN" }->{$code} // "UNKNOWN"; $msg = "exit code $code: $msg" if $st eq "UNKNOWN";
my $got = length $first ? " - got: " . substr($first, 0, 200) : "";
if (length($ENV{MODE}) || length($ENV{WANTEXIT})) { my @p; push @p, "exited $code, expected $ENV{WANTEXIT}" if length($ENV{WANTEXIT}) && $code != $ENV{WANTEXIT};
  if (length $ENV{MODE}) { my ($hay, $nd) = $ENV{IC} ? (lc $out, lc $ENV{TEXT}) : ($out, $ENV{TEXT}); my $m = $ENV{MODE};
    my $ok = $m eq "contains" ? index($hay, $nd) >= 0 : $m eq "not_contains" ? index($hay, $nd) < 0 : $m eq "equals" ? ($hay =~ s/^\s+|\s+$//gr) eq ($nd =~ s/^\s+|\s+$//gr) : ($ENV{IC} ? $out =~ /$ENV{TEXT}/i : $out =~ /$ENV{TEXT}/);
    push @p, $m eq "not_contains" ? "output contains \"$ENV{TEXT}\"" : $m eq "equals" ? "output isn't \"$ENV{TEXT}\"" : "output doesn't " . ($m eq "regex" ? "match" : "contain") . " \"$ENV{TEXT}\"" unless $ok }
  ($st, $msg) = @p ? ($ENV{FAIL}, join("; ", @p) . $got) : ("UP", length $msg ? $msg : length $first ? $first : "Output matched") }
my %rank = (UP => 0, UNKNOWN => 1, WARN => 2, DOWN => 3);
for my $r (["DOWN", $ENV{DOWNP}], ["WARN", $ENV{WARNP}]) { my ($s, $p) = @$r; next unless length $p;
  my $hit = $ENV{RE} ? ($ENV{AIC} ? $out =~ /$p/i : $out =~ /$p/) : ($ENV{AIC} ? index(lc $out, lc $p) >= 0 : index($out, $p) >= 0);
  next unless $hit; my $w = $rank{$s} > $rank{$st} ? $s : $st; if (!($w eq $st && $st ne "UP")) { ($st, $msg) = ($w, "output " . ($ENV{RE} ? "matches" : "contains") . " \"$p\"$got") } last }
print "$st|$val|$msg\n";
`;
  const env: [string, string][] = [
    ["MODE", mode],
    ["TEXT", text],
    ["IC", ic ? "1" : ""],
    ["WANTEXIT", wantExit != null ? String(Math.trunc(wantExit)) : ""],
    ["FAIL", fail],
    ["WARNP", warnP],
    ["DOWNP", downP],
    ["RE", re ? "1" : ""],
    ["AIC", aic ? "1" : ""],
    ["PARSE", parse ? "1" : ""],
  ];
  const psRx = (p: string, caseless: boolean) => `[regex]::IsMatch($out, ${pq(p)}${caseless ? ", 'IgnoreCase'" : ""})`;
  const psContains = (p: string, caseless: boolean) => (caseless ? `$out.ToLower().Contains(${pq(p.toLowerCase())})` : `$out.Contains(${pq(p)})`);
  return {
    value: {},
    notes: [
      "Looksee never sends commands to run: the agent only runs files already in its script_dir. Set script_dir below to the same folder as in looksee-agent.yaml on that endpoint.",
      "Arguments are split on spaces, like the agent does.",
    ],
    bash: [
      'script_dir=${LOOKSEE_SCRIPT_DIR:-/etc/looksee-agent/scripts}  # script_dir from looksee-agent.yaml',
      `script=${sq(script)}  # Script file name`,
      `args=(${args.split(/\s+/).filter(Boolean).map(sq).join(" ")})  # Arguments`,
      '[ -f "$script_dir/$script" ] || verdict DOWN "script not found: $script_dir/$script"',
      'out=$(mktemp); trap \'rm -f "$out"\' EXIT',
      `# Run it (timeout ${t} s); its normal output is judged (or its error output, when it printed nothing else).`,
      `with_timeout ${t} "$script_dir/$script" "\${args[@]}" > "$out" 2> "$out.err"; code=$?`,
      '[ -s "$out" ] || cp "$out.err" "$out"; rm -f "$out.err"',
      `res=$(OUT="$out" CODE="$code" ${env.filter(([, v]) => v !== "").map(([k, v]) => `${k}=${sq(v)}`).join(" ")} perl -e ${sq(judge)})`,
      "IFS='|' read -r st val why <<< \"$res\"",
      '[ -n "$val" ] && value=$val',
      'if [ "$st" = UP ]; then say "$why"; else bad "$st" "$why"; fi',
    ],
    ps: [
      "$scriptDir = if ($env:LOOKSEE_SCRIPT_DIR) { $env:LOOKSEE_SCRIPT_DIR } else { 'C:\\ProgramData\\Looksee\\scripts' }  # script_dir from looksee-agent.yaml",
      `$script = ${pq(script)}  # Script file name`,
      `$scriptArgs = @(${args.split(/\s+/).filter(Boolean).map(pq).join(", ")})  # Arguments`,
      "$path = Join-Path $scriptDir $script; if (-not (Test-Path $path)) { Verdict 'DOWN' \"script not found: $path\" }",
      `# Run it (timeout ${t} s): .ps1 files through PowerShell, anything else directly.`,
      "$psi = [Diagnostics.ProcessStartInfo]::new(); $psi.UseShellExecute = $false; $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true",
      "if ($path -like '*.ps1') { $psi.FileName = 'powershell.exe'; $all = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $path) + $scriptArgs } else { $psi.FileName = $path; $all = $scriptArgs }",
      "$psi.Arguments = ($all | ForEach-Object { if ($_ -match '[\\s\"]') { '\"' + ($_ -replace '\"', '\\\"') + '\"' } else { $_ } }) -join ' '",
      "$proc = [Diagnostics.Process]::Start($psi); $so = $proc.StandardOutput.ReadToEndAsync(); $se = $proc.StandardError.ReadToEndAsync()",
      `if (-not $proc.WaitForExit(${t * 1000})) { $proc.Kill(); Verdict 'DOWN' 'Timed out after ${t}s' }`,
      "$out = $so.Result -replace \"`r`n\", \"`n\"; if (-not $out.Trim()) { $out = $se.Result -replace \"`r`n\", \"`n\" }; $code = $proc.ExitCode",
      "# Exit code 0/1/2 = UP/WARN/DOWN, anything else UNKNOWN; the first line (before a | perfdata part) is the message.",
      "$first = @($out -split \"`n\" | Where-Object { $_.Trim() })[0]; if (-not $first) { $first = '' }; $msg = $first",
      "if ($first.Contains('|')) { $msg = $first.Substring(0, $first.IndexOf('|')).Trim(); if ($first.Substring($first.IndexOf('|') + 1) -match \"'?([^'=]+)'?=(-?[\\d.]+)\") { $value = [double]$Matches[2] } }",
      ...(parse ? ["if ($null -eq $value -and $msg -match '(-?\\d+(\\.\\d+)?)') { $value = [double]$Matches[1] }  # Read a number from the output"] : []),
      "$st = switch ($code) { 0 { 'UP' } 1 { 'WARN' } 2 { 'DOWN' } default { 'UNKNOWN' } }; if ($st -eq 'UNKNOWN') { $msg = \"exit code ${code}: $msg\" }",
      "$got = if ($first) { ' - got: ' + $first.Substring(0, [math]::Min(200, $first.Length)) } else { '' }",
      ...(mode || wantExit != null
        ? [
            "$problems = @()",
            ...(wantExit != null ? [`if ($code -ne ${Math.trunc(wantExit)}) { $problems += "exited $code, expected ${Math.trunc(wantExit)}" }  # Expected exit code`] : []),
            ...(mode
              ? [
                  `$ok = ${mode === "contains" ? psContains(text, ic) : mode === "not_contains" ? `-not ${psContains(text, ic)}` : mode === "equals" ? (ic ? `$out.Trim().ToLower() -ceq ${pq(text.trim().toLowerCase())}` : `$out.Trim() -ceq ${pq(text.trim())}`) : psRx(text, ic)}  # Expected output: ${mode}`,
                  `if (-not $ok) { $problems += ${pq(mode === "not_contains" ? `output contains "${text}"` : mode === "equals" ? `output isn't "${text}"` : `output doesn't ${mode === "regex" ? "match" : "contain"} "${text}"`)} }`,
                ]
              : []),
            `if ($problems) { $st = '${fail}'; $msg = ($problems -join '; ') + $got } else { $st = 'UP'; if (-not $msg) { $msg = if ($first) { $first } else { 'Output matched' } } }`,
          ]
        : []),
      ...[
        [downP, "DOWN"],
        [warnP, "WARN"],
      ]
        .filter(([p]) => p)
        .flatMap(([p, s], i, all) => [
          `${i ? "elseif" : "if"} (${re ? psRx(p, aic) : psContains(p, aic)}) { $rank = @{ UP = 0; UNKNOWN = 1; WARN = 2; DOWN = 3 }; $w = if ($rank['${s}'] -gt $rank[$st]) { '${s}' } else { $st }; if (-not ($w -eq $st -and $st -ne 'UP')) { $st = $w; $msg = ${pq(`output ${re ? "matches" : "contains"} "${p}"`)} + $got } }${i === all.length - 1 ? "" : ""}`,
        ]),
      "if ($st -eq 'UP') { Say $msg } else { Bad $st $msg }",
    ],
  };
}

// ---- File / folder (agent files.go runFile + routes/agent.ts checksum & hold) ----------------

function agentFile(c: Cfg): Recipe {
  const path = str(c, "path");
  const mode = str(c, "mode", "exists");
  const pattern = str(c, "pattern");
  const rec = flag(c, "recursive");
  const maxAge = num(c, "maxAgeMinutes");
  const s = sev(c, "warn");
  const st = `file-${path.replace(/[^A-Za-z0-9._-]+/g, "_").slice(-60)}`;
  const events = str(c, "events", "created,modified,deleted").split(",").map((e) => e.trim());
  const expected = str(c, "expectedChecksum").toLowerCase();
  // find / Get-ChildItem arguments for "files in this folder" (optionally
  // below it), matching any of the comma-separated name patterns.
  const pats = pattern.split(",").map((p) => p.trim()).filter(Boolean);
  const findB = `find "$path"${rec ? "" : " -maxdepth 1"} -type f${pats.length ? ` \\( ${pats.map((p) => `-name ${sq(p)}`).join(" -o ")} \\)` : ""}`;
  const gciP = `Get-ChildItem -LiteralPath $path -File${rec ? " -Recurse" : ""} -Force -ErrorAction SilentlyContinue${pats.length ? ` | Where-Object { $n = $_.Name; @(${pats.map(pq).join(", ")}) | Where-Object { $n -like $_ } }` : ""}`;
  const head = { b: [`path=${sq(path)}  # Path`, ...(pats.length ? [`# Only files matching: ${oneLine(pats.join(", "))}`] : []), ...(rec ? ["# Include subfolders: on"] : [])], p: [`$path = ${pq(path)}  # Path`] };
  const exists = { b: '[ -e "$path" ] || verdict DOWN "$path does not exist"', p: "if (-not (Test-Path -LiteralPath $path)) { Verdict 'DOWN' \"$path does not exist\" }" };
  let bash: string[];
  let ps: string[];
  let value: Recipe["value"];
  switch (mode) {
    case "not_exists":
      bash = [...head.b, `[ ! -e "$path" ] || verdict ${s} "$path exists but shouldn't"`, 'say "$path is absent"'];
      ps = [...head.p, `if (Test-Path -LiteralPath $path) { Verdict '${s}' "$path exists but shouldn't" }`, 'Say "$path is absent"'];
      break;
    case "age":
      value = { unit: " min" };
      bash = [
        ...head.b,
        exists.b,
        "# A file's own age; for a folder, the newest matching file in it.",
        `if [ -d "$path" ]; then newest=$(${findB} -exec stat -c '%Y %n' {} + 2>/dev/null | sort -rn | head -n 1); [ -n "$newest" ] || verdict DOWN "no matching files in $path"; else newest="$(stat -c %Y "$path") $path"; fi`,
        "value=$(( ($(date +%s) - ${newest%% *}) / 60 ))",
        'line="$(basename "${newest#* }") modified ${value} min ago"',
        ...(maxAge != null ? [`[ "$value" -le ${maxAge} ] || bad DOWN "$line"  # Fail if older than ${maxAge} minutes`] : []),
        '[ "$status" != UP ] || say "$line"',
      ];
      ps = [
        ...head.p,
        exists.p,
        "# A file's own age; for a folder, the newest matching file in it.",
        `$item = Get-Item -LiteralPath $path -Force; if ($item.PSIsContainer) { $item = ${gciP} | Sort-Object LastWriteTime -Descending | Select-Object -First 1; if (-not $item) { Verdict 'DOWN' "no matching files in $path" } }`,
        "$value = [math]::Floor(((Get-Date) - $item.LastWriteTime).TotalMinutes); $line = \"$($item.Name) modified $value min ago\"",
        ...(maxAge != null ? [`if ($value -gt ${maxAge}) { Bad 'DOWN' $line }  # Fail if older than ${maxAge} minutes`] : []),
        "if ($LookseeRun.Status -eq 'UP') { Say $line }",
      ];
      break;
    case "size":
      value = { unit: " MB" };
      bash = [...head.b, exists.b, '[ ! -d "$path" ] || verdict UNKNOWN "size mode needs a file; use folder_size for a folder"', "bytes=$(wc -c < \"$path\" | tr -d ' '); value=$(awk -v b=\"$bytes\" 'BEGIN { printf \"%.2f\", b / 1048576 }')", 'say "$(basename "$path") is ${value} MB"'];
      ps = [...head.p, exists.p, "$item = Get-Item -LiteralPath $path -Force; if ($item.PSIsContainer) { Verdict 'UNKNOWN' 'size mode needs a file; use folder_size for a folder' }", "$value = [math]::Round($item.Length / 1MB, 2); Say \"$($item.Name) is $value MB\""];
      break;
    case "count":
    case "folder_size":
      value = { unit: mode === "count" ? "" : " MB" };
      bash = [
        ...head.b,
        exists.b,
        `[ -d "$path" ] || verdict UNKNOWN ${sq(`${mode} needs a folder path`)}`,
        `set -- $(${findB} -exec wc -c {} + 2>/dev/null | awk '$2 != "total" { n++; s += $1 } END { print n + 0, s + 0 }')`,
        ...(mode === "count" ? ['value=$1; say "$1 matching file(s)"'] : ["value=$(awk -v b=\"$2\" 'BEGIN { printf \"%.2f\", b / 1048576 }'); say \"$value MB in $1 file(s)\""]),
      ];
      ps = [
        ...head.p,
        exists.p,
        `if (-not (Get-Item -LiteralPath $path -Force).PSIsContainer) { Verdict 'UNKNOWN' '${mode} needs a folder path' }`,
        `$files = @(${gciP})`,
        ...(mode === "count" ? ['$value = $files.Count; Say "$value matching file(s)"'] : ["$value = [math]::Round(($files | Measure-Object Length -Sum).Sum / 1MB, 2); Say \"$value MB in $($files.Count) file(s)\""]),
      ];
      break;
    case "checksum":
      bash = [
        ...head.b,
        exists.b,
        "sum=$( (sha256sum \"$path\" 2>/dev/null || shasum -a 256 \"$path\") | awk '{ print $1 }')",
        ...(expected
          ? [`[ "$sum" = ${sq(expected)} ] || verdict DOWN "Checksum $(printf '%.16s' "$sum")… doesn't match the expected value"  # Expected SHA-256`]
          : ["# No expected SHA-256: the first value seen is the baseline (kept in a state file).", `f=$(state_file ${sq(st)}); [ -f "$f" ] || echo "$sum" > "$f"`, `[ "$(cat "$f")" = "$sum" ] || bad ${s} "File changed (sha256 $(printf '%.16s' "$sum")…)"`]),
        'say "sha256 $(printf \'%.16s\' "$sum")…"',
      ];
      ps = [
        ...head.p,
        exists.p,
        "$sum = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLower()",
        ...(expected
          ? [`if ($sum -ne ${pq(expected)}) { Verdict 'DOWN' "Checksum $($sum.Substring(0, 16))... doesn't match the expected value" }  # Expected SHA-256`]
          : ["# No expected SHA-256: the first value seen is the baseline (kept in a state file).", `$f = State-File ${pq(st)}; if (-not (Test-Path $f)) { Set-Content $f $sum }`, `if ((Get-Content $f -Raw).Trim() -ne $sum) { Bad '${s}' "File changed (sha256 $($sum.Substring(0, 16))...)" }`]),
        'Say "sha256 $($sum.Substring(0, 16))..."',
      ];
      break;
    case "watchdog":
      bash = [
        ...head.b,
        exists.b,
        '[ -d "$path" ] || verdict UNKNOWN "watchdog needs a folder path"',
        "# Every matching file with its size and modified time, compared with the previous run's list.",
        `f=$(state_file ${sq(st)}); now=$(mktemp); trap 'rm -f "$now"' EXIT`,
        `${findB} -exec stat -c '%n|%s|%Y' {} + 2>/dev/null | sort > "$now"`,
        '[ -f "$f" ] || { cp "$now" "$f"; verdict UP "Watching $(wc -l < "$now" | tr -d \' \') file(s) — baseline recorded"; }',
        "created=$(join -t'|' -v1 <(cut -d'|' -f1 \"$now\") <(cut -d'|' -f1 \"$f\")); deleted=$(join -t'|' -v2 <(cut -d'|' -f1 \"$now\") <(cut -d'|' -f1 \"$f\"))",
        "modified=$(comm -23 \"$now\" \"$f\" | cut -d'|' -f1 | grep -vxF -f <(printf '%s\\n' \"$created\") || true)",
        'cp "$now" "$f"; changes=""',
        ...events.filter((e) => ["created", "modified", "deleted"].includes(e)).map((e) => `[ -z "$${e}" ] || changes="\${changes:+$changes; }$(printf '%s\\n' "$${e}" | grep -c .) ${e}: $(printf '%s\\n' "$${e}" | head -n 3 | sed 's:.*/::' | paste -sd, -)"  # Watch for: ${e}`),
        "value=$(printf '%s\\n' \"$changes\" | grep -o '[0-9]* [a-z]*:' | awk '{ s += $1 } END { print s + 0 }')",
        `[ -z "$changes" ] || verdict ${s} "$changes"`,
        'say "No changes in $(wc -l < "$now" | tr -d \' \') file(s)"',
      ];
      ps = [
        ...head.p,
        exists.p,
        "if (-not (Get-Item -LiteralPath $path -Force).PSIsContainer) { Verdict 'UNKNOWN' 'watchdog needs a folder path' }",
        "# Every matching file with its size and modified time, compared with the previous run's list.",
        `$now = @{}; foreach ($i in @(${gciP})) { $now[$i.FullName] = "$($i.Length)|$($i.LastWriteTimeUtc.Ticks)" }`,
        `$f = State-File ${pq(st)}; if (-not (Test-Path $f)) { $now | ConvertTo-Json -Compress | Set-Content $f; Verdict 'UP' "Watching $($now.Count) file(s) - baseline recorded" }`,
        "$prev = @{}; (Get-Content $f -Raw | ConvertFrom-Json).PSObject.Properties | ForEach-Object { $prev[$_.Name] = $_.Value }; $now | ConvertTo-Json -Compress | Set-Content $f",
        "$created = @($now.Keys | Where-Object { -not $prev.ContainsKey($_) }); $modified = @($now.Keys | Where-Object { $prev.ContainsKey($_) -and $prev[$_] -ne $now[$_] }); $deleted = @($prev.Keys | Where-Object { -not $now.ContainsKey($_) })",
        "$changes = @()",
        ...events.filter((e) => ["created", "modified", "deleted"].includes(e)).map((e) => `if ($${e}) { $changes += "$($${e}.Count) ${e}: $(($${e} | Select-Object -First 3 | ForEach-Object { Split-Path $_ -Leaf }) -join ',')" }  # Watch for: ${e}`),
        `$value = ${events.filter((e) => ["created", "modified", "deleted"].includes(e)).map((e) => `$${e}.Count`).join(" + ") || "0"}`,
        `if ($changes) { Verdict '${s}' ($changes -join '; ') }`,
        'Say "No changes in $($now.Count) file(s)"',
      ];
      break;
    default:
      bash = [...head.b, exists.b, 'say "$path exists"'];
      ps = [...head.p, exists.p, 'Say "$path exists"'];
  }
  return {
    value,
    notes: mode === "watchdog" || (mode === "checksum" && !expected) ? ["Changes are found by comparing with the previous run of this script on the same machine; the check also holds its alert for the hold time, the script reports a change once."] : [],
    bash,
    // macOS's stat takes BSD options: the same script with those swapped.
    mac: bash.map((l) => l.replace(/stat -c '%Y %n'/g, "stat -f '%m %N'").replace(/stat -c %Y/g, "stat -f %m").replace(/stat -c '%n\|%s\|%Y'/g, "stat -f '%N|%z|%m'")),
    ps,
  };
}

// ---- Log file pattern / journal / Event Log (agent logs.go, eventlog.go) ----------------------

// Perl that counts new matching lines: reads the lines on stdin, drops the
// excluded ones (contains, case ignored), applies the regex (case ignored
// when asked; inverted when asked) and prints COUNT|latest line.
const MATCH_PERL = String.raw`
my @ex = grep { length } map { lc s/^\s+|\s+$//gr } split /\n/, ($ENV{EXCL} // ""); my $p = $ENV{PAT} // ""; my $re = length $p ? ($ENV{IC} ? qr/$p/i : qr/$p/) : undef; my ($n, $last) = (0, "");
while (my $l = <STDIN>) { chomp $l; $l =~ s/\r$//; my $lc = lc $l; next if grep { index($lc, $_) >= 0 } @ex; my $hit = !$re || $l =~ $re; $hit = !$hit if $ENV{INV}; if ($hit) { $n++; $last = $l } }
$last = substr($last, 0, 300) . "..." if length $last > 300; print "$n|$last\n";
`;

function matchTail(c: Cfg, where: string): { bash: string[]; ps: string[] } {
  const t = countOrFail(c);
  return {
    bash: [
      "IFS='|' read -r value latest <<< \"$res\"",
      `if [ "$value" = 0 ]; then why="No new matching lines in ${where}"; else why="$value new matching line(s) in ${where} — latest: $latest"; fi`,
      ...t.bash,
    ],
    ps: [`$why = if ($value -eq 0) { "No new matching lines in ${where}" } else { "$value new matching line(s) in ${where} - latest: $latest" }`, ...t.ps],
  };
}

/** PowerShell: count matching lines in $lines (excluded texts dropped first), like MATCH_PERL. */
const psMatch = (pat: string, ic: boolean, inv: boolean, excl: string[]) => [
  `$excl = @(${excl.map((e) => pq(e.toLowerCase())).join(", ")})  # Exclude lines containing (case ignored)`,
  `$pat = ${pq(pat)}  # Match (regex${ic ? ", case ignored" : ""}${inv ? ", lines that DON'T match" : ""})`,
  "$hits = @($lines | Where-Object { $ln = $_; $lc = $ln.ToLower(); -not ($excl | Where-Object { $lc.Contains($_) }) } | Where-Object { " + `$m = (-not $pat) -or [regex]::IsMatch($_, $pat${ic ? ", 'IgnoreCase'" : ""}); ${inv ? "-not $m" : "$m"} })`,
  "$value = $hits.Count; $latest = if ($hits) { $l2 = [string]$hits[-1]; if ($l2.Length -gt 300) { $l2.Substring(0, 300) + '...' } else { $l2 } }",
];

function agentLog(c: Cfg): Recipe {
  const path = str(c, "path");
  const pat = str(c, "pattern");
  const ic = flag(c, "ignoreCase", true);
  const inv = flag(c, "invert");
  const excl = exclList(c, "exclude", false);
  const st = `log-${path.replace(/[^A-Za-z0-9._-]+/g, "_").slice(-60)}`;
  const env = [`PAT=${sq(pat)}`, ...(ic ? ["IC=1"] : []), ...(inv ? ["INV=1"] : []), `EXCL=${sq(excl.join("\n"))}`].join(" ");
  const m = matchTail(c, "$(basename \"$file\")");
  return {
    value: {},
    notes: ["Counts lines added since the previous run of this script (the first run only remembers where the file ends), following log rotation, like the agent."],
    bash: [
      `pattern_path=${sq(path)}  # Log file (wildcards allowed: the newest match is read)`,
      'file=$(ls -t $pattern_path 2>/dev/null | head -n 1); [ -n "$file" ] || verdict DOWN "no file matches $pattern_path"',
      '[ -r "$file" ] || verdict DOWN "can\'t read $file (permissions?)"',
      "# Where the previous run stopped reading (file name and byte offset).",
      `f=$(state_file ${sq(st)}); size=$(wc -c < "$file" | tr -d ' '); read -r prev_file offset < "$f" 2>/dev/null`,
      'printf \'%s %s\\n\' "$file" "$size" > "$f"',
      '[ -n "$offset" ] || verdict UP "Watching $(basename "$file") — starting point recorded"',
      "# A different file or a shorter one means it was rotated: read from the start.",
      '{ [ "$prev_file" != "$file" ] || [ "$size" -lt "$offset" ]; } && offset=0',
      `res=$(tail -c +$((offset + 1)) "$file" | head -c $((size - offset)) | ${env} perl -e ${sq(MATCH_PERL)})`,
      ...m.bash,
    ],
    ps: [
      `$patternPath = ${pq(path)}  # Log file (wildcards allowed: the newest match is read)`,
      "$file = Get-ChildItem -Path $patternPath -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1",
      "if (-not $file) { Verdict 'DOWN' \"no file matches $patternPath\" }",
      "# Where the previous run stopped reading (file name and byte offset).",
      `$f = State-File ${pq(st)}; $size = $file.Length; $prev = if (Test-Path $f) { (Get-Content $f -Raw).Trim() -split '\\|' }; Set-Content $f "$($file.FullName)|$size"`,
      "if (-not $prev) { Verdict 'UP' \"Watching $($file.Name) - starting point recorded\" }",
      "$offset = [long]$prev[1]; if ($prev[0] -ne $file.FullName -or $size -lt $offset) { $offset = 0 }",
      "$fs = [IO.File]::Open($file.FullName, 'Open', 'Read', 'ReadWrite'); [void]$fs.Seek($offset, 'Begin'); $buf = New-Object byte[] ($size - $offset); [void]$fs.Read($buf, 0, $buf.Length); $fs.Close()",
      "$lines = @(([Text.Encoding]::UTF8.GetString($buf) -split \"`n\") | ForEach-Object { $_.TrimEnd(\"`r\") } | Select-Object -SkipLast 1)",
      ...psMatch(pat, ic, inv, excl),
      ...matchTail(c, "$($file.Name)").ps,
    ],
  };
}

function agentJournal(c: Cfg): Recipe {
  const unit = str(c, "unit");
  const prio = str(c, "priority", "err");
  const pat = str(c, "pattern");
  const excl = exclList(c, "exclude", false);
  const st = `journal-${(unit || "all").replace(/[^A-Za-z0-9._-]+/g, "_")}`;
  return {
    value: {},
    why: LINUX_ONLY("The systemd journal"),
    notes: ["Counts journal entries since the previous run of this script (the first run only records the time), like the agent."],
    bash: [
      `unit=${sq(unit)}  # Unit (blank = all)`,
      `prio=${sq(prio)}  # Priority at or above (blank = any)`,
      `f=$(state_file ${sq(st)}); now=$(date +%s); since=$(cat "$f" 2>/dev/null); echo "$now" > "$f"`,
      '[ -n "$since" ] || verdict UP "Watching the journal — baseline recorded"',
      'out=$(journalctl -q --no-pager -o cat --since "@$since" --until "@$now" ${unit:+-u "$unit"} ${prio:+-p "$prio"} 2>&1) || verdict DOWN "$(printf \'%s\\n\' "$out" | head -n 1) (add yourself to the systemd-journal group?)"',
      `res=$(printf '%s\\n' "$out" | grep -v '^[[:space:]]*$' | PAT=${sq(pat)} IC=1 EXCL=${sq(excl.join("\n"))} perl -e ${sq(MATCH_PERL)})`,
      ...matchTail(c, "the journal").bash,
    ],
    mac: null,
    ps: null,
  };
}

function agentEventlog(c: Cfg): Recipe {
  const log = str(c, "logName", "System");
  const ids = str(c, "eventIds").split(",").map((s) => s.trim()).filter(Boolean);
  const levels = str(c, "levels", "critical,error").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const provider = str(c, "provider");
  const pat = str(c, "pattern");
  const excl = exclList(c, "exclude", false);
  if (ids.some((i) => !/^\d+$/.test(i)) || provider.includes("'") || /^[/-]/.test(log)) {
    const why = "Invalid filter: event IDs must be numbers, the provider can't contain an apostrophe, and the log name can't start with / or -.";
    return { bash: null, mac: null, ps: [`Verdict 'UNKNOWN' ${pq(why)}`], why: WINDOWS_ONLY("The Windows Event Log") };
  }
  const levelNums: Record<string, string[]> = { critical: ["1"], error: ["2"], warning: ["3"], information: ["4", "0"] };
  const parts = [
    ...(ids.length ? [`(${ids.map((i) => `EventID=${i}`).join(" or ")})`] : []),
    ...(levels.length ? [`(${levels.flatMap((l) => own(levelNums, l) ?? []).map((n) => `Level=${n}`).join(" or ")})`] : []),
    ...(provider ? [`Provider[@Name='${provider}']`] : []),
  ].filter((p) => p !== "()");
  const idEx = excl.filter((x) => /^\d+$/.test(x));
  const textEx = excl.filter((x) => !/^\d+$/.test(x));
  const st = `eventlog-${log.replace(/[^A-Za-z0-9._-]+/g, "_")}`;
  return {
    value: {},
    why: WINDOWS_ONLY("The Windows Event Log"),
    notes: ["Counts events since the previous run of this script (the first run only records the time), like the agent. The filter is the same XPath query the agent gives wevtutil."],
    bash: null,
    mac: null,
    ps: [
      `$log = ${pq(log)}  # Log`,
      `$f = State-File ${pq(st)}; $until = (Get-Date).ToUniversalTime().AddSeconds(-2); $since = if (Test-Path $f) { [datetime]::Parse((Get-Content $f -Raw).Trim(), $null, 'RoundtripKind') }`,
      "Set-Content $f $until.ToString('o'); if (-not $since) { Verdict 'UP' 'Watching the event log - baseline recorded' }",
      `$xpath = "*[System[TimeCreated[@SystemTime>='$($since.ToString('yyyy-MM-ddTHH:mm:ss.fffZ'))' and @SystemTime<'$($until.ToString('yyyy-MM-ddTHH:mm:ss.fffZ'))']" + ${pq(parts.length ? ` and ${parts.join(" and ")}` : "")} + "]]"  # (the filter is a literal string, so nothing in it is expanded) Event IDs: ${ids.join(",") || "any"}; Levels: ${levels.join(",") || "any"}; Source: ${provider ? "set" : "any"}`,
      "try { $events = @(Get-WinEvent -LogName $log -FilterXPath $xpath -MaxEvents 500 -ErrorAction Stop) } catch { if ($_.Exception.Message -match 'No events') { $events = @() } else { Verdict 'UNKNOWN' \"Couldn't read the $log log: $($_.Exception.Message)\" } }",
      `$idEx = @(${idEx.map(pq).join(", ")})  # Exclude these event IDs`,
      "$lines = @($events | Where-Object { $idEx -notcontains [string]$_.Id } | ForEach-Object { '[{0} {1}] {2}: {3}' -f $_.LevelDisplayName, $_.Id, $_.ProviderName, (\"$($_.Message)\" -split \"`r?`n\")[0].Trim() })",
      ...psMatch(pat, true, false, textEx),
      ...matchTail(c, "$log log").ps,
    ],
  };
}

// ---- Docker (agent docker.go runDocker) ----------------------------------------------------

function agentDocker(c: Cfg): Recipe {
  const filter = str(c, "container", "*");
  const measure = str(c, "measure", "status");
  const ignoreStopped = flag(c, "ignoreStopped");
  const excl = exclList(c);
  const s = sev(c);
  // jq judging docker inspect output: unhealthy / restarting / stopped
  // containers are problems (a one-shot container that exited 0 with no
  // restart policy is fine when watching all of them), plus restarts since
  // the previous run (from the state file).
  const jqProg = String.raw`[ .[] | {name: (.Name | ltrimstr("/")), state: .State.Status, health: (.State.Health.Status // ""), restarts: .RestartCount, policy: .HostConfig.RestartPolicy.Name, exit: .State.ExitCode} ]`;
  return {
    value: { unit: measure.endsWith("_percent") ? "%" : "" },
    notes: ["Restarts and CPU % compare with this script's previous run / docker stats' own sample, like the agent compares between reports."],
    needs: { linux: "docker CLI and jq", macos: "docker CLI and jq", windows: "docker.exe (Docker Desktop)" },
    bash: [
      `filter=${sq(filter)}  # Container (name, glob, or *; commas for several)`,
      `excl=${sq(excl.join("\n"))}  # Exclude containers`,
      ...EXCL_BASH,
      "ids=$(docker ps -aq 2>&1) || verdict DOWN \"$ids\"",
      '[ -n "$ids" ] || verdict DOWN "no container matches $filter"',
      `rows=$(docker inspect $ids | jq -r ${sq(`${jqProg} | .[] | [.name, .state, .health, .restarts, .policy, .exit] | join("|")`)})`,
      `f=$(state_file 'docker-restarts'); prev=$(cat "$f" 2>/dev/null); : > "$f.new"; problems=(); matched=0; running=0; restarts=0`,
      "while IFS='|' read -r name state health rc policy exit; do",
      '  hit=0; IFS=, read -ra fs <<< "$filter"; for p in "${fs[@]}"; do p=$(echo "$p" | xargs); case "$name" in $p) hit=1 ;; esac; done; [ "$filter" = "*" ] && hit=1',
      '  [ "$hit" = 1 ] && ! excluded "$name" || continue',
      '  matched=$((matched + 1)); [ "$state" = running ] && running=$((running + 1)); echo "$name $rc" >> "$f.new"',
      "  old=$(printf '%s\\n' \"$prev\" | awk -v n=\"$name\" '$1 == n { print $2 }')",
      '  if [ -n "$old" ] && [ "$rc" -gt "$old" ]; then restarts=$((restarts + rc - old)); problems+=("$name restarted $((rc - old)) time(s)"); fi',
      '  if [ "$state" = running ] && [ "$health" = unhealthy ]; then problems+=("$name is unhealthy")',
      '  elif [ "$state" = restarting ]; then problems+=("$name is in a restart loop")',
      `  elif [ "$state" != running ]; then oneshot=0; [ "$policy" = no ] && [ "$exit" = 0 ] && [ "$filter" = "*" ] && oneshot=1; ${ignoreStopped ? ": # Ignore stopped containers: on" : '[ "$oneshot" = 1 ] || problems+=("$name is $state (exit $exit)")'}`,
      "  fi",
      'done <<< "$rows"',
      'mv "$f.new" "$f"; [ "$matched" -gt 0 ] || verdict DOWN "no container matches $filter"',
      ...(measure === "cpu_percent" || measure === "memory_percent"
        ? [`# ${measure === "cpu_percent" ? "CPU" : "Memory"} %: the highest of the running containers (docker stats takes its own short sample).`, `value=$(docker stats --no-stream --format '{{.Name}} {{.${measure === "cpu_percent" ? "CPUPerc" : "MemPerc"}}}' | tr -d '%' | sort -k2 -rn | head -n 1 | awk '{ print $2 }')`]
        : [`value=${measure === "restart_count" ? "$restarts" : "${#problems[@]}"}  # Measure: ${measure}`]),
      `if [ \${#problems[@]} -gt 0 ]; then verdict ${s} "$(printf '%s; ' "\${problems[@]}" | sed 's/; $//')"; fi  # Status when triggered: ${s}`,
      `say "$running/$matched container(s) running${measure.endsWith("_percent") ? `\${value:+, highest ${measure.replace("_percent", "")} $value%}` : ""}"`,
    ],
    ps: [
      `$filter = ${pq(filter)}  # Container (name, glob, or *; commas for several)`,
      `$excl = @(${excl.map(pq).join(", ")})  # Exclude containers`,
      ...EXCL_PS,
      "$ids = @(Native docker.exe ps -aq); if ($LASTEXITCODE) { Verdict 'DOWN' ($ids -join ' ') }; if (-not $ids) { Verdict 'DOWN' \"no container matches $filter\" }",
      "$all = @((Native docker.exe inspect @ids) -join \"`n\" | ConvertFrom-Json | ForEach-Object { $_ })  # item by item, in PowerShell 5.1 too",
      "$f = State-File 'docker-restarts'; $prev = @{}; if (Test-Path $f) { foreach ($ln in Get-Content $f) { $k, $v = $ln -split ' ', 2; $prev[$k] = [int]$v } }",
      "$problems = @(); $matched = 0; $running = 0; $restarts = 0; $seen = @()",
      "foreach ($ct in $all) {",
      "  $name = $ct.Name.TrimStart('/'); $hit = $filter -eq '*' -or [bool](($filter -split ',') | Where-Object { $name -like $_.Trim() }); if (-not $hit -or (Excluded $name)) { continue }",
      "  $matched++; if ($ct.State.Status -eq 'running') { $running++ }; $rc = [int]$ct.RestartCount; $seen += \"$name $rc\"",
      "  if ($prev.ContainsKey($name) -and $rc -gt $prev[$name]) { $restarts += $rc - $prev[$name]; $problems += \"$name restarted $($rc - $prev[$name]) time(s)\" }",
      "  if ($ct.State.Status -eq 'running' -and $ct.State.Health.Status -eq 'unhealthy') { $problems += \"$name is unhealthy\" }",
      "  elseif ($ct.State.Status -eq 'restarting') { $problems += \"$name is in a restart loop\" }",
      `  elseif ($ct.State.Status -ne 'running') { $oneShot = $ct.HostConfig.RestartPolicy.Name -eq 'no' -and $ct.State.ExitCode -eq 0 -and $filter -eq '*'; if (-not $oneShot -and -not $${ignoreStopped}) { $problems += "$name is $($ct.State.Status) (exit $($ct.State.ExitCode))" } }`,
      "}",
      "Set-Content $f $seen; if (-not $matched) { Verdict 'DOWN' \"no container matches $filter\" }",
      ...(measure === "cpu_percent" || measure === "memory_percent"
        ? [`$value = (Native docker.exe stats --no-stream --format '{{.${measure === "cpu_percent" ? "CPUPerc" : "MemPerc"}}}' | ForEach-Object { [double]($_ -replace '%', '') } | Measure-Object -Maximum).Maximum`]
        : [`$value = ${measure === "restart_count" ? "$restarts" : "$problems.Count"}  # Measure: ${measure}`]),
      `if ($problems) { Verdict '${s}' ($problems -join '; ') }  # Status when triggered: ${s}`,
      `Say "$running/$matched container(s) running${measure.endsWith("_percent") ? "$(if ($null -ne $value) { \", highest " + measure.replace("_percent", "") + " $value%\" })" : ""}"`,
    ],
  };
}

// ---- Hyper-V, perf counters, VPN, UPS, backups (agent platform.go) ----------------------------

function agentHyperv(c: Cfg): Recipe {
  const name = str(c, "vmName", "*");
  const ignore = [...lines(c, "ignore", true), ...exclList(c)];
  const expected = str(c, "expectedState", "Running");
  const t = countOrFail(c);
  return {
    value: {},
    why: WINDOWS_ONLY("Hyper-V"),
    bash: null,
    mac: null,
    ps: [
      `$name = ${pq(name)}  # VM name (or * for all)`,
      `$excl = @(${ignore.map(pq).join(", ")})  # Ignore VMs`,
      ...EXCL_PS,
      "try { $vms = @(Get-VM -ErrorAction Stop) } catch { Verdict 'DOWN' \"Get-VM failed (is the Hyper-V module installed?): $($_.Exception.Message)\" }",
      "$mt = @($vms | Where-Object { ($name -eq '*' -or $_.Name -eq $name) -and -not (Excluded $_.Name) }); if (-not $mt) { Verdict 'DOWN' \"no VM matches $name\" }",
      ...(name !== "*"
        ? [
            "$vm = $mt[0]",
            `if ([string]$vm.State -ne ${pq(expected)}) { Verdict 'DOWN' "$($vm.Name) is $($vm.State)" }  # Expected state`,
            "$value = $vm.CPUUsage; Say ('{0} {1}, CPU {2:0}%, {3:0} MB' -f $vm.Name, $vm.State, $vm.CPUUsage, ($vm.MemoryAssigned / 1MB))",
          ]
        : [
            "$stopped = @($mt | Where-Object { [string]$_.State -ne 'Running' } | ForEach-Object { \"$($_.Name) ($($_.State))\" })",
            "$value = $stopped.Count; $why = $(if ($value -eq 0) { 'none - all good' } else { \"$value VM not running(s): $(($stopped | Select-Object -First 8) -join ', ')\" }) + \" - $($mt.Count - $value)/$($mt.Count) running\"",
            ...t.ps,
          ]),
    ],
  };
}

function agentPerfcounter(c: Cfg): Recipe {
  const agg = str(c, "aggregation", "sum");
  return {
    value: {},
    why: WINDOWS_ONLY("Performance counters"),
    bash: null,
    mac: null,
    ps: [
      `$counter = ${pq(str(c, "counter"))}  # Counter path`,
      "try { $samples = @((Get-Counter -Counter $counter -SampleInterval 1 -MaxSamples 1 -ErrorAction Stop).CounterSamples) } catch { Verdict 'DOWN' \"Get-Counter failed: $($_.Exception.Message)\" }",
      "if (-not $samples) { Verdict 'DOWN' \"no samples returned for $counter\" }",
      `$m = $samples | Measure-Object CookedValue -Sum -Average -Minimum -Maximum; $value = if ($samples.Count -eq 1) { $samples[0].CookedValue } else { ${agg === "max" ? "$m.Maximum" : agg === "min" ? "$m.Minimum" : agg === "avg" ? "$m.Average" : "$m.Sum"} }  # Combine instances by ${agg}`,
      "Say ('{0} = {1:0.00}' -f $counter, $value)",
    ],
  };
}

function agentVpn(c: Cfg): Recipe {
  const iface = str(c, "interface");
  if (str(c, "kind", "wireguard") !== "wireguard") {
    return {
      bash: [`iface=${sq(iface)}  # Interface`, 'ip link show "$iface" > /dev/null 2>&1 || verdict DOWN "$iface doesn\'t exist (tunnel down?)"', 'ip link show "$iface" | grep -q "[<,]UP[,>]" || verdict DOWN "$iface is down"', 'say "$iface is up ($(ip -o addr show "$iface" | wc -l | tr -d \' \') address(es))"'],
      mac: [`iface=${sq(iface)}  # Interface`, 'ifconfig "$iface" > /dev/null 2>&1 || verdict DOWN "$iface doesn\'t exist (tunnel down?)"', 'ifconfig "$iface" | head -n 1 | grep -q "[<,]UP[,>]" || verdict DOWN "$iface is down"', 'say "$iface is up ($(ifconfig "$iface" | grep -c "inet") address(es))"'],
      ps: [
        `$iface = ${pq(iface)}  # Interface`,
        "$nic = [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | Where-Object { $_.Name -eq $iface } | Select-Object -First 1",
        "if (-not $nic) { Verdict 'DOWN' \"$iface doesn't exist (tunnel down?)\" }; if ($nic.OperationalStatus -ne 'Up') { Verdict 'DOWN' \"$iface is down\" }",
        "Say \"$iface is up ($($nic.GetIPProperties().UnicastAddresses.Count) address(es))\"",
      ],
    };
  }
  const peer = str(c, "peer");
  const max = int(c, "maxHandshakeAgeSeconds", 300, 0);
  return {
    value: { unit: " s" },
    needs: { linux: "wireguard-tools (wg), run as root", macos: "wireguard-tools (brew install wireguard-tools), run with sudo", windows: "WireGuard for Windows (wg.exe), run as Administrator" },
    bash: [
      `iface=${sq(iface)}  # Interface`,
      `peer=${sq(peer)}  # Peer public key (blank = any peer)`,
      'out=$(wg show "$iface" latest-handshakes 2>&1) || verdict DOWN "$out"',
      "newest=$(printf '%s\\n' \"$out\" | awk -v p=\"$peer\" 'NF == 2 && (p == \"\" || $1 == p) && $2 > m { m = $2 } END { print m + 0 }')",
      '[ "$newest" -gt 0 ] || verdict DOWN "no handshake recorded on $iface"',
      "value=$(( $(date +%s) - newest ))",
      `[ "$value" -le ${max} ] || bad DOWN "$iface: last handshake \${value}s ago"  # Max handshake age ${max} s`,
      '[ "$status" != UP ] || say "$iface: last handshake ${value}s ago"',
    ],
    ps: [
      `$iface = ${pq(iface)}  # Interface`,
      `$peer = ${pq(peer)}  # Peer public key (blank = any peer)`,
      "$wg = if (Get-Command wg.exe -ErrorAction SilentlyContinue) { 'wg.exe' } else { \"$env:ProgramFiles\\WireGuard\\wg.exe\" }",
      "$out = @(Native $wg show $iface latest-handshakes); if ($LASTEXITCODE) { Verdict 'DOWN' ($out -join ' ') }",
      "$newest = ($out | ForEach-Object { $p = $_ -split '\\s+'; if ($p.Count -eq 2 -and (-not $peer -or $p[0] -eq $peer)) { [long]$p[1] } } | Measure-Object -Maximum).Maximum",
      "if (-not $newest) { Verdict 'DOWN' \"no handshake recorded on $iface\" }",
      "$value = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() - $newest",
      `if ($value -gt ${max}) { Bad 'DOWN' "$($iface): last handshake $($value)s ago" } else { Say "$($iface): last handshake $($value)s ago" }  # Max handshake age ${max} s`,
    ],
  };
}

function agentUps(c: Cfg): Recipe {
  const apc = str(c, "driver", "nut") === "apcupsd";
  const name = str(c, "upsName", "ups@localhost");
  return {
    value: { unit: "%" },
    needs: apc ? { linux: "apcupsd (apcaccess)", windows: "apcupsd for Windows (apcaccess.exe)" } : { linux: "Network UPS Tools (upsc)", macos: "nut (brew install nut)", windows: "NUT for Windows (upsc.exe)" },
    notes: ["On battery = WARN, low battery = DOWN; the value is the battery charge."],
    bash: apc
      ? [
          "out=$(apcaccess status 2>&1) || verdict DOWN \"$out\"",
          "get() { printf '%s\\n' \"$out\" | sed -n \"s/^$1 *: *//p\" | awk '{ print $1 }'; }",
          'charge=$(get BCHARGE); mins=$(get TIMELEFT); st=$(printf \'%s\\n\' "$out" | sed -n \'s/^STATUS *: *//p\'); value=$charge',
          'case "$st" in *LOWBATT*) bad DOWN "$st — battery ${charge}%, ${mins} min runtime" ;; *ONBATT*) bad WARN "$st — battery ${charge}%, ${mins} min runtime" ;; *) say "$st — battery ${charge}%, ${mins} min runtime" ;; esac',
        ]
      : [
          `out=$(upsc ${sq(name)} 2>&1) || verdict DOWN "$out"  # UPS name`,
          "get() { printf '%s\\n' \"$out\" | sed -n \"s/^$1: *//p\"; }",
          "charge=$(get battery.charge); mins=$(awk -v s=\"$(get battery.runtime)\" 'BEGIN { printf \"%.0f\", s / 60 }'); st=$(get ups.status); value=$charge",
          'case " $st " in *" LB "*) bad DOWN "$st — battery ${charge}%, ${mins} min runtime" ;; *" OB "*) bad WARN "$st — battery ${charge}%, ${mins} min runtime" ;; *) say "$st — battery ${charge}%, ${mins} min runtime" ;; esac',
        ],
    ps: apc
      ? [
          "$out = @(Native apcaccess.exe status); if ($LASTEXITCODE) { Verdict 'DOWN' ($out -join ' ') }",
          "$kv = @{}; foreach ($ln in $out) { $k, $v = $ln -split ':', 2; if ($v) { $kv[$k.Trim()] = $v.Trim() } }",
          "$value = [double](($kv.BCHARGE -split ' ')[0]); $line = \"$($kv.STATUS) - battery $value%, $(($kv.TIMELEFT -split ' ')[0]) min runtime\"",
          "if ($kv.STATUS -match 'LOWBATT') { Bad 'DOWN' $line } elseif ($kv.STATUS -match 'ONBATT') { Bad 'WARN' $line } else { Say $line }",
        ]
      : [
          `$out = @(Native upsc.exe ${pq(name)}); if ($LASTEXITCODE) { Verdict 'DOWN' ($out -join ' ') }  # UPS name`,
          "$kv = @{}; foreach ($ln in $out) { $k, $v = $ln -split ':', 2; if ($v) { $kv[$k.Trim()] = $v.Trim() } }",
          "$value = [double]$kv['battery.charge']; $flags = \"$($kv['ups.status'])\" -split ' '; $line = \"$($kv['ups.status']) - battery $value%, $([math]::Round([double]$kv['battery.runtime'] / 60)) min runtime\"",
          "if ($flags -contains 'LB') { Bad 'DOWN' $line } elseif ($flags -contains 'OB') { Bad 'WARN' $line } else { Say $line }",
        ],
  };
}

function agentBackup(c: Cfg): Recipe {
  const tool = str(c, "tool", "borg");
  const max = num(c, "maxAgeHours", 26) ?? 26;
  const hasExtra = Boolean(str(c, "extraEnv"));
  const secrets: Secret[] = [{ env: "LOOKSEE_BACKUP_PASSPHRASE", ps: "backupPassphrase", prompt: "Repository passphrase" }, ...(hasExtra ? [{ env: "LOOKSEE_BACKUP_EXTRA_ENV", ps: "backupExtraEnv", prompt: "Extra environment (NAME=value; separate several with ;)" }] : [])];
  const age = {
    b: [
      "value=$(awk -v t=\"$ts\" -v n=\"$(date +%s)\" 'BEGIN { printf \"%.2f\", (n - t) / 3600 }')",
      `if above "$value" ${max}; then bad DOWN "No backup for \${value}h (latest: $detail)"; else say "Latest backup \${value}h ago ($detail)"; fi  # Fail if older than ${max} hours`,
    ],
    p: ["$value = [math]::Round(((Get-Date).ToUniversalTime() - $last.ToUniversalTime()).TotalHours, 2)", `if ($value -gt ${max}) { Bad 'DOWN' "No backup for $($value)h (latest: $detail)" } else { Say "Latest backup $($value)h ago ($detail)" }  # Fail if older than ${max} hours`],
  };
  const extraB = hasExtra ? ['# Extra environment: NAME=value pairs separated by ;, exported for the backup tool.', 'IFS=\';\' read -ra kv <<< "${LOOKSEE_BACKUP_EXTRA_ENV:-}"; for p in "${kv[@]}"; do [ -n "$p" ] && export "${p%%=*}=${p#*=}"; done'] : [];
  const extraP = hasExtra ? ["foreach ($p in ($backupExtraEnv -split ';')) { $k, $v = $p -split '=', 2; if ($k.Trim()) { Set-Item \"Env:$($k.Trim())\" $v } }"] : [];
  if (tool === "veeam") {
    return {
      value: { unit: " h" },
      why: WINDOWS_ONLY("Veeam jobs are read from the Windows event log"),
      bash: null,
      mac: null,
      ps: [
        "# The newest Veeam job-finished event (ID 190).",
        "$e = $null; foreach ($lg in 'Veeam Agent', 'Veeam Backup', 'Application') { try { $e = Get-WinEvent -FilterHashtable @{ LogName = $lg; Id = 190 } -MaxEvents 1 -ErrorAction Stop; if ($e) { break } } catch { } }",
        "if (-not $e) { Verdict 'DOWN' 'no Veeam job-finished event (ID 190) found' }",
        "$last = $e.TimeCreated; $detail = ($e.Message -split \"`r?`n\")[0]",
        "if ($detail -match 'failed') { $value = [math]::Round(((Get-Date) - $last).TotalHours, 2); Verdict 'DOWN' \"Last Veeam job failed: $detail\" }",
        "if ($detail -match 'warning') { $value = [math]::Round(((Get-Date) - $last).TotalHours, 2); Verdict 'WARN' \"Last Veeam job finished with warnings: $detail\" }",
        ...age.p,
      ],
    };
  }
  const repo = str(c, "repo");
  if (tool === "restic") {
    return {
      value: { unit: " h" },
      secrets,
      needs: { linux: "restic and jq", macos: "restic and jq", windows: "restic.exe" },
      bash: [
        `export RESTIC_REPOSITORY=${sq(repo)}  # Repository`,
        'export RESTIC_PASSWORD="$LOOKSEE_BACKUP_PASSPHRASE"',
        ...extraB,
        "out=$(restic snapshots --latest 1 --json --no-lock 2>&1) || verdict DOWN \"restic snapshots failed: $(printf '%s\\n' \"$out\" | head -n 1)\"",
        "line=$(printf '%s' \"$out\" | jq -r 'max_by(.time) | \"\\(.time)|\\(.short_id)\"' 2>/dev/null); [ -n \"$line\" ] && [ \"$line\" != null ] || verdict DOWN \"repository has no snapshots\"",
        "ts=$(date -d \"${line%%|*}\" +%s 2>/dev/null || python3 -c 'import sys, datetime; print(int(datetime.datetime.fromisoformat(sys.argv[1][:26].rstrip(\"Z\")).timestamp()))' \"${line%%|*}\"); detail=${line#*|}",
        ...age.b,
      ],
      ps: [
        `$env:RESTIC_REPOSITORY = ${pq(repo)}  # Repository`,
        "$env:RESTIC_PASSWORD = $backupPassphrase",
        ...extraP,
        "$out = @(Native restic.exe snapshots --latest 1 --json --no-lock); if ($LASTEXITCODE) { Verdict 'DOWN' \"restic snapshots failed: $($out[0])\" }",
        "$snaps = @(($out -join '') | ConvertFrom-Json | ForEach-Object { $_ }); if (-not $snaps) { Verdict 'DOWN' 'repository has no snapshots' }",
        "$s = $snaps | Sort-Object { [datetime]$_.time } -Descending | Select-Object -First 1; $last = [datetime]$s.time; $detail = $s.short_id",
        ...age.p,
      ],
    };
  }
  return {
    value: { unit: " h" },
    secrets,
    why: { windows: "BorgBackup doesn't run on Windows." },
    needs: { linux: "borg and jq", macos: "borg and jq" },
    bash: [
      `repo=${sq(repo)}  # Repository`,
      'export BORG_PASSPHRASE="$LOOKSEE_BACKUP_PASSPHRASE" BORG_RELOCATED_REPO_ACCESS_IS_OK=yes BORG_UNKNOWN_UNENCRYPTED_REPO_ACCESS_IS_OK=yes',
      ...extraB,
      "out=$(borg list --last 1 --json \"$repo\" 2>&1) || verdict DOWN \"borg list failed: $(printf '%s\\n' \"$out\" | head -n 1)\"",
      "line=$(printf '%s' \"$out\" | jq -r '.archives[0] | \"\\(.time)|\\(.name)\"' 2>/dev/null); [ -n \"$line\" ] && [ \"$line\" != null ] || verdict DOWN \"repository has no archives\"",
      "# borg's times are local time without a zone, like the agent reads them.",
      "ts=$(date -d \"${line%%|*}\" +%s 2>/dev/null || date -j -f '%Y-%m-%dT%H:%M:%S' \"${line%%.*}\" +%s); detail=${line#*|}",
      ...age.b,
    ],
    ps: null,
  };
}

// ---- Local user accounts (agent users.go + services/userAccounts.ts) ---------------------------

function agentUsers(c: Cfg): Recipe {
  const watch = str(c, "watch", "added,removed,changed").split(",").map((s) => s.trim());
  const s = sev(c, "warn");
  const adminS = str(c, "adminSeverity", "down") === "warn" ? "WARN" : "DOWN";
  const sys = flag(c, "includeSystem");
  const excl = exclList(c);
  const tail = {
    b: [
      "# Compare with the previous run's list (name|admin|disabled|password changed).",
      'f=$(state_file users); [ -f "$f" ] || { printf \'%s\\n\' "$now" > "$f"; verdict UP "$value account(s) — baseline recorded"; }',
      "prev=$(cat \"$f\"); printf '%s\\n' \"$now\" > \"$f\"",
      "names() { cut -d'|' -f1; }",
      ...(watch.includes("added") ? [`for u in $(comm -23 <(printf '%s\\n' "$now" | names) <(printf '%s\\n' "$prev" | names)); do if printf '%s\\n' "$now" | grep -q "^$u|admin"; then bad ${adminS} "New admin account $u"; else bad ${s} "New account $u"; fi; done`] : []),
      ...(watch.includes("removed") ? [`for u in $(comm -13 <(printf '%s\\n' "$now" | names) <(printf '%s\\n' "$prev" | names)); do bad ${s} "Account $u removed"; done`] : []),
      ...(watch.includes("changed")
        ? [
            "while IFS='|' read -r u a d p; do old=$(printf '%s\\n' \"$prev\" | grep \"^$u|\") || continue; IFS='|' read -r _ oa od op <<< \"$old\"",
            `  [ "$a" = admin ] && [ "$oa" != admin ] && bad ${adminS} "$u gained admin rights"`,
            `  [ "$a" != admin ] && [ "$oa" = admin ] && bad ${s} "$u lost admin rights"`,
            `  [ "$d" != "$od" ] && bad ${s} "$u is now $d"`,
            `  [ -n "$p" ] && [ -n "$op" ] && [ "$p" != "$op" ] && bad ${s} "$u's password changed"`,
            'done <<< "$now"',
          ]
        : []),
      '[ "$status" != UP ] || say "$value account(s), $(printf \'%s\\n\' "$now" | grep -c \'|admin|\') admin(s)"',
    ],
    p: [
      "# Compare with the previous run's list.",
      "$f = State-File 'users'; if (-not (Test-Path $f)) { $now | ConvertTo-Json -Compress | Set-Content $f; Verdict 'UP' \"$value account(s) - baseline recorded\" }",
      "$prev = @(Get-Content $f -Raw | ConvertFrom-Json | ForEach-Object { $_ }); $now | ConvertTo-Json -Compress | Set-Content $f",
      ...(watch.includes("added") ? [`foreach ($u in $now | Where-Object { $prev.Name -notcontains $_.Name }) { if ($u.Admin) { Bad '${adminS}' "New admin account $($u.Name)" } else { Bad '${s}' "New account $($u.Name)" } }`] : []),
      ...(watch.includes("removed") ? [`foreach ($u in $prev | Where-Object { $now.Name -notcontains $_.Name }) { Bad '${s}' "Account $($u.Name) removed" }`] : []),
      ...(watch.includes("changed")
        ? [
            "foreach ($u in $now) { $o = $prev | Where-Object { $_.Name -eq $u.Name } | Select-Object -First 1; if (-not $o) { continue }",
            `  if ($u.Admin -and -not $o.Admin) { Bad '${adminS}' "$($u.Name) gained admin rights" }; if (-not $u.Admin -and $o.Admin) { Bad '${s}' "$($u.Name) lost admin rights" }`,
            `  if ($u.Disabled -ne $o.Disabled) { Bad '${s}' "$($u.Name) is now $(if ($u.Disabled) { 'disabled' } else { 'enabled' })" }; if ($u.PwdSet -and $o.PwdSet -and $u.PwdSet -ne $o.PwdSet) { Bad '${s}' "$($u.Name)'s password changed" } }`,
          ]
        : []),
      "if ($LookseeRun.Status -eq 'UP') { Say \"$value account(s), $(@($now | Where-Object { $_.Admin }).Count) admin(s)\" }",
    ],
  };
  return {
    value: {},
    notes: ["Changes are found by comparing with the previous run of this script on the same machine; the first run records the list."],
    bash: [
      `excl=${sq(excl.join("\n"))}  # Exclude accounts`,
      ...EXCL_BASH,
      "# Local accounts: name | admin (in sudo / wheel / admin) | enabled or disabled (locked password) | last password change (needs root).",
      `now=$(getent passwd | awk -F: -v sys=${sys ? 1 : 0} 'sys || ($3 >= 1000 && $3 < 65534) || $3 == 0 { print $1 }' | while read -r u; do excluded "$u" && continue; a=user; id -nG "$u" 2>/dev/null | tr ' ' '\\n' | grep -qxE 'sudo|wheel|admin' && a=admin; d=enabled; passwd -S "$u" 2>/dev/null | awk '{ exit !($2 == "L" || $2 == "LK") }' && d=disabled; p=$(getent shadow "$u" 2>/dev/null | cut -d: -f3); echo "$u|$a|$d|$p"; done | sort)`,
      "value=$(printf '%s\\n' \"$now\" | grep -c .)",
      ...tail.b,
    ],
    mac: [
      `excl=${sq(excl.join("\n"))}  # Exclude accounts`,
      ...EXCL_BASH,
      "# Local accounts (dscl): name | admin (in the admin group) | enabled or disabled | password last set.",
      `now=$(dscl . -list /Users UniqueID | awk -v sys=${sys ? 1 : 0} 'sys || $2 >= 500 { print $1 }' | while read -r u; do excluded "$u" && continue; a=user; dseditgroup -o checkmember -m "$u" admin >/dev/null 2>&1 && a=admin; d=enabled; pwpolicy -u "$u" -authentication-allowed 2>/dev/null | grep -q 'not allowed' && d=disabled; p=$(dscl . -read "/Users/$u" accountPolicyData 2>/dev/null | grep -A1 passwordLastSetTime | tail -n 1 | tr -dc '0-9.'); echo "$u|$a|$d|$p"; done | sort)`,
      "value=$(printf '%s\\n' \"$now\" | grep -c .)",
      ...tail.b,
    ],
    ps: [
      `$excl = @(${excl.map(pq).join(", ")})  # Exclude accounts`,
      ...EXCL_PS,
      "# Local accounts: admin = member of the Administrators group (by its well-known ID, so any display language works).",
      "$admins = @(Get-LocalGroupMember -SID 'S-1-5-32-544' -ErrorAction SilentlyContinue | ForEach-Object { ($_.Name -split '\\\\')[-1] })",
      `$now = @(Get-LocalUser | Where-Object { ${sys ? "$true" : "$_.SID.Value -notmatch '-(500|501|503|504)$' -and $_.Name -notmatch '^(WDAGUtilityAccount|DefaultAccount|Guest)$'"} } | Where-Object { -not (Excluded $_.Name) } | ForEach-Object { [pscustomobject]@{ Name = $_.Name; Admin = $admins -contains $_.Name; Disabled = -not $_.Enabled; PwdSet = if ($_.PasswordLastSet) { $_.PasswordLastSet.ToUniversalTime().Ticks } } } | Sort-Object Name)`,
      "$value = $now.Count",
      ...tail.p,
    ],
  };
}

// ---- Largest folders and files (agent tree.go runDiskTree) -------------------------------------

function agentDiskTree(c: Cfg): Recipe {
  const path = str(c, "path");
  const top = int(c, "top", 25, 1, 500);
  const depth = int(c, "depth", 4, 1, 20);
  const maxS = int(c, "maxSeconds", 300, 10, 7200);
  const skip = lines(c, "skip");
  return {
    value: { unit: " GB" },
    notes: ["Lists the largest folders (up to the folder depth) and files; the check also shows how much each grew since its last scan."],
    bash: [
      `root=${sq(path || "/")}  # Folder (blank = every local disk; this script scans / on one filesystem)`,
      `skip=(${skip.map((s) => sq(s)).join(" ")})  # Skip folders`,
      "ex=(); for s in \"${skip[@]}\"; do ex+=(--exclude=\"$s\"); done",
      `echo "Largest folders (up to ${depth} levels below $root):"`,
      `with_timeout ${maxS} du -x -k -d ${depth} "\${ex[@]}" "$root" 2>/dev/null | sort -rn > "\${TMPDIR:-/tmp}/looksee-du.$$"`,
      `head -n ${top + 1} "\${TMPDIR:-/tmp}/looksee-du.$$" | awk '{ printf "  %8.1f GB  %s\\n", $1 / 1048576, substr($0, index($0, $2)) }'`,
      `echo "Largest files:"; find "$root" -xdev -type f -size +10M ${skip.map((s) => `-not -path ${sq(`${s}/*`)}`).join(" ")} -exec ls -s -k {} + 2>/dev/null | sort -rn | head -n ${top} | awk '{ printf "  %8.1f GB  %s\\n", $1 / 1048576, substr($0, index($0, $2)) }'`,
      "value=$(head -n 1 \"${TMPDIR:-/tmp}/looksee-du.$$\" | awk '{ printf \"%.2f\", $1 / 1048576 }'); rm -f \"${TMPDIR:-/tmp}/looksee-du.$$\"",
      'say "${value} GB scanned under $root"',
    ],
    mac: [
      `root=${sq(path || "/")}  # Folder (blank = every local disk; this script scans / on one filesystem)`,
      `echo "Largest folders (up to ${depth} levels below $root):"`,
      `du -x -k -d ${depth} "$root" 2>/dev/null | sort -rn > "\${TMPDIR:-/tmp}/looksee-du.$$"`,
      `head -n ${top + 1} "\${TMPDIR:-/tmp}/looksee-du.$$" | awk '{ printf "  %8.1f GB  %s\\n", $1 / 1048576, substr($0, index($0, $2)) }'`,
      "value=$(head -n 1 \"${TMPDIR:-/tmp}/looksee-du.$$\" | awk '{ printf \"%.2f\", $1 / 1048576 }'); rm -f \"${TMPDIR:-/tmp}/looksee-du.$$\"",
      'say "${value} GB scanned under $root"',
    ],
    ps: [
      `$roots = ${path ? `@(${pq(path)})` : "@(Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Used -gt 0 -and $_.Root -match '^[A-Z]:\\\\$' } | ForEach-Object { $_.Root })"}  # Folder (blank = every local disk)`,
      `$skip = @(${skip.map(pq).join(", ")})  # Skip folders`,
      `$sw = [Diagnostics.Stopwatch]::StartNew(); $total = 0.0`,
      "foreach ($root in $roots) {",
      "  $sizes = @{}; $files = [Collections.Generic.List[object]]::new()",
      `  foreach ($fi in Get-ChildItem -LiteralPath $root -File -Recurse -Force -ErrorAction SilentlyContinue) { if ($sw.Elapsed.TotalSeconds -gt ${maxS}) { Write-Output "  (stopped after ${maxS}s - partially scanned)"; break }; if ($skip | Where-Object { $fi.FullName.StartsWith($_, 'OrdinalIgnoreCase') }) { continue }`,
      "    $files.Add($fi); $d = $fi.DirectoryName; $lvl = 0; while ($d -and $d.Length -ge $root.Length) { $rel = $d.Substring($root.Length).Trim('\\'); $lv = if ($rel) { ($rel -split '\\\\').Count } else { 0 }",
      `      if ($lv -le ${depth}) { $sizes[$d] += $fi.Length }; $d = Split-Path $d -Parent } }`,
      `  "Largest folders under $root (up to ${depth} levels):"; $sizes.GetEnumerator() | Sort-Object Value -Descending | Select-Object -First ${top} | ForEach-Object { '  {0,8:0.0} GB  {1}' -f ($_.Value / 1GB), $_.Key }`,
      `  "Largest files:"; $files | Sort-Object Length -Descending | Select-Object -First ${top} | ForEach-Object { '  {0,8:0.0} GB  {1}' -f ($_.Length / 1GB), $_.FullName }`,
      "  $total += ($files | Measure-Object Length -Sum).Sum",
      "}",
      "$value = [math]::Round($total / 1GB, 2); Say \"$value GB scanned\"",
    ],
  };
}

export const AGENT_RECIPES: Record<string, (c: Cfg) => Recipe> = {
  agent_service: agentService,
  agent_process: agentProcess,
  agent_services_overview: servicesOverview,
  agent_scheduled_task: scheduledTask,
  agent_script: agentScript,
  agent_file: agentFile,
  agent_log: agentLog,
  agent_journal: agentJournal,
  agent_eventlog: agentEventlog,
  agent_docker: agentDocker,
  agent_hyperv: agentHyperv,
  agent_perfcounter: agentPerfcounter,
  agent_vpn: agentVpn,
  agent_ups: agentUps,
  agent_backup: agentBackup,
  agent_users: agentUsers,
  agent_disk_tree: agentDiskTree,
};
