// Building blocks for "run this check by hand" scripts (services/manual):
// safe quoting of check settings into Bash and PowerShell, readers for the
// check's settings, and the wrapper that turns one check type's recipe into
// a finished script that prints UP / WARN / DOWN the way Looksee would.
//
// Security: every value in these scripts comes from a check's settings,
// which any signed-in user can edit — and the script is meant to be pasted
// into someone's terminal. So:
//   - every value goes into the script only through sq() (Bash) or pq()
//     (PowerShell), which wrap it in single quotes where the shell treats
//     every character literally — no $variables, `backticks` or ; can run;
//   - values shown in comments go through oneLine(), so a line break can't
//     end the comment and start a command;
//   - numbers go through num(), so only a real number reaches the script;
//   - passwords and tokens are never put in the script: it asks for them
//     when run (or reads them from an environment variable), because the
//     API never hands stored secrets back (lib/secrets.ts);
//   - the Bash script is passed to `bash -c` from a quoted heredoc whose end
//     marker can't appear inside it (bashWrap), so nothing in it can end the
//     heredoc early and run in the outer shell.

import crypto from "node:crypto";
import { own, setOwn } from "../../lib/own.js";

export type Os = "linux" | "macos" | "windows";
export type Cfg = Record<string, unknown>;

/**
 * A secret the script asks for when it runs. `env` is both the environment
 * variable it's read from when already set and the Bash variable that holds
 * it; `ps` is the PowerShell variable name (without $).
 */
export type Secret = { env: string; ps: string; prompt: string };

/**
 * One check type's way to be run by hand. Bodies are lists of lines, written
 * against the helpers every script has (see preambles below):
 *   Bash: verdict STATUS "why" (stop now), bad STATUS "why" (carry on, worst
 *         wins), say "text" (add to the final message), above/below A B
 *         (decimal comparisons), now_ms; sets `value` / `latency_ms` when it
 *         has them.
 *   PowerShell: Verdict / Bad / Say, $value / $latencyMs.
 * A null body means "can't be done on that system", with the reason in why.
 */
export type Recipe = {
  bash?: string[] | null;
  // macOS, when it differs from the Linux (bash) body; undefined = same.
  mac?: string[] | null;
  ps?: string[] | null;
  why?: Partial<Record<Os, string>>;
  // Tools to install first, per system.
  needs?: Partial<Record<Os, string>>;
  // Where this differs from what Looksee does, and anything else to know.
  notes?: string[];
  secrets?: Secret[];
  // The body sets value / $value (thresholds then apply), with this unit.
  value?: { unit?: string };
  // The body sets latency_ms / $latencyMs (response-time thresholds apply).
  latency?: boolean;
  // Extra helper functions the body uses (see HELPERS below).
  helpers?: HelperName[];
};

export type HelperName = "tcp" | "http" | "tls";

// Optional helpers, added to a script only when its recipe uses them.
const HELPERS: Record<HelperName, { bash: string[]; ps: string[] }> = {
  // tcp_talk / Tcp-Talk: connect, optionally send bytes (given as hex, so
  // any byte can be sent without shell quoting), read until the reply
  // matches a pattern or the time runs out. Like Looksee's tcpExchange.
  tcp: {
    bash: [
      "# tcp_talk HOST PORT SECONDS SEND_HEX UNTIL_REGEX: connect (perl's IO::Socket::IP, IPv4 or IPv6),",
      "# send the bytes, read until the reply matches UNTIL_REGEX (case ignored) or SECONDS pass.",
      "# Prints CONNECT_MS <milliseconds> then the reply (as hex when TCP_HEX=1, for binary",
      "# protocols); fails if it can't connect.",
      "tcp_talk() {",
      "  perl -MIO::Socket::IP -MTime::HiRes=time -e '",
      "    my ($h, $p, $t, $send, $until) = @ARGV; my $t0 = time;",
      "    my $s = IO::Socket::IP->new(PeerHost => $h, PeerPort => $p, Timeout => $t) or do { print STDERR \"Could not connect to $h:$p: $@\\n\"; exit 1 };",
      "    printf \"CONNECT_MS %d\\n\", (time - $t0) * 1000;",
      "    print $s pack(\"H*\", $send) if length $send;",
      "    my ($buf, $rin) = (\"\", \"\"); vec($rin, fileno($s), 1) = 1;",
      "    while (length $until && time < $t0 + $t) {",
      "      last unless select(my $r = $rin, undef, undef, $t0 + $t - time);",
      "      last unless sysread($s, my $chunk, 8192); $buf .= $chunk; last if $buf =~ /$until/i;",
      "    }",
      "    print $ENV{TCP_HEX} ? unpack(\"H*\", $buf) : $buf;' \"$@\"",
      "}",
      "# tls_talk HOST PORT SECONDS SEND_HEX INSECURE [SERVER_NAME]: the same over TLS, with openssl.",
      "# Sends the bytes, prints whatever the server sends back within 2 seconds (as hex when",
      "# TCP_HEX=1). INSECURE=1 accepts any certificate; otherwise an invalid or wrong-name",
      "# certificate fails the connection, like Looksee.",
      "tls_talk() {",
      "  local verify=(-verify_return_error -verify_hostname \"${6:-$1}\"); [ \"$5\" = 1 ] && verify=()",
      "  { [ -n \"$4\" ] && perl -e 'print pack(\"H*\", shift)' \"$4\"; sleep 2; } |",
      "    with_timeout \"$3\" openssl s_client -connect \"$1:$2\" -servername \"${6:-$1}\" -quiet -no_ign_eof \"${verify[@]}\" 2>\"${TMPDIR:-/tmp}/looksee-tls.err\" |",
      "    if [ \"${TCP_HEX:-}\" = 1 ]; then od -An -v -tx1 | tr -d ' \\n'; else cat; fi",
      "  [ \"${PIPESTATUS[1]}\" = 0 ] || { echo \"TLS connection to $1:$2 failed: $(grep -v '^depth=' \"${TMPDIR:-/tmp}/looksee-tls.err\" | head -n 2 | tr '\\n' ' ')\" >&2; return 1; }",
      "}",
    ],
    ps: [
      "# Tcp-Talk: connect, optionally switch to TLS, send bytes, read until the reply",
      "# matches -Until (case ignored) or the time runs out. Returns the connect time and reply.",
      "function Tcp-Talk([string]$TargetHost, [int]$Port, [int]$Seconds, [byte[]]$Send, [string]$Until, [switch]$Tls, [switch]$Insecure, [string]$ServerName) {",
      "  $sw = [Diagnostics.Stopwatch]::StartNew(); $client = [Net.Sockets.TcpClient]::new()",
      "  try { $ok = $client.ConnectAsync($TargetHost, $Port).Wait($Seconds * 1000) } catch { throw \"Could not connect to ${TargetHost}:${Port}: $($_.Exception.InnerException.Message)\" }",
      "  if (-not $ok) { throw \"Timed out connecting to ${TargetHost}:$Port\" }",
      "  $connectMs = $sw.ElapsedMilliseconds; $stream = $client.GetStream(); $stream.ReadTimeout = $Seconds * 1000",
      "  if ($Tls) { $ssl = [Net.Security.SslStream]::new($stream, $false, { param($s, $c, $ch, $e) $Insecure -or $e -eq 'None' }.GetNewClosure()); $ssl.AuthenticateAsClient($(if ($ServerName) { $ServerName } else { $TargetHost })); $stream = $ssl }",
      "  if ($Send) { $stream.Write($Send, 0, $Send.Length) }",
      "  $text = ''; $buf = New-Object byte[] 8192",
      "  while ($Until -and $sw.ElapsedMilliseconds -lt $Seconds * 1000) {",
      "    try { $n = $stream.Read($buf, 0, $buf.Length) } catch { break }",
      "    if ($n -le 0) { break }",
      "    $text += [Text.Encoding]::GetEncoding(28591).GetString($buf, 0, $n)",
      "    if ($text -match $Until) { break }",
      "  }",
      "  $client.Close(); [pscustomobject]@{ ConnectMs = $connectMs; Ms = $sw.ElapsedMilliseconds; Text = $text }",
      "}",
    ],
  },
  // A small compiled helper for certificate checks: .NET calls certificate
  // callbacks on background threads where PowerShell code can't run, so the
  // "accept any certificate" / "remember what was wrong" callbacks are C#.
  tls: {
    bash: [],
    ps: [
      "# LookseeTls: certificate callbacks in C# (PowerShell code can't run on the background threads .NET calls them on).",
      "if (-not ('LookseeTls' -as [type])) {",
      "  # The compiler needs the assemblies that define HttpClient, SslStream and certificates; they're located",
      "  # from the loaded types, because their file names differ between PowerShell 5.1 and 7.",
      "  Add-Type -AssemblyName System.Net.Http",
      "  $refs = @([Net.Http.HttpClient].Assembly.Location, [Net.Security.SslStream].Assembly.Location, [Security.Cryptography.X509Certificates.X509Certificate2].Assembly.Location, [Net.Security.SslPolicyErrors].Assembly.Location, [object].Assembly.Location) | Select-Object -Unique",
      "  if ($PSVersionTable.PSVersion.Major -ge 6) { $refs += @('System.Runtime', 'System.Net.Primitives', 'netstandard') | ForEach-Object { try { [Reflection.Assembly]::Load($_).Location } catch { } } }",
      "  Add-Type -ReferencedAssemblies $refs -TypeDefinition @'",
      "using System.Net.Http; using System.Net.Security; using System.Security.Cryptography.X509Certificates;",
      "public static class LookseeTls {",
      "  public static SslPolicyErrors Last;",
      "  public static bool AnyHttp(HttpRequestMessage m, X509Certificate2 c, X509Chain ch, SslPolicyErrors e) { Last = e; return true; }",
      "  public static bool Any(object s, X509Certificate c, X509Chain ch, SslPolicyErrors e) { Last = e; return true; }",
      "}",
      "'@",
      "}",
    ],
  },
  // Invoke-Http: one request with .NET's HttpClient, following redirects
  // itself so they can be counted and limited the way Looksee does
  // (probes/http.ts httpRequest). Used instead of Invoke-WebRequest, which
  // differs between PowerShell 5.1 and 7 and throws on 4xx/5xx answers.
  http: {
    bash: [],
    ps: [
      "# Invoke-Http: one HTTP request (HttpClient), following redirects itself so they can be counted.",
      "function Invoke-Http([string]$Url, [string]$Method = 'GET', [hashtable]$Headers = @{}, [string]$Body, [int]$Timeout = 10, [switch]$Insecure, [bool]$Follow = $true, [int]$MaxRedirects = 10) {",
      "  Add-Type -AssemblyName System.Net.Http",
      "  $handler = [Net.Http.HttpClientHandler]::new(); $handler.AllowAutoRedirect = $false",
      "  if ($Insecure) { $handler.ServerCertificateCustomValidationCallback = [Delegate]::CreateDelegate([Func[Net.Http.HttpRequestMessage, Security.Cryptography.X509Certificates.X509Certificate2, Security.Cryptography.X509Certificates.X509Chain, Net.Security.SslPolicyErrors, bool]], [LookseeTls].GetMethod('AnyHttp')) }",
      "  $client = [Net.Http.HttpClient]::new($handler); $client.Timeout = [TimeSpan]::FromSeconds($Timeout)",
      "  $sw = [Diagnostics.Stopwatch]::StartNew(); $redirects = @(); $current = $Url",
      "  while ($true) {",
      "    $req = [Net.Http.HttpRequestMessage]::new([Net.Http.HttpMethod]::new($Method), $current)",
      "    if ($Body) { $req.Content = [Net.Http.StringContent]::new($Body) }",
      "    [void]$req.Headers.TryAddWithoutValidation('User-Agent', 'Looksee-Monitor')",
      "    foreach ($k in $Headers.Keys) {",
      "      # Content headers (Content-Type…) belong on the body, the rest on the request.",
      "      if (-not $req.Headers.TryAddWithoutValidation($k, [string]$Headers[$k]) -and $req.Content) { [void]$req.Content.Headers.Remove($k); [void]$req.Content.Headers.TryAddWithoutValidation($k, [string]$Headers[$k]) }",
      "    }",
      "    try { $res = $client.SendAsync($req).GetAwaiter().GetResult() } catch { throw $_.Exception.GetBaseException().Message }",
      "    $code = [int]$res.StatusCode; $loc = $res.Headers.Location",
      "    if ($Follow -and $loc -and $code -ge 300 -and $code -lt 400) {",
      "      if ($redirects.Count -ge $MaxRedirects) { throw \"More than $MaxRedirects redirects\" }",
      "      $current = [Uri]::new([Uri]$current, $loc).AbsoluteUri; $redirects += $current",
      "      # 303, and 301/302 after a POST, switch to GET (browser behaviour).",
      "      if ($code -eq 303 -or (($code -eq 301 -or $code -eq 302) -and $Method -eq 'POST')) { $Method = 'GET'; $Body = $null }",
      "      continue",
      "    }",
      "    $text = $res.Content.ReadAsStringAsync().GetAwaiter().GetResult()",
      "    return [pscustomobject]@{ Status = $code; Body = $text; Ms = $sw.ElapsedMilliseconds; FinalUrl = $current; Redirects = $redirects; Response = $res }",
      "  }",
      "}",
    ],
  },
};

// ---- Quoting ----------------------------------------------------------------

/**
 * A value as a Bash single-quoted string. Inside single quotes Bash treats
 * every character literally; the only character that needs care is the
 * single quote itself, written as '\'' (end quote, escaped quote, reopen).
 * NUL bytes (which can't be in a shell argument) are dropped.
 * Example: it's → 'it'\''s'.
 */
export function sq(v: unknown): string {
  return `'${String(v ?? "").replace(/\0/g, "").replace(/'/g, `'\\''`)}'`;
}

/**
 * A value as a PowerShell single-quoted (literal) string: no $variables or
 * `escapes are expanded inside, and a quote is written twice.
 * Example: it's -> 'it''s'.
 *
 * Any character outside plain ASCII is written as [char]0x... joined on, e.g.
 * cafe with an accent -> ('' + 'caf' + [char]0xe9). Two reasons: PowerShell
 * treats the curly quotes (U+2018..U+201B) as quotes too, and Windows
 * PowerShell 5.1 reads a saved .ps1 without a byte-order mark as
 * Windows-1252 - where bytes inside other letters' UTF-8 (Cyrillic BE is
 * D0 91, and 0x91 is a curly quote there) would turn into quote marks and
 * could end the string early. Keeping the script pure ASCII means it reads
 * the same however it's saved or pasted.
 */
export function pq(v: unknown): string {
  const s = String(v ?? "").replace(/\0/g, "");
  const lit = (t: string) => `'${t.replace(/'/g, "''")}'`;
  if ([...s].every((ch) => ch.charCodeAt(0) < 0x80)) return lit(s);
  // Starts with '' so + joins text even when the first piece is a [char].
  const parts: string[] = ["''"];
  let run = "";
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x80) {
      run += s.charAt(i);
      continue;
    }
    if (run) parts.push(lit(run));
    run = "";
    // One [char] per UTF-16 unit, so emoji (surrogate pairs) come out whole.
    parts.push(`[char]0x${code.toString(16)}`);
  }
  if (run) parts.push(lit(run));
  return `(${parts.join(" + ")})`;
}

// Typographic characters the recipes' own text uses, and their ASCII
// look-alikes for the Windows script (see psAscii).
const PS_ASCII: Record<string, string> = {
  "—": "-",
  "–": "-",
  "→": "->",
  "⇒": "=>",
  "…": "...",
  "°": " deg",
  "‘": "'",
  "’": "'",
  "“": '"',
  "”": '"',
  "≥": ">=",
  "≤": "<=",
};

/**
 * The finished Windows script as plain ASCII (see pq for why): the
 * typographic characters above become look-alikes, and anything else left
 * (only in comments and messages - settings were already escaped by pq)
 * becomes "?".
 */
function psAscii(script: string): string {
  // One code point at a time (Array.from keeps emoji whole), so each becomes one "?".
  return Array.from(script, (ch) => (ch.charCodeAt(0) < 0x80 ? ch : (own(PS_ASCII, ch) ?? "?"))).join("");
}

/**
 * Text safe to put after a # comment marker: every kind of line break
 * (\r \n, vertical tab, form feed, Unicode line/paragraph separators, NEL)
 * becomes a space, so the comment can't spill onto a new line that the
 * shell would run. Long values are shortened.
 */
export function oneLine(v: unknown, max = 160): string {
  const s = String(v ?? "")
    .replace(/[\0\r\n\v\f\u0085\u2028\u2029]+/g, " ")
    .trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

// ---- Reading the check's settings ------------------------------------------

/** A text setting ("" when missing). Own properties only (lib/own.ts). */
export const str = (c: Cfg, k: string, d = ""): string => {
  const v = own(c, k);
  return v == null || v === "" ? d : String(v);
};

/** A numeric setting, or `d` when missing or not a finite number. */
export function num(c: Cfg, k: string, d?: number): number | undefined {
  const v = own(c, k);
  if (v === "" || v == null) return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

/** A whole-number setting clamped to [min, max] (default d). */
export function int(c: Cfg, k: string, d: number, min = -Infinity, max = Infinity): number {
  const n = num(c, k, d) ?? d;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** An on/off setting, read the way the engine reads it (probes/types.ts bool). */
export const flag = (c: Cfg, k: string, d = false): boolean => {
  const v = own(c, k);
  return v == null ? d : v === true || v === "true";
};

/** A several-lines setting as its non-blank lines (also splits on commas when asked). */
export function lines(c: Cfg, k: string, commas = false): string[] {
  const v = own(c, k);
  const raw = Array.isArray(v) ? v.map(String) : String(v ?? "").split(/\r?\n/);
  return raw.flatMap((l) => (commas ? l.split(",") : [l])).map((l) => l.trim()).filter(Boolean);
}

// ---- Value thresholds (services/thresholds.ts) ------------------------------

type Th = { warnBelow?: number; criticalBelow?: number; warnAbove?: number; criticalAbove?: number; latencyWarnMs?: number; latencyCriticalMs?: number };

function thresholds(c: Cfg): Th {
  return {
    warnBelow: num(c, "warnBelow"),
    criticalBelow: num(c, "criticalBelow"),
    warnAbove: num(c, "warnAbove"),
    criticalAbove: num(c, "criticalAbove"),
    latencyWarnMs: num(c, "latencyWarnMs"),
    latencyCriticalMs: num(c, "latencyCriticalMs"),
  };
}

/**
 * The threshold checks Looksee applies after every check type's own judging
 * (applyThresholds): critical below/above → DOWN, warn below/above → WARN,
 * then response time. Only ever makes the result worse.
 */
export function thresholdLines(c: Cfg, r: Recipe): { bash: string[]; ps: string[] } {
  const t = thresholds(c);
  // The unit goes inside a double-quoted message, so it's cut down to
  // letters, digits, spaces and % ° / . _ - (no $, `, " or \ that a shell
  // would act on there).
  const u = (r.value?.unit ?? "").replace(/[^\p{L}\p{N} %°/._-]/gu, "").slice(0, 20);
  const bash: string[] = [];
  const ps: string[] = [];
  const valueRules: [keyof Th, "below" | "above", "DOWN" | "WARN", string][] = [
    ["criticalBelow", "below", "DOWN", "critical"],
    ["criticalAbove", "above", "DOWN", "critical"],
    ["warnBelow", "below", "WARN", "warn"],
    ["warnAbove", "above", "WARN", "warn"],
  ];
  const rules = r.value ? valueRules.filter(([k]) => own(t, k) != null) : [];
  if (rules.length) {
    bash.push("", "# Value thresholds set on the check (only applied when a value was read).");
    ps.push("", "# Value thresholds set on the check (only applied when a value was read).");
    // elif/elseif: the first rule that matches wins, critical before warn.
    rules.forEach(([k, dir, level, word], i) => {
      const n = own(t, k)!;
      bash.push(`${i ? "elif" : "if"} [ -n "\${value:-}" ] && ${dir} "$value" ${n}; then bad ${level} "$value${u} is ${dir} ${word} threshold ${n}${u}"`);
      ps.push(`${i ? "elseif" : "if"} ($null -ne $value -and [double]$value ${dir === "below" ? "-lt" : "-gt"} ${n}) { Bad '${level}' "$value${u} is ${dir} ${word} threshold ${n}${u}" }`);
    });
    bash.push("fi");
  }
  if (r.latency && (t.latencyWarnMs != null || t.latencyCriticalMs != null)) {
    bash.push("", "# Response-time thresholds set on the check.");
    ps.push("", "# Response-time thresholds set on the check.");
    if (t.latencyCriticalMs != null) {
      bash.push(`if [ -n "\${latency_ms:-}" ] && above "$latency_ms" ${t.latencyCriticalMs}; then bad DOWN "Response took \${latency_ms}ms (critical over ${t.latencyCriticalMs}ms)"`);
      ps.push(`if ($null -ne $latencyMs -and $latencyMs -gt ${t.latencyCriticalMs}) { Bad 'DOWN' "Response took $($latencyMs)ms (critical over ${t.latencyCriticalMs}ms)" }`);
    }
    if (t.latencyWarnMs != null) {
      bash.push(`${t.latencyCriticalMs != null ? "elif" : "if"} [ -n "\${latency_ms:-}" ] && above "$latency_ms" ${t.latencyWarnMs}; then bad WARN "Response took \${latency_ms}ms (warn over ${t.latencyWarnMs}ms)"`);
      ps.push(`${t.latencyCriticalMs != null ? "elseif" : "if"} ($null -ne $latencyMs -and $latencyMs -gt ${t.latencyWarnMs}) { Bad 'WARN' "Response took $($latencyMs)ms (warn over ${t.latencyWarnMs}ms)" }`);
    }
    bash.push("fi");
  }
  return { bash, ps };
}

// ---- Preambles: the helpers every script has ----------------------------------

const BASH_HELPERS = [
  "status=UP; msg=''",
  "# verdict STATUS MESSAGE: print the result the way Looksee would, and stop.",
  "# Exit code 0 = UP, 1 = WARN, 2 = DOWN, 3 = UNKNOWN (the Nagios convention).",
  'verdict() { echo "$1: $2"; case "$1" in UP) exit 0 ;; WARN) exit 1 ;; DOWN) exit 2 ;; *) exit 3 ;; esac; }',
  "# bad STATUS REASON: record a problem and carry on; the worst status wins.",
  'bad() { if [ "$1" = DOWN ] || [ "$status" = UP ]; then status=$1; fi; say "$2"; }',
  "# say TEXT: add to the message printed at the end.",
  'say() { msg="${msg:+$msg; }$1"; }',
  "# above A B / below A B: decimal comparisons (Bash itself only compares whole numbers).",
  "above() { awk -v a=\"$1\" -v b=\"$2\" 'BEGIN { exit !(a + 0 > b + 0) }'; }",
  "below() { awk -v a=\"$1\" -v b=\"$2\" 'BEGIN { exit !(a + 0 < b + 0) }'; }",
  "# now_ms: the time in milliseconds (macOS's date can't print it, perl can).",
  "now_ms() { perl -MTime::HiRes=time -e 'printf \"%d\\n\", time * 1000' 2>/dev/null || python3 -c 'import time; print(int(time.time() * 1000))'; }",
  "# with_timeout SECONDS COMMAND…: run a command, stopping it after SECONDS (macOS has no `timeout`).",
  "with_timeout() { perl -e 'alarm shift; exec @ARGV or die \"$ARGV[0]: $!\\n\"' \"$@\"; }",
  "# state_file NAME: where a run is remembered for comparing with the next run (like the check's saved state).",
  "# (The name is cut down to letters, digits and . _ - so it can never point outside that folder.)",
  `state_file() { local n; n=$(printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '_'); mkdir -p "\${HOME}/.looksee-manual" && echo "\${HOME}/.looksee-manual/$n"; }`,
  "# need TOOL...: stop with UNKNOWN when a program this script uses isn't installed, rather than failing oddly later.",
  `need() { local t; for t in "$@"; do command -v "$t" >/dev/null 2>&1 || verdict UNKNOWN "$t isn't installed (see Needs at the top)"; done; }`,
];

const PS_HELPERS = [
  "$ErrorActionPreference = 'Stop'",
  "# The result so far (a distinctive name: PowerShell variable names ignore case, so a recipe's $l can't clash with it).",
  "$LookseeRun = @{ Status = 'UP'; Msg = '' }",
  "# Native PROGRAM ARGS...: run a program with its error output included as text; NativeOut keeps only its normal",
  "# output. (Windows PowerShell 5.1 would otherwise stop the script on any error output, even when redirected.)",
  "function Native { $ErrorActionPreference = 'Continue'; $exe, $rest = $args; & $exe @rest 2>&1 | ForEach-Object { if ($_ -is [Management.Automation.ErrorRecord]) { $_.Exception.Message } else { \"$_\" } } }",
  "function NativeOut { $ErrorActionPreference = 'Continue'; $exe, $rest = $args; & $exe @rest 2>&1 | Where-Object { $_ -isnot [Management.Automation.ErrorRecord] } | ForEach-Object { \"$_\" } }",
  "# Verdict STATUS MESSAGE: print the result the way Looksee would, and stop",
  "# ('break looksee' leaves the labelled block below). $LASTEXITCODE is set",
  "# to 0 = UP, 1 = WARN, 2 = DOWN, 3 = UNKNOWN (the Nagios convention).",
  "function Verdict([string]$Level, [string]$Text) { \"${Level}: $Text\"; $global:LASTEXITCODE = switch ($Level) { 'UP' { 0 } 'WARN' { 1 } 'DOWN' { 2 } default { 3 } }; break looksee }",
  "# Bad STATUS REASON: record a problem and carry on; the worst status wins.",
  "function Bad([string]$Level, [string]$Text) { if ($Level -eq 'DOWN' -or $LookseeRun.Status -eq 'UP') { $LookseeRun.Status = $Level }; Say $Text }",
  "# Say TEXT: add to the message printed at the end.",
  "function Say([string]$Text) { $LookseeRun.Msg = (@($LookseeRun.Msg, $Text) | Where-Object { $_ }) -join '; ' }",
  "$value = $null; $latencyMs = $null",
  "# State-File NAME: where a run is remembered for comparing with the next run (like the check's saved state).",
  "# Need PROGRAM...: stop with UNKNOWN when a program this script uses isn't installed, rather than failing oddly later.",
  "function Need { foreach ($t in $args) { if (-not (Get-Command $t -ErrorAction SilentlyContinue)) { Verdict 'UNKNOWN' \"$t isn't installed (see Needs at the top)\" } } }",
  "function State-File([string]$Name) { $d = Join-Path $env:LOCALAPPDATA 'LookseeManual'; [void](New-Item -ItemType Directory -Force $d); Join-Path $d ($Name -replace '[^A-Za-z0-9._-]', '_') }",
];

function bashSecret(s: Secret): string {
  // read -s hides what's typed; </dev/tty reads the keyboard even though the
  // script itself arrived through a heredoc.
  return `if [ -z "\${${s.env}:-}" ]; then read -rsp ${sq(`${s.prompt} (not shown): `)} ${s.env} </dev/tty; echo >&2; fi`;
}

function psSecret(s: Secret): string {
  // Read-Host -AsSecureString hides what's typed; NetworkCredential turns it
  // back into text for the tools that need it (works in PowerShell 5.1 and 7).
  return `$${s.ps} = if ($env:${s.env}) { $env:${s.env} } else { [Net.NetworkCredential]::new('', (Read-Host ${pq(`${s.prompt} (not shown)`)} -AsSecureString)).Password }`;
}

// Programs a script may call that aren't part of every system, found in its
// body so the script checks for them first (need / Need). Built-in commands
// (ping, arp, tracert, PowerShell cmdlets) aren't listed.
const TOOLS = ["curl", "jq", "dig", "openssl", "nmap", "traceroute", "grpc_health_probe", "websocat", "snmpget", "snmpwalk", "psql", "mysql", "sqlcmd", "redis-cli", "mongosh", "ipmitool", "docker", "wg", "upsc", "apcaccess", "borg", "restic", "smartctl", "ldapwhoami"];
const WIN_TOOLS = ["curl.exe", "nmap.exe", "grpc_health_probe.exe", "snmpget.exe", "snmpwalk.exe", "psql.exe", "mysql.exe", "sqlcmd.exe", "mongosh.exe", "ipmitool.exe", "docker.exe", "upsc.exe", "apcaccess.exe", "restic.exe"];

/**
 * The need / Need line for a script body: every listed program the body
 * runs (outside comments). The names come from the fixed lists above, never
 * from settings, so the line is always safe.
 */
function needLine(body: string[], os: Os): string[] {
  // Comments are dropped first, so a tool merely mentioned in one isn't required.
  const code = body.map((l) => l.replace(/(^|\s)#.*$/, "")).join("\n");
  // Split the code into words at spaces and the shell's ( ; | & $ ) characters;
  // a tool is required when one of the words is exactly its name.
  const words = new Set(code.split(/[\s(;|&$)]+/));
  const found = (os === "windows" ? WIN_TOOLS : TOOLS).filter((t) => words.has(t));
  // The tls_talk helper runs openssl itself.
  if (os !== "windows" && /(^|[\s($])tls_talk\s/m.test(code) && !found.includes("openssl")) found.push("openssl");
  if (!found.length) return [];
  return os === "windows" ? [`Need ${found.map((t) => `'${t}'`).join(" ")}`] : [`need ${found.join(" ")}`];
}

export type Header = { name: string; typeLabel: string; runOn: string; generatedAt: Date };

/**
 * Wraps a Bash body so it can be pasted into any terminal (bash or zsh, the
 * macOS default): `bash -c "$(cat <<'END' … END)"`. The quoted 'END' stops
 * the outer shell expanding anything inside; the marker is derived from the
 * script's own hash and checked not to appear as a line, so no setting can
 * end the heredoc early. The script runs from an argument, not stdin, so a
 * command inside that reads input can't swallow the rest of the script.
 * The inner text is also a normal script: save it as check.sh, run bash check.sh.
 */
function bashWrap(script: string): string {
  let marker = `LOOKSEE_END_${crypto.createHash("sha256").update(script).digest("hex").slice(0, 12)}`;
  const taken = new Set(script.split("\n"));
  while (taken.has(marker)) marker += "_";
  return `bash -c "$(cat <<'${marker}'\n${script}\n${marker}\n)"`;
}

/**
 * The finished scripts for one check, from its type's recipe: a header saying
 * what it is and where to run it, the helpers, password prompts, the body,
 * the check's thresholds and the final verdict.
 *
 * @returns per system the copyable text, or null with the reason
 */
export function assemble(r: Recipe, c: Cfg, h: Header): Record<Os, { script: string } | { unavailable: string }> {
  const th = thresholdLines(c, r);
  const head = (os: Os) => [
    `# Looksee check "${oneLine(h.name, 100)}" (${h.typeLabel}), by hand on ${os === "macos" ? "macOS" : os === "linux" ? "Linux" : "Windows"}.`,
    `# Made from the check's settings on ${h.generatedAt.toISOString().slice(0, 16).replace("T", " ")} UTC — copy it again after changing them.`,
    `# Run it on: ${oneLine(h.runOn, 200)}.`,
    ...(own(r.needs ?? {}, os) ? [`# Needs: ${oneLine(own(r.needs ?? {}, os), 300)}`] : []),
    "# Prints UP, WARN or DOWN and why, like the check does.",
  ];
  const out = {} as Record<Os, { script: string } | { unavailable: string }>;
  for (const os of ["linux", "macos", "windows"] as const) {
    const body = os === "windows" ? r.ps : os === "macos" && r.mac !== undefined ? r.mac : r.bash;
    if (!body) {
      setOwn(out, os, { unavailable: own(r.why ?? {}, os) ?? "Looksee can't run this check on that system." });
      continue;
    }
    if (os === "windows") {
      const script = [
        ...head(os),
        "# Paste into PowerShell (5.1 or 7). The & { } block keeps its variables out of your session.",
        "& {",
        ...PS_HELPERS,
        // The TLS helper comes first: the HTTP helper uses it.
        ...(["tls", "tcp", "http"] as const).filter((n) => r.helpers?.includes(n) || (n === "tls" && r.helpers?.includes("http"))).flatMap((n) => own(HELPERS, n)!.ps),
        ...(r.secrets ?? []).map(psSecret),
        ":looksee do {",
        "try {",
        ...needLine(body, "windows"),
        ...body,
        ...th.ps,
        "Verdict $LookseeRun.Status $(if ($LookseeRun.Msg) { $LookseeRun.Msg } else { 'OK' })",
        "} catch { Verdict 'DOWN' $_.Exception.Message }",
        "} while ($false)",
        "}",
      ].join("\n");
      setOwn(out, os, { script: psAscii(script) });
    } else {
      const inner = [
        ...head(os),
        "# Paste into a terminal, or save the part between the cat <<'…' lines as check.sh and run: bash check.sh",
        ...BASH_HELPERS,
        ...(r.helpers ?? []).flatMap((n) => own(HELPERS, n)!.bash),
        ...(r.secrets ?? []).map(bashSecret),
        ...needLine(body, os),
        ...body,
        ...th.bash,
        'verdict "$status" "${msg:-OK}"',
      ].join("\n");
      setOwn(out, os, { script: bashWrap(inner) });
    }
  }
  return out;
}
