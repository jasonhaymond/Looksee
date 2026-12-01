// "Run it by hand" recipes for the Network services check types: mail / SSH
// / FTP / LDAP / RDP greetings, the email round trip, NTP, DHCP, gRPC
// health, MQTT, container registries, traceroute, public IP, ARP presence
// and IP-change-by-MAC. Each mirrors the engine's probe
// (services/probes/protocols.ts and services.ts) step by step with the
// check's settings, so the script reaches the same UP / WARN / DOWN.
//
// Security: settings reach a script only through sq()/pq() (quoted so the
// shell takes them literally), int()/num() (numbers only) or hex bytes.
// Passwords are asked for when the script runs (Secret), never written
// into it, and are handed to tools through a temporary config file or an
// environment variable rather than the command line, where other users
// of the machine could see them in the process list.

import { type Cfg, type Recipe, type Secret, flag, int, num, pq, sq, str } from "./script.js";
import { psBytes } from "./recipesWeb.js";
import { own } from "../../lib/own.js";

// Each protocol's port and whether it starts with TLS, as the engine has
// them (probes/protocols.ts DEFAULT_PORTS).
const DEFAULT_PORTS: Record<string, { port: number; tls?: boolean }> = {
  smtp: { port: 25 },
  smtps: { port: 465, tls: true },
  submission: { port: 587 },
  imap: { port: 143 },
  imaps: { port: 993, tls: true },
  pop3: { port: 110 },
  pop3s: { port: 995, tls: true },
  ftp: { port: 21 },
  ftps: { port: 990, tls: true },
  ssh: { port: 22 },
  sftp: { port: 22 },
  ldap: { port: 389 },
  ldaps: { port: 636, tls: true },
  rdp: { port: 3389 },
};

// X.224 Connection Request with an RDP negotiation request — the exact
// bytes the engine sends (probes/protocols.ts RDP_CR).
const RDP_CR = "030000130ee000000000000100080003000000";

/** A host for a URL: IPv6 addresses go in [brackets]. */
const urlHost = (h: string) => (h.includes(":") && !h.startsWith("[") ? `[${h}]` : h);

/**
 * Bash: a function that writes a curl config line holding user:password,
 * so the password goes to curl through a file (-K) instead of the command
 * line. Inside the config's double quotes, \ and " are escaped.
 */
export const CURL_AUTH_BASH = [
  "# curl_auth USER PASSWORD: a curl config line with the login, read with -K <(…), so the",
  "# password never appears on curl's command line (visible to other users in ps).",
  `curl_auth() { local v; v=$(printf '%s:%s' "$1" "$2" | sed 's/[\\\\"]/\\\\&/g'); printf 'user = "%s"\\n' "$v"; }`,
];

/** PowerShell: the same, written to a temporary file that's deleted after use. */
export const CURL_AUTH_PS = [
  "# Curl-Auth USER PASSWORD: a temporary curl config file with the login (read with -K), so the",
  "# password never appears on curl's command line. Delete it after use.",
  "function Curl-Auth([string]$User, [string]$Pass) { $f = [IO.Path]::GetTempFileName(); $v = ($User + ':' + $Pass) -replace '([\\\\\"])', '\\$1'; [IO.File]::WriteAllText($f, \"user = `\"$v`\"`n\"); $f }",
];

/**
 * Bash / PowerShell: the same for a request header holding a token
 * (Authorization: Bearer …), so the token stays off the command line too.
 */
export const CURL_HEADER_BASH = [
  "# curl_header 'NAME: VALUE': a curl config line with a header, read with -K <(…), so a token",
  "# never appears on curl's command line.",
  `curl_header() { local v; v=$(printf '%s' "$1" | sed 's/[\\\\"]/\\\\&/g'); printf 'header = "%s"\\n' "$v"; }`,
];

// ---- Mail / SSH / FTP / LDAP / RDP (probes/protocols.ts probeProtocol) --------

function protocol(c: Cfg): Recipe {
  const proto = str(c, "protocol", "smtp");
  const d = own(DEFAULT_PORTS, proto) ?? { port: 0 };
  const port = int(c, "port", d.port, 0, 65535);
  const tls = own(c, "tls") == null ? Boolean(d.tls) : flag(c, "tls");
  const t = int(c, "timeoutSeconds", 8, 1, 300);
  const insecure = flag(c, "insecureSkipVerify");
  const expect = str(c, "expect");
  const startTls = flag(c, "requireStartTls");
  const host = str(c, "host");
  const headB = [`target=${sq(host)}  # Address`, `port=${port}  # Port (${proto} default ${d.port})`, `t=${t}  # Timeout (seconds)`, ...(insecure ? ["# Skip TLS certificate verification: on"] : [])];
  const headP = [`$target = ${pq(host)}  # Address`, `$port = ${port}  # Port (${proto} default ${d.port})`, `$t = ${t}  # Timeout (seconds)`];
  // How each system reads the first reply, for the protocols that just
  // wait for a greeting (and LDAP / RDP, which send one request first).
  const talkB = (sendHex: string, until: string, hexOut = false) =>
    tls
      ? [`# Connect with TLS${insecure ? " (any certificate accepted)" : ""} and read the reply.`, `reply=$(${hexOut ? "TCP_HEX=1 " : ""}tls_talk "$target" "$port" "$t" ${sendHex} ${insecure ? 1 : 0}) || verdict DOWN "Couldn't connect with TLS to $target:$port"`]
      : [
          "# Connect and read the reply; the time until it's complete is the response time.",
          "start=$(now_ms)",
          `out=$(${hexOut ? "TCP_HEX=1 " : ""}tcp_talk "$target" "$port" "$t" ${sendHex} ${sq(until)} 2>&1) || verdict DOWN "$out"`,
          "latency_ms=$(( $(now_ms) - start )); reply=$(printf '%s\\n' \"$out\" | sed '1d')",
        ];
  const talkP = (send: string, until: string) => [
    `# Connect${tls ? ` with TLS${insecure ? " (any certificate accepted)" : ""}` : ""} and read until the reply is complete; that time is the response time.`,
    `$r = Tcp-Talk -TargetHost $target -Port $port -Seconds $t -Send ${send} -Until ${pq(until)}${tls ? " -Tls" : ""}${insecure ? " -Insecure" : ""}`,
    "$latencyMs = $r.Ms; $reply = $r.Text",
  ];
  const bash: string[] = [...headB];
  const ps: string[] = [...headP];
  const secrets: Secret[] = [];
  const notes: string[] = [];
  let needs: Recipe["needs"] = { linux: tls ? "perl and openssl" : "perl" };

  switch (proto) {
    case "smtp":
    case "smtps":
    case "submission": {
      // curl's SMTP client does what the engine does: read the banner,
      // send EHLO, read the capability list, quit. The text after "< " in
      // its -v output is what the server said.
      const url = `${tls ? "smtps" : "smtp"}://${urlHost(host)}:${port}/looksee.monitor`;
      needs = { linux: "curl", windows: "curl.exe (built into Windows 10 and later)" };
      bash.push(
        "# curl's SMTP client: read the banner, send EHLO looksee.monitor, read the capability list, quit.",
        "start=$(now_ms)",
        `out=$(curl -v -s --max-time "$t"${insecure ? " -k" : ""} -X NOOP ${sq(url)} 2>&1); latency_ms=$(( $(now_ms) - start ))`,
        "said=$(printf '%s\\n' \"$out\" | sed -n 's/^< //p' | tr -d '\\r')",
        '[ -n "$said" ] || verdict DOWN "$(printf \'%s\\n\' "$out" | grep -m1 \'^curl:\' || echo "No answer from $target:$port")"',
        "banner=$(printf '%s\\n' \"$said\" | head -n 1)",
        "case \"$banner\" in 220*) ;; *) verdict DOWN \"Unexpected SMTP banner: $banner\" ;; esac",
        ...(startTls && !tls ? ["# Require STARTTLS: the EHLO answer must offer it.", "printf '%s\\n' \"$said\" | grep -qi STARTTLS || verdict DOWN \"Server doesn't advertise STARTTLS\""] : []),
        'reply=$said',
      );
      ps.push(
        "# curl.exe's SMTP client: read the banner, send EHLO looksee.monitor, read the capability list, quit.",
        "# (--stderr - puts curl's conversation log on its normal output so PowerShell can read it.)",
        "$sw = [Diagnostics.Stopwatch]::StartNew()",
        `$out = & curl.exe --stderr - -v -s --max-time $t${insecure ? " -k" : ""} -X NOOP ${pq(url)}; $latencyMs = $sw.ElapsedMilliseconds`,
        "$said = @($out | Where-Object { $_ -like '< *' } | ForEach-Object { $_.Substring(2).TrimEnd() })",
        "if (-not $said) { Verdict 'DOWN' $(if ($e = $out | Where-Object { $_ -like 'curl:*' } | Select-Object -First 1) { $e } else { \"No answer from ${target}:$port\" }) }",
        "if ($said[0] -notmatch '^220') { Verdict 'DOWN' \"Unexpected SMTP banner: $($said[0])\" }",
        ...(startTls && !tls ? ["# Require STARTTLS: the EHLO answer must offer it.", "if (-not ($said -match 'STARTTLS')) { Verdict 'DOWN' \"Server doesn't advertise STARTTLS\" }"] : []),
        "$reply = $said -join \"`n\"",
      );
      break;
    }
    case "imap":
    case "imaps":
      bash.push(...talkB("''", "\\r?\\n"), "reply=$(printf '%s\\n' \"$reply\" | tr -d '\\r' | head -n 1)", "case \"$reply\" in '* OK'*|'* ok'*|'* PREAUTH'*|'* preauth'*) ;; *) verdict DOWN \"Unexpected IMAP greeting: $reply\" ;; esac");
      ps.push(...talkP("$null", "\\r?\\n"), "$reply = ($reply -split \"`r?`n\")[0]", "if ($reply -notmatch '^\\* (OK|PREAUTH)') { Verdict 'DOWN' \"Unexpected IMAP greeting: $reply\" }");
      if (startTls && !tls) {
        bash.push("# Require STARTTLS: the greeting should offer it (a warning, like the check).", "printf '%s' \"$reply\" | grep -qi STARTTLS || bad WARN \"Greeting doesn't advertise STARTTLS\"");
        ps.push("# Require STARTTLS: the greeting should offer it (a warning, like the check).", "if ($reply -notmatch 'STARTTLS') { Bad 'WARN' \"Greeting doesn't advertise STARTTLS\" }");
      }
      break;
    case "pop3":
    case "pop3s":
      bash.push(...talkB("''", "\\r?\\n"), "reply=$(printf '%s\\n' \"$reply\" | tr -d '\\r' | head -n 1)", "case \"$reply\" in '+OK'*) ;; *) verdict DOWN \"Unexpected POP3 greeting: $reply\" ;; esac");
      ps.push(...talkP("$null", "\\r?\\n"), "$reply = ($reply -split \"`r?`n\")[0]", "if ($reply -cnotmatch '^\\+OK') { Verdict 'DOWN' \"Unexpected POP3 greeting: $reply\" }");
      break;
    case "ftp":
    case "ftps":
      // The greeting may be several 220- lines; it ends with "220 " (or an
      // error code), same as the engine waits for.
      bash.push(...talkB("''", "(?m)^220 [^\\r\\n]*\\r?\\n|^[45]\\d\\d "), "reply=$(printf '%s\\n' \"$reply\" | tr -d '\\r')", "printf '%s\\n' \"$reply\" | grep -q '^220' || verdict DOWN \"Unexpected FTP banner: $(printf '%s' \"$reply\" | head -n 1)\"");
      ps.push(...talkP("$null", "(?m)^220 [^\\r\\n]*\\r?\\n|^[45]\\d\\d "), "if ($reply -notmatch '(?m)^220') { Verdict 'DOWN' \"Unexpected FTP banner: $(($reply -split \"`r?`n\")[0])\" }");
      break;
    case "ssh":
    case "sftp":
      bash.push(...talkB("''", "SSH-[\\d.]+-[^\\r\\n]*\\r?\\n"), "reply=$(printf '%s\\n' \"$reply\" | tr -d '\\r' | grep -m1 -o 'SSH-[0-9.]*-.*')", '[ -n "$reply" ] || verdict DOWN "No SSH identification banner"');
      ps.push(...talkP("$null", "SSH-[\\d.]+-[^\\r\\n]*\\r?\\n"), "if ($reply -notmatch 'SSH-[\\d.]+-[^\\r\\n]*') { Verdict 'DOWN' 'No SSH identification banner' }", "$reply = $Matches[0]");
      break;
    case "ldap":
    case "ldaps": {
      // An LDAPv3 simple bind request, built when the script runs because it
      // carries the password — the same bytes the engine sends
      // (ldapBindRequest). The reply's resultCode is the byte two after the
      // first 0x0a following the BindResponse tag 0x61; 0 = success, 49 =
      // invalid credentials.
      const dn = str(c, "bindDn");
      if (dn) secrets.push({ env: "LOOKSEE_BIND_PASSWORD", ps: "bindPassword", prompt: "LDAP bind password" });
      bash.push(
        `dn=${sq(dn)}  # Bind DN (blank = anonymous)`,
        "# The bind request as hex: SEQUENCE { messageID 1, BindRequest { version 3, DN, simple password } }.",
        `bind=$(DN="$dn" PW="${dn ? "${LOOKSEE_BIND_PASSWORD:-}" : ""}" perl -e 'sub l { my $n = shift; return chr($n) if $n < 128; my $b = ""; while ($n) { $b = chr($n & 255) . $b; $n >>= 8 } chr(128 | length $b) . $b } sub t { chr($_[0]) . l(length $_[1]) . $_[1] } print unpack("H*", t(0x30, t(2, "\\x01") . t(0x60, t(2, "\\x03") . t(4, $ENV{DN}) . t(0x80, $ENV{PW}))))')`,
        ...talkB('"$bind"', "\\x61[\\s\\S]*?\\x0a[\\s\\S]{2}", true),
        "code=$(printf '%s' \"$reply\" | perl -ne '@b = map { hex } /(..)/g; for $i (0 .. $#b) { next unless $b[$i] == 0x61; for $j ($i .. $#b) { if ($b[$j] == 0x0a) { print $b[$j + 2] if defined $b[$j + 2]; exit } } exit }')",
        '[ -n "$code" ] || verdict DOWN "No LDAP bind response"',
        '[ "$code" = 0 ] || verdict DOWN "LDAP bind failed (resultCode $code$([ "$code" = 49 ] && echo ", invalid credentials"))"',
        'if [ -n "$dn" ]; then reply="Bound as $dn"; else reply="Anonymous bind OK"; fi',
      );
      ps.push(
        `$dn = ${pq(dn)}  # Bind DN (blank = anonymous)`,
        ...(dn ? [] : ["$bindPassword = ''"]),
        "# Ber TAG BYTES: one BER element (tag, length, contents), the encoding LDAP uses.",
        "function Ber([int]$Tag, [byte[]]$Body) {",
        "  $n = $Body.Length; $out = [Collections.Generic.List[byte]]::new(); $len = [Collections.Generic.List[byte]]::new()",
        "  if ($n -lt 128) { $len.Add([byte]$n) } else { while ($n -gt 0) { $len.Insert(0, [byte]($n -band 255)); $n = $n -shr 8 }; $len.Insert(0, [byte](128 + $len.Count)) }",
        "  $out.Add([byte]$Tag); $out.AddRange($len); if ($n) { $out.AddRange($Body) }; , $out.ToArray()",
        "}",
        "# The bind request: SEQUENCE { messageID 1, BindRequest { version 3, DN, simple password } }.",
        "$u = [Text.Encoding]::UTF8",
        "$bind = Ber 0x30 ([byte[]]((Ber 2 ([byte[]]1)) + (Ber 0x60 ([byte[]]((Ber 2 ([byte[]]3)) + (Ber 4 $u.GetBytes($dn)) + (Ber 0x80 $u.GetBytes($bindPassword)))))))",
        ...talkP("$bind", "\\x61[\\s\\S]*?\\x0a[\\s\\S]{2}"),
        "$b = [Text.Encoding]::GetEncoding(28591).GetBytes($reply); $code = $null",
        "$i = [Array]::IndexOf($b, [byte]0x61); if ($i -ge 0) { $j = [Array]::IndexOf($b, [byte]0x0a, $i); if ($j -ge 0 -and $j + 2 -lt $b.Length) { $code = $b[$j + 2] } }",
        "if ($null -eq $code) { Verdict 'DOWN' 'No LDAP bind response' }",
        "if ($code -ne 0) { Verdict 'DOWN' \"LDAP bind failed (resultCode $code$(if ($code -eq 49) { ', invalid credentials' }))\" }",
        "$reply = if ($dn) { \"Bound as $dn\" } else { 'Anonymous bind OK' }",
      );
      break;
    }
    case "rdp":
      // Any real RDP server answers the Connection Request with a
      // Connection Confirm: first byte 0x03 (TPKT), sixth 0xd0 (CC).
      bash.push(
        "# Send an RDP Connection Request (TLS + CredSSP negotiation) and read 11+ bytes back.",
        ...talkB(sq(RDP_CR), "[\\s\\S]{11}", true),
        'case "$reply" in 03????????d0*) reply="RDP connection confirm received" ;; *) verdict DOWN "Not an RDP Connection Confirm" ;; esac',
      );
      ps.push(
        "# Send an RDP Connection Request (TLS + CredSSP negotiation) and read 11+ bytes back.",
        ...talkP(psBytes(Buffer.from(RDP_CR, "hex")), "[\\s\\S]{11}"),
        "$b = [Text.Encoding]::GetEncoding(28591).GetBytes($reply)",
        "if ($b.Length -lt 6 -or $b[0] -ne 3 -or $b[5] -ne 0xd0) { Verdict 'DOWN' 'Not an RDP Connection Confirm' }",
        "$reply = 'RDP connection confirm received'",
      );
      break;
    default:
      return { bash: null, ps: null, why: { linux: `Unknown protocol ${proto}`, macos: `Unknown protocol ${proto}`, windows: `Unknown protocol ${proto}` } };
  }
  if (expect) {
    bash.push(`expect=${sq(expect)}  # Response must match (regex, case ignored)`, 'B="$reply" RE="$expect" perl -e \'exit !($ENV{B} =~ /$ENV{RE}/i)\' || verdict DOWN "Response didn\'t match /$expect/: $(printf \'%s\\n\' "$reply" | head -n 1)"');
    ps.push(`$expect = ${pq(expect)}  # Response must match (regex, case ignored)`, "if (-not [regex]::IsMatch($reply, $expect, 'IgnoreCase')) { Verdict 'DOWN' \"Response didn't match /$expect/: $(($reply -split \"`r?`n\")[0])\" }");
  }
  bash.push("say \"$(printf '%s\\n' \"$reply\" | head -n 1 | head -c 200)\"");
  ps.push("Say (($reply -split \"`r?`n\")[0])");
  if (tls && !proto.startsWith("smtp") && proto !== "submission") notes.push("Over TLS the Linux/macOS script reads for 2 seconds after connecting, so its response time isn't measured.");
  return { helpers: ["tcp"], latency: true, needs, secrets, notes, bash, ps };
}

// ---- Email round trip (probes/services.ts probeEmailRoundtrip) -----------------

function emailRoundtrip(c: Cfg): Recipe {
  const smtpPort = int(c, "smtpPort", 587, 1, 65535);
  const imapPort = int(c, "imapPort", 993, 1, 65535);
  const to = str(c, "to");
  const t = int(c, "timeoutSeconds", 120, 5, 3600);
  const del = flag(c, "deleteAfter", true);
  const insecure = flag(c, "insecureSkipVerify");
  const smtpUser = str(c, "smtpUser");
  const imapUser = str(c, "imapUser", to);
  const secrets: Secret[] = [...(smtpUser ? [{ env: "LOOKSEE_SMTP_PASSWORD", ps: "smtpPassword", prompt: `SMTP password for ${smtpUser}`.slice(0, 80) }] : []), { env: "LOOKSEE_IMAP_PASSWORD", ps: "imapPassword", prompt: "IMAP password" }];
  // Port 465 / 993 start with TLS; any other port upgrades with STARTTLS
  // when offered (--ssl), as nodemailer and ImapFlow do.
  const smtpUrl = `${smtpPort === 465 ? "smtps" : "smtp"}://${urlHost(str(c, "smtpHost"))}:${smtpPort}`;
  const imapUrl = `${imapPort === 993 ? "imaps" : "imap"}://${urlHost(str(c, "imapHost"))}:${imapPort}/${encodeURIComponent(str(c, "mailbox", "INBOX"))}`;
  const tlsOpt = `${smtpPort === 465 ? "" : " --ssl"}${insecure ? " -k" : ""}`;
  const imapOpt = `${imapPort === 993 ? "" : " --ssl"}${insecure ? " -k" : ""}`;
  return {
    value: { unit: "s" },
    latency: true,
    secrets,
    needs: { linux: "curl", windows: "curl.exe (built into Windows 10 and later)" },
    notes: ["The test message's subject is \"Looksee round-trip <random tag>\", the same as the check's, so the script searches for exactly the message it sent."],
    bash: [
      ...CURL_AUTH_BASH,
      `to=${sq(to)}  # To (mailbox to watch)`,
      `from=${sq(str(c, "from", to))}  # From`,
      `smtp_url=${sq(smtpUrl)}  # SMTP host and port`,
      `imap_url=${sq(imapUrl)}  # IMAP host, port and mailbox`,
      `t=${t}  # Timeout (seconds)`,
      "token=looksee-$(od -An -N6 -tx1 /dev/urandom | tr -d ' \\n')",
      'msg=$(mktemp); trap \'rm -f "$msg"\' EXIT',
      "printf 'From: %s\\r\\nTo: %s\\r\\nSubject: Looksee round-trip %s\\r\\n\\r\\nAutomated delivery test %s. Safe to delete.\\r\\n' \"$from\" \"$to\" \"$token\" \"$token\" > \"$msg\"",
      "start=$(now_ms)",
      "# 1. Send it by SMTP.",
      `err=$(curl -sS --max-time 60${tlsOpt} ${smtpUser ? `-K <(curl_auth ${sq(smtpUser)} "$LOOKSEE_SMTP_PASSWORD") ` : ""}--mail-from "$from" --mail-rcpt "$to" -T "$msg" "$smtp_url" 2>&1) || verdict DOWN "Sending failed: $err"`,
      "# 2. Look for it by IMAP every 3 seconds until it arrives or the time runs out.",
      `imap() { curl -sS --max-time 30${imapOpt} -K <(curl_auth ${sq(imapUser)} "$LOOKSEE_IMAP_PASSWORD") "$imap_url" -X "$1"; }`,
      "while [ $(( $(now_ms) - start )) -lt $(( t * 1000 )) ]; do",
      '  found=$(imap "UID SEARCH SUBJECT \\"$token\\"" 2>&1) || verdict DOWN "IMAP check failed: $found"',
      "  uids=$(printf '%s\\n' \"$found\" | tr -d '\\r' | sed -n 's/^\\* SEARCH *//p' | tr ' ' ',')",
      '  if [ -n "$uids" ]; then',
      "    latency_ms=$(( $(now_ms) - start )); value=$(awk -v m=\"$latency_ms\" 'BEGIN { printf \"%.1f\", m / 1000 }')",
      ...(del ? ['    # Delete the test message (on by default).', '    imap "UID STORE $uids +FLAGS (\\\\Deleted)" >/dev/null && imap EXPUNGE >/dev/null'] : ["    # Delete the test message: off."]),
      '    verdict UP "Delivered in ${value}s"',
      "  fi",
      "  sleep 3",
      "done",
      'verdict DOWN "Sent, but not delivered within ${t}s"',
    ],
    ps: [
      ...CURL_AUTH_PS,
      `$to = ${pq(to)}  # To (mailbox to watch)`,
      `$from = ${pq(str(c, "from", to))}  # From`,
      `$smtpUrl = ${pq(smtpUrl)}  # SMTP host and port`,
      `$imapUrl = ${pq(imapUrl)}  # IMAP host, port and mailbox`,
      `$t = ${t}  # Timeout (seconds)`,
      "$token = 'looksee-' + -join ((1..6) | ForEach-Object { '{0:x2}' -f (Get-Random -Maximum 256) })",
      "$msg = [IO.Path]::GetTempFileName()",
      "[IO.File]::WriteAllText($msg, \"From: $from`r`nTo: $to`r`nSubject: Looksee round-trip $token`r`n`r`nAutomated delivery test $token. Safe to delete.`r`n\")",
      "$sw = [Diagnostics.Stopwatch]::StartNew()",
      "# 1. Send it by SMTP.",
      ...(smtpUser ? [`$sa = Curl-Auth ${pq(smtpUser)} $smtpPassword`] : []),
      `$err = & curl.exe --stderr - -sS --max-time 60${tlsOpt}${smtpUser ? " -K $sa" : ""} --mail-from $from --mail-rcpt $to -T $msg $smtpUrl; $sent = $LASTEXITCODE -eq 0`,
      `Remove-Item $msg${smtpUser ? ", $sa" : ""}`,
      "if (-not $sent) { Verdict 'DOWN' \"Sending failed: $err\" }",
      "# 2. Look for it by IMAP every 3 seconds until it arrives or the time runs out.",
      `$ia = Curl-Auth ${pq(imapUser)} $imapPassword`,
      `function Imap([string]$Cmd) { $o = & curl.exe --stderr - -sS --max-time 30${imapOpt} -K $ia $imapUrl -X $Cmd; if ($LASTEXITCODE) { Remove-Item $ia; throw "IMAP check failed: $o" }; $o }`,
      "while ($sw.ElapsedMilliseconds -lt $t * 1000) {",
      "  $uids = ((Imap \"UID SEARCH SUBJECT `\"$token`\"\") | Where-Object { $_ -match '^\\* SEARCH' }) -replace '^\\* SEARCH *', '' -replace ' ', ','",
      "  if ($uids) {",
      "    $latencyMs = $sw.ElapsedMilliseconds; $value = [math]::Round($latencyMs / 1000, 1)",
      ...(del ? ["    # Delete the test message (on by default).", "    [void](Imap \"UID STORE $uids +FLAGS (\\Deleted)\"); [void](Imap 'EXPUNGE')"] : ["    # Delete the test message: off."]),
      "    Remove-Item $ia; Verdict 'UP' \"Delivered in $($value)s\"",
      "  }",
      "  Start-Sleep -Seconds 3",
      "}",
      "Remove-Item $ia; Verdict 'DOWN' \"Sent, but not delivered within $($t)s\"",
    ],
  };
}

// ---- NTP (probes/protocols.ts probeNtp) -----------------------------------------

function ntp(c: Cfg): Recipe {
  const port = int(c, "port", 123, 1, 65535);
  const maxStratum = int(c, "maxStratum", 15, 1, 16);
  const w = num(c, "offsetWarnMs");
  const cr = num(c, "offsetCriticalMs");
  // One SNTP request (mode 3, version 3), timestamps t1..t4 → offset and
  // round-trip delay in milliseconds, the same formula as the engine.
  const perl = [
    "use IO::Socket::INET; use Time::HiRes qw(time);",
    "my ($h, $p) = @ARGV; my $s = IO::Socket::INET->new(PeerAddr => $h, PeerPort => $p, Proto => 'udp') or die \"$!\\n\";",
    "my $t1 = time * 1000; $s->send(chr(0x1b) . (chr(0) x 47)); my $rin = ''; vec($rin, fileno($s), 1) = 1;",
    "select(my $r = $rin, undef, undef, 5) or die \"No NTP reply within 5s\\n\"; $s->recv(my $d, 512); my $t4 = time * 1000;",
    "die \"Short NTP reply\\n\" if length $d < 48;",
    "sub ts { my ($sec, $frac) = unpack('NN', substr($d, $_[0], 8)); ($sec - 2208988800 + $frac / 4294967296) * 1000 }",
    "my ($t2, $t3) = (ts(32), ts(40)); printf \"%d %.0f %.0f\\n\", ord(substr($d, 1, 1)), (($t2 - $t1) + ($t3 - $t4)) / 2, ($t4 - $t1) - ($t3 - $t2);",
  ].join(" ");
  const rulesB = [
    ...(cr != null ? [`if ! below "$abs" ${cr}; then bad DOWN "Offset at or over ${cr}ms"`] : []),
    ...(w != null ? [`${cr != null ? "elif" : "if"} ! below "$abs" ${w}; then bad WARN "Offset at or over ${w}ms"`] : []),
    ...(cr != null || w != null ? ["fi"] : []),
  ];
  const rulesP = [
    ...(cr != null ? [`if ($abs -ge ${cr}) { Bad 'DOWN' 'Offset at or over ${cr}ms' }`] : []),
    ...(w != null ? [`${cr != null ? "elseif" : "if"} ($abs -ge ${w}) { Bad 'WARN' 'Offset at or over ${w}ms' }`] : []),
  ];
  return {
    value: { unit: "ms" },
    latency: true,
    notes: ["The value is the clock offset between this machine and the server (without its sign), so run it where the check runs to compare like with like."],
    bash: [
      `target=${sq(str(c, "host"))}  # Address`,
      `port=${port}  # Port`,
      "# One SNTP query (perl): prints stratum, offset ms, round-trip delay ms.",
      `out=$(perl -e ${sq(perl)} "$target" "$port" 2>&1) || verdict DOWN "$out"`,
      "set -- $out; stratum=$1; offset=$2; delay=$3",
      "abs=${offset#-}; value=$abs; latency_ms=$(( delay < 0 ? 0 : delay ))",
      '[ "$stratum" -ne 0 ] && [ "$stratum" -lt 16 ] || verdict DOWN "Server is unsynchronized (stratum $stratum)"',
      `[ "$stratum" -le ${maxStratum} ] || verdict WARN "Stratum $stratum exceeds ${maxStratum}"  # Max stratum`,
      'say "Stratum $stratum, offset ${offset}ms"',
      ...(rulesB.length ? [`# Warn at offset ${w ?? "—"} ms, Critical at offset ${cr ?? "—"} ms.`, ...rulesB] : []),
    ],
    ps: [
      `$target = ${pq(str(c, "host"))}  # Address`,
      `$port = ${port}  # Port`,
      "# One SNTP query: request mode 3 / version 3, then the four timestamps give offset and delay.",
      "$u = [Net.Sockets.UdpClient]::new(); $u.Client.ReceiveTimeout = 5000; $u.Connect($target, $port)",
      "$req = New-Object byte[] 48; $req[0] = 0x1b",
      "$now = { [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 0.0 }",
      "$t1 = & $now; [void]$u.Send($req, 48); $ep = $null",
      "try { $d = $u.Receive([ref]$ep) } catch { Verdict 'DOWN' 'No NTP reply within 5s' } finally { $u.Close() }",
      "$t4 = & $now",
      "if ($d.Length -lt 48) { Verdict 'DOWN' 'Short NTP reply' }",
      "function Ts([int]$o) { $sec = [uint32]0; $frac = [uint32]0; for ($i = 0; $i -lt 4; $i++) { $sec = $sec * 256 + $d[$o + $i]; $frac = $frac * 256 + $d[$o + 4 + $i] }; ($sec - 2208988800 + $frac / 4294967296) * 1000 }",
      "$stratum = $d[1]; $t2 = Ts 32; $t3 = Ts 40",
      "$offset = [math]::Round((($t2 - $t1) + ($t3 - $t4)) / 2); $delay = [math]::Round(($t4 - $t1) - ($t3 - $t2))",
      "$abs = [math]::Abs($offset); $value = $abs; $latencyMs = [math]::Max(0, $delay)",
      "if ($stratum -eq 0 -or $stratum -ge 16) { Verdict 'DOWN' \"Server is unsynchronized (stratum $stratum)\" }",
      `if ($stratum -gt ${maxStratum}) { Verdict 'WARN' "Stratum $stratum exceeds ${maxStratum}" }  # Max stratum`,
      'Say "Stratum $stratum, offset $($offset)ms"',
      ...(rulesP.length ? [`# Warn at offset ${w ?? "—"} ms, Critical at offset ${cr ?? "—"} ms.`, ...rulesP] : []),
    ],
  };
}

// ---- DHCP (probes/protocols.ts probeDhcp) -----------------------------------------

function dhcp(c: Cfg): Recipe {
  const server = str(c, "server", "255.255.255.255");
  const expected = str(c, "expectedServer");
  const t = int(c, "timeoutSeconds", 5, 1, 60);
  const broadcast = server === "255.255.255.255";
  // nmap's DHCP scripts send a DISCOVER and print the offer, like the
  // engine, without taking a lease. Both need root / Administrator,
  // because a DHCP client must use UDP port 68.
  const cmd = broadcast
    ? `nmap --script broadcast-dhcp-discover --script-args broadcast-dhcp-discover.timeout=${t}s`
    : `nmap -sU -p 67 --script dhcp-discover --script-args dhcp-discover.dhcptype=DHCPDISCOVER --host-timeout ${t + 10}s`;
  const target = broadcast ? "" : " \"$server\"";
  return {
    latency: true,
    needs: { linux: "nmap, run as root (sudo)", macos: "nmap (brew install nmap), run with sudo", windows: "nmap (nmap.org, includes Npcap), run as Administrator" },
    notes: [
      "A DHCP client has to use UDP port 68, which needs root / Administrator — and nothing else on the machine (a DHCP client daemon) may be holding it.",
      ...(broadcast ? ["Broadcast reaches only the network this machine is on — run it where the check runs."] : []),
    ],
    bash: [
      `server=${sq(server)}  # Send to`,
      `expected=${sq(expected)}  # Expected server IP (blank = any)`,
      `# Send a DHCP DISCOVER and read the offer (no lease is taken). Timeout ${t} s.`,
      "start=$(now_ms)",
      `out=$(${cmd}${target} 2>&1); latency_ms=$(( $(now_ms) - start ))`,
      "offered=$(printf '%s\\n' \"$out\" | grep -m1 -i 'IP Offered' | grep -Eo '[0-9]+(\\.[0-9]+){3}')",
      "from=$(printf '%s\\n' \"$out\" | grep -m1 -i 'Server Identifier' | grep -Eo '[0-9]+(\\.[0-9]+){3}')",
      `[ -n "$offered" ] || verdict DOWN "No DHCP offer within ${t}s"`,
      '[ -z "$expected" ] || [ "$from" = "$expected" ] || verdict DOWN "Offer came from $from, expected $expected (possible rogue DHCP server)"',
      'say "Offered $offered by ${from:-unknown server}"',
    ],
    ps: [
      `$server = ${pq(server)}  # Send to`,
      `$expected = ${pq(expected)}  # Expected server IP (blank = any)`,
      `# Send a DHCP DISCOVER and read the offer (no lease is taken). Timeout ${t} s.`,
      "$sw = [Diagnostics.Stopwatch]::StartNew()",
      `$out = NativeOut nmap.exe ${cmd.split(" ").slice(1).map(pq).join(" ")}${broadcast ? "" : " $server"}; $latencyMs = $sw.ElapsedMilliseconds`,
      "$offered = ($out | Select-String 'IP Offered' | Select-Object -First 1) -replace '.*?(\\d+(\\.\\d+){3}).*', '$1'",
      "$from = ($out | Select-String 'Server Identifier' | Select-Object -First 1) -replace '.*?(\\d+(\\.\\d+){3}).*', '$1'",
      `if (-not $offered) { Verdict 'DOWN' 'No DHCP offer within ${t}s' }`,
      "if ($expected -and $from -ne $expected) { Verdict 'DOWN' \"Offer came from $from, expected $expected (possible rogue DHCP server)\" }",
      'Say "Offered $offered by $(if ($from) { $from } else { \'unknown server\' })"',
    ],
  };
}

// ---- gRPC health (probes/protocols.ts probeGrpc) ------------------------------------

function grpc(c: Cfg): Recipe {
  const t = int(c, "timeoutSeconds", 8, 1, 120);
  const tls = flag(c, "tls");
  const insecure = flag(c, "insecureSkipVerify");
  const service = str(c, "service");
  // grpc_health_probe calls the same grpc.health.v1.Health/Check and exits
  // 0 only for SERVING.
  const args = (q: (v: unknown) => string) =>
    [...(service ? [q(`-service=${service}`)] : []), ...(tls ? ["-tls"] : []), ...(tls && insecure ? ["-tls-no-verify"] : []), `-connect-timeout=${t}s`, `-rpc-timeout=${t}s`].join(" ");
  return {
    latency: true,
    needs: { linux: "grpc_health_probe (github.com/grpc-ecosystem/grpc-health-probe releases)", macos: "grpc_health_probe (brew install grpc-health-probe, or the releases page)", windows: "grpc_health_probe.exe (github.com/grpc-ecosystem/grpc-health-probe releases)" },
    bash: [
      `addr=${sq(`${urlHost(str(c, "host"))}:${int(c, "port", 0, 0, 65535)}`)}  # Address and port`,
      `# Service name: ${service ? "set" : "blank = the whole server"}. ${tls ? `Use TLS${insecure ? ", certificate not checked" : ""}.` : "Plain (no TLS)."} Timeout ${t} s.`,
      "start=$(now_ms)",
      `out=$(grpc_health_probe -addr="$addr" ${args(sq)} 2>&1); rc=$?; latency_ms=$(( $(now_ms) - start ))`,
      '[ "$rc" = 0 ] || verdict DOWN "$out"',
      `say ${sq(`${service || "server"}: SERVING`)}`,
    ],
    ps: [
      `$addr = ${pq(`${urlHost(str(c, "host"))}:${int(c, "port", 0, 0, 65535)}`)}  # Address and port`,
      `# Service name: ${service ? "set" : "blank = the whole server"}. ${tls ? `Use TLS${insecure ? ", certificate not checked" : ""}.` : "Plain (no TLS)."} Timeout ${t} s.`,
      "$sw = [Diagnostics.Stopwatch]::StartNew()",
      `$out = Native grpc_health_probe.exe "-addr=$addr" ${args(pq)} | Out-String; $latencyMs = $sw.ElapsedMilliseconds`,
      "if ($LASTEXITCODE -ne 0) { Verdict 'DOWN' $out.Trim() }",
      `Say ${pq(`${service || "server"}: SERVING`)}`,
    ],
  };
}

// ---- MQTT (probes/protocols.ts probeMqtt) -------------------------------------------

function mqtt(c: Cfg): Recipe {
  const tls = flag(c, "tls");
  const port = int(c, "port", tls ? 8883 : 1883, 1, 65535);
  const insecure = flag(c, "insecureSkipVerify");
  const user = str(c, "username");
  const secrets: Secret[] = user ? [{ env: "LOOKSEE_MQTT_PASSWORD", ps: "mqttPassword", prompt: `MQTT password for ${user}`.slice(0, 80) }] : [];
  // An MQTT 3.1.1 CONNECT packet (clean session, keep-alive 30 s, optional
  // username/password), built when the script runs because it carries the
  // password — the same packet as the engine's buildMqttConnect. The reply
  // must be a CONNACK (first byte 0x20); its fourth byte is the return code.
  const perl =
    'sub s { pack("n", length $_[0]) . $_[0] } my ($u, $p) = ($ENV{U}, $ENV{P}); my $f = 0x02; $f |= 0x80 if length $u; $f |= 0x40 if length $u && length $p; ' +
    'my $b = s("MQTT") . chr(4) . chr($f) . pack("n", 30) . s("looksee-" . unpack("H8", pack("N", rand(2**32)))); $b .= s($u) if length $u; $b .= s($p) if length $u && length $p; ' +
    'my $n = length $b; my $l = ""; do { my $d = $n % 128; $n = int($n / 128); $d |= 128 if $n; $l .= chr($d) } while ($n); print unpack("H*", chr(0x10) . $l . $b)';
  const codes = "accepted|unacceptable protocol version|identifier rejected|server unavailable|bad username or password|not authorized";
  return {
    helpers: ["tcp"],
    latency: true,
    secrets,
    needs: { linux: tls ? "perl and openssl" : "perl" },
    notes: tls ? ["Over TLS the Linux/macOS script reads for 2 seconds after connecting, so its response time isn't measured."] : [],
    bash: [
      `target=${sq(str(c, "host"))}  # Address`,
      `port=${port}  # Port`,
      `user=${sq(user)}  # Username (blank = none)`,
      "# The CONNECT packet, as hex.",
      `connect=$(U="$user" P="${user ? "${LOOKSEE_MQTT_PASSWORD:-}" : ""}" perl -e ${sq(perl)})`,
      ...(tls
        ? [`reply=$(TCP_HEX=1 tls_talk "$target" "$port" 10 "$connect" ${insecure ? 1 : 0}) || verdict DOWN "Couldn't connect with TLS to $target:$port"  # Use TLS${insecure ? ", certificate not checked" : ""}`]
        : ["start=$(now_ms)", "out=$(TCP_HEX=1 tcp_talk \"$target\" \"$port\" 10 \"$connect\" '[\\s\\S]{4}' 2>&1) || verdict DOWN \"$out\"", "latency_ms=$(( $(now_ms) - start )); reply=$(printf '%s\\n' \"$out\" | sed '1d')"]),
      'case "$reply" in 20*) ;; *) verdict DOWN "Not an MQTT CONNACK" ;; esac',
      "rc=$(( 16#$(printf '%s' \"$reply\" | cut -c7-8) ))",
      `[ "$rc" = 0 ] || verdict DOWN "Connection refused: $(echo ${sq(codes)} | cut -d'|' -f$(( rc + 1 )) | grep . || echo "code $rc")"`,
      'say "CONNACK accepted"',
    ],
    ps: [
      `$target = ${pq(str(c, "host"))}  # Address`,
      `$port = ${port}  # Port`,
      `$user = ${pq(user)}  # Username (blank = none)`,
      ...(user ? [] : ["$mqttPassword = ''"]),
      "# The CONNECT packet: protocol MQTT level 4, clean session, keep-alive 30 s, a random client ID.",
      "function Str([string]$s) { $b = [Text.Encoding]::UTF8.GetBytes($s); [byte[]](@([byte]($b.Length -shr 8), [byte]($b.Length -band 255)) + $b) }",
      "$flags = 0x02; if ($user) { $flags = $flags -bor 0x80; if ($mqttPassword) { $flags = $flags -bor 0x40 } }",
      "$body = [Collections.Generic.List[byte]]::new(); $body.AddRange((Str 'MQTT')); $body.AddRange([byte[]](4, $flags, 0, 30))",
      "$body.AddRange((Str ('looksee-' + -join ((1..4) | ForEach-Object { '{0:x2}' -f (Get-Random -Maximum 256) }))))",
      "if ($user) { $body.AddRange((Str $user)); if ($mqttPassword) { $body.AddRange((Str $mqttPassword)) } }",
      "$n = $body.Count; $pkt = [Collections.Generic.List[byte]]::new(); $pkt.Add(0x10)",
      "do { $d = $n % 128; $n = [math]::Floor($n / 128); if ($n) { $d = $d -bor 128 }; $pkt.Add([byte]$d) } while ($n)",
      "$pkt.AddRange($body)",
      `$r = Tcp-Talk -TargetHost $target -Port $port -Seconds 10 -Send $pkt.ToArray() -Until '[\\s\\S]{4}'${tls ? " -Tls" : ""}${insecure ? " -Insecure" : ""}`,
      "$latencyMs = $r.Ms; $b = [Text.Encoding]::GetEncoding(28591).GetBytes($r.Text)",
      "if ($b.Length -lt 4 -or $b[0] -ne 0x20) { Verdict 'DOWN' 'Not an MQTT CONNACK' }",
      `$codes = ${pq(codes)} -split '\\|'`,
      "if ($b[3] -ne 0) { Verdict 'DOWN' \"Connection refused: $(if ($b[3] -lt $codes.Count) { $codes[$b[3]] } else { \"code $($b[3])\" })\" }",
      "Say 'CONNACK accepted'",
    ],
  };
}

// ---- Container registry (probes/protocols.ts probeDockerRegistry) ------------------------

function dockerRegistry(c: Cfg): Recipe {
  const base = str(c, "url").replace(/\/$/, "");
  const image = str(c, "image");
  const tag = str(c, "tag", "latest");
  const user = str(c, "username");
  const insecure = flag(c, "insecureSkipVerify");
  const accept = "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json";
  const secrets: Secret[] = user ? [{ env: "LOOKSEE_REGISTRY_PASSWORD", ps: "registryPassword", prompt: `Registry password / token for ${user}`.slice(0, 80) }] : [];
  const k = insecure ? " -k" : "";
  const auth = user ? ' -K <(curl_auth "$user" "$LOOKSEE_REGISTRY_PASSWORD")' : "";
  const bash = [
    ...(user ? CURL_AUTH_BASH : []),
    `base=${sq(base)}  # Registry URL`,
    ...(user ? [`user=${sq(user)}  # Username`] : []),
    ...(insecure ? ["# Skip TLS certificate verification: on (-k)"] : []),
    "# 1. /v2/ answering 200 or 401 (login needed) means a registry is there.",
    `set -- $(curl -s -o /dev/null -L${k} --max-time 10 -w '%{http_code} %{time_total}' "$base/v2/") || verdict DOWN "Couldn't reach $base/v2/"`,
    "code=$1; latency_ms=$(awk -v s=\"$2\" 'BEGIN { printf \"%d\", s * 1000 }')",
    '[ "$code" = 200 ] || [ "$code" = 401 ] || verdict DOWN "/v2/ returned HTTP $code"',
  ];
  const ps = [
    ...(user ? [`$pair = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(${pq(user)} + ':' + $registryPassword))  # Username + password, for Basic login`] : []),
    `$base = ${pq(base)}  # Registry URL`,
    "# 1. /v2/ answering 200 or 401 (login needed) means a registry is there.",
    `$r = Invoke-Http -Url "$base/v2/" -Timeout 10${insecure ? " -Insecure" : ""}`,
    "$latencyMs = $r.Ms",
    "if ($r.Status -ne 200 -and $r.Status -ne 401) { Verdict 'DOWN' \"/v2/ returned HTTP $($r.Status)\" }",
  ];
  if (!image) {
    bash.push('say "Registry API reachable (HTTP $code)"');
    ps.push("Say \"Registry API reachable (HTTP $($r.Status))\"");
  } else {
    bash.push(
      `image=${sq(image)}  # Image`,
      `tag=${sq(tag)}  # Tag`,
      `accept=${sq(accept)}`,
      'hdr=$(mktemp); trap \'rm -f "$hdr"\' EXIT',
      "# 2. Ask for the tag's manifest (HEAD, so nothing is downloaded).",
      `manifest() { curl -s -o /dev/null -I${k} --max-time 10 -D "$hdr" -w '%{http_code} %{time_total}' -H "Accept: $accept" "$@" "$base/v2/$image/manifests/$tag"; }`,
      `set -- $(manifest${auth})`,
      "# 3. Registries like Docker Hub answer 401 with a Bearer challenge: fetch a pull token from its realm, then ask again.",
      'challenge=$(tr -d \'\\r\' < "$hdr" | grep -i \'^www-authenticate: *bearer\' | head -n 1)',
      'if [ "$1" = 401 ] && [ -n "$challenge" ]; then',
      "  realm=$(printf '%s' \"$challenge\" | sed -n 's/.*realm=\"\\([^\"]*\\)\".*/\\1/p'); svc=$(printf '%s' \"$challenge\" | sed -n 's/.*service=\"\\([^\"]*\\)\".*/\\1/p')",
      `  token=$(curl -sG${k} --max-time 10${auth} \${svc:+--data-urlencode "service=$svc"} --data-urlencode "scope=repository:$image:pull" "$realm" | sed -n 's/.*"\\(access_\\)\\{0,1\\}token" *: *"\\([^"]*\\)".*/\\2/p')`,
      '  set -- $(manifest -H "Authorization: Bearer $token")',
      "fi",
      "latency_ms=$(awk -v s=\"$2\" 'BEGIN { printf \"%d\", s * 1000 }')",
      '[ "$1" = 200 ] || verdict DOWN "$image:$tag manifest returned HTTP $1"',
      "digest=$(tr -d '\\r' < \"$hdr\" | sed -n 's/^[Dd]ocker-[Cc]ontent-[Dd]igest: *//p' | cut -c1-19)",
      'say "$image:$tag present${digest:+ ($digest…)}"',
    );
    ps.push(
      `$image = ${pq(image)}  # Image`,
      `$tag = ${pq(tag)}  # Tag`,
      `$hdrs = @{ Accept = ${pq(accept)} }${user ? "; $hdrs.Authorization = \"Basic $pair\"" : ""}`,
      "# 2. Ask for the tag's manifest (HEAD, so nothing is downloaded).",
      `$m = Invoke-Http -Url "$base/v2/$image/manifests/$tag" -Method HEAD -Headers $hdrs -Timeout 10${insecure ? " -Insecure" : ""}`,
      "# 3. Registries like Docker Hub answer 401 with a Bearer challenge: fetch a pull token from its realm, then ask again.",
      "$ch = [string]$m.Response.Headers.WwwAuthenticate",
      "if ($m.Status -eq 401 -and $ch -match '^Bearer') {",
      "  $realm = [regex]::Match($ch, 'realm=\"([^\"]+)\"').Groups[1].Value; $svc = [regex]::Match($ch, 'service=\"([^\"]+)\"').Groups[1].Value",
      "  $tokUrl = $realm + '?' + $(if ($svc) { 'service=' + [Uri]::EscapeDataString($svc) + '&' }) + 'scope=' + [Uri]::EscapeDataString(\"repository:${image}:pull\")",
      `  $tok = (Invoke-Http -Url $tokUrl -Headers $(if ($hdrs.Authorization) { @{ Authorization = $hdrs.Authorization } } else { @{} }) -Timeout 10${insecure ? " -Insecure" : ""}).Body | ConvertFrom-Json`,
      "  $hdrs.Authorization = 'Bearer ' + $(if ($tok.token) { $tok.token } else { $tok.access_token })",
      `  $m = Invoke-Http -Url "$base/v2/$image/manifests/$tag" -Method HEAD -Headers $hdrs -Timeout 10${insecure ? " -Insecure" : ""}`,
      "}",
      "$latencyMs = $m.Ms",
      "if ($m.Status -ne 200) { Verdict 'DOWN' \"${image}:$tag manifest returned HTTP $($m.Status)\" }",
      "$digest = @($m.Response.Headers.GetValues('Docker-Content-Digest'))[0]",
      "Say \"${image}:$tag present$(if ($digest) { ' (' + $digest.Substring(0, [math]::Min(19, $digest.Length)) + '…)' })\"",
    );
  }
  return { helpers: ["http"], latency: true, secrets, needs: { linux: "curl" }, bash, ps };
}

// ---- Traceroute (probes/services.ts probeTraceroute) ----------------------------------------

function traceroute(c: Cfg): Recipe {
  const maxHops = int(c, "maxHops", 30, 1, 64);
  const hop = str(c, "expectedHop");
  const reach = flag(c, "requireReach", true);
  const sev = str(c, "changeSeverity", "warn") === "down" ? "DOWN" : "WARN";
  const judgeB = [
    "# Each hop's address, or * for no answer (the same reading as the check).",
    "hops=$(printf '%s\\n' \"$out\" | awk '$1 ~ /^[0-9]+$/ { ip = \"*\"; for (i = 2; i <= NF; i++) if ($i ~ /^[0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+$/ || $i ~ /^[0-9a-fA-F]*:[0-9a-fA-F:]+$/) { ip = $i; break } print ip }')",
    '[ -n "$hops" ] || verdict DOWN "No hops parsed from traceroute output"',
    "count=$(printf '%s\\n' \"$hops\" | wc -l | tr -d ' '); value=$count",
    "path=$(printf '%s\\n' \"$hops\" | grep -v '^\\*$' | paste -sd '>' -)",
    "# The path from the previous run (kept in a file, like the check's saved state); * hops don't count as a change.",
    `state=$(state_file ${sq(`traceroute-${str(c, "host").replace(/[^A-Za-z0-9._-]/g, "_")}`)}); prev=$(cat "$state" 2>/dev/null); printf '%s\\n' "$path" > "$state"`,
    ...(hop ? [`hop=${sq(hop)}  # Path must pass through`, 'printf \'%s\\n\' "$hops" | grep -qxF -- "$hop" || verdict DOWN "Path no longer goes through $hop"'] : []),
    ...(reach ? ['[ "$(printf \'%s\\n\' "$hops" | tail -n 1)" != "*" ] || verdict DOWN "Destination not reached in $count hops"  # Fail if the destination isn\'t reached'] : []),
    `[ -z "$prev" ] || [ "$prev" = "$path" ] || verdict ${sev} "Path changed: $prev  ⇒  $path"  # Status on path change`,
    'say "$count hops"',
  ];
  return {
    value: { unit: "hops" },
    latency: true,
    notes: ["Path changes are found by comparing with the previous run of this script on the same machine (the first run has nothing to compare with)."],
    needs: { linux: "traceroute (apt install traceroute)" },
    bash: [`target=${sq(str(c, "host"))}  # Address`, `# The same command as the check: numeric, one probe per hop, 1 s wait, at most ${maxHops} hops.`, "start=$(now_ms)", `out=$(traceroute -n -m ${maxHops} -w 1 -q 1 "$target" 2>&1); latency_ms=$(( $(now_ms) - start ))`, ...judgeB],
    ps: [
      `$target = ${pq(str(c, "host"))}  # Address`,
      `# The same command as the check: numeric, at most ${maxHops} hops, 1000 ms wait.`,
      "$sw = [Diagnostics.Stopwatch]::StartNew()",
      `$out = tracert.exe -d -h ${maxHops} -w 1000 $target; $latencyMs = $sw.ElapsedMilliseconds`,
      "# Each hop's address, or * for no answer (the same reading as the check).",
      "$hops = @(foreach ($line in $out) { if ($line -match '^\\s*(\\d+)\\s+(.*)$') { if ($Matches[2] -match '(\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}|[0-9a-f]*:[0-9a-f:]+)') { $Matches[1] } else { '*' } } })",
      "if (-not $hops) { Verdict 'DOWN' 'No hops parsed from traceroute output' }",
      "$value = $hops.Count; $path = ($hops | Where-Object { $_ -ne '*' }) -join '>'",
      "# The path from the previous run (kept in a file, like the check's saved state); * hops don't count as a change.",
      `$state = State-File ${pq(`traceroute-${str(c, "host").replace(/[^A-Za-z0-9._-]/g, "_")}`)}; $prev = if (Test-Path $state) { (Get-Content $state -Raw).Trim() }; Set-Content $state $path`,
      ...(hop ? [`$hop = ${pq(hop)}  # Path must pass through`, "if ($hops -notcontains $hop) { Verdict 'DOWN' \"Path no longer goes through $hop\" }"] : []),
      ...(reach ? ["if ($hops[-1] -eq '*') { Verdict 'DOWN' \"Destination not reached in $($hops.Count) hops\" }  # Fail if the destination isn't reached"] : []),
      `if ($prev -and $prev -ne $path) { Verdict '${sev}' "Path changed: $prev  ⇒  $path" }  # Status on path change`,
      'Say "$($hops.Count) hops"',
    ],
  };
}

// ---- Public IP (probes/services.ts probePublicIp) ---------------------------------------

function publicIp(c: Cfg): Recipe {
  const url = str(c, "url", "https://api.ipify.org");
  const expected = str(c, "expectedIp");
  const hold = int(c, "holdMinutes", 15, 0, 100000);
  const sev = str(c, "changeSeverity", "warn") === "down" ? "DOWN" : "WARN";
  return {
    latency: true,
    notes: ["A change is found by comparing with the previous run of this script on the same machine; it keeps failing for the hold time after a change, like the check."],
    needs: { linux: "curl" },
    bash: [
      `url=${sq(url)}  # IP lookup URL`,
      `expected=${sq(expected)}  # Expected IP (blank = any)`,
      `set -- $(curl -s --max-time 10 -w ' %{http_code} %{time_total}' "$url") || verdict DOWN "Couldn't reach $url"`,
      "# The first thing that looks like an IPv4 or IPv6 address in the answer.",
      'ip=$(printf \'%s\' "$1" | grep -Eio \'[0-9a-f.:]+\' | head -n 1); code=$2; latency_ms=$(awk -v s="$3" \'BEGIN { printf "%d", s * 1000 }\')',
      '[ "$code" = 200 ] && [ -n "$ip" ] || verdict DOWN "$url returned HTTP ${code:-$1}"',
      "# Remembered between runs: the last IP, the one before it, and when it changed.",
      "state=$(state_file public-ip); read -r prev before changed < \"$state\" 2>/dev/null",
      'now=$(date +%s); if [ -n "$prev" ] && [ "$prev" != "$ip" ]; then before=$prev; changed=$now; fi',
      'printf \'%s %s %s\\n\' "$ip" "${before:--}" "${changed:-0}" > "$state"',
      '[ -z "$expected" ] || [ "$ip" = "$expected" ] || verdict DOWN "Public IP is $ip, expected $expected"',
      `[ "\${changed:-0}" -gt 0 ] && [ $(( now - changed )) -lt ${hold * 60} ] && verdict ${sev} "Public IP changed $before → $ip"  # Hold the alert status ${hold} min`,
      'say "$ip"',
    ],
    ps: [
      `$url = ${pq(url)}  # IP lookup URL`,
      `$expected = ${pq(expected)}  # Expected IP (blank = any)`,
      "$r = Invoke-Http -Url $url -Timeout 10; $latencyMs = $r.Ms",
      "# The first thing that looks like an IPv4 or IPv6 address in the answer.",
      "$ip = [regex]::Match($r.Body.Trim(), '[0-9a-f.:]+', 'IgnoreCase').Value",
      "if ($r.Status -ne 200 -or -not $ip) { Verdict 'DOWN' \"$url returned HTTP $($r.Status)\" }",
      "# Remembered between runs: the last IP, the one before it, and when it changed.",
      "$state = State-File 'public-ip'; $prev, $before, $changed = if (Test-Path $state) { (Get-Content $state -Raw).Trim() -split ' ' } else { $null, '-', 0 }",
      "$now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds(); if ($prev -and $prev -ne $ip) { $before = $prev; $changed = $now }",
      "Set-Content $state \"$ip $before $changed\"",
      "if ($expected -and $ip -ne $expected) { Verdict 'DOWN' \"Public IP is $ip, expected $expected\" }",
      `if ([long]$changed -gt 0 -and $now - [long]$changed -lt ${hold * 60}) { Verdict '${sev}' "Public IP changed $before → $ip" }  # Hold the alert status ${hold} min`,
      "Say $ip",
    ],
    helpers: ["http"],
  };
}

// ---- Device present by ARP (probes/protocols.ts probeArp) -------------------------------

/** A MAC written the way the engine compares them: aa:bb:cc:dd:ee:ff. */
const normMac = (m: string) => {
  const h = m.toLowerCase().replace(/[^0-9a-f]/g, "");
  return h.length === 12 ? h.match(/.{2}/g)!.join(":") : m.toLowerCase();
};

// Bash: the ARP table as "ip mac" lines (ip neigh on Linux, arp -a
// elsewhere), entries that failed left out, MACs as aa:bb:… with leading
// zeros (macOS prints 0:1b:… without them).
const ARP_TABLE_BASH = [
  "# arp_table: the ARP table as \"ip mac\" lines, unreachable entries left out.",
  "arp_table() {",
  "  if command -v ip >/dev/null 2>&1; then ip neigh show | awk '$4 == \"lladdr\" && $6 !~ /FAILED|INCOMPLETE/ { print $1, tolower($5) }'",
  "  else arp -an | grep -vi incomplete | sed -n 's/.*(\\([0-9.]*\\)) at \\([0-9a-fA-F:]*\\).*/\\1 \\2/p' | awk '{ n = split(tolower($2), p, \":\"); m = \"\"; for (i = 1; i <= n; i++) m = m (i > 1 ? \":\" : \"\") (length(p[i]) < 2 ? \"0\" p[i] : p[i]); print $1, m }'; fi",
  "}",
];

const ARP_TABLE_PS = [
  "# The ARP table as ip → mac (aa:bb:… form), from arp -a, the same source the check reads on Windows.",
  "$table = @{}; foreach ($line in arp.exe -a) { if ($line -match '^\\s*(\\d+\\.\\d+\\.\\d+\\.\\d+)\\s+(([0-9a-f]{2}[-:]){5}[0-9a-f]{2})') { $table[$Matches[1]] = $Matches[2].ToLower().Replace('-', ':') } }",
];

function arpPresence(c: Cfg): Recipe {
  const ip = str(c, "ip");
  const mac = str(c, "mac") ? normMac(str(c, "mac")) : "";
  if (!ip && !mac) return { bash: ["verdict UNKNOWN 'Set an IP, a MAC, or both'"], ps: ["Verdict 'UNKNOWN' 'Set an IP, a MAC, or both'"] };
  const bash = [`ip=${sq(ip)}  # IP address`, `mac=${sq(mac)}  # MAC address (blank = any)`, ...ARP_TABLE_BASH, "start=$(now_ms)"];
  const ps = [`$ip = ${pq(ip)}  # IP address`, `$mac = ${pq(mac)}  # MAC address (blank = any)`, "$sw = [Diagnostics.Stopwatch]::StartNew()"];
  if (ip) {
    bash.push("# One ping first, so the system asks for the device's MAC (the ARP reply comes even if ping is blocked).", 'ping -c 1 -W 1 "$ip" >/dev/null 2>&1', 'found=$(arp_table | awk -v ip="$ip" \'$1 == ip { print $2; exit }\'); latency_ms=$(( $(now_ms) - start ))', '[ -n "$found" ] || verdict DOWN "$ip isn\'t in the ARP table (not present on this LAN segment)"', '[ -z "$mac" ] || [ "$found" = "$mac" ] || verdict DOWN "$ip answered from $found, expected $mac (IP conflict or replaced device?)"', 'say "$ip at $found"');
    ps.push("# One ping first, so Windows asks for the device's MAC (the ARP reply comes even if ping is blocked).", "[void](ping.exe -n 1 -w 1000 $ip)", ...ARP_TABLE_PS, "$latencyMs = $sw.ElapsedMilliseconds; $found = $table[$ip]", "if (-not $found) { Verdict 'DOWN' \"$ip isn't in the ARP table (not present on this LAN segment)\" }", "if ($mac -and $found -ne $mac) { Verdict 'DOWN' \"$ip answered from $found, expected $mac (IP conflict or replaced device?)\" }", 'Say "$ip at $found"');
  } else {
    bash.push('at=$(arp_table | awk -v m="$mac" \'$2 == m { print $1; exit }\'); latency_ms=$(( $(now_ms) - start ))', '[ -n "$at" ] || verdict DOWN "$mac isn\'t in the ARP table — scan the subnet first or set its IP"', 'say "$mac at $at"');
    ps.push(...ARP_TABLE_PS, "$latencyMs = $sw.ElapsedMilliseconds; $at = ($table.GetEnumerator() | Where-Object { $_.Value -eq $mac } | Select-Object -First 1).Key", "if (-not $at) { Verdict 'DOWN' \"$mac isn't in the ARP table — scan the subnet first or set its IP\" }", 'Say "$mac at $at"');
  }
  return { latency: true, notes: ["ARP only sees the network segment this machine is on — run it where the check runs."], bash, ps };
}

// ---- IP address change by MAC (services/addresses.ts) ------------------------------------

function ipChange(c: Cfg): Recipe {
  const mac = str(c, "mac") ? normMac(str(c, "mac")) : "";
  if (!mac) {
    const why = "This check watches every MAC the endpoint's agent reports, using the history Looksee keeps from agent reports and scans — there's no single command for that. Set a MAC address on the check to get a script that looks it up.";
    return { bash: null, ps: null, why: { linux: why, macos: why, windows: why } };
  }
  return {
    notes: [
      "Looksee spots a change from its own history of where each MAC was seen (agent reports, discovery scans and ARP checks, across your sites). This script can only see this machine's ARP table: it shows where the MAC is now and compares with its own previous run.",
    ],
    bash: [
      `mac=${sq(mac)}  # MAC address`,
      ...ARP_TABLE_BASH,
      'at=$(arp_table | awk -v m="$mac" \'$2 == m { print $1 }\' | sort | paste -sd \' \' -)',
      '[ -n "$at" ] || verdict UNKNOWN "$mac isn\'t in this machine\'s ARP table (ping its subnet first)"',
      `state=$(state_file ${sq(`ip-change-${mac.replace(/:/g, "")}`)}); prev=$(cat "$state" 2>/dev/null); printf '%s\\n' "$at" > "$state"`,
      `[ -z "$prev" ] || [ "$prev" = "$at" ] || verdict ${str(c, "severity", "warn") === "down" ? "DOWN" : "WARN"} "$mac moved from $prev to $at"  # Status when triggered`,
      'say "$mac at $at"',
    ],
    ps: [
      `$mac = ${pq(mac)}  # MAC address`,
      ...ARP_TABLE_PS,
      "$at = (($table.GetEnumerator() | Where-Object { $_.Value -eq $mac }).Key | Sort-Object) -join ' '",
      "if (-not $at) { Verdict 'UNKNOWN' \"$mac isn't in this machine's ARP table (ping its subnet first)\" }",
      `$state = State-File ${pq(`ip-change-${mac.replace(/:/g, "")}`)}; $prev = if (Test-Path $state) { (Get-Content $state -Raw).Trim() }; Set-Content $state $at`,
      `if ($prev -and $prev -ne $at) { Verdict '${str(c, "severity", "warn") === "down" ? "DOWN" : "WARN"}' "$mac moved from $prev to $at" }  # Status when triggered`,
      'Say "$mac at $at"',
    ],
  };
}

export const NET_RECIPES: Record<string, (c: Cfg) => Recipe> = {
  protocol,
  email_roundtrip: emailRoundtrip,
  ntp,
  dhcp,
  grpc,
  mqtt,
  docker_registry: dockerRegistry,
  traceroute,
  public_ip: publicIp,
  arp_presence: arpPresence,
  ip_change: ipChange,
};
