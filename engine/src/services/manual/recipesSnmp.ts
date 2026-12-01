// "Run it by hand" recipes for the SNMP check types: SNMP value / template
// and SNMP interfaces. Both use Net-SNMP's snmpget / snmpwalk (the standard
// command-line SNMP tools, on Linux, macOS and Windows) to read the device,
// then work the result out exactly as the engine does (probes/snmp.ts):
// value types, state lists, text rules, walks and their totals, per-second
// rates, the ready-made templates, and the "Calculate" expression with
// extra OIDs.
//
// Security: settings never become code. On Linux/macOS the judging is one
// fixed Perl program that reads every setting from an environment variable
// set with sq() quoting; on Windows the settings are pq()-quoted PowerShell
// strings. The only setting turned into code is the Calculate expression,
// and only through expr.ts, which allows numbers, operators, known function
// names and the variable names listed here. SNMPv3 keys are asked for when
// the script runs and handed to Net-SNMP in a temporary snmp.conf file
// (SNMPCONFPATH), not on its command line where other users could see them.

import { type Cfg, type Recipe, type Secret, flag, int, lines, num, pq, sq, str } from "./script.js";
import { PERL_EXPR_SUBS, PS_EXPR_FUNCS, parseExpression, toPerl, toPs } from "./expr.js";
import { own } from "../../lib/own.js";

// Net-SNMP's names for the auth / privacy protocols in the check's form.
const AUTH: Record<string, string> = { md5: "MD5", sha: "SHA", sha224: "SHA-224", sha256: "SHA-256", sha384: "SHA-384", sha512: "SHA-512" };
const PRIV: Record<string, string> = { des: "DES", aes: "AES", aes256b: "AES256", aes256r: "AES256C" };

/** A state-file name for this device and OID. */
const stateName = (prefix: string, ...parts: string[]) => `${prefix}-${parts.join("-").replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80)}`;

/**
 * How each system connects: the target ("udp:host:port"), the tool options
 * (5 s timeout, one retry like the engine; numeric OIDs, numeric enums, raw
 * time ticks), and for SNMPv3 a temporary snmp.conf holding the user and
 * keys.
 */
function connect(c: Cfg): { bash: string[]; ps: string[]; secrets: Secret[]; notes: string[] } {
  const host = str(c, "host");
  const port = int(c, "port", 161, 1, 65535);
  const target = `${host.includes(":") ? "udp6" : "udp"}:${host.includes(":") ? `[${host}]` : host}:${port}`;
  const version = str(c, "version", "2c");
  if (version !== "3") {
    const v = version === "1" ? "1" : "2c";
    return {
      bash: [`target=${sq(target)}  # Address and port`, `snmp=(-v ${v} -c ${sq(str(c, "community", "public"))} -t 5 -r 1 -On -Oe -Ot)  # SNMP version ${v}, community`],
      ps: [`$target = ${pq(target)}  # Address and port`, `$snmp = @('-v', '${v}', '-c', ${pq(str(c, "community", "public"))}, '-t', '5', '-r', '1', '-On', '-Oe', '-Ot')  # SNMP version ${v}, community`],
      secrets: [],
      notes: [],
    };
  }
  const level = own({ noAuthNoPriv: 1, authNoPriv: 1, authPriv: 1 }, str(c, "securityLevel", "authPriv")) ? str(c, "securityLevel", "authPriv") : "authPriv";
  const auth = own(AUTH, str(c, "authProtocol", "sha")) ?? "SHA";
  const priv = own(PRIV, str(c, "privProtocol", "aes")) ?? "AES";
  const secrets: Secret[] = [];
  if (level !== "noAuthNoPriv") secrets.push({ env: "LOOKSEE_SNMP_AUTH_KEY", ps: "authKey", prompt: "SNMPv3 auth key" });
  if (level === "authPriv") secrets.push({ env: "LOOKSEE_SNMP_PRIV_KEY", ps: "privKey", prompt: "SNMPv3 privacy key" });
  const confB = [
    `defSecurityName ${"$"}{user}`,
    `defSecurityLevel ${level}`,
    ...(level !== "noAuthNoPriv" ? [`defAuthType ${auth}`, "defAuthPassphrase ${LOOKSEE_SNMP_AUTH_KEY}"] : []),
    ...(level === "authPriv" ? [`defPrivType ${priv}`, "defPrivPassphrase ${LOOKSEE_SNMP_PRIV_KEY}"] : []),
  ];
  return {
    bash: [
      `target=${sq(target)}  # Address and port`,
      `user=${sq(str(c, "username"))}  # v3 username`,
      `# SNMPv3, ${level}${level !== "noAuthNoPriv" ? `, ${auth}` : ""}${level === "authPriv" ? ` / ${priv}` : ""}: user and keys go in a temporary snmp.conf (kept off the command line).`,
      'conf=$(mktemp -d); trap \'rm -rf "$conf"\' EXIT; chmod 700 "$conf"',
      `printf '%s\\n' ${confB.map((l) => `"${l}"`).join(" ")} > "$conf/snmp.conf"`,
      'export SNMPCONFPATH="$conf"',
      "snmp=(-v 3 -t 5 -r 1 -On -Oe -Ot)",
    ],
    ps: [
      `$target = ${pq(target)}  # Address and port`,
      `$user = ${pq(str(c, "username"))}  # v3 username`,
      `# SNMPv3, ${level}${level !== "noAuthNoPriv" ? `, ${auth}` : ""}${level === "authPriv" ? ` / ${priv}` : ""}: user and keys go in a temporary snmp.conf (kept off the command line).`,
      "$conf = Join-Path ([IO.Path]::GetTempPath()) ('looksee-snmp-' + [guid]::NewGuid()); [void](New-Item -ItemType Directory $conf)",
      `[IO.File]::WriteAllLines((Join-Path $conf 'snmp.conf'), [string[]]@("defSecurityName $user", 'defSecurityLevel ${level}'${level !== "noAuthNoPriv" ? `, 'defAuthType ${auth}', "defAuthPassphrase $authKey"` : ""}${level === "authPriv" ? `, 'defPrivType ${priv}', "defPrivPassphrase $privKey"` : ""}))`,
      "$env:SNMPCONFPATH = $conf",
      "$snmp = @('-v', '3', '-t', '5', '-r', '1', '-On', '-Oe', '-Ot')",
    ],
    secrets,
    notes: ["SNMPv3 keys go to Net-SNMP in a temporary snmp.conf; a key containing spaces may need the -A / -X options instead."],
  };
}

const NEEDS = { linux: "Net-SNMP tools (apt install snmp, dnf install net-snmp-utils) and perl", macos: "Net-SNMP tools (built into macOS, or brew install net-snmp)", windows: "Net-SNMP for Windows (snmpget.exe / snmpwalk.exe on the PATH)" };

// ---- The Perl judge (Linux / macOS) ----------------------------------------------

// Reads Net-SNMP output ("OID = TYPE: value" lines, numeric OIDs) from the
// files in $ENV{MAIN} / $ENV{EXTRA}, and every setting from environment
// variables, then prints one line: STATUS|VALUE|MESSAGE (STATUS
// is UP, WARN, DOWN or SKIP for "collecting a baseline"). The logic follows
// probes/snmp.ts readSnmp, walkCheck, SNMP_PRESETS and probeSnmp.
const PERL_JUDGE = String.raw`
use strict; use POSIX ();
my %E = %ENV; my $now = int(POSIX::floor(do { require Time::HiRes; Time::HiRes::time() * 1000 }));
sub out { my ($s, $v, $m) = @_; $m =~ s/[\t\n\r]+/ /g; print join("|", $s, defined $v ? $v : "", $m), "\n"; exit 0 }
sub rows { my ($f) = @_; my @r; open(my $h, "<", $f) or return (); while (my $l = <$h>) { $l =~ s/\r?\n$//; if ($l =~ /^\.?((?:\d+\.)*\d+) = (?:([A-Za-z0-9-]+): ?)?(.*)$/) { push @r, [$1, $2 // "", $3] } elsif (@r && $l !~ /^\s*$/) { $r[-1][2] .= " $l" } } @r }
sub txt { my ($t, $v) = @_; if ($t eq "STRING") { $v =~ s/^"//; $v =~ s/"$//; $v =~ s/\\"/"/g } elsif ($t eq "Hex-STRING") { my @b = ($v =~ /([0-9A-Fa-f]{2})/g); my $s = pack("H*", join "", @b); return $s if @b && $s =~ /^[\x00\x09\x0a\x0d\x20-\x7e]*$/ && $s ne ""; return lc join ":", @b } $v }
sub numeric { my ($t, $v) = @_; return $1 + 0 if $t eq "Opaque" && $v =~ /(?:Float|Double): *(\S+)/; return undef if $t eq "STRING" || $t eq "Hex-STRING" || $t eq "OID" || $t eq "IpAddress" || $t eq ""; return $1 + 0 if $v =~ /^\s*(-?\d+(?:\.\d+)?)/; return $1 + 0 if $v =~ /\((-?\d+)\)/; undef }
sub numintext { my ($s) = @_; return undef unless $s =~ /(-?\d[\d,]*)/; my ($w, $after) = ($1, substr($s, $+[0])); my $dec = $after =~ /^\.(\d+)/ ? $1 : undef; my @g = split /,/, $w, -1; my $d = shift @g; my $ok = 1; for (@g) { if (length != 3) { $ok = 0; last } $d .= $_ } ($ok && defined $dec) ? "$d.$dec" + 0 : $d + 0 }
sub dur { my $s = shift; my $d = int($s / 86400); my $h = int(($s % 86400) / 3600); my $m = int(($s % 3600) / 60); $d ? sprintf("%d day(s) %d h %02d min", $d, $h, $m) : $h ? sprintf("%d h %02d min", $h, $m) : sprintf("%d min %d s", $m, int($s % 60)) }
sub r2 { my $n = shift; POSIX::floor($n * 100 + 0.5) / 100 }
sub glob_re { my $p = quotemeta shift; $p =~ s/\\\*/.*/g; $p =~ s/\\\?/./g; qr/^$p$/i }
my @EXCL = map { glob_re($_) } grep { length } map { s/^\s+|\s+$//gr } split /[\r\n,]+/, ($E{EXCL} // "");
sub excluded { for my $t (@_) { next unless defined $t && length $t; for (@EXCL) { return 1 if $t =~ $_ } } 0 }
sub sload { my %s; if (open(my $h, "<", $E{STATE})) { while (<$h>) { chomp; my ($k, $v) = split / /, $_, 2; $s{$k} = $v if defined $k } } %s }
sub ssave { my %s = @_; open(my $h, ">", $E{STATE}) or return; print $h "$_ $s{$_}\n" for sort keys %s }
sub missing { my ($r) = @_; return "No response" unless $r; return "$r->[2]" if $r->[0] && ($r->[2] =~ /^No Such (Object|Instance)|^No more variables/); undef }
sub under { my ($base, @r) = @_; map { [substr($_->[0], length($base) + 1), @$_] } grep { index($_->[0], "$base.") == 0 } @r }
sub cols { my ($base, @r) = @_; my %c; for (under($base, @r)) { my ($sfx, undef, $t, $v) = @$_; my ($col, $idx) = split /\./, $sfx, 2; $c{$col}{$idx} = [$t, $v] if defined $idx } %c }
sub cnum { my ($c) = @_; return 0 unless $c; my $n = numeric(@$c); defined $n ? $n : 0 }
sub ctxt { my ($c) = @_; $c ? txt(@$c) : "" }
my $scale = length($E{SCALE} // "") ? $E{SCALE} + 0 : 1; my $unit = $E{UNIT} // "";
my @MAIN = rows($E{MAIN});
my ($status, $value, $msg, %state) = ("UP", undef, "", sload());

if (($E{MODE} // "") eq "preset") {
  my $p = $E{PRESET}; my @r = @MAIN;
  if ($p eq "hr_cpu") { my @l = map { $_->[0] } grep { !excluded($_->[1]) } map { [cnum([$_->[2], $_->[3]]), $_->[0]] } under("1.3.6.1.2.1.25.3.3.1.2", @r); out("WARN", undef, "Device doesn't expose hrProcessorLoad") unless @l; my $a = 0; $a += $_ for @l; $a /= @l; ($value, $msg) = (POSIX::floor($a * 10 + 0.5) / 10, sprintf("CPU %.1f%% across %d core(s)", $a, scalar @l)) }
  elsif ($p eq "hr_memory" || $p eq "hr_storage") {
    my %c = cols("1.3.6.1.2.1.25.2.3.1", @r); my $f = lc($E{INSTANCE} // ""); my @d;
    for my $i (sort { $a <=> $b } keys %{ $c{2} || {} }) { my $type = ctxt($c{2}{$i}); $type =~ s/^\.//;
      if ($p eq "hr_memory") { next unless $type eq "1.3.6.1.2.1.25.2.1.2"; my ($s, $u) = (cnum($c{5}{$i}), cnum($c{6}{$i})); if ($s > 0) { ($value, $msg) = (POSIX::floor($u / $s * 1000 + 0.5) / 10, sprintf("Memory %.1f%% used", $u / $s * 100)); last } }
      else { next unless $type eq "1.3.6.1.2.1.25.2.1.4"; my $n = ctxt($c{3}{$i}); next if length $f && index(lc $n, $f) < 0; next if excluded($i, $n); my $s = cnum($c{5}{$i}); push @d, [$n, POSIX::floor(cnum($c{6}{$i}) / $s * 1000 + 0.5) / 10] if $s > 0 } }
    if ($p eq "hr_memory") { out("WARN", undef, "Device doesn't expose hrStorageRam") unless defined $value }
    else { out("WARN", undef, "No matching fixed disks in hrStorageTable") unless @d; my ($t) = sort { $b->[1] <=> $a->[1] } @d; ($value, $msg) = ($t->[1], "$t->[0] $t->[1]% used") } }
  elsif ($p eq "printer_supplies") { my %c = cols("1.3.6.1.2.1.43.11.1.1", @r); my @k;
    for my $i (keys %{ $c{6} || {} }) { my $n = ctxt($c{6}{$i}); next if excluded($i, $n); my ($mx, $lv) = (cnum($c{8}{$i}), cnum($c{9}{$i})); push @k, [$n, POSIX::floor($lv / $mx * 100 + 0.5)] if $mx > 0 && $lv >= 0 }
    out("WARN", undef, "Printer reports no measurable supply levels") unless @k; my ($l) = sort { $a->[1] <=> $b->[1] } @k; ($value, $msg) = ($l->[1], "Lowest supply: $l->[0] $l->[1]%") }
  elsif ($p eq "printer_status") {
    my @bits = (["low paper", "WARN"], ["no paper", "DOWN"], ["low toner", "WARN"], ["no toner", "DOWN"], ["door open", "DOWN"], ["jammed", "DOWN"], ["offline", "DOWN"], ["service requested", "DOWN"], ["input tray missing", "DOWN"], ["output tray missing", "DOWN"], ["marker supply missing", "DOWN"], ["output tray nearly full", "WARN"], ["output tray full", "DOWN"], ["input tray empty", "WARN"], ["overdue preventive maintenance", "WARN"]);
    my @err = under("1.3.6.1.2.1.25.3.5.1.2", @r); my @ps = under("1.3.6.1.2.1.25.3.5.1.1", @r); my %al = cols("1.3.6.1.2.1.43.18.1.1", @r);
    out("WARN", undef, "Device doesn't expose the Printer MIB / hrPrinterTable") unless @err || @ps || %al;
    my (@crit, @warn, $count); for my $e (@err) { my @b = map { hex } ($e->[3] =~ /([0-9A-Fa-f]{2})/g); for my $bit (0 .. $#bits) { if ((($b[int($bit / 8)] // 0) & (0x80 >> ($bit % 8))) && !excluded($bits[$bit][0])) { $count++; push @{ $bits[$bit][1] eq "DOWN" ? \@crit : \@warn }, $bits[$bit][0] } } }
    my (@ca, @wa); for my $i (keys %{ $al{2} || {} }) { my $d = ctxt($al{8}{$i}); next if excluded($i, $d); $count++; my $lv = cnum($al{2}{$i}); push @ca, $d if $lv == 3 && length $d; push @wa, $d if ($lv == 4 || $lv == 5) }
    my %names = (1 => "other", 2 => "unknown", 3 => "idle", 4 => "printing", 5 => "warming up"); my $st = $names{ @ps ? cnum([$ps[0][2], $ps[0][3]]) : 0 } // "unknown";
    $status = (@crit || @ca) ? "DOWN" : (@warn || @wa) ? "WARN" : "UP"; my %seen; my @parts = grep { length && !$seen{$_}++ } (@crit, @ca, @warn, @wa);
    ($value, $msg) = ($count // 0, @parts ? "$st: " . join("; ", @parts[0 .. ($#parts > 3 ? 3 : $#parts)]) : "Printer $st, no errors") }
  elsif ($p eq "printer_jobs") { my %c = cols("1.3.6.1.4.1.2699.1.1.1.3.1.1", @r); out("WARN", undef, "Printer doesn't expose the Job Monitoring MIB (RFC 2707) - use the printer status template instead") unless %{ $c{2} || {} };
    my %seen = map { $_ => 1 } split / /, ($state{failed} // ""); my $first = !exists $state{failed}; my ($active, @failed) = (0);
    for my $i (sort keys %{ $c{2} }) { my $s = cnum($c{2}{$i}); $active++ if $s >= 3 && $s <= 6; push @failed, [$i, $s == 8 ? "aborted" : $s == 6 ? "stopped" : "canceled", ctxt($c{9}{$i})] if $s == 8 || $s == 6 || ($E{CANCELED} && $s == 7) }
    my @fresh = $first ? () : grep { !$seen{$_->[0]} } @failed; $state{failed} = join " ", map { $_->[0] } @failed;
    if (@fresh) { $state{failedAt} = $now; $state{lastFailure} = join ", ", map { "$_->[0] $_->[1]" . (length $_->[2] ? " ($_->[2])" : "") } @fresh }
    my $recent = $state{failedAt} && $now - $state{failedAt} < $E{HOLD} * 60000; ssave(%state);
    ($status, $value, $msg) = ($recent ? $E{SEV} : "UP", scalar @fresh, $recent ? "Failed print job(s): $state{lastFailure}" : "$active active job(s), no new failures") }
  elsif ($p =~ /^ups_(battery|runtime|on_battery)$/) { my $r0 = $r[0]; my $m = missing($r0); out("DOWN", undef, $m) if $m; my $n = cnum([$r0->[1], $r0->[2]]);
    if ($1 eq "battery") { ($value, $msg) = ($n, "Battery $n%") } elsif ($1 eq "runtime") { ($value, $msg) = ($n, "$n min runtime remaining") }
    else { my %s = (1 => "other", 2 => "none", 3 => "normal (utility)", 4 => "bypass", 5 => "battery", 6 => "booster", 7 => "reducer"); ($value, $msg, $status) = ($n, "Output source: " . ($s{$n} // $n), $n == 5 ? "WARN" : $n == 2 ? "DOWN" : "UP") } }
  elsif ($p eq "uptime_reboot") { my $m = missing($r[0]); out("DOWN", undef, $m) if $m; my $t = cnum([$r[0][1], $r[0][2]]); my $hrs = $t / 360000;
    $state{rebootedAt} = $now if defined $state{ticks} && $t < $state{ticks}; $state{ticks} = $t; ssave(%state);
    if ($state{rebootedAt} && $now - $state{rebootedAt} < $E{HOLD} * 60000) { ($status, $value, $msg) = ("WARN", $hrs, sprintf("Device rebooted (up %.2fh)", $hrs)) }
    else { ($value, $msg) = (POSIX::floor($hrs * 10 + 0.5) / 10, $hrs >= 48 ? sprintf("Up %.1f days", $hrs / 24) : sprintf("Up %.1f h", $hrs)) } }
  elsif ($p eq "sensor_temp_max") { my %c = cols("1.3.6.1.2.1.99.1.1.1", @r); my @t;
    for my $i (keys %{ $c{1} || {} }) { next unless cnum($c{1}{$i}) == 8; next if excluded($i); push @t, cnum($c{4}{$i}) * 10 ** ((cnum($c{2}{$i}) - 9) * 3) / 10 ** (cnum($c{3}{$i}) || 0) }
    out("WARN", undef, "Device exposes no ENTITY-SENSOR temperatures") unless @t; my ($m) = sort { $b <=> $a } @t; ($value, $msg) = (POSIX::floor($m * 10 + 0.5) / 10, sprintf("Hottest sensor %.1f C of %d", $m, scalar @t)) }
  else { out("WARN", undef, "Unknown SNMP preset: $p") }
}
elsif (($E{MODE} // "") eq "walk") {
  my $base = $E{BASE}; my @r = under($base, @MAIN); out("DOWN", undef, "Nothing under $base") unless @r;
  my $f = $E{IDXF} // ""; my $re = length $f ? qr/$f/ : undef;
  my @p = grep { (!$re || $_->[0] =~ $re) && !excluded($_->[0], txt($_->[2], $_->[3])) } @r;
  my $how = $E{HOW}; my $prevAt = $state{at}; my $el = $prevAt ? ($now - $prevAt) / 1000 : 0; my (@n, %ns);
  for my $x (@p) { my ($sfx, undef, $t, $v) = @$x; my $n = numeric($t, $v); $n = numintext(txt($t, $v)) if !defined $n && ($E{VT} // "") eq "text_number" && $t =~ /STRING/; next unless defined $n; $n /= 100 if ($E{VT} // "") eq "timeticks" && $t ne "Opaque";
    if ($E{RATE}) { $ns{"row.$sfx"} = $n; my $pr = $state{"row.$sfx"}; push @n, ($n - $pr) / $el * $scale if defined $pr && $el > 0 && $n >= $pr } else { push @n, $n * $scale } }
  if ($E{RATE}) { %state = (%ns, at => $now); ssave(%state) }
  if ($how eq "count") { ($value, $msg) = (scalar @p, scalar(@p) . " value(s) under $base") }
  elsif (!@n) { out("SKIP", undef, "Collecting a baseline for the rate") if $E{RATE} && !$prevAt; out("WARN", undef, "No numeric values under $base") }
  else { my $s = 0; $s += $_ for @n; my ($mn) = sort { $a <=> $b } @n; my ($mx) = sort { $b <=> $a } @n;
    $value = $how eq "sum" ? $s : $how eq "min" ? $mn : $how eq "max" ? $mx : $s / @n; $msg = ($how eq "avg" ? "average" : $how) . " of " . scalar(@n) . " row(s): " . r2($value) . $unit } }
elsif (($E{MODE} // "") eq "get") {
  my $r0 = $MAIN[0]; my $m = missing($r0);
  out("DOWN", undef, ($r0 && $r0->[2] =~ /^No Such/) ? "$r0->[2] - the device answered but has no value at $E{BASE}. Check the OID (single values usually end in .0)." : ($m // "No response")) if $m || !$r0;
  my ($t, $raw) = ($r0->[1], $r0->[2]); my $text = txt($t, $raw); my $direct = numeric($t, $raw); my $tr = $text =~ s/^\s+|\s+$//gr;
  my $tn = (length $tr && $tr =~ /^-?[0-9.]+$/ && $tr =~ /^-?(\d+\.?\d*|\.\d+)$/) ? $tr + 0 : undef; my $vt = $E{VT} || "auto"; my ($n, $stt);
  if ($vt eq "text") { $n = undef } elsif ($vt eq "text_number") { $n = $direct // numintext($text); out("WARN", undef, "No number in the value: " . substr($text, 0, 120)) unless defined $n }
  elsif ($vt eq "timeticks") { $n = $direct // $tn; out("WARN", undef, "Not a time-ticks value: " . substr($text, 0, 120)) unless defined $n; $n /= 100; $text = dur($n) }
  elsif ($vt eq "number") { $n = $direct // $tn; out("WARN", undef, "Returned a non-numeric value ($t): " . substr($text, 0, 120)) unless defined $n }
  elsif ($vt eq "state") { $n = $direct // $tn; my @map; for my $l (grep { length } map { s/^\s+|\s+$//gr } split /\r?\n/, ($E{STATES} // "")) { $l =~ /^(.+?)\s*=\s*(up|warn|down)\b\s*(.*)$/i or out("WARN", undef, "State map line isn't \"value = up|warn|down label\": $l"); push @map, [$1 =~ s/\s+$//r, uc $2, $3] }
    out("WARN", undef, "List the states (one per line, e.g. 1 = up running)") unless @map; my ($hit) = grep { lc($_->[0]) eq lc($tr) || (defined $direct && $_->[0] =~ /^-?[\d.]+$/ && $_->[0] == $direct) } @map;
    $stt = $hit ? [$hit->[1], length $hit->[2] ? $hit->[2] : $text] : [uc($E{UNMAPPED} || "warn"), "unlisted value $text"] }
  else { $n = $direct // $tn }
  if ($stt) { ($status, $value, $msg) = ($stt->[0], $n, $stt->[1] . ((defined $n && $stt->[1] ne $text) ? " ($text)" : "")) }
  else { my $rule; if (length($E{EXPECT} // "")) { my ($x, $how) = ($E{EXPECT}, $E{TM} || "contains"); my $ok = $how eq "regex" ? $text =~ /$x/ : $how eq "equals" ? ($text =~ s/^\s+|\s+$//gr) eq ($x =~ s/^\s+|\s+$//gr) : $how eq "not_contains" ? index($text, $x) < 0 : index($text, $x) >= 0;
      my %w = (contains => "doesn't contain", equals => "isn't", not_contains => "contains", regex => "doesn't match"); $rule = $ok ? ["UP", ""] : [uc($E{TS} || "down") eq "WARN" ? "WARN" : "DOWN", " (" . ($w{$how} // "doesn't contain") . " \"" . substr($x, 0, 80) . "\")"] }
    if (!defined $n || $rule) { ($status, $value, $msg) = ($rule ? $rule->[0] : "UP", defined $n ? $n * $scale : undef, (length $text ? $text : "(empty)") . ($rule && $rule->[0] ne "UP" ? $rule->[1] : "")) }
    else { if ($E{RATE}) { my ($pr, $pa) = ($state{raw}, $state{at}); %state = (raw => $n, at => $now); ssave(%state); out("SKIP", undef, "Collecting a baseline for the rate") unless defined $pr && defined $pa;
        my $d = $n - $pr; if ($d < 0) { out("SKIP", undef, "The counter went down (device restarted?) - collecting a new baseline") unless $t eq "Counter32" && $pr > 2 ** 31; $d = $n + 2 ** 32 - $pr } $n = $d / (($now - $pa) / 1000) }
      $value = $n * $scale; $msg = (($vt eq "timeticks") && !$E{RATE} && $scale == 1) ? dur($value) : r2($value) . $unit } } }

# Calculate: the expression with value / ref / the extra OIDs (probeSnmp).
if (defined &x_calc) {
  my %v; $v{value} = $value if $E{HASMAIN} && defined $value; out($status, undef, $msg) if $E{HASMAIN} && !defined $value;
  if (exists $E{REF}) { out("UNKNOWN", undef, "The referenced check has no value yet") unless length $E{REF} && $E{REF} =~ /^-?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/; $v{ref} = $E{REF} + 0 }
  my @ex = rows($E{EXTRA}); my @names = grep { length } split / /, ($E{XNAMES} // ""); my @rates = split / /, ($E{XRATES} // ""); my ($base, %es) = (0);
  for my $i (0 .. $#names) { my $r = $ex[$i]; my $mm = missing($r); out("DOWN", undef, "$names[$i]: " . ($mm // "no response")) if $mm || !$r; my $n = numeric($r->[1], $r->[2]); out("DOWN", undef, "$names[$i] isn't a number: " . substr(txt($r->[1], $r->[2]), 0, 60)) unless defined $n;
    if (!$rates[$i]) { $v{$names[$i]} = $n; next } $es{"x.$names[$i]"} = "$n $now"; my ($pr, $pa) = split / /, ($state{"x.$names[$i]"} // ""); if (!defined $pa || $n < $pr || $now <= $pa) { $base = 1 } else { $v{$names[$i]} = ($n - $pr) / (($now - $pa) / 1000) } }
  if (%es) { %state = (%state, %es); ssave(%state) } out("SKIP", undef, "Collecting a baseline for the rate") if $base;
  my $r = eval { x_calc(%v) }; out("WARN", undef, "Calculation failed: " . ($@ =~ s/\s+$//r)) unless defined $r; out("WARN", undef, "Calculation failed: the result isn't a finite number") if $r != $r || abs($r) == 9**9**9;
  $value = $r; $msg = r2($r) . $unit . " (" . join(", ", map { "$_=" . r2($v{$_}) } sort keys %v) . ")" }
out($status, $value, $msg);
`;

// ---- SNMP value / template (probes/snmp.ts probeSnmp) --------------------------------

/** What each template reads: the OIDs walked (or got), as the engine's presets do. */
const PRESET_READS: Record<string, { walk?: string[]; get?: string[]; hexWalk?: string[] }> = {
  hr_cpu: { walk: ["1.3.6.1.2.1.25.3.3.1.2"] },
  hr_memory: { walk: ["1.3.6.1.2.1.25.2.3.1"] },
  hr_storage: { walk: ["1.3.6.1.2.1.25.2.3.1"] },
  printer_supplies: { walk: ["1.3.6.1.2.1.43.11.1.1"] },
  printer_status: { hexWalk: ["1.3.6.1.2.1.25.3.5.1.2"], walk: ["1.3.6.1.2.1.25.3.5.1.1", "1.3.6.1.2.1.43.18.1.1"] },
  printer_jobs: { walk: ["1.3.6.1.4.1.2699.1.1.1.3.1.1"] },
  ups_battery: { get: ["1.3.6.1.2.1.33.1.2.4.0"] },
  ups_runtime: { get: ["1.3.6.1.2.1.33.1.2.3.0"] },
  ups_on_battery: { get: ["1.3.6.1.2.1.33.1.4.1.0"] },
  uptime_reboot: { get: ["1.3.6.1.2.1.1.3.0"] },
  sensor_temp_max: { walk: ["1.3.6.1.2.1.99.1.1.1"] },
};

/**
 * Whether text is a numeric OID: digit groups separated by dots (an optional
 * leading dot), at least `min` of them, e.g. 1.3.6.1.2.1.1.3.0. Checked
 * piece by piece rather than with one regex, so no input can make it slow.
 */
function isOid(text: string, min: number): boolean {
  const parts = text.replace(/^\./, "").split(".");
  return parts.length >= min && parts.every((p) => /^\d+$/.test(p));
}

/** "name = OID" / "name = rate(OID)" lines (probes/snmp.ts parseExtraOids); bad lines are reported, not guessed. */
function extraOids(c: Cfg): { name: string; oid: string; rate: boolean }[] | string {
  const out: { name: string; oid: string; rate: boolean }[] = [];
  for (const line of lines(c, "extraOids")) {
    if (line.startsWith("#")) continue;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/.exec(line);
    let t = m ? m[2].trim() : "";
    const rate = t.startsWith("rate(") && t.endsWith(")");
    if (rate) t = t.slice(5, -1).trim();
    if (!m || !isOid(t, 2)) return `Extra OID line isn't "name = OID" or "name = rate(OID)": ${line.slice(0, 80)}`;
    if (["value", "ref", "min", "max", "abs", "round", "floor", "ceil", "sqrt", "log10"].includes(m[1])) return `"${m[1]}" is reserved`;
    out.push({ name: m[1], oid: t.replace(/^\./, ""), rate });
  }
  return out.length > 20 ? "At most 20 extra OIDs" : out;
}

function snmpValue(c: Cfg): Recipe {
  const preset = str(c, "preset");
  const oid = str(c, "oid").replace(/^\./, "");
  const mode = str(c, "mode", "get");
  const expression = str(c, "expression").trim();
  const extras = expression ? extraOids(c) : [];
  const conn = connect(c);
  const hasMain = Boolean(oid || preset);
  const ref = Boolean(str(c, "refCheckId"));
  const fail = (why: string): Recipe => ({ bash: [`verdict WARN ${sq(why)}`], ps: [`Verdict 'WARN' ${pq(why)}`] });
  if (typeof extras === "string") return fail(extras);
  if (!str(c, "host") || (!hasMain && !extras.length)) return fail("Missing host or oid");
  if (preset && !own(PRESET_READS, preset)) return fail(`Unknown SNMP preset: ${preset}`);
  if (oid && !isOid(oid, 1)) return fail(`Not a numeric OID: ${oid}`);
  let calc: { perl: string; ps: string } | null = null;
  if (expression) {
    try {
      const tree = parseExpression(expression, [...(hasMain ? ["value"] : []), ...(ref ? ["ref"] : []), ...extras.map((e) => e.name)]);
      calc = { perl: toPerl(tree), ps: toPs(tree) };
    } catch (err) {
      return fail(`Calculation failed: ${(err as Error).message}`);
    }
  }
  const walkMode = mode !== "get";
  const how = mode === "walk_all" ? str(c, "aggregate", "count") : mode.replace("walk_", "");
  const st = stateName("snmp", str(c, "host"), preset || oid || "calc");
  // Every setting the judge reads, as NAME=value pairs (values quoted).
  const env: [string, string][] = [
    ["MODE", preset ? "preset" : walkMode ? "walk" : "get"],
    ["PRESET", preset],
    ["BASE", oid],
    ["HOW", how],
    ["VT", str(c, "valueType", "auto")],
    ["STATES", lines(c, "stateMap").join("\n")],
    ["UNMAPPED", str(c, "unmappedStatus", "warn")],
    ["EXPECT", str(c, "expectString")],
    ["TM", str(c, "textMatch", "contains")],
    ["TS", str(c, "textStatus", "down")],
    ["SCALE", num(c, "scale") != null ? String(num(c, "scale")) : ""],
    ["UNIT", str(c, "unit")],
    ["RATE", flag(c, "asRate") ? "1" : ""],
    ["IDXF", str(c, "indexFilter")],
    ["EXCL", lines(c, "exclude", true).join("\n")],
    ["INSTANCE", str(c, "instance")],
    ["HOLD", String(int(c, "holdMinutes", 15, 0, 100000))],
    ["SEV", str(c, "severity", "warn") === "down" ? "DOWN" : "WARN"],
    ["CANCELED", flag(c, "countCanceled") ? "1" : ""],
    ["HASMAIN", hasMain ? "1" : ""],
    ["XNAMES", (extras as { name: string }[]).map((e) => e.name).join(" ")],
    ["XRATES", (extras as { rate: boolean }[]).map((e) => (e.rate ? "1" : "0")).join(" ")],
  ];
  const reads = preset ? own(PRESET_READS, preset)! : walkMode ? { walk: [oid] } : hasMain ? { get: [oid] } : {};
  const max = mode === "walk_all" ? int(c, "maxRows", 2000, 1, 100000) : 10000;
  const readB = [
    'tmp=$(mktemp -d); trap \'rm -rf "$tmp" "${conf:-}"\' EXIT',
    ...(reads.get ?? []).map((o) => `snmpget "\${snmp[@]}" "$target" ${o} >> "$tmp/main" 2>"$tmp/err" || verdict DOWN "$(cat "$tmp/err")"`),
    ...(reads.walk ?? []).map((o) => `snmpwalk "\${snmp[@]}" "$target" ${o} 2>"$tmp/err" | head -n ${max} >> "$tmp/main"; [ -s "$tmp/err" ] && ! grep -q . "$tmp/main" && verdict DOWN "$(cat "$tmp/err")"`),
    ...(reads.hexWalk ?? []).map((o) => `snmpwalk "\${snmp[@]}" -Ox "$target" ${o} >> "$tmp/main" 2>/dev/null  # -Ox: print the error bits as hex`),
    ...(extras.length ? [`snmpget "\${snmp[@]}" "$target" ${extras.map((e) => e.oid).join(" ")} > "$tmp/extra" 2>"$tmp/err" || verdict DOWN "$(cat "$tmp/err")"  # Extra OIDs: ${extras.map((e) => `${e.name}${e.rate ? " (rate)" : ""}`).join(", ")}`] : []),
  ];
  const readP = [
    "$main = @(); $errs = [Collections.Generic.List[string]]::new()",
    "# Read-Oid TOOL ARGS...: a get or walk; its value lines are returned, anything else (errors) goes in $errs.",
    "function Read-Oid { foreach ($o in @(Native @args)) { if ($o -match '^\\.?\\d+(\\.\\d+)* = ' -or $o -match '^\\s') { $o } else { $errs.Add($o) } } }",
    ...(reads.get ?? []).map((o) => `$main += Read-Oid snmpget.exe @snmp $target ${o}`),
    ...(reads.walk ?? []).map((o) => `$main += @(Read-Oid snmpwalk.exe @snmp $target ${o}) | Select-Object -First ${max}`),
    ...(reads.hexWalk ?? []).map((o) => `$main += @(Read-Oid snmpwalk.exe @snmp -Ox $target ${o})  # -Ox: print the error bits as hex`),
    // A get must answer; a walk may legitimately come back empty (the
    // template then reports what the device doesn't have), so only an
    // empty walk with errors fails here — like the Linux/macOS script.
    reads.walk || reads.hexWalk
      ? "if (-not $main -and $errs.Count) { Verdict 'DOWN' ($errs -join ' ') }"
      : "if (-not $main) { Verdict 'DOWN' $(if ($errs.Count) { $errs -join ' ' } else { \"No response from $target\" }) }",
    ...(extras.length ? [`$extra = @(Read-Oid snmpget.exe @snmp $target ${extras.map((e) => e.oid).join(" ")}); if (-not $extra) { Verdict 'DOWN' ($errs -join ' ') }  # Extra OIDs: ${extras.map((e) => `${e.name}${e.rate ? " (rate)" : ""}`).join(", ")}`] : []),
  ];
  const prog = calc ? `${PERL_JUDGE}\n${PERL_EXPR_SUBS}\nsub x_calc { my %v = @_; return ${calc.perl} }\n` : PERL_JUDGE;
  const refLineB = ref ? ['[ -n "${LOOKSEE_REF:-}" ] || read -rp \'The referenced check\'\\\'\'s latest value (from its page): \' LOOKSEE_REF </dev/tty'] : [];
  const refLineP = ref ? ["$ref = if ($env:LOOKSEE_REF) { $env:LOOKSEE_REF } else { Read-Host \"The referenced check's latest value (from its page)\" }"] : [];
  return {
    value: { unit: str(c, "unit").replace(/[^\p{L}\p{N} %°/._-]/gu, "").slice(0, 20) },
    latency: true,
    secrets: conn.secrets,
    needs: NEEDS,
    notes: [
      ...conn.notes,
      ...(flag(c, "asRate") || preset === "uptime_reboot" || preset === "printer_jobs" || extras.some((e) => e.rate) ? ["Rates and change detection compare with the previous run of this script on the same machine; the first run only records a baseline."] : []),
      ...(ref ? ["ref is another check's latest value: the script asks for it (or reads LOOKSEE_REF) — copy it from that check's page."] : []),
    ],
    bash: [
      ...conn.bash,
      ...(preset ? [`# Template: ${preset}`] : [`oid=${sq(oid)}  # OID (read as: ${mode})`]),
      ...refLineB,
      "start=$(now_ms)",
      ...readB,
      "latency_ms=$(( $(now_ms) - start ))",
      "# Judge it the way the check does (a Perl program; the settings are passed in as variables).",
      `res=$(${[...env.filter(([, v]) => v !== "").map(([k, v]) => `${k}=${sq(v)}`), `STATE="$(state_file ${sq(st)})"`, 'MAIN="$tmp/main"', 'EXTRA="$tmp/extra"', ...(ref ? ['REF="$LOOKSEE_REF"'] : [])].join(" ")} perl -e ${sq(prog)})`,
      "IFS='|' read -r st val why <<< \"$res\"",
      '[ "$st" = SKIP ] && verdict UP "$why - run it again to get the rate"',
      '[ -n "$val" ] && value=$val',
      'if [ "$st" = UP ]; then say "$why"; else bad "$st" "$why"; fi',
    ],
    ps: [
      ...conn.ps,
      ...(preset ? [`# Template: ${preset}`] : [`$oid = ${pq(oid)}  # OID (read as: ${mode})`]),
      ...refLineP,
      "$sw = [Diagnostics.Stopwatch]::StartNew()",
      ...readP,
      "$latencyMs = $sw.ElapsedMilliseconds",
      ...(conn.secrets.length ? ["Remove-Item -Recurse -Force $conf; Remove-Item Env:SNMPCONFPATH"] : []),
      "# Judge it the way the check does.",
      `$E = @{ ${env.map(([k, v]) => `${k} = ${pq(v)}`).join("; ")} }`,
      `$E.STATE = State-File ${pq(st)}${ref ? "; $E.REF = $ref" : ""}`,
      ...(calc ? [...PS_EXPR_FUNCS, `function X-Calc($v) { ${calc.ps} }`] : []),
      ...PS_JUDGE,
      "if ($res[0] -eq 'SKIP') { Verdict 'UP' \"$($res[2]) - run it again to get the rate\" }",
      "if ($null -ne $res[1]) { $value = $res[1] }",
      "if ($res[0] -eq 'UP') { Say $res[2] } else { Bad $res[0] $res[2] }",
    ],
  };
}

// ---- The PowerShell judge (Windows) — the same logic as PERL_JUDGE ----------------------

const PS_JUDGE = String.raw`
$now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); $inv = [Globalization.CultureInfo]::InvariantCulture
function Rows($lines) { $r = [Collections.Generic.List[object]]::new(); foreach ($l in $lines) { $l = [string]$l; if ($l -match '^\.?((?:\d+\.)*\d+) = (?:([A-Za-z0-9-]+): ?)?(.*)$') { $r.Add(@($Matches[1], [string]$Matches[2], $Matches[3])) } elseif ($r.Count -and $l.Trim()) { $r[$r.Count - 1][2] += " $l" } }; , $r }
function Txt($t, $v) { if ($t -eq 'STRING') { return ($v -replace '^"', '' -replace '"$', '' -replace '\\"', '"') }; if ($t -eq 'Hex-STRING') { $b = @([regex]::Matches($v, '[0-9A-Fa-f]{2}') | ForEach-Object { [Convert]::ToByte($_.Value, 16) }); if ($b.Count -and -not ($b | Where-Object { $_ -ne 0 -and $_ -ne 9 -and $_ -ne 10 -and $_ -ne 13 -and ($_ -lt 32 -or $_ -gt 126) })) { return [Text.Encoding]::ASCII.GetString([byte[]]$b) }; return (($b | ForEach-Object { '{0:x2}' -f $_ }) -join ':') }; $v }
function Numeric($t, $v) { if ($t -eq 'Opaque' -and $v -match '(Float|Double): *(\S+)') { return [double]::Parse($Matches[2], $inv) }; if ($t -in 'STRING', 'Hex-STRING', 'OID', 'IpAddress', '') { return $null }; if ($v -match '^\s*(-?\d+(\.\d+)?)') { return [double]::Parse($Matches[1], $inv) }; if ($v -match '\((-?\d+)\)') { return [double]$Matches[1] }; $null }
function NumInText($s) { if ($s -notmatch '-?\d[\d,]*') { return $null }; $w = $Matches[0]; $after = $s.Substring($s.IndexOf($w) + $w.Length); $dec = if ($after -match '^\.(\d+)') { $Matches[1] }; $g = $w -split ','; $d = $g[0]; $ok = $true; foreach ($x in $g[1..($g.Count - 1)]) { if ($g.Count -lt 2) { break }; if ($x.Length -ne 3) { $ok = $false; break }; $d += $x }; if ($ok -and $dec) { [double]::Parse("$d.$dec", $inv) } else { [double]$d } }
function Dur([double]$s) { $d = [math]::Floor($s / 86400); $h = [math]::Floor(($s % 86400) / 3600); $m = [math]::Floor(($s % 3600) / 60); if ($d) { '{0} day(s) {1} h {2:00} min' -f $d, $h, $m } elseif ($h) { '{0} h {1:00} min' -f $h, $m } else { '{0} min {1} s' -f $m, [math]::Floor($s % 60) } }
function R2([double]$n) { [math]::Floor($n * 100 + 0.5) / 100 }
$excl = @(($E.EXCL -split '[\r\n,]+') | ForEach-Object { $_.Trim() } | Where-Object { $_ })
function Excluded { foreach ($t in $args) { if (-not $t) { continue }; foreach ($p in $excl) { if ($t -like $p) { return $true } } }; $false }
$state = @{}; if (Test-Path $E.STATE) { foreach ($l in Get-Content $E.STATE) { $k, $v = $l -split ' ', 2; if ($k) { $state[$k] = $v } } }
function SSave { Set-Content $E.STATE @($state.Keys | Sort-Object | ForEach-Object { "$_ $($state[$_])" }) }
function Missing($r) { if (-not $r) { return 'No response' }; if ($r[2] -match '^No Such (Object|Instance)|^No more variables') { return $r[2] }; $null }
function Under($base, $rows) { foreach ($x in $rows) { if ($x[0].StartsWith("$base.")) { , @($x[0].Substring($base.Length + 1), $x[0], $x[1], $x[2]) } } }
function Cols($base, $rows) { $c = @{}; foreach ($u in (Under $base $rows)) { $col, $idx = $u[0] -split '\.', 2; if ($idx) { if (-not $c[$col]) { $c[$col] = @{} }; $c[$col][$idx] = @($u[2], $u[3]) } }; $c }
function CNum($x) { if (-not $x) { return 0 }; $n = Numeric $x[0] $x[1]; if ($null -eq $n) { 0 } else { $n } }
function CTxt($x) { if ($x) { Txt $x[0] $x[1] } else { '' } }
$scale = if ($E.SCALE) { [double]::Parse($E.SCALE, $inv) } else { 1 }; $unit = $E.UNIT
$rows = Rows $main; $status = 'UP'; $val = $null; $msg = ''
$res = & { :judge do {
function Out($s, $v, $m) { , @($s, $v, $m); break judge }
if ($E.MODE -eq 'preset') {
  switch ($E.PRESET) {
    'hr_cpu' { $l = @(Under '1.3.6.1.2.1.25.3.3.1.2' $rows | Where-Object { -not (Excluded $_[0]) } | ForEach-Object { CNum @($_[2], $_[3]) }); if (-not $l) { Out 'WARN' $null "Device doesn't expose hrProcessorLoad" }; $a = ($l | Measure-Object -Average).Average; $val = [math]::Floor($a * 10 + 0.5) / 10; $msg = 'CPU {0:0.0}% across {1} core(s)' -f $a, $l.Count }
    { $_ -in 'hr_memory', 'hr_storage' } { $c = Cols '1.3.6.1.2.1.25.2.3.1' $rows; $f = $E.INSTANCE.ToLower(); $d = @()
      foreach ($i in ($c['2'].Keys | Sort-Object { [int]($_ -split '\.')[0] })) { $type = (CTxt $c['2'][$i]).TrimStart('.')
        if ($E.PRESET -eq 'hr_memory') { if ($type -ne '1.3.6.1.2.1.25.2.1.2') { continue }; $s = CNum $c['5'][$i]; $u = CNum $c['6'][$i]; if ($s -gt 0) { $val = [math]::Floor($u / $s * 1000 + 0.5) / 10; $msg = 'Memory {0:0.0}% used' -f ($u / $s * 100); break } }
        else { if ($type -ne '1.3.6.1.2.1.25.2.1.4') { continue }; $n = CTxt $c['3'][$i]; if ($f -and -not $n.ToLower().Contains($f)) { continue }; if (Excluded $i $n) { continue }; $s = CNum $c['5'][$i]; if ($s -gt 0) { $d += , @($n, ([math]::Floor((CNum $c['6'][$i]) / $s * 1000 + 0.5) / 10)) } } }
      if ($E.PRESET -eq 'hr_memory') { if ($null -eq $val) { Out 'WARN' $null "Device doesn't expose hrStorageRam" } } else { if (-not $d) { Out 'WARN' $null 'No matching fixed disks in hrStorageTable' }; $t = $d | Sort-Object { $_[1] } -Descending | Select-Object -First 1; $val = $t[1]; $msg = "$($t[0]) $($t[1])% used" } }
    'printer_supplies' { $c = Cols '1.3.6.1.2.1.43.11.1.1' $rows; $k = @(); foreach ($i in $c['6'].Keys) { $n = CTxt $c['6'][$i]; if (Excluded $i $n) { continue }; $mx = CNum $c['8'][$i]; $lv = CNum $c['9'][$i]; if ($mx -gt 0 -and $lv -ge 0) { $k += , @($n, [math]::Floor($lv / $mx * 100 + 0.5)) } }
      if (-not $k) { Out 'WARN' $null 'Printer reports no measurable supply levels' }; $l = $k | Sort-Object { $_[1] } | Select-Object -First 1; $val = $l[1]; $msg = "Lowest supply: $($l[0]) $($l[1])%" }
    'printer_status' { $bits = @(@('low paper', 'WARN'), @('no paper', 'DOWN'), @('low toner', 'WARN'), @('no toner', 'DOWN'), @('door open', 'DOWN'), @('jammed', 'DOWN'), @('offline', 'DOWN'), @('service requested', 'DOWN'), @('input tray missing', 'DOWN'), @('output tray missing', 'DOWN'), @('marker supply missing', 'DOWN'), @('output tray nearly full', 'WARN'), @('output tray full', 'DOWN'), @('input tray empty', 'WARN'), @('overdue preventive maintenance', 'WARN'))
      $err = @(Under '1.3.6.1.2.1.25.3.5.1.2' $rows); $ps = @(Under '1.3.6.1.2.1.25.3.5.1.1' $rows); $al = Cols '1.3.6.1.2.1.43.18.1.1' $rows
      if (-not $err -and -not $ps -and -not $al.Count) { Out 'WARN' $null "Device doesn't expose the Printer MIB / hrPrinterTable" }
      $crit = @(); $warn = @(); $count = 0; foreach ($e in $err) { $b = @([regex]::Matches($e[3], '[0-9A-Fa-f]{2}') | ForEach-Object { [Convert]::ToByte($_.Value, 16) }); for ($bit = 0; $bit -lt $bits.Count; $bit++) { $byte = if ([math]::Floor($bit / 8) -lt $b.Count) { $b[[math]::Floor($bit / 8)] } else { 0 }; if (($byte -band (0x80 -shr ($bit % 8))) -and -not (Excluded $bits[$bit][0])) { $count++; if ($bits[$bit][1] -eq 'DOWN') { $crit += $bits[$bit][0] } else { $warn += $bits[$bit][0] } } } }
      $ca = @(); $wa = @(); if ($al['2']) { foreach ($i in $al['2'].Keys) { $d = CTxt $al['8'][$i]; if (Excluded $i $d) { continue }; $count++; $lv = CNum $al['2'][$i]; if ($lv -eq 3 -and $d) { $ca += $d }; if ($lv -eq 4 -or $lv -eq 5) { $wa += $d } } }
      $names = @{ 1 = 'other'; 2 = 'unknown'; 3 = 'idle'; 4 = 'printing'; 5 = 'warming up' }; $st = if ($ps) { $names[[int](CNum @($ps[0][2], $ps[0][3]))] }; if (-not $st) { $st = 'unknown' }
      $status = if ($crit -or $ca) { 'DOWN' } elseif ($warn -or $wa) { 'WARN' } else { 'UP' }; $parts = @($crit + $ca + $warn + $wa | Where-Object { $_ } | Select-Object -Unique)
      $val = $count; $msg = if ($parts) { "$($st): " +(($parts | Select-Object -First 4) -join '; ') } else { "Printer $st, no errors" } }
    'printer_jobs' { $c = Cols '1.3.6.1.4.1.2699.1.1.1.3.1.1' $rows; if (-not $c['2']) { Out 'WARN' $null "Printer doesn't expose the Job Monitoring MIB (RFC 2707) - use the printer status template instead" }
      $seen = @(([string]$state.failed) -split ' ' | Where-Object { $_ }); $first = -not $state.ContainsKey('failed'); $active = 0; $failed = @()
      foreach ($i in ($c['2'].Keys | Sort-Object)) { $s = CNum $c['2'][$i]; if ($s -ge 3 -and $s -le 6) { $active++ }; if ($s -eq 8 -or $s -eq 6 -or ($E.CANCELED -and $s -eq 7)) { $failed += , @($i, $(if ($s -eq 8) { 'aborted' } elseif ($s -eq 6) { 'stopped' } else { 'canceled' }), (CTxt $c['9'][$i])) } }
      $fresh = @(if (-not $first) { $failed | Where-Object { $seen -notcontains $_[0] } }); $state.failed = ($failed | ForEach-Object { $_[0] }) -join ' '
      if ($fresh) { $state.failedAt = $now; $state.lastFailure = ($fresh | ForEach-Object { "$($_[0]) $($_[1])" + $(if ($_[2]) { " ($($_[2]))" }) }) -join ', ' }
      $recent = $state.failedAt -and $now - [long]$state.failedAt -lt [int]$E.HOLD * 60000; SSave
      $status = if ($recent) { $E.SEV } else { 'UP' }; $val = $fresh.Count; $msg = if ($recent) { "Failed print job(s): $($state.lastFailure)" } else { "$active active job(s), no new failures" } }
    { $_ -in 'ups_battery', 'ups_runtime', 'ups_on_battery' } { $r0 = $rows[0]; if ($m = Missing $r0) { Out 'DOWN' $null $m }; $n = CNum @($r0[1], $r0[2])
      if ($E.PRESET -eq 'ups_battery') { $val = $n; $msg = "Battery $n%" } elseif ($E.PRESET -eq 'ups_runtime') { $val = $n; $msg = "$n min runtime remaining" }
      else { $s = @{ 1 = 'other'; 2 = 'none'; 3 = 'normal (utility)'; 4 = 'bypass'; 5 = 'battery'; 6 = 'booster'; 7 = 'reducer' }; $val = $n; $msg = "Output source: $(if ($s[[int]$n]) { $s[[int]$n] } else { $n })"; $status = if ($n -eq 5) { 'WARN' } elseif ($n -eq 2) { 'DOWN' } else { 'UP' } } }
    'uptime_reboot' { if ($m = Missing $rows[0]) { Out 'DOWN' $null $m }; $t = CNum @($rows[0][1], $rows[0][2]); $hrs = $t / 360000
      if ($state.ticks -and $t -lt [double]$state.ticks) { $state.rebootedAt = $now }; $state.ticks = $t; SSave
      if ($state.rebootedAt -and $now - [long]$state.rebootedAt -lt [int]$E.HOLD * 60000) { $status = 'WARN'; $val = $hrs; $msg = 'Device rebooted (up {0:0.00}h)' -f $hrs } else { $val = [math]::Floor($hrs * 10 + 0.5) / 10; $msg = if ($hrs -ge 48) { 'Up {0:0.0} days' -f ($hrs / 24) } else { 'Up {0:0.0} h' -f $hrs } } }
    'sensor_temp_max' { $c = Cols '1.3.6.1.2.1.99.1.1.1' $rows; $t = @(); foreach ($i in $c['1'].Keys) { if ((CNum $c['1'][$i]) -ne 8 -or (Excluded $i)) { continue }; $t += (CNum $c['4'][$i]) * [math]::Pow(10, ((CNum $c['2'][$i]) - 9) * 3) / [math]::Pow(10, (CNum $c['3'][$i])) }
      if (-not $t) { Out 'WARN' $null 'Device exposes no ENTITY-SENSOR temperatures' }; $m = ($t | Measure-Object -Maximum).Maximum; $val = [math]::Floor($m * 10 + 0.5) / 10; $msg = 'Hottest sensor {0:0.0} C of {1}' -f $m, $t.Count }
    default { Out 'WARN' $null "Unknown SNMP preset: $($E.PRESET)" }
  }
} elseif ($E.MODE -eq 'walk') {
  $base = $E.BASE; $r = @(Under $base $rows); if (-not $r) { Out 'DOWN' $null "Nothing under $base" }
  $p = @($r | Where-Object { (-not $E.IDXF -or $_[0] -cmatch $E.IDXF) -and -not (Excluded $_[0] (Txt $_[2] $_[3])) })
  $prevAt = $state.at; $el = if ($prevAt) { ($now - [long]$prevAt) / 1000 } else { 0 }; $n = @(); $ns = @{}
  foreach ($x in $p) { $v = Numeric $x[2] $x[3]; if ($null -eq $v -and $E.VT -eq 'text_number' -and $x[2] -like '*STRING') { $v = NumInText (Txt $x[2] $x[3]) }; if ($null -eq $v) { continue }; if ($E.VT -eq 'timeticks' -and $x[2] -ne 'Opaque') { $v = $v / 100 }
    if ($E.RATE) { $ns["row.$($x[0])"] = $v; $pr = $state["row.$($x[0])"]; if ($null -ne $pr -and $el -gt 0 -and $v -ge [double]$pr) { $n += ($v - [double]$pr) / $el * $scale } } else { $n += $v * $scale } }
  if ($E.RATE) { $state = $ns; $state.at = $now; SSave }
  if ($E.HOW -eq 'count') { $val = $p.Count; $msg = "$($p.Count) value(s) under $base" }
  elseif (-not $n) { if ($E.RATE -and -not $prevAt) { Out 'SKIP' $null 'Collecting a baseline for the rate' }; Out 'WARN' $null "No numeric values under $base" }
  else { $m = $n | Measure-Object -Sum -Average -Minimum -Maximum; $val = switch ($E.HOW) { 'sum' { $m.Sum } 'min' { $m.Minimum } 'max' { $m.Maximum } default { $m.Average } }; $msg = "$(if ($E.HOW -eq 'avg') { 'average' } else { $E.HOW }) of $($n.Count) row(s): $(R2 $val)$unit" }
} elseif ($E.MODE -eq 'get') {
  $r0 = $rows[0]; if ($m = Missing $r0) { Out 'DOWN' $null $(if ($r0 -and $r0[2] -match '^No Such') { "$($r0[2]) - the device answered but has no value at $($E.BASE). Check the OID (single values usually end in .0)." } else { $m }) }
  $t = $r0[1]; $text = Txt $t $r0[2]; $direct = Numeric $t $r0[2]; $tr = $text.Trim(); $tn = if ($tr -match '^-?(\d+\.?\d*|\.\d+)$') { [double]::Parse($tr, $inv) }; $vt = if ($E.VT) { $E.VT } else { 'auto' }; $n = $null; $stt = $null
  switch ($vt) {
    'text' { }
    'text_number' { $n = if ($null -ne $direct) { $direct } else { NumInText $text }; if ($null -eq $n) { Out 'WARN' $null "No number in the value: $text" } }
    'timeticks' { $n = if ($null -ne $direct) { $direct } else { $tn }; if ($null -eq $n) { Out 'WARN' $null "Not a time-ticks value: $text" }; $n = $n / 100; $text = Dur $n }
    'number' { $n = if ($null -ne $direct) { $direct } else { $tn }; if ($null -eq $n) { Out 'WARN' $null "Returned a non-numeric value ($t): $text" } }
    'state' { $n = if ($null -ne $direct) { $direct } else { $tn }; $map = @(); foreach ($l in ($E.STATES -split '\r?\n' | ForEach-Object { $_.Trim() } | Where-Object { $_ })) { if ($l -notmatch '^(.+?)\s*=\s*(up|warn|down)\b\s*(.*)$') { Out 'WARN' $null "State map line isn't ""value = up|warn|down label"": $l" }; $map += , @($Matches[1].Trim(), $Matches[2].ToUpper(), $Matches[3]) }
      if (-not $map) { Out 'WARN' $null 'List the states (one per line, e.g. 1 = up running)' }; $hit = $map | Where-Object { $_[0] -eq $tr -or ($null -ne $direct -and $_[0] -match '^-?[\d.]+$' -and [double]::Parse($_[0], $inv) -eq $direct) } | Select-Object -First 1
      $stt = if ($hit) { @($hit[1], $(if ($hit[2]) { $hit[2] } else { $text })) } else { @($(if ($E.UNMAPPED) { $E.UNMAPPED.ToUpper() } else { 'WARN' }), "unlisted value $text") } }
    default { $n = if ($null -ne $direct) { $direct } else { $tn } }
  }
  if ($stt) { $status = $stt[0]; $val = $n; $msg = $stt[1] + $(if ($null -ne $n -and $stt[1] -ne $text) { " ($text)" }) }
  else { $rule = $null; if ($E.EXPECT) { $x = $E.EXPECT; $how = if ($E.TM) { $E.TM } else { 'contains' }; $ok = switch ($how) { 'regex' { $text -cmatch $x } 'equals' { $text.Trim() -ceq $x.Trim() } 'not_contains' { -not $text.Contains($x) } default { $text.Contains($x) } }
      $w = @{ contains = "doesn't contain"; equals = "isn't"; not_contains = 'contains'; regex = "doesn't match" }; $rule = if ($ok) { @('UP', '') } else { @($(if ($E.TS -eq 'warn') { 'WARN' } else { 'DOWN' }), " ($($w[$how]) ""$x"")") } }
    if ($null -eq $n -or $rule) { $status = if ($rule) { $rule[0] } else { 'UP' }; $val = if ($null -ne $n) { $n * $scale }; $msg = $(if ($text) { $text } else { '(empty)' }) + $(if ($rule -and $rule[0] -ne 'UP') { $rule[1] }) }
    else { if ($E.RATE) { $pr = $state.raw; $pa = $state.at; $state = @{ raw = $n; at = $now }; SSave; if ($null -eq $pr -or $null -eq $pa) { Out 'SKIP' $null 'Collecting a baseline for the rate' }
        $d = $n - [double]$pr; if ($d -lt 0) { if ($t -ne 'Counter32' -or [double]$pr -le [math]::Pow(2, 31)) { Out 'SKIP' $null 'The counter went down (device restarted?) - collecting a new baseline' }; $d = $n + [math]::Pow(2, 32) - [double]$pr }; $n = $d / (($now - [long]$pa) / 1000) }
      $val = $n * $scale; $msg = if ($vt -eq 'timeticks' -and -not $E.RATE -and $scale -eq 1) { Dur $val } else { "$(R2 $val)$unit" } } }
}
if (Get-Command X-Calc -ErrorAction SilentlyContinue) {
  $v = @{}; if ($E.HASMAIN) { if ($null -eq $val) { Out $status $null $msg }; $v.value = $val }
  if ($E.ContainsKey('REF')) { $rv = 0.0; if (-not [double]::TryParse([string]$E.REF, [Globalization.NumberStyles]::Float, $inv, [ref]$rv)) { Out 'UNKNOWN' $null 'The referenced check has no value yet' }; $v.ref = $rv }
  $ex = Rows $extra; $names = @($E.XNAMES -split ' ' | Where-Object { $_ }); $rates = @($E.XRATES -split ' '); $base = $false
  for ($i = 0; $i -lt $names.Count; $i++) { $r = if ($i -lt $ex.Count) { $ex[$i] }; if ($m = Missing $r) { Out 'DOWN' $null "$($names[$i]): $m" }; $n = Numeric $r[1] $r[2]; if ($null -eq $n) { Out 'DOWN' $null "$($names[$i]) isn't a number: $(Txt $r[1] $r[2])" }
    if ($rates[$i] -ne '1') { $v[$names[$i]] = $n; continue }; $prev = ([string]$state["x.$($names[$i])"]) -split ' '; $state["x.$($names[$i])"] = "$n $now"
    if ($prev.Count -lt 2 -or $n -lt [double]$prev[0] -or $now -le [long]$prev[1]) { $base = $true } else { $v[$names[$i]] = ($n - [double]$prev[0]) / (($now - [long]$prev[1]) / 1000) } }
  if ($names) { SSave }; if ($base) { Out 'SKIP' $null 'Collecting a baseline for the rate' }
  try { $c = X-Calc $v } catch { Out 'WARN' $null "Calculation failed: $($_.Exception.Message)" }
  if ([double]::IsNaN($c) -or [double]::IsInfinity($c)) { Out 'WARN' $null "Calculation failed: the result isn't a finite number" }
  $val = $c; $msg = "$(R2 $c)$unit (" + (($v.Keys | Sort-Object | ForEach-Object { "$_=$(R2 $v[$_])" }) -join ', ') + ')'
}
Out $status $val $msg
} while ($false) }
`.split("\n");

// ---- SNMP interfaces (probes/snmp.ts probeSnmpInterfaces) ---------------------------------

const PERL_IFACES = String.raw`
use strict; use POSIX (); require Time::HiRes; my %E = %ENV; my $now = int(Time::HiRes::time() * 1000);
my (%t, %x); open(my $h, "<", $E{MAIN}) or die; while (my $l = <$h>) { $l =~ s/\r?\n$//; next unless $l =~ /^\.?1\.3\.6\.1\.2\.1\.(2\.2\.1|31\.1\.1\.1)\.(\d+)\.(\d+) = (?:([A-Za-z0-9-]+): ?)?(.*)$/; my ($tbl, $col, $idx, $ty, $v) = ($1, $2, $3, $4 // "", $5); $v =~ s/^"//; $v =~ s/"$//; $v = $1 if $ty ne "STRING" && $v =~ /^(-?\d+)/; ($tbl eq "2.2.1" ? \%t : \%x)->{$col}{$idx} = $v }
my %s; if (open(my $f, "<", $E{STATE})) { while (<$f>) { chomp; my ($k, @v) = split / /; $s{$k} = [@v] } }
my $prevAt = $s{at} ? $s{at}[0] : undef; my $el = $prevAt ? ($now - $prevAt) / 1000 : 0;
sub glob_re { my $p = quotemeta shift; $p =~ s/\\\*/.*/g; $p =~ s/\\\?/./g; qr/^$p$/i } my @ex = map { glob_re($_) } grep { length } map { s/^\s+|\s+$//gr } split /[\r\n,]+/, ($E{EXCL} // "");
sub ex { my $n = shift; return 0 unless length $n; for (@ex) { return 1 if $n =~ $_ } 0 }
my $re = length($E{FILTER} // "") ? qr/$E{FILTER}/i : undef; my (@rows, %c);
for my $i (sort { $a <=> $b } keys %{ $t{2} || {} }) {
  my $d = $t{2}{$i}; my $n = length($x{1}{$i} // "") ? $x{1}{$i} : $d; my $al = $x{18}{$i} // "";
  next if $re && $n !~ $re && $d !~ $re && $al !~ $re; next if ex($n) || ex($d) || ex($al);
  my $in = $x{6}{$i} // $t{10}{$i} // 0; my $out = $x{10}{$i} // $t{16}{$i} // 0; my $err = ($t{14}{$i} // 0) + ($t{20}{$i} // 0); my $disc = ($t{13}{$i} // 0) + ($t{19}{$i} // 0);
  $c{$i} = [$in, $out, $err, $disc]; my $hs = $x{15}{$i} // 0; my $sp = $hs > 0 ? $hs : ($t{5}{$i} // 0) / 1e6; my $p = $s{"if.$i"};
  my $rate = sub { my ($a, $j) = @_; ($p && $el > 0 && defined $p->[$j] && $a >= $p->[$j]) ? ($a - $p->[$j]) / $el : undef };
  my ($ib, $ob) = ($rate->($in, 0), $rate->($out, 1)); my ($im, $om) = (defined $ib ? $ib * 8 / 1e6 : undef, defined $ob ? $ob * 8 / 1e6 : undef);
  my $u = ($sp > 0 && defined $im && defined $om) ? POSIX::floor(($im > $om ? $im : $om) / $sp * 1000 + 0.5) / 10 : undef;
  push @rows, { name => $n, admin => $t{7}{$i} // 0, oper => $t{8}{$i} // 0, util => $u, errs => ($rate->($err, 2) // 0) + ($rate->($disc, 3) // 0) } }
if (open(my $f, ">", $E{STATE})) { print $f "at $now\n"; print $f "if.$_ @{ $c{$_} }\n" for keys %c }
sub out { my ($st, $v, $m) = @_; $m =~ s/[\r\n]+/ /g; print join("|", $st, $v // "", $m), "\n"; exit 0 }
out("WARN", undef, length($E{FILTER} // "") ? "No interfaces match /$E{FILTER}/" : "Device returned no interfaces") unless @rows;
my ($st, @pr) = ("UP"); my $raise = sub { push @pr, $_[1]; $st = "DOWN" if $_[0] eq "DOWN"; $st = "WARN" if $_[0] eq "WARN" && $st eq "UP" };
if ($E{OPERDOWN}) { my @d = grep { $_->{admin} == 1 && $_->{oper} != 1 && $_->{oper} != 5 } @rows; $raise->($E{OPERSEV}, scalar(@d) . " port(s) down: " . join(", ", map { $_->{name} } @d[0 .. ($#d > 4 ? 4 : $#d)])) if @d }
my $mu = 0; for (@rows) { $mu = $_->{util} if defined $_->{util} && $_->{util} > $mu } my ($b) = grep { defined $_->{util} && $_->{util} == $mu } @rows; my $bn = $b ? $b->{name} : "";
if (length($E{UCRIT} // "") && $mu >= $E{UCRIT}) { $raise->("DOWN", "$bn at $mu% utilization") } elsif (length($E{UWARN} // "") && $mu >= $E{UWARN}) { $raise->("WARN", "$bn at $mu% utilization") }
my $me = 0; for (@rows) { $me = $_->{errs} if $_->{errs} > $me } $raise->("WARN", sprintf("Errors/discards at %.2f/s", $me)) if length($E{EWARN} // "") && $me >= $E{EWARN};
my $up = grep { $_->{oper} == 1 } @rows; out($st, $mu, @pr ? join("; ", @pr) : "$up/" . scalar(@rows) . " interfaces up, busiest $mu%");
`;

const PS_IFACES = String.raw`
$now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); $t = @{}; $x = @{}
foreach ($l in $main) { if ([string]$l -match '^\.?1\.3\.6\.1\.2\.1\.(2\.2\.1|31\.1\.1\.1)\.(\d+)\.(\d+) = (?:([A-Za-z0-9-]+): ?)?(.*)$') { $tbl = if ($Matches[1] -eq '2.2.1') { $t } else { $x }; $col = $Matches[2]; $idx = $Matches[3]; $ty = $Matches[4]; $v = $Matches[5] -replace '^"', '' -replace '"$', ''; if ($ty -ne 'STRING' -and $v -match '^(-?\d+)') { $v = [double]$Matches[1] }; if (-not $tbl[$col]) { $tbl[$col] = @{} }; $tbl[$col][$idx] = $v } }
$s = @{}; if (Test-Path $stateFile) { foreach ($l in Get-Content $stateFile) { $k, $v = $l -split ' ', 2; $s[$k] = @($v -split ' ' | ForEach-Object { [double]$_ }) } }
$prevAt = if ($s.at) { $s.at[0] }; $el = if ($prevAt) { ($now - $prevAt) / 1000 } else { 0 }
$excl = @(($exclude -split '[\r\n,]+') | ForEach-Object { $_.Trim() } | Where-Object { $_ }); function Ex($n) { if (-not $n) { return $false }; foreach ($p in $excl) { if ($n -like $p) { return $true } }; $false }
function G($tbl, $col, $i, $d = $null) { if ($tbl[$col] -and $null -ne $tbl[$col][$i]) { $tbl[$col][$i] } else { $d } }
$rows = @(); $c = @{}
foreach ($i in ($t['2'].Keys | Sort-Object { [int]$_ })) {
  $d = [string]$t['2'][$i]; $n = [string](G $x '1' $i); if (-not $n) { $n = $d }; $al = [string](G $x '18' $i '')
  if ($filter -and $n -notmatch $filter -and $d -notmatch $filter -and $al -notmatch $filter) { continue }; if ((Ex $n) -or (Ex $d) -or (Ex $al)) { continue }
  $in = [double](G $x '6' $i (G $t '10' $i 0)); $out = [double](G $x '10' $i (G $t '16' $i 0)); $err = [double](G $t '14' $i 0) + [double](G $t '20' $i 0); $disc = [double](G $t '13' $i 0) + [double](G $t '19' $i 0)
  $c[$i] = @($in, $out, $err, $disc); $hs = [double](G $x '15' $i 0); $sp = if ($hs -gt 0) { $hs } else { [double](G $t '5' $i 0) / 1e6 }; $p = $s["if.$i"]
  $rate = { param($a, $j) if ($p -and $el -gt 0 -and $a -ge $p[$j]) { ($a - $p[$j]) / $el } }
  $ib = & $rate $in 0; $ob = & $rate $out 1; $u = if ($sp -gt 0 -and $null -ne $ib -and $null -ne $ob) { [math]::Floor([math]::Max($ib, $ob) * 8 / 1e6 / $sp * 1000 + 0.5) / 10 }
  $e1 = & $rate $err 2; $e2 = & $rate $disc 3; $rows += [pscustomobject]@{ Name = $n; Admin = [double](G $t '7' $i 0); Oper = [double](G $t '8' $i 0); Util = $u; Errs = [double]$e1 + [double]$e2 }
}
Set-Content $stateFile (@("at $now") + @($c.Keys | ForEach-Object { "if.$_ $($c[$_] -join ' ')" }))
if (-not $rows) { Verdict 'WARN' $(if ($filter) { "No interfaces match /$filter/" } else { 'Device returned no interfaces' }) }
if ($operDown) { $down = @($rows | Where-Object { $_.Admin -eq 1 -and $_.Oper -ne 1 -and $_.Oper -ne 5 }); if ($down) { Bad $operSev "$($down.Count) port(s) down: $(($down | Select-Object -First 5).Name -join ', ')" } }
$mu = ($rows | ForEach-Object { if ($null -ne $_.Util) { $_.Util } else { 0 } } | Measure-Object -Maximum).Maximum; $busy = ($rows | Where-Object { $_.Util -eq $mu } | Select-Object -First 1).Name
if ($null -ne $uCrit -and $mu -ge $uCrit) { Bad 'DOWN' "$busy at $mu% utilization" } elseif ($null -ne $uWarn -and $mu -ge $uWarn) { Bad 'WARN' "$busy at $mu% utilization" }
$me = ($rows.Errs | Measure-Object -Maximum).Maximum; if ($null -ne $eWarn -and $me -ge $eWarn) { Bad 'WARN' ('Errors/discards at {0:0.00}/s' -f $me) }
$value = $mu; if ($LookseeRun.Status -eq 'UP') { Say "$(@($rows | Where-Object { $_.Oper -eq 1 }).Count)/$($rows.Count) interfaces up, busiest $mu%" }
`.split("\n");

function snmpInterfaces(c: Cfg): Recipe {
  const conn = connect(c);
  const st = stateName("snmp-if", str(c, "host"));
  const operSev = str(c, "operDownSeverity", "down") === "warn" ? "WARN" : "DOWN";
  const env: [string, string][] = [
    ["FILTER", str(c, "interfaceFilter")],
    ["EXCL", lines(c, "exclude", true).join("\n")],
    ["OPERDOWN", flag(c, "alertOnOperDown", true) ? "1" : ""],
    ["OPERSEV", operSev],
    ["UWARN", num(c, "utilWarnPercent") != null ? String(num(c, "utilWarnPercent")) : ""],
    ["UCRIT", num(c, "utilCriticalPercent") != null ? String(num(c, "utilCriticalPercent")) : ""],
    ["EWARN", num(c, "errorsWarnPerSec") != null ? String(num(c, "errorsWarnPerSec")) : ""],
  ];
  const n = (k: string) => (num(c, k) != null ? String(num(c, k)) : "$null");
  return {
    value: { unit: "%" },
    latency: true,
    secrets: conn.secrets,
    needs: NEEDS,
    notes: [...conn.notes, "Utilization and error rates compare with the previous run of this script on the same machine; the first run shows only which ports are up."],
    bash: [
      ...conn.bash,
      "start=$(now_ms)",
      'tmp=$(mktemp -d); trap \'rm -rf "$tmp" "${conf:-}"\' EXIT',
      "# The interface table (ifTable) and its 64-bit extension (ifXTable).",
      'snmpwalk "${snmp[@]}" "$target" 1.3.6.1.2.1.2.2.1 > "$tmp/main" 2>"$tmp/err" || verdict DOWN "$(cat "$tmp/err")"',
      'snmpwalk "${snmp[@]}" "$target" 1.3.6.1.2.1.31.1.1.1 >> "$tmp/main" 2>/dev/null',
      "latency_ms=$(( $(now_ms) - start ))",
      `res=$(${[...env.filter(([, v]) => v !== "").map(([k, v]) => `${k}=${sq(v)}`), `STATE="$(state_file ${sq(st)})"`, 'MAIN="$tmp/main"'].join(" ")} perl -e ${sq(PERL_IFACES)})`,
      "IFS='|' read -r st val why <<< \"$res\"",
      '[ -n "$val" ] && value=$val',
      'if [ "$st" = UP ]; then say "$why"; else bad "$st" "$why"; fi',
    ],
    ps: [
      ...conn.ps,
      "$sw = [Diagnostics.Stopwatch]::StartNew()",
      "# The interface table (ifTable) and its 64-bit extension (ifXTable).",
      "$main = @(Native snmpwalk.exe @snmp $target 1.3.6.1.2.1.2.2.1); if ($LASTEXITCODE) { Verdict 'DOWN' ($main | Out-String).Trim() }",
      "$main += @(NativeOut snmpwalk.exe @snmp $target 1.3.6.1.2.1.31.1.1.1)",
      "$latencyMs = $sw.ElapsedMilliseconds",
      ...(conn.secrets.length ? ["Remove-Item -Recurse -Force $conf; Remove-Item Env:SNMPCONFPATH"] : []),
      `$filter = ${pq(str(c, "interfaceFilter"))}  # Only interfaces matching (regex, case ignored)`,
      `$exclude = ${pq(lines(c, "exclude", true).join("\n"))}  # Exclude interfaces`,
      `$operDown = $${flag(c, "alertOnOperDown", true)}; $operSev = '${operSev}'  # Fail when an enabled port is down`,
      `$uWarn = ${n("utilWarnPercent")}; $uCrit = ${n("utilCriticalPercent")}; $eWarn = ${n("errorsWarnPerSec")}  # Utilization % and errors/s limits`,
      `$stateFile = State-File ${pq(st)}`,
      ...PS_IFACES,
    ],
  };
}

export const SNMP_RECIPES: Record<string, (c: Cfg) => Recipe> = {
  snmp: snmpValue,
  snmp_interfaces: snmpInterfaces,
};
