// "Run it by hand" recipes for the Reachability & web check types: ping, TCP,
// UDP, HTTP(S), real browser, DNS, DNS zone history, TLS certificate, domain
// expiry and WebSocket. Each recipe mirrors what the engine's probe does
// (services/probes/basic.ts, http.ts, protocols.ts, services.ts,
// dnsZone.ts) step by step, with every setting of the check applied, so the
// script reaches the same UP / WARN / DOWN as the check.
//
// Security: every setting reaches a script only through sq()/pq() (quoted
// so the shell takes it literally), num()/int() (numbers only) or as hex
// bytes; see script.ts. Messages that show a setting reference a shell
// variable assigned from the quoted value, never the raw text.

import { type Cfg, type Recipe, flag, int, lines, num, oneLine, pq, sq, str } from "./script.js";
import { own } from "../../lib/own.js";

/** Text as hex bytes, for sending exact bytes without shell quoting. */
export const hex = (s: string | Buffer) => (typeof s === "string" ? Buffer.from(s, "utf8") : s).toString("hex");

/** Text as a PowerShell byte-array literal, e.g. [byte[]](80,73). */
export const psBytes = (b: Buffer) => (b.length ? `[byte[]](${[...b].join(",")})` : "$null");

/** A literal string as a Perl/.NET regex matching it exactly (every non-word character escaped). */
export const reLiteral = (s: string) => s.replace(/[^A-Za-z0-9_]/g, (c) => `\\${c}`);

/** Typed escape sequences in a "send" box as real line breaks (probes/net.ts parsePayload). */
const unescapeText = (s: string) => s.replace(/\\r/g, "\r").replace(/\\n/g, "\n");

/**
 * The tokens of a JSON path the way the HTTP probe reads it (probes/http.ts
 * jsonPathGet): $.a.b[0].c, a.b.0.c, $["key with space"].
 */
export function jsonPathTokens(path: string): string[] {
  const out: string[] = [];
  const re = /\[\s*(?:"([^"]*)"|'([^']*)'|(\d+))\s*\]|\.?([^.[\]]+)/g;
  const cleaned = path.trim().replace(/^\$/, "");
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleaned))) out.push(m[1] ?? m[2] ?? m[3] ?? m[4]);
  return out;
}

// jq program that walks the path tokens ($p) like jsonPathGet: object keys
// and array indexes only, "missing" when a step isn't there. Prints "1" and
// the value as text (strings raw, everything else as compact JSON), or "0".
const JQ_WALK =
  'def step($k): if type == "object" then (if has($k) then .[$k] else error("missing") end) elif type == "array" then ((try ($k | tonumber) catch null) as $i | if $i != null and $i >= 0 and $i < length then .[$i] else error("missing") end) else error("missing") end; try (reduce $p[] as $k (.; step($k)) | "1", (if type == "string" then . else tojson end)) catch "0"';

/**
 * Bash and PowerShell lines judging a JSON value the way compareJson does
 * (probes/http.ts): equals / not_equals / contains (as text), gt / lt (as
 * numbers), exists. Expects bash $found/$actual and PowerShell $found/$actual.
 */
export function jsonCompare(op: string, expected: string, label: string): { bash: string[]; ps: string[] } {
  const bash = [`expected=${sq(expected)}`];
  const ps = [`$expected = ${pq(expected)}`];
  const failB = `verdict DOWN "${label} is $( [ "$found" = 1 ] && printf '%s' "$actual" || echo missing ), expected ${op} $expected"`;
  const failP = `Verdict 'DOWN' "${label} is $(if ($found) { $actual } else { 'missing' }), expected ${op} $expected"`;
  const isNum = `printf '%s' "$actual" | grep -Eq '^[[:space:]]*[-+]?([0-9]+[.]?[0-9]*|[.][0-9]+)([eE][-+]?[0-9]+)?[[:space:]]*$'`;
  switch (op) {
    case "exists":
      bash.push(`[ "$found" = 1 ] || ${failB}`);
      ps.push(`if (-not $found) { ${failP} }`);
      break;
    case "not_equals":
      bash.push(`[ "$actual" != "$expected" ] || ${failB}`);
      ps.push(`if ($actual -ceq $expected) { ${failP} }`);
      break;
    case "contains":
      bash.push(`case "$actual" in *"$expected"*) ;; *) ${failB} ;; esac`);
      ps.push(`if (-not $actual.Contains($expected)) { ${failP} }`);
      break;
    case "gt":
    case "lt":
      bash.push(`{ ${isNum} && ${op === "gt" ? "above" : "below"} "$actual" "$expected"; } || ${failB}`);
      ps.push(`$n = 0.0; if (-not ([double]::TryParse($actual, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$n) -and $n ${op === "gt" ? "-gt" : "-lt"} [double]$expected)) { ${failP} }`);
      break;
    default:
      bash.push(`[ "$actual" = "$expected" ] || ${failB}`);
      ps.push(`if ($actual -cne $expected) { ${failP} }`);
  }
  return { bash, ps };
}

/** PowerShell: walk JSON path tokens over ConvertFrom-Json output, case-sensitively like the engine. */
export function psJsonWalk(tokensVar: string, objVar: string): string[] {
  return [
    `$found = $true; $cur = ${objVar}`,
    `foreach ($k in ${tokensVar}) {`,
    "  if ($cur -is [array]) { $i = 0; if ([int]::TryParse($k, [ref]$i) -and $i -ge 0 -and $i -lt $cur.Count) { $cur = $cur[$i] } else { $found = $false; break } }",
    "  elseif ($cur -is [psobject] -and $cur -isnot [string] -and ($p = $cur.PSObject.Properties | Where-Object { $_.Name -ceq $k })) { $cur = $p.Value }",
    "  else { $found = $false; break }",
    "}",
    "$actual = if (-not $found) { '' } elseif ($cur -is [string]) { $cur } else { ConvertTo-Json $cur -Compress -Depth 20 }",
  ];
}

const psList = (items: string[]) => `@(${items.map(pq).join(", ")})`;

// ---- Ping (probes/basic.ts probePing) ----------------------------------------

function ping(c: Cfg): Recipe {
  const count = int(c, "count", 3, 1, 20);
  const rules = (b: boolean) => {
    const lc = num(c, "lossCriticalPercent");
    const lw = num(c, "lossWarnPercent");
    const jc = num(c, "jitterCriticalMs");
    const jw = num(c, "jitterWarnMs");
    const cond = (loss?: number, jit?: number) =>
      [loss != null ? (b ? `! below "$loss" ${loss}` : `$loss -ge ${loss}`) : null, jit != null ? (b ? `! below "$jitter" ${jit}` : `$jitter -ge ${jit}`) : null].filter(Boolean).join(b ? " || " : " -or ");
    const crit = cond(lc, jc);
    const warn = cond(lw, jw);
    const out: string[] = [];
    if (!crit && !warn) return out;
    out.push(`# Loss and jitter limits: Critical at loss ${lc ?? "—"}% / jitter ${jc ?? "—"} ms, Warn at loss ${lw ?? "—"}% / jitter ${jw ?? "—"} ms.`);
    if (b) {
      if (crit) out.push(`if ${crit}; then bad DOWN "loss or jitter at its critical limit"`);
      if (warn) out.push(`${crit ? "elif" : "if"} ${warn}; then bad WARN "loss or jitter at its warn limit"`);
      out.push("fi");
    } else {
      if (crit) out.push(`if (${crit}) { Bad 'DOWN' 'loss or jitter at its critical limit' }`);
      if (warn) out.push(`${crit ? "elseif" : "if"} (${warn}) { Bad 'WARN' 'loss or jitter at its warn limit' }`);
    }
    return out;
  };
  const parse = [
    "# Round-trip times: the number after time= (or time<) on each reply line.",
    `times=$(printf '%s\\n' "$out" | grep -o 'time[=<][0-9.]*' | cut -c6-)`,
    '[ -n "$times" ] || { value=100; verdict DOWN "No reply from $target"; }',
    "# Loss %, average, and jitter (the average difference between consecutive replies).",
    `set -- $(printf '%s\\n' "$times" | awk -v sent="$count" '{ n++; s += $1; if (n > 1) { d = $1 - p; j += (d < 0 ? -d : d) } p = $1 } END { printf "%.0f %.1f %.1f\\n", (sent - n) * 100 / sent, s / n, (n > 1 ? j / (n - 1) : 0) }')`,
    "loss=$1; avg=$2; jitter=$3",
    "value=$loss; latency_ms=$(printf '%.0f' \"$avg\")",
    'say "$loss% loss, avg ${avg}ms, jitter ${jitter}ms"',
    ...rules(true),
  ];
  return {
    value: { unit: "%" },
    latency: true,
    notes: ["The value is the packet loss %; response-time thresholds use the average round trip."],
    bash: [`target=${sq(str(c, "host"))}  # Address`, `count=${count}  # Pings per check`, "# The system ping, as Looksee runs it on Linux: replies 0.2 s apart, 2 s wait each.", 'out=$(ping -c "$count" -i 0.2 -W 2 "$target" 2>&1)', ...parse],
    mac: [`target=${sq(str(c, "host"))}  # Address`, `count=${count}  # Pings per check`, "# The system ping, as Looksee runs it on macOS: 2000 ms wait each.", 'out=$(ping -c "$count" -W 2000 "$target" 2>&1)', ...parse],
    ps: [
      `$target = ${pq(str(c, "host"))}  # Address`,
      `$count = ${count}  # Pings per check`,
      "# .NET's Ping (the same ICMP echo as ping.exe, without depending on Windows' display language), 2 s wait each.",
      "$pinger = [Net.NetworkInformation.Ping]::new(); $times = @()",
      "for ($i = 0; $i -lt $count; $i++) { try { $r = $pinger.Send($target, 2000); if ($r.Status -eq 'Success') { $times += [double]$r.RoundtripTime } } catch { }; Start-Sleep -Milliseconds 200 }",
      "if (-not $times) { $value = 100; Verdict 'DOWN' \"No reply from $target\" }",
      "# Loss %, average, and jitter (the average difference between consecutive replies).",
      "$loss = [math]::Round(($count - $times.Count) * 100 / $count); $avg = ($times | Measure-Object -Average).Average",
      "$jitter = 0.0; if ($times.Count -gt 1) { $sum = 0.0; for ($i = 1; $i -lt $times.Count; $i++) { $sum += [math]::Abs($times[$i] - $times[$i - 1]) }; $jitter = $sum / ($times.Count - 1) }",
      "$value = $loss; $latencyMs = [math]::Round($avg)",
      "Say ('{0}% loss, avg {1}ms, jitter {2}ms' -f $loss, [math]::Round($avg, 1), [math]::Round($jitter, 1))",
      ...rules(false),
    ],
  };
}

// ---- TCP port (probes/basic.ts probeTcp) ---------------------------------------

function tcp(c: Cfg): Recipe {
  const t = int(c, "timeoutSeconds", 5, 1, 60);
  const send = unescapeText(str(c, "sendText"));
  const expect = str(c, "expectText");
  const head = (b: boolean) => (b ? [`target=${sq(str(c, "host"))}  # Address`, `port=${int(c, "port", 0)}  # Port`, `t=${t}  # Timeout (seconds)`] : [`$target = ${pq(str(c, "host"))}  # Address`, `$port = ${int(c, "port", 0)}  # Port`, `$t = ${t}  # Timeout (seconds)`]);
  if (!expect) {
    return {
      helpers: ["tcp"],
      latency: true,
      notes: ["Connecting is enough (no Reply must contain), so nothing is sent — like the check."],
      bash: [...head(true), "# Open the connection and close it again; the time to connect is the response time.", 'out=$(tcp_talk "$target" "$port" "$t" "" "" 2>&1) || verdict DOWN "$out"', 'latency_ms=$(printf \'%s\\n\' "$out" | sed -n \'s/^CONNECT_MS //p\')', 'say "Connected to $target:$port in ${latency_ms}ms"'],
      ps: [...head(false), "# Open the connection and close it again; the time to connect is the response time.", "$r = Tcp-Talk -TargetHost $target -Port $port -Seconds $t", "$latencyMs = $r.ConnectMs", 'Say "Connected to ${target}:$port in $($latencyMs)ms"'],
    };
  }
  return {
    helpers: ["tcp"],
    latency: true,
    bash: [
      ...head(true),
      `expect=${sq(expect)}  # Reply must contain (case ignored)`,
      ...(send ? [`# Send after connecting: ${JSON.stringify(send).slice(1, -1)} (as bytes)`] : ["# Nothing to send: wait for the service's own greeting."]),
      "start=$(now_ms)",
      `out=$(tcp_talk "$target" "$port" "$t" ${sq(hex(send))} ${sq(reLiteral(expect))} 2>&1) || verdict DOWN "$out"`,
      "latency_ms=$(( $(now_ms) - start ))",
      "reply=$(printf '%s\\n' \"$out\" | sed '1d')",
      'printf \'%s\' "$reply" | grep -qiF -- "$expect" || verdict DOWN "Connected, but the reply didn\'t contain \\"$expect\\": $(printf \'%s\' "$reply" | head -c 120)"',
      'say "$(printf \'%s\\n\' "$reply" | head -n 1 | head -c 200)"',
    ],
    ps: [
      ...head(false),
      `$expect = ${pq(expect)}  # Reply must contain (case ignored)`,
      `$send = ${psBytes(Buffer.from(send, "utf8"))}  # Send after connecting`,
      "$r = Tcp-Talk -TargetHost $target -Port $port -Seconds $t -Send $send -Until ([regex]::Escape($expect))",
      "$latencyMs = $r.Ms",
      'if ($r.Text -notmatch [regex]::Escape($expect)) { Verdict \'DOWN\' "Connected, but the reply didn\'t contain `"$expect`": $($r.Text.Substring(0, [math]::Min(120, $r.Text.Length)))" }',
      "Say (($r.Text -split \"`r?`n\")[0])",
    ],
  };
}

// ---- UDP port (probes/protocols.ts probeUdp) ------------------------------------

function udp(c: Cfg): Recipe {
  const raw = str(c, "payload", "ping");
  const bytes = flag(c, "payloadHex") ? Buffer.from(raw.replace(/0x|\\x|[\s,:]/gi, ""), "hex") : Buffer.from(unescapeText(raw), "utf8");
  const t = int(c, "timeoutSeconds", 5, 1, 120);
  const expect = str(c, "expectContains");
  return {
    latency: true,
    bash: [
      `target=${sq(str(c, "host"))}  # Address`,
      `port=${int(c, "port", 0)}  # Port`,
      `payload=${sq(hex(bytes))}  # Payload${flag(c, "payloadHex") ? " (hex)" : ""}, as hex bytes`,
      `t=${t}  # Timeout (seconds)`,
      "# Send one datagram and wait for any reply (UDP has no handshake: a reply is the only proof).",
      "out=$(perl -MIO::Socket::IP -MTime::HiRes=time -e '",
      '  my ($h, $p, $t, $hex) = @ARGV; my $s = IO::Socket::IP->new(PeerHost => $h, PeerPort => $p, Proto => "udp") or die "$@\\n";',
      '  my $t0 = time; $s->send(pack("H*", $hex)); my $rin = ""; vec($rin, fileno($s), 1) = 1;',
      '  select(my $r = $rin, undef, undef, $t) or die "No reply within ${t}s\\n";',
      '  defined $s->recv(my $buf, 65535) or die "$!\\n"; printf "%d\\n%s", (time - $t0) * 1000, unpack("H*", $buf);\' "$target" "$port" "$t" "$payload" 2>&1) || verdict DOWN "$out"',
      "latency_ms=$(printf '%s\\n' \"$out\" | head -n 1); reply_hex=$(printf '%s\\n' \"$out\" | sed -n 2p)",
      ...(expect
        ? [
            `expect=${sq(expect)}  # Reply must contain (as text, or as hex)`,
            "# Like Looksee: the reply counts if it contains the text, or the hex digits.",
            'reply=$(printf \'%s\' "$reply_hex" | perl -pe \'$_ = pack("H*", $_)\')',
            "expect_hex=$(printf '%s' \"$expect\" | tr -d '[:space:]' | tr 'A-F' 'a-f')",
            'case "$reply" in *"$expect"*) ;; *) case "$reply_hex" in *"$expect_hex"*) ;; *) verdict DOWN "Reply didn\'t contain \\"$expect\\"" ;; esac ;; esac',
          ]
        : []),
      'say "$(( ${#reply_hex} / 2 ))-byte reply"',
    ],
    ps: [
      `$target = ${pq(str(c, "host"))}  # Address`,
      `$port = ${int(c, "port", 0)}  # Port`,
      `$payload = ${psBytes(bytes)}  # Payload`,
      `$t = ${t}  # Timeout (seconds)`,
      "$udp = [Net.Sockets.UdpClient]::new(); $udp.Client.ReceiveTimeout = $t * 1000; $udp.Connect($target, $port)",
      "$sw = [Diagnostics.Stopwatch]::StartNew(); [void]$udp.Send($payload, $payload.Length); $from = $null",
      "try { $data = $udp.Receive([ref]$from) } catch { Verdict 'DOWN' \"No reply within ${t}s ($($_.Exception.InnerException.Message))\" } finally { $udp.Close() }",
      "$latencyMs = $sw.ElapsedMilliseconds",
      ...(expect
        ? [
            `$expect = ${pq(expect)}  # Reply must contain (as text, or as hex)`,
            "$text = [Text.Encoding]::GetEncoding(28591).GetString($data); $hexReply = -join ($data | ForEach-Object { $_.ToString('x2') })",
            "if (-not $text.Contains($expect) -and -not $hexReply.Contains(($expect.ToLower() -replace '\\s', ''))) { Verdict 'DOWN' \"Reply didn't contain `\"$expect`\"\" }",
          ]
        : []),
      'Say "$($data.Length)-byte reply"',
    ],
  };
}

// ---- HTTP(S) (probes/http.ts probeHttp) ------------------------------------------

/** The Expected status box as an awk test on $c (blank = anything under 400). */
export function statusTest(expected: string): string {
  if (!expected.trim()) return "c < 400";
  const parts = expected.split(",").map((p) => p.trim()).filter(Boolean).map((p) => {
    const range = p.match(/^(\d{3})\s*-\s*(\d{3})$/);
    if (range) return `(c >= ${Number(range[1])} && c <= ${Number(range[2])})`;
    if (/^\dxx$/i.test(p)) return `int(c / 100) == ${Number(p[0])}`;
    const n = Number(p);
    return Number.isFinite(n) ? `c == ${n}` : "0";
  });
  return parts.length ? parts.join(" || ") : "0";
}

/** The same test in PowerShell, on $code. */
function statusTestPs(expected: string): string {
  return statusTest(expected).replace(/int\(c \/ 100\)/g, "[math]::Floor($code / 100)").replace(/\bc\b/g, "$code").replace(/&&/g, "-and").replace(/\|\|/g, "-or").replace(/>=/g, "-ge").replace(/<=/g, "-le").replace(/==/g, "-eq").replace(/ < /g, " -lt ");
}

function http(c: Cfg): Recipe {
  const method = str(c, "method", "GET").toUpperCase();
  const body = str(c, "body");
  const follow = flag(c, "followRedirects", true);
  const t = int(c, "timeoutSeconds", 10, 1, 600);
  const headers = lines(c, "headers").map((l) => [l.slice(0, l.indexOf(":")).trim(), l.slice(l.indexOf(":") + 1).trim()] as const).filter(([n]) => n && !n.includes(" "));
  const hasCt = headers.some(([n]) => n.toLowerCase() === "content-type");
  const contains = str(c, "bodyContains");
  const notContains = str(c, "bodyNotContains");
  const regex = str(c, "bodyRegex");
  const finalUrl = str(c, "expectedFinalUrl");
  const maxRedir = num(c, "maxRedirectsAllowed");
  const path = str(c, "jsonPath");
  const op = str(c, "jsonOperator", "equals");
  const expected = str(c, "jsonExpected");
  const compare = path && (expected !== "" || op === "exists") ? jsonCompare(op, expected, "$path") : null;

  const bash = [
    `url=${sq(str(c, "url"))}  # URL`,
    'tmp=$(mktemp); trap \'rm -f "$tmp" "$tmp.err"\' EXIT',
    "# curl, set up like the check: its own User-Agent, the timeout, and every option below.",
    `args=(-sS -o "$tmp" -w '%{http_code} %{time_total} %{num_redirects} %{url_effective}' --max-time ${t} -A Looksee-Monitor)  # Timeout ${t} s`,
    method === "HEAD" ? "args+=(-I)  # Method: HEAD" : method === "POST" && body ? "# Method: POST (curl sends a body as POST; after a 301/302/303 it switches to GET, as Looksee does)" : method !== "GET" ? `args+=(-X ${sq(method)})  # Method` : "# Method: GET",
    follow ? "args+=(-L --max-redirs 10)  # Follow redirects (at most 10, like Looksee)" : "# Follow redirects: off",
    ...(flag(c, "insecureSkipVerify") ? ["args+=(-k)  # Skip TLS certificate verification"] : []),
    ...headers.map(([n, v]) => `args+=(-H ${sq(`${n}: ${v}`)})  # Extra header`),
    ...(body && method !== "GET" && method !== "HEAD" ? [`args+=(--data-binary ${sq(body)})  # Request body`, ...(hasCt ? [] : ["args+=(-H 'Content-Type:')  # Looksee sends no Content-Type unless you set one"])] : []),
    'res=$(curl "${args[@]}" "$url" 2>"$tmp.err") || verdict DOWN "$(cat "$tmp.err")"',
    'set -- $res; code=$1; latency_ms=$(awk -v s="$2" \'BEGIN { printf "%d", s * 1000 }\'); redirects=$3; final=$4',
    `# Expected status: ${oneLine(str(c, "expectedStatus")) || "blank = anything under 400"}`,
    `awk -v c="$code" 'BEGIN { exit !(${statusTest(str(c, "expectedStatus"))}) }' || verdict DOWN "HTTP $code"`,
  ];
  const ps = [
    `$url = ${pq(str(c, "url"))}  # URL`,
    `$headers = @{ ${headers.map(([n, v]) => `${pq(n)} = ${pq(v)}`).join("; ")} }  # Extra headers`,
    `$r = Invoke-Http -Url $url -Method ${pq(method)} -Headers $headers${body && method !== "GET" && method !== "HEAD" ? ` -Body ${pq(body)}` : ""} -Timeout ${t}${flag(c, "insecureSkipVerify") ? " -Insecure" : ""} -Follow $${follow}`,
    "$code = $r.Status; $latencyMs = $r.Ms",
    `# Expected status: ${oneLine(str(c, "expectedStatus")) || "blank = anything under 400"}`,
    `if (-not (${statusTestPs(str(c, "expectedStatus"))})) { Verdict 'DOWN' "HTTP $code" }`,
  ];
  if (contains) {
    bash.push(`contains=${sq(contains)}  # Body must contain`, 'grep -qF -- "$contains" "$tmp" || verdict DOWN "Response didn\'t contain \\"$contains\\""');
    ps.push(`$contains = ${pq(contains)}  # Body must contain`, "if (-not $r.Body.Contains($contains)) { Verdict 'DOWN' \"Response didn't contain `\"$contains`\"\" }");
  }
  if (notContains) {
    bash.push(`notcontains=${sq(notContains)}  # Body must NOT contain`, '! grep -qF -- "$notcontains" "$tmp" || verdict DOWN "Response contained \\"$notcontains\\""');
    ps.push(`$notContains = ${pq(notContains)}  # Body must NOT contain`, "if ($r.Body.Contains($notContains)) { Verdict 'DOWN' \"Response contained `\"$notContains`\"\" }");
  }
  if (regex) {
    bash.push(
      `regex=${sq(regex)}  # Body must match regex (multi-line: ^ and $ match at each line)`,
      "# Perl's regular expressions, which read patterns like Looksee's (RE2) does.",
      'RE="$regex" perl -0777 -ne \'BEGIN { $r = $ENV{RE} } $m = 1 if /$r/m; END { exit !$m }\' "$tmp" || verdict DOWN "Response didn\'t match /$regex/"',
    );
    ps.push(`$regex = ${pq(regex)}  # Body must match regex`, "if (-not [regex]::IsMatch($r.Body, $regex, 'Multiline')) { Verdict 'DOWN' \"Response didn't match /$regex/\" }");
  }
  if (finalUrl) {
    bash.push(`expected_final=${sq(finalUrl)}  # Must end at URL (a trailing / doesn't matter)`, '[ "$final" = "$expected_final" ] || [ "${final%/}" = "${expected_final%/}" ] || verdict DOWN "Ended at $final, expected $expected_final"');
    ps.push(`$expectedFinal = ${pq(finalUrl)}  # Must end at URL`, "if ($r.FinalUrl -ne $expectedFinal -and $r.FinalUrl.TrimEnd('/') -ne $expectedFinal.TrimEnd('/')) { Verdict 'DOWN' \"Ended at $($r.FinalUrl), expected $expectedFinal\" }");
  }
  // Too many redirects is a warning that skips the JSON part, like the probe.
  const jsonB: string[] = [];
  const jsonP: string[] = [];
  if (path) {
    jsonB.push(
      `path=${sq(path)}  # JSON path`,
      `p=${sq(JSON.stringify(jsonPathTokens(path)))}  # …as the steps Looksee walks`,
      "jq -e . \"$tmp\" >/dev/null 2>&1 || verdict DOWN \"Response isn't valid JSON\"",
      `out=$(jq -r --argjson p "$p" ${sq(JQ_WALK)} "$tmp"); found=$(printf '%s\\n' "$out" | head -n 1); actual=$(printf '%s\\n' "$out" | sed '1d')`,
      ...(compare ? [`# JSON comparison: ${op}`, ...compare.bash] : []),
      "# A number at the path is the check's value.",
      `if [ "$found" = 1 ] && printf '%s' "$actual" | grep -Eq '^[[:space:]]*[-+]?([0-9]+[.]?[0-9]*|[.][0-9]+)([eE][-+]?[0-9]+)?[[:space:]]*$'; then value=$actual; say "$path = $value"; fi`,
    );
    jsonP.push(
      `$path = ${pq(path)}  # JSON path`,
      `$tokens = ${psList(jsonPathTokens(path))}  # …as the steps Looksee walks`,
      "try { $json = $r.Body | ConvertFrom-Json } catch { Verdict 'DOWN' \"Response isn't valid JSON\" }",
      ...psJsonWalk("$tokens", "$json"),
      ...(compare ? [`# JSON comparison: ${op}`, ...compare.ps] : []),
      "$n = 0.0; if ($found -and [double]::TryParse($actual, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$n)) { $value = $n; Say \"$path = $value\" }",
    );
  }
  if (maxRedir != null) {
    bash.push(`if [ "$redirects" -gt ${Math.round(maxRedir)} ]; then  # Warn above N redirects`, `  bad WARN "$redirects redirects (allowed ${Math.round(maxRedir)})"`, ...(jsonB.length ? ["else", ...jsonB.map((l) => `  ${l}`)] : []), "fi");
    ps.push(`if ($r.Redirects.Count -gt ${Math.round(maxRedir)}) { Bad 'WARN' "$($r.Redirects.Count) redirects (allowed ${Math.round(maxRedir)})" } else {`, ...jsonP, "}");
  } else {
    bash.push(...jsonB);
    ps.push(...jsonP);
  }
  return { value: {}, latency: true, needs: path ? { linux: "curl and jq", macos: "curl and jq (built into macOS 15+, or brew install jq)" } : { linux: "curl" }, helpers: ["http"], bash, ps };
}

// ---- Real browser (probes/services.ts probeBrowser) ----------------------------------

function browser(c: Cfg): Recipe {
  const sel = str(c, "waitForSelector");
  const text = str(c, "expectText");
  const t = int(c, "timeoutSeconds", 30, 1, 600);
  const flags = `--headless=new --disable-gpu --no-sandbox${flag(c, "insecureSkipVerify") ? " --ignore-certificate-errors" : ""} --virtual-time-budget=${t * 1000}`;
  const judge = (b: boolean) =>
    b
      ? [
          ...(sel ? [`selector=${sq(sel)}  # Wait for element (CSS selector) — checked by hand, see the notes`] : []),
          ...(text ? [`text=${sq(text)}  # Rendered text must contain`, 'grep -qF -- "$text" "$tmp" || verdict DOWN "Rendered page doesn\'t contain \\"$text\\""'] : []),
          ...(flag(c, "failOnJsErrors", true) ? ["# Warn on JavaScript errors: Chrome logs them as console messages.", "errors=$(grep -c 'Uncaught' \"$tmp.err\" || true)", '[ "$errors" -gt 0 ] && bad WARN "$errors JavaScript error(s): $(grep -m1 \'Uncaught\' "$tmp.err" | head -c 200)"'] : []),
          'say "Rendered in ${latency_ms}ms"',
        ]
      : [
          ...(text ? [`$text = ${pq(text)}  # Rendered text must contain`, "if (-not $dom.Contains($text)) { Verdict 'DOWN' \"Rendered page doesn't contain `\"$text`\"\" }"] : []),
          ...(flag(c, "failOnJsErrors", true) ? ["# Warn on JavaScript errors: Chrome logs them as console messages.", "$errs = @(Get-Content $log -ErrorAction SilentlyContinue | Select-String 'Uncaught')", "if ($errs.Count) { Bad 'WARN' \"$($errs.Count) JavaScript error(s): $($errs[0].Line)\" }"] : []),
          'Say "Rendered in $($latencyMs)ms"',
        ];
  const run = (chrome: string) => [
    `url=${sq(str(c, "url"))}  # URL`,
    'tmp=$(mktemp); trap \'rm -f "$tmp" "$tmp.err"\' EXIT',
    `chrome=\${CHROME_PATH:-${chrome}}`,
    `# Load the page in headless Chrome and print the DOM after scripts ran (Timeout ${t} s).`,
    "start=$(now_ms)",
    `"$chrome" ${flags} --enable-logging=stderr --v=0 --dump-dom "$url" >"$tmp" 2>"$tmp.err" || verdict DOWN "Chrome couldn't load the page: $(tail -n 1 "$tmp.err")"`,
    "latency_ms=$(( $(now_ms) - start )); value=$latency_ms",
    ...judge(true),
  ];
  return {
    value: { unit: "ms" },
    latency: true,
    needs: { linux: "Chromium or Google Chrome (set CHROME_PATH if it isn't chromium)", macos: "Google Chrome", windows: "Google Chrome or Microsoft Edge" },
    notes: [
      "--dump-dom prints the page's HTML after its scripts ran, so text inside tags is found but Looksee looks at the visible text only; the page title counts in both.",
      ...(sel ? ["Wait for element: open the page in a browser and run document.querySelector(…) with the selector in the developer tools (F12) console — it should return the element."] : []),
      "Looksee also fails on HTTP 400 or above; Chrome's dump doesn't say the status — check it with the HTTP(S) script or curl -I.",
    ],
    bash: run("chromium"),
    mac: run("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
    ps: [
      `$url = ${pq(str(c, "url"))}  # URL`,
      "$chrome = @($env:CHROME_PATH, \"$env:ProgramFiles\\Google\\Chrome\\Application\\chrome.exe\", \"${env:ProgramFiles(x86)}\\Microsoft\\Edge\\Application\\msedge.exe\") | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1",
      "if (-not $chrome) { Verdict 'UNKNOWN' 'Chrome or Edge not found (set CHROME_PATH)' }",
      "$out = [IO.Path]::GetTempFileName(); $log = \"$out.log\"",
      "$sw = [Diagnostics.Stopwatch]::StartNew()",
      `$p = Start-Process $chrome -ArgumentList @(${flags.split(" ").map(pq).join(", ")}, '--enable-logging=stderr', '--v=0', '--dump-dom', $url) -NoNewWindow -Wait -PassThru -RedirectStandardOutput $out -RedirectStandardError $log`,
      "$latencyMs = $sw.ElapsedMilliseconds; $value = $latencyMs; $dom = Get-Content $out -Raw",
      "if ($p.ExitCode -ne 0 -or -not $dom) { Verdict 'DOWN' \"Chrome couldn't load the page\" }",
      ...judge(false),
    ],
  };
}

// ---- DNS (probes/basic.ts probeDns) -------------------------------------------------

function dns(c: Cfg): Recipe {
  const type = str(c, "recordType", "A").toUpperCase();
  const server = str(c, "server");
  // "1.1.1.1:53" or "[2606::1]:53" → address and port, like the probe.
  const [ip, port] = server.includes("]") ? [server.slice(1, server.indexOf("]")), server.split("]:")[1]] : server.split(/:(?=\d+$)/);
  const t = int(c, "timeoutSeconds", 5, 1, 30);
  const tries = int(c, "tries", 2, 1, 5);
  const expected = str(c, "expectedValue");
  const dnssec = flag(c, "dnssec");
  const digArgs = `${server ? `@"$server" ${port ? `-p ${Number(port) || 53} ` : ""}` : ""}+time=${t} +tries=${tries}`;
  const b = [
    `name=${sq(str(c, "hostname"))}  # Name to resolve`,
    `type=${sq(type)}  # Record type`,
    ...(server ? [`server=${sq(ip)}  # DNS server${port ? ` (port ${Number(port) || 53})` : ""}`] : ["# DNS server: blank = this machine's resolver"]),
    `# Timeout ${t} s per try, ${tries} tries.`,
    `out=$(dig ${digArgs} "$name" "$type" 2>&1) || verdict DOWN "Failed to resolve $name ($type): $(printf '%s\\n' "$out" | tail -n 1)"`,
    "rcode=$(printf '%s\\n' \"$out\" | sed -n 's/.*status: \\([A-Z]*\\).*/\\1/p' | head -n 1)",
    '[ "$rcode" = NOERROR ] || verdict DOWN "Failed to resolve $name ($type): $rcode"',
    "latency_ms=$(printf '%s\\n' \"$out\" | sed -n 's/.*Query time: \\([0-9]*\\) msec.*/\\1/p')",
    `answers=$(dig ${digArgs} +short "$name" "$type")`,
    ...(expected ? [`expected=${sq(expected)}  # Answer must contain (case ignored)`, 'printf \'%s\\n\' "$answers" | grep -qiF -- "$expected" || verdict DOWN "Expected \\"$expected\\", got $(printf \'%s\' "$answers" | tr \'\\n\' \' \')"'] : []),
    ...(dnssec ? ["# Require DNSSEC validation: the resolver must set the AD (authenticated data) flag.", 'printf \'%s\\n\' "$out" | grep -q \'^;; flags:.* ad[ ;]\' || verdict DOWN "Answer is not DNSSEC-authenticated (no AD flag)"'] : []),
    'say "$(printf \'%s\' "$answers" | tr \'\\n\' \' \')"',
  ];
  const psProp: Record<string, string> = { A: "IPAddress", AAAA: "IPAddress", MX: "NameExchange", CNAME: "NameHost", NS: "NameHost", PTR: "NameHost", SRV: "NameTarget", SOA: "PrimaryServer", TXT: "Strings" };
  const p = [
    `$name = ${pq(str(c, "hostname"))}  # Name to resolve`,
    `$type = ${pq(type)}  # Record type`,
    `$params = @{ Name = $name; Type = $type; DnsOnly = $true; NoHostsFile = $true${server ? `; Server = ${pq(ip)}` : ""} }`,
    "$sw = [Diagnostics.Stopwatch]::StartNew()",
    "try { $res = Resolve-DnsName @params } catch { Verdict 'DOWN' \"Failed to resolve $name ($type): $($_.Exception.Message)\" }",
    "$latencyMs = $sw.ElapsedMilliseconds",
    `$answers = @($res | Where-Object { $_.Type -eq $type } | ForEach-Object { $_.${own(psProp, type) ?? "Name"} -join ' ' })`,
    ...(expected ? [`$expected = ${pq(expected)}  # Answer must contain (case ignored)`, "if (-not ($answers | Where-Object { $_ -like \"*$([WildcardPattern]::Escape($expected))*\" })) { Verdict 'DOWN' \"Expected `\"$expected`\", got $($answers -join ', ')\" }"] : []),
    "Say ($answers -join ', ')",
  ];
  return {
    latency: true,
    needs: { linux: "dig (dnsutils / bind-utils)" },
    notes: [
      ...(port && Number(port) !== 53 ? ["Windows' Resolve-DnsName can't use a port other than 53 — use dig (BIND tools for Windows) for that."] : []),
      ...(dnssec ? ["Windows' Resolve-DnsName doesn't show the AD flag, so DNSSEC validation is only checked by the Linux/macOS script."] : []),
      ...(type === "CAA" ? ["Resolve-DnsName shows CAA records as unknown data; dig reads them properly."] : []),
    ],
    bash: b,
    ps: p,
  };
}


// ---- DNS zone history (probes/dnsZone.ts) -----------------------------------------------

function dnsZone(c: Cfg): Recipe {
  const mode = str(c, "mode", "discover");
  const zone = str(c, "zone").replace(/\.$/, "");
  const server = str(c, "server");
  const [ip, port] = server.split(/:(?=\d+$)/);
  const ignoreNames = lines(c, "ignoreNames");
  const ignoreTypes = lines(c, "ignoreTypes", true).map((s) => s.toUpperCase());
  if (!flag(c, "watchSoa")) ignoreTypes.push("SOA");
  ignoreTypes.push("RRSIG", "NSEC", "NSEC3", "NSEC3PARAM");
  const names = mode === "names" ? lines(c, "names") : ["@", ...lines(c, "extraNames")];
  const severity = str(c, "severity", "warn") === "down" ? "DOWN" : "WARN";
  const maxRecords = int(c, "maxRecords", 5000, 1);
  const t = int(c, "timeoutSeconds", 30, 1, 600);
  const tsig = mode === "axfr" && str(c, "tsigName");
  const types = "A AAAA CNAME MX TXT NS SRV CAA";
  // Normalise to "name TYPE value" (plus TTL when watched), relative to the
  // zone, sorted. The zone suffix is compared as plain lowercase text (not a
  // regex, where its dots would match any character), so it works the same
  // in every awk (macOS's included).
  const norm = `awk -v z=${sq(`${zone}.`)} -v ttl=${flag(c, "watchTtl") ? 1 : 0} '!/^;/ && NF >= 5 { n = $1; ln = tolower(n); lz = tolower(z); if (ln == lz) n = "@"; else if (length(ln) > length(lz) && substr(ln, length(ln) - length(lz)) == "." lz) n = substr(n, 1, length(n) - length(lz) - 1); v = ""; for (i = 5; i <= NF; i++) v = v (i > 5 ? " " : "") $i; print n, $4, (ttl ? $2 " " : "") v }'`;
  const fetch =
    mode === "axfr"
      ? [`# Zone transfer (AXFR) over TCP from the zone's own server (timeout ${t} s).`, `dig @"$server"${port ? ` -p ${Number(port) || 53}` : ""} +time=${t} +tries=1 ${tsig ? '-y "$tsig_alg:$tsig_name:$LOOKSEE_TSIG_SECRET" ' : ""}"$zone" AXFR > "$raw" 2>&1`, "grep -q 'Transfer failed\\|communications error\\|connection refused' \"$raw\" && verdict DOWN \"Zone transfer refused or failed: $(grep -m1 ';' \"$raw\")\""]
      : [
          `# ${mode === "names" ? "Reading a list of names" : "Discovery (simplified — see the notes)"}: each name, each record type.`,
          `for n in ${names.map(sq).join(" ")}; do`,
          '  if [ "$n" = @ ]; then fqdn="$zone."; else case "$n" in *.) fqdn=$n ;; *) fqdn="$n.$zone." ;; esac; fi',
          `  for ty in ${types}; do dig ${server ? `@"$server"${port ? ` -p ${Number(port) || 53}` : ""} ` : ""}+time=10 +tries=1 +noall +answer "$fqdn" "$ty"; done`,
          '  [ "$n" = @ ] && dig ' + `${server ? `@"$server" ` : ""}` + '+noall +answer "$fqdn" SOA',
          'done > "$raw" 2>&1',
        ];
  const bash = [
    `zone=${sq(zone)}  # Zone`,
    ...(server ? [`server=${sq(ip)}  # DNS server`] : ["# DNS server: blank = this machine's resolver"]),
    ...(tsig ? [`tsig_name=${sq(str(c, "tsigName"))}  # TSIG key name`, `tsig_alg=${sq(str(c, "tsigAlgorithm", "hmac-sha256"))}  # TSIG algorithm`] : []),
    'raw=$(mktemp); trap \'rm -f "$raw"\' EXIT',
    ...fetch,
    "# Every record as \"name TYPE value\" relative to the zone, sorted, without the types left out:",
    `# ${oneLine(ignoreTypes.join(", "))}${ignoreNames.length ? `, and the names ignored: ${oneLine(ignoreNames.join(", "))}` : ""}.`,
    `current=$(${norm} "$raw" | awk -v ign=${sq(ignoreTypes.join(" "))} 'BEGIN { split(ign, t, " "); for (i in t) skip[t[i]] = 1 } !(toupper($2) in skip)' | sort -u)`,
    ...(ignoreNames.length ? [`for pat in ${ignoreNames.map(sq).join(" ")}; do current=$(printf '%s\\n' "$current" | while IFS= read -r line; do case "\${line%% *}" in $pat) ;; *) printf '%s\\n' "$line" ;; esac; done); done`] : []),
    'count=$(printf \'%s\\n\' "$current" | grep -c .); value=$count',
    `[ "$count" -gt ${maxRecords} ] && verdict DOWN "The zone has $count records, more than ${maxRecords} (Most records)"`,
    '[ "$count" -gt 0 ] || verdict DOWN "No records read for $zone"',
    `# Compare with ${str(c, "baseline", "pinned") === "pinned" ? "the saved baseline (delete the file to accept the zone as it is now)" : "the previous run"}.`,
    `saved=$(state_file "dns-zone-$(printf '%s' "$zone" | tr -c 'A-Za-z0-9.-' _).txt")`,
    'if [ -f "$saved" ]; then',
    '  changes=$(diff <(cat "$saved") <(printf \'%s\\n\' "$current") | grep \'^[<>]\' | sed \'s/^</removed:/; s/^>/added:/\')',
    `  if [ -n "$changes" ]; then printf '%s\\n' "$changes"; bad ${severity} "$(printf '%s\\n' "$changes" | grep -c .) change(s)"; fi`,
    'else say "Baseline recorded"; fi',
    str(c, "baseline", "pinned") === "pinned" ? '[ -f "$saved" ] || printf \'%s\\n\' "$current" > "$saved"' : 'printf \'%s\\n\' "$current" > "$saved"',
    'say "$count records"',
  ];
  return {
    value: {},
    secrets: tsig ? [{ env: "LOOKSEE_TSIG_SECRET", ps: "TsigSecret", prompt: "TSIG secret (base64)" }] : [],
    needs: { linux: "dig (dnsutils / bind-utils)" },
    why: { windows: "Windows has no zone-transfer or dig-like tool built in. Run the Linux script in WSL, or install BIND's dig for Windows." },
    notes: [
      "The first run saves the zone in ~/.looksee-manual; later runs list what was added and removed since. A changed value shows as one removed and one added line.",
      ...(mode === "discover" ? ["Discovery here reads the zone itself and your Extra names only. Looksee also follows a DNSSEC NSEC chain and tries about 200 common names (www, mail, _dmarc, DKIM selectors…) — so Looksee may list names this script doesn't. To walk an NSEC chain by hand: ldns-walk @server zone."] : []),
      ...(mode !== "axfr" ? ["Looksee asks each name for more types (DNAME, NAPTR, TLSA, SSHFP, HTTPS, SVCB, DS, DNSKEY…); add them to the for ty in … list to see them too."] : []),
    ],
    bash,
    ps: null,
  };
}

// ---- TLS certificate (probes/basic.ts probeSslCert) ---------------------------------------

function sslCert(c: Cfg): Recipe {
  const port = int(c, "port", 443, 1, 65535);
  const warnDays = num(c, "warnDays", 14)!;
  const critDays = num(c, "criticalDays", 0)!;
  const t = int(c, "timeoutSeconds", 5, 1, 60);
  const sni = str(c, "serverName");
  const chain = flag(c, "checkChain");
  const hostname = flag(c, "checkHostname");
  const weak = flag(c, "checkWeakProtocols");
  const common = (mac: boolean) => [
    `target=${sq(str(c, "host"))}  # Address`,
    `port=${port}  # Port`,
    sni ? `sni=${sq(sni)}  # Certificate name (SNI)` : "# Certificate name (SNI): blank = the address (none when it's an IP address)",
    ...(sni ? [] : ["sni=$target; printf '%s' \"$sni\" | grep -Eq '^[0-9.]+$|:' && sni=''"]),
    `# Connect and read the certificate (Timeout ${t} s); verification results are read, not enforced, so a bad certificate can still be judged.`,
    "start=$(now_ms)",
    `out=$(with_timeout ${t} openssl s_client -connect "$target:$port" \${sni:+-servername "$sni"} -showcerts </dev/null 2>&1) || [ -n "$out" ] || verdict DOWN "Timed out connecting to $target:$port"`,
    "latency_ms=$(( $(now_ms) - start ))",
    "cert=$(printf '%s\\n' \"$out\" | awk '/BEGIN CERTIFICATE/ { p = 1 } p { print } /END CERTIFICATE/ { exit }')",
    '[ -n "$cert" ] || verdict DOWN "No certificate returned: $(printf \'%s\\n\' "$out" | grep -m1 -i \'error\\|refused\\|errno\')"',
    "end=$(printf '%s\\n' \"$cert\" | openssl x509 -noout -enddate | cut -d= -f2)",
    mac ? "end_s=$(date -j -f '%b %e %T %Y %Z' \"$end\" +%s)" : 'end_s=$(date -d "$end" +%s)',
    "days=$(( (end_s - $(date +%s)) / 86400 )); value=$days",
    "proto=$(printf '%s\\n' \"$out\" | sed -n 's/^ *Protocol *: *//p; s/^New, \\(TLS[^,]*\\),.*/\\1/p' | head -n 1)",
    '[ "$days" -lt 0 ] && verdict DOWN "Certificate expired"',
    ...(chain ? ["# Require a trusted chain: openssl's verify result must be 0 (ok).", "vr=$(printf '%s\\n' \"$out\" | sed -n 's/^ *Verify return code: //p' | tail -n 1)", 'case "$vr" in "0 (ok)"*) ;; *) verdict DOWN "Certificate chain isn\'t trusted: $vr" ;; esac'] : []),
    ...(hostname ? ["# Require hostname match.", '[ -z "$sni" ] || printf \'%s\\n\' "$cert" | openssl x509 -noout -checkhost "$sni" | grep -q \'does match\' || verdict DOWN "Hostname mismatch: the certificate isn\'t for $sni"'] : []),
    `[ "$days" -le ${critDays} ] && verdict DOWN "Expires in $days days"  # Critical within ${critDays} days`,
    ...(weak
      ? [
          "# Warn if TLS 1.0/1.1 is accepted: try each on its own (SECLEVEL=0 lets openssl offer them at all).",
          'for v in tls1 tls1_1; do',
          `  if with_timeout 5 openssl s_client -connect "$target:$port" \${sni:+-servername "$sni"} -$v -cipher 'DEFAULT@SECLEVEL=0' </dev/null >/dev/null 2>&1; then verdict WARN "Server still accepts $v; expires in $days days"; fi`,
          "done",
        ]
      : []),
    `[ "$days" -le ${warnDays} ] && verdict WARN "Expires in $days days"  # Warn within ${warnDays} days`,
    'say "Expires in $days days ($proto)"',
  ];
  return {
    value: { unit: " days" },
    latency: true,
    needs: { linux: "openssl", macos: "openssl (LibreSSL, built in)" },
    notes: [
      "Looksee reports a timeout or refusal as WARN at first (see Timeouts warn first); this script says DOWN straight away.",
      ...(weak ? ["Newer OpenSSL builds can't speak TLS 1.0/1.1 at all; then the old-protocol test can't fail. On Windows, Schannel may have them switched off too."] : []),
    ],
    bash: common(false),
    mac: common(true),
    helpers: ["tls"],
    ps: [
      `$target = ${pq(str(c, "host"))}  # Address`,
      `$port = ${port}  # Port`,
      `$sni = ${sni ? pq(sni) : "$(if ($target -as [ipaddress]) { '' } else { $target })"}  # Certificate name (SNI)`,
      "$sw = [Diagnostics.Stopwatch]::StartNew(); $client = [Net.Sockets.TcpClient]::new()",
      `if (-not $client.ConnectAsync($target, $port).Wait(${t * 1000})) { Verdict 'DOWN' "Timed out connecting to \${target}:$port" }`,
      "# Read the certificate; LookseeTls remembers what was wrong with it instead of refusing it.",
      "$ssl = [Net.Security.SslStream]::new($client.GetStream(), $false, [Delegate]::CreateDelegate([Net.Security.RemoteCertificateValidationCallback], [LookseeTls].GetMethod('Any')))",
      "$ssl.AuthenticateAsClient($(if ($sni) { $sni } else { $target }))",
      "$latencyMs = $sw.ElapsedMilliseconds; $errors = [LookseeTls]::Last; $proto = $ssl.SslProtocol",
      "$cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new($ssl.RemoteCertificate); $client.Close()",
      "$days = [math]::Floor(($cert.NotAfter.ToUniversalTime() - [DateTime]::UtcNow).TotalDays); $value = $days",
      "if ($days -lt 0) { Verdict 'DOWN' 'Certificate expired' }",
      ...(chain ? ["if ($errors -band [Net.Security.SslPolicyErrors]::RemoteCertificateChainErrors) { Verdict 'DOWN' \"Certificate chain isn't trusted\" }  # Require a trusted chain"] : []),
      ...(hostname ? ["if ($sni -and ($errors -band [Net.Security.SslPolicyErrors]::RemoteCertificateNameMismatch)) { Verdict 'DOWN' \"Hostname mismatch: the certificate isn't for $sni\" }  # Require hostname match"] : []),
      `if ($days -le ${critDays}) { Verdict 'DOWN' "Expires in $days days" }  # Critical within ${critDays} days`,
      ...(weak
        ? [
            "# Warn if TLS 1.0/1.1 is accepted: try each on its own.",
            "foreach ($v in 'Tls', 'Tls11') {",
            "  try { $c2 = [Net.Sockets.TcpClient]::new($target, $port); $s2 = [Net.Security.SslStream]::new($c2.GetStream(), $false, [Delegate]::CreateDelegate([Net.Security.RemoteCertificateValidationCallback], [LookseeTls].GetMethod('Any'))); $s2.AuthenticateAsClient($(if ($sni) { $sni } else { $target }), $null, [Security.Authentication.SslProtocols]$v, $false); $c2.Close(); Verdict 'WARN' \"Server still accepts $v; expires in $days days\" } catch { }",
            "}",
          ]
        : []),
      `if ($days -le ${warnDays}) { Verdict 'WARN' "Expires in $days days" }  # Warn within ${warnDays} days`,
      'Say "Expires in $days days ($proto)"',
    ],
  };
}

// ---- Domain registration expiry (probes/services.ts probeDomainExpiry) ----------------------

function domainExpiry(c: Cfg): Recipe {
  const domain = str(c, "domain").replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  const rdap = str(c, "rdapServer").replace(/\/$/, "");
  const warnDays = num(c, "warnDays", 30)!;
  const critDays = num(c, "criticalDays", 7)!;
  const judgeB = [
    "days=$(( ($(date_s \"$exp\") - $(date +%s)) / 86400 )); value=$days",
    '[ "$days" -lt 0 ] && verdict DOWN "Expired ${exp%%T*}"',
    `[ "$days" -le ${critDays} ] && verdict DOWN "Expires \${exp%%T*} ($days days)"  # Critical within ${critDays} days`,
    `[ "$days" -le ${warnDays} ] && verdict WARN "Expires \${exp%%T*} ($days days)"  # Warn within ${warnDays} days`,
    'say "Expires ${exp%%T*} ($days days)"',
  ];
  const body = (mac: boolean) => [
    `domain=${sq(domain)}  # Domain`,
    ...(rdap
      ? [`base=${sq(rdap)}  # RDAP server override`]
      : [
          "# Find the registry's RDAP server from IANA's list, by the domain's ending (like Looksee).",
          'base=$(curl -fsS https://data.iana.org/rdap/dns.json | jq -r --arg d "$(printf \'%s\' "$domain" | tr A-Z a-z)" \'[$d | split(".") as $l | range(0; $l | length) | $l[.:] | join(".")] as $s | first(.services[] | select(any(.[0][]; IN($s[]))) | .[1][0]) // empty\' | sed \'s:/*$::\')',
          '[ -n "$base" ] || verdict WARN "No RDAP server is published for .${domain##*.} — this TLD can\'t be checked automatically"',
        ]),
    'tmp=$(mktemp); trap \'rm -f "$tmp"\' EXIT',
    'code=$(curl -sS -o "$tmp" -w \'%{http_code}\' -H \'Accept: application/rdap+json\' "$base/domain/$domain") || verdict DOWN "RDAP lookup failed"',
    '[ "$code" = 404 ] && verdict DOWN "$domain isn\'t registered (RDAP 404)"',
    '[ "$code" = 200 ] || verdict WARN "RDAP lookup returned HTTP $code"',
    "exp=$(jq -r 'first(.events[]? | select(.eventAction == \"expiration\") | .eventDate) // empty' \"$tmp\")",
    '[ -n "$exp" ] || verdict WARN "RDAP record has no expiration date"',
    mac ? "date_s() { date -j -u -f '%Y-%m-%dT%H:%M:%S' \"$(printf '%s' \"$1\" | cut -c1-19)\" +%s; }" : 'date_s() { date -d "$1" +%s; }',
    ...judgeB,
  ];
  return {
    value: { unit: " days" },
    needs: { linux: "curl and jq", macos: "curl and jq (built into macOS 15+, or brew install jq)" },
    bash: body(false),
    mac: body(true),
    ps: [
      `$domain = ${pq(domain)}  # Domain`,
      ...(rdap
        ? [`$base = ${pq(rdap)}  # RDAP server override`]
        : [
            "# Find the registry's RDAP server from IANA's list, by the domain's ending (like Looksee).",
            "$boot = Invoke-RestMethod https://data.iana.org/rdap/dns.json; $labels = $domain.ToLower().Split('.'); $base = $null",
            "for ($i = 0; $i -lt $labels.Count -and -not $base; $i++) { $suffix = $labels[$i..($labels.Count - 1)] -join '.'; $hit = $boot.services | Where-Object { $_[0] -contains $suffix } | Select-Object -First 1; if ($hit) { $base = $hit[1][0].TrimEnd('/') } }",
            "if (-not $base) { Verdict 'WARN' \"No RDAP server is published for .$($labels[-1])\" }",
          ]),
      "try { $rd = Invoke-RestMethod \"$base/domain/$domain\" -Headers @{ Accept = 'application/rdap+json' } } catch { if ($_.Exception.Response.StatusCode.value__ -eq 404) { Verdict 'DOWN' \"$domain isn't registered (RDAP 404)\" }; Verdict 'WARN' \"RDAP lookup failed: $($_.Exception.Message)\" }",
      "$exp = ($rd.events | Where-Object eventAction -eq 'expiration' | Select-Object -First 1).eventDate",
      "if (-not $exp) { Verdict 'WARN' 'RDAP record has no expiration date' }",
      "$expDate = ([DateTimeOffset]$exp).UtcDateTime; $days = [math]::Floor(($expDate - [DateTime]::UtcNow).TotalDays); $value = $days; $d = $expDate.ToString('yyyy-MM-dd')",
      "if ($days -lt 0) { Verdict 'DOWN' \"Expired $d\" }",
      `if ($days -le ${critDays}) { Verdict 'DOWN' "Expires $d ($days days)" }`,
      `if ($days -le ${warnDays}) { Verdict 'WARN' "Expires $d ($days days)" }`,
      'Say "Expires $d ($days days)"',
    ],
  };
}

// ---- WebSocket (probes/protocols.ts probeWebsocket) ------------------------------------------

function websocket(c: Cfg): Recipe {
  const t = int(c, "timeoutSeconds", 10, 1, 600);
  const send = str(c, "send");
  const expect = str(c, "expectContains");
  return {
    latency: true,
    needs: { linux: "websocat (github.com/vi/websocat)", macos: "websocat (brew install websocat)" },
    notes: ["The time measured includes starting websocat, so it's a little higher than Looksee's."],
    bash: [
      `url=${sq(str(c, "url"))}  # URL`,
      `send=${sq(send)}  # Send on connect`,
      ...(expect ? [`expect=${sq(expect)}  # Wait for a message containing`] : []),
      'tmp=$(mktemp); trap \'rm -f "$tmp" "$tmp.err"\' EXIT',
      "start=$(now_ms)",
      `# Open the connection, send the message, and ${expect ? `collect replies for up to ${t} s` : "close as soon as the handshake works"}.`,
      `printf '%s' "$send" | with_timeout ${expect ? t : Math.min(t, 5)} websocat -t ${expect ? "-n " : "-1 "}${flag(c, "insecureSkipVerify") ? "-k " : ""}"$url" >"$tmp" 2>"$tmp.err"`,
      "latency_ms=$(( $(now_ms) - start ))",
      '[ -s "$tmp.err" ] && verdict DOWN "$(head -n 1 "$tmp.err")"',
      ...(expect ? ['grep -qF -- "$expect" "$tmp" || verdict DOWN "No message containing \\"$expect\\" within ' + t + 's"', 'say "Received \\"$expect\\""'] : ['say "Handshake OK"']),
    ],
    ps: [
      `$url = ${pq(str(c, "url"))}  # URL`,
      `$send = ${pq(send)}  # Send on connect`,
      `$expect = ${pq(expect)}  # Wait for a message containing`,
      "$ws = [Net.WebSockets.ClientWebSocket]::new()",
      ...(flag(c, "insecureSkipVerify") ? ["# Skip TLS verification isn't available for ClientWebSocket in Windows PowerShell 5.1; PowerShell 7 can:", "if ($PSVersionTable.PSVersion.Major -ge 7) { $ws.Options.RemoteCertificateValidationCallback = { $true } }"] : []),
      `$cts = [Threading.CancellationTokenSource]::new(${t * 1000}); $sw = [Diagnostics.Stopwatch]::StartNew()`,
      "try { $ws.ConnectAsync([Uri]$url, $cts.Token).GetAwaiter().GetResult() } catch { Verdict 'DOWN' $_.Exception.GetBaseException().Message }",
      "if ($send) { $bytes = [Text.Encoding]::UTF8.GetBytes($send); $ws.SendAsync([ArraySegment[byte]]::new($bytes), 'Text', $true, $cts.Token).GetAwaiter().GetResult() }",
      "if (-not $expect) { $latencyMs = $sw.ElapsedMilliseconds; Say 'Handshake OK' } else {",
      "  $buf = New-Object byte[] 65536; $got = $false",
      "  while (-not $got -and -not $cts.IsCancellationRequested) {",
      "    try { $res = $ws.ReceiveAsync([ArraySegment[byte]]::new($buf), $cts.Token).GetAwaiter().GetResult() } catch { break }",
      "    if ([Text.Encoding]::UTF8.GetString($buf, 0, $res.Count).Contains($expect)) { $got = $true }",
      "  }",
      `  if (-not $got) { Verdict 'DOWN' "No message containing \`"$expect\`" within ${t}s" }`,
      "  $latencyMs = $sw.ElapsedMilliseconds; Say \"Received `\"$expect`\"\"",
      "}",
    ],
  };
}

export const WEB_RECIPES: Record<string, (c: Cfg) => Recipe> = {
  ping,
  tcp,
  udp,
  http,
  browser,
  dns,
  dns_zone: dnsZone,
  ssl_cert: sslCert,
  domain_expiry: domainExpiry,
  websocket,
};
