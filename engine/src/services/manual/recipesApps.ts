// "Run it by hand" recipes for the Databases & apps check types: databases
// (PostgreSQL, MySQL/MariaDB, SQL Server, Redis, MongoDB), Prometheus
// metrics, web server status pages and app integrations (Nextcloud, Home
// Assistant, Plex, Jellyfin, Pi-hole, any JSON API). Each mirrors the
// engine's probe (services/probes/services.ts probeDatabase, apps.ts) with
// the check's settings, using each product's own command-line client.
//
// Security: settings reach a script only through sq()/pq() (quoted so the
// shell takes them literally) or int()/num(). Passwords and tokens are
// asked for when the script runs and handed to the client through the
// environment variable it reads (PGPASSWORD, MYSQL_PWD, SQLCMDPASSWORD,
// REDISCLI_AUTH) or a curl config file — not its command line, where other
// users of the machine could read them in the process list.

import { type Cfg, type Recipe, type Secret, flag, int, lines, pq, sq, str } from "./script.js";
import { CURL_HEADER_BASH } from "./recipesNet.js";
import { jsonPathTokens, psJsonWalk } from "./recipesWeb.js";
import { own } from "../../lib/own.js";

const psList = (items: string[]) => `@(${items.map(pq).join(", ")})`;

// ---- Counter rates (probes/apps.ts counterRate) -------------------------------

/**
 * rate_of / Rate-Of NAME RAW: a counter turned into a per-second rate using
 * the previous run's reading, kept in a state file like the check's saved
 * state. Prints nothing on the first run or after the counter reset.
 */
const RATE_BASH = [
  "# rate_of NAME RAW: per-second rate since the previous run of this script (blank on the first run",
  "# or when the counter went down, e.g. after a restart). Readings are kept in a state file.",
  "rate_of() {",
  '  local f now prev at; f=$(state_file "$1"); now=$(now_ms); read -r prev at < "$f" 2>/dev/null; printf \'%s %s\\n\' "$2" "$now" > "$f"',
  '  [ -n "$prev" ] && ! below "$2" "$prev" && [ "$now" -gt "$at" ] && awk -v r="$2" -v p="$prev" -v n="$now" -v a="$at" \'BEGIN { printf "%.2f\\n", (r - p) / ((n - a) / 1000) }\'',
  "}",
];

const RATE_PS = [
  "# Rate-Of NAME RAW: per-second rate since the previous run of this script ($null on the first run",
  "# or when the counter went down, e.g. after a restart). Readings are kept in a state file.",
  "function Rate-Of([string]$Name, [double]$Raw) {",
  "  $f = State-File $Name; $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); $prev = if (Test-Path $f) { (Get-Content $f -Raw).Trim() -split ' ' }",
  "  Set-Content $f \"$Raw $now\"",
  "  if ($prev -and $Raw -ge [double]$prev[0] -and $now -gt [long]$prev[1]) { [math]::Round(($Raw - [double]$prev[0]) / (($now - [long]$prev[1]) / 1000), 2) }",
  "}",
];

/** A state-file name for a check setting: letters, digits, . _ - only. */
const stateName = (prefix: string, ...parts: string[]) => `${prefix}-${parts.join("-").replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80)}`;

// ---- Database (probes/services.ts probeDatabase) -------------------------------

type Engine = "postgres" | "mysql" | "mssql" | "redis" | "mongodb";
const DB_PORTS: Record<Engine, number> = { postgres: 5432, mysql: 3306, mssql: 1433, redis: 6379, mongodb: 27017 };

/** The SQL the engine runs for each metric (null = not available on that engine). */
function dbSql(engine: Engine, metric: string, c: Cfg): string | null {
  const q = str(c, "query", "SELECT 1");
  const long = Math.max(1, int(c, "longQuerySeconds", 60));
  const pg: Record<string, string> = {
    connect: q,
    query_value: q,
    connections_percent: "SELECT round(100.0 * (SELECT count(*) FROM pg_stat_activity) / current_setting('max_connections')::int, 2)",
    // On a replica: seconds since the last replayed transaction; on a
    // primary: the largest replay lag of its replicas.
    replication_lag_seconds: "SELECT COALESCE((SELECT CASE WHEN pg_is_in_recovery() THEN COALESCE(EXTRACT(EPOCH FROM now() - pg_last_xact_replay_timestamp()), 0) END), (SELECT COALESCE(max(EXTRACT(EPOCH FROM replay_lag)), 0) FROM pg_stat_replication))",
    database_size_mb: "SELECT pg_database_size(current_database()) / 1048576.0",
    long_queries: `SELECT count(*) FROM pg_stat_activity WHERE state <> 'idle' AND pid <> pg_backend_pid() AND now() - query_start > interval '${long} seconds'`,
  };
  const my: Record<string, string> = {
    connect: q,
    query_value: q,
    database_size_mb: `SELECT COALESCE(SUM(data_length + index_length), 0) / 1048576 FROM information_schema.tables${str(c, "database") ? " WHERE table_schema = DATABASE()" : ""}`,
    long_queries: `SELECT COUNT(*) FROM information_schema.processlist WHERE command NOT IN ('Sleep','Daemon','Binlog Dump') AND time > ${long}`,
  };
  const ms: Record<string, string> = {
    connect: q,
    query_value: q,
    connections_percent: "SELECT CAST(COUNT(*) * 100.0 / @@MAX_CONNECTIONS AS float) FROM sys.dm_exec_sessions",
    database_size_mb: "SELECT SUM(CAST(size AS bigint)) * 8 / 1024.0 FROM sys.database_files",
    long_queries: `SELECT COUNT(*) FROM sys.dm_exec_requests WHERE session_id <> @@SPID AND total_elapsed_time > ${long * 1000}`,
    replication_lag_seconds: "SELECT MAX(DATEDIFF(second, last_commit_time, GETDATE())) FROM sys.dm_hadr_database_replica_states",
  };
  const table = engine === "postgres" ? pg : engine === "mysql" ? my : engine === "mssql" ? ms : {};
  return own(table, metric) ?? null;
}

function database(c: Cfg): Recipe {
  const engine = (own(DB_PORTS, str(c, "engine", "postgres")) ? str(c, "engine", "postgres") : "postgres") as Engine;
  const metric = str(c, "metric", "connect");
  const host = str(c, "host");
  const port = int(c, "port", own(DB_PORTS, engine)!, 1, 65535);
  const user = str(c, "username");
  const db = str(c, "database");
  const tls = engine === "mssql" ? flag(c, "tls", true) : flag(c, "tls");
  const insecure = engine === "mssql" ? flag(c, "insecureSkipVerify", true) : flag(c, "insecureSkipVerify");
  const isConnect = metric === "connect";
  const pw: Secret = { env: "LOOKSEE_DB_PASSWORD", ps: "dbPassword", prompt: `Database password${user ? ` for ${user}` : ""}`.slice(0, 80) };
  const head = (b: boolean) =>
    b
      ? [`target=${sq(host)}  # Address`, `port=${port}  # Port`, `user=${sq(user)}  # Username`, `db=${sq(db)}  # Database`, `# What to check: ${metric}`]
      : [`$target = ${pq(host)}  # Address`, `$port = ${port}  # Port`, `$user = ${pq(user)}  # Username`, `$db = ${pq(db)}  # Database`, `# What to check: ${metric}`];
  // The common ending: "connect" just needs the query to succeed; every
  // other metric needs a number (no number = warn, like the engine).
  const finishB = (label: string) =>
    isConnect
      ? ['say "Connected and query succeeded"']
      : [
          `[ -n "$out" ] && printf '%s' "$out" | grep -Eq '^-?[0-9.]+([eE][-+]?[0-9]+)?$' || verdict WARN ${sq(`${label} isn't available on this server`)}`,
          `value=$out; say "${metric.replace(/_/g, " ")}: $value"`,
        ];
  const finishP = (label: string) =>
    isConnect
      ? ["Say 'Connected and query succeeded'"]
      : [
          "$n = 0.0; if (-not [double]::TryParse(\"$out\".Trim(), [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$n)) { Verdict 'WARN' " + pq(`${label} isn't available on this server`) + " }",
          `$value = $n; Say "${metric.replace(/_/g, " ")}: $value"`,
        ];
  const timed = (b: boolean, cmd: string) => (b ? ["start=$(now_ms)", `${cmd}; latency_ms=$(( $(now_ms) - start ))`] : ["$sw = [Diagnostics.Stopwatch]::StartNew()", `${cmd}; $latencyMs = $sw.ElapsedMilliseconds`]);
  const unavailable = (why: string): Recipe => ({ bash: [`verdict WARN ${sq(why)}`], ps: [`Verdict 'WARN' ${pq(why)}`] });

  if (engine === "postgres") {
    const sql = dbSql(engine, metric, c);
    if (!sql) return unavailable(`${metric} isn't available for PostgreSQL`);
    // libpq connection settings: sslmode verify-full checks the certificate
    // and name against the system's trusted roots (sslrootcert=system,
    // psql 16+); require encrypts without checking; disable = no TLS, which
    // is what the engine does when Use TLS is off.
    const ssl = tls ? (insecure ? "sslmode=require" : "sslmode=verify-full sslrootcert=system") : "sslmode=disable";
    const conn = (b: boolean) => (b ? `"host=$target port=$port user=$user dbname=\${db:-postgres} connect_timeout=8 ${ssl}"` : `"host=$target port=$port user=$user dbname=$(if ($db) { $db } else { 'postgres' }) connect_timeout=8 ${ssl}"`);
    return {
      value: {},
      latency: true,
      secrets: [pw],
      needs: { linux: "psql (postgresql-client)", macos: "psql (brew install libpq)", windows: "psql.exe (PostgreSQL's command-line tools)" },
      notes: ["Names with spaces or quotes in the address, user or database need quoting in the connection string; edit the script if yours do."],
      bash: [
        ...head(true),
        `sql=${sq(sql)}`,
        "# psql reads the password from PGPASSWORD; -tA prints just the first value; statements stop after 10 s like the check.",
        ...timed(true, `out=$(PGPASSWORD="$LOOKSEE_DB_PASSWORD" PGOPTIONS='-c statement_timeout=10000' psql ${conn(true)} -X -tA -v ON_ERROR_STOP=1 -c "$sql" 2>&1) || verdict DOWN "$out"`),
        "out=$(printf '%s\\n' \"$out\" | head -n 1 | cut -d'|' -f1)",
        ...finishB(metric),
      ],
      ps: [
        ...head(false),
        `$sql = ${pq(sql)}`,
        "# psql reads the password from PGPASSWORD; -tA prints just the first value; statements stop after 10 s like the check.",
        "$env:PGPASSWORD = $dbPassword; $env:PGOPTIONS = '-c statement_timeout=10000'",
        ...timed(false, `$out = Native psql.exe ${conn(false)} -X -tA -v ON_ERROR_STOP=1 -c $sql | Out-String; $ok = $LASTEXITCODE -eq 0`),
        "Remove-Item Env:PGPASSWORD, Env:PGOPTIONS",
        "if (-not $ok) { Verdict 'DOWN' $out.Trim() }",
        "$out = (($out.Trim() -split \"`r?`n\")[0] -split '\\|')[0]",
        ...finishP(metric),
      ],
    };
  }

  if (engine === "mysql") {
    // MySQL client options: --ssl-mode VERIFY_IDENTITY checks the
    // certificate and name, REQUIRED encrypts without checking, DISABLED =
    // no TLS (the engine's default). MariaDB's client spells these --ssl /
    // --ssl-verify-server-cert instead.
    const ssl = tls ? (insecure ? "--ssl-mode=REQUIRED" : "--ssl-mode=VERIFY_IDENTITY") : "--ssl-mode=DISABLED";
    const base = `--connect-timeout=8 ${ssl} -N -B`;
    const run = (b: boolean, sql: string) =>
      b ? `MYSQL_PWD="$LOOKSEE_DB_PASSWORD" mysql -h "$target" -P "$port" -u "$user" \${db:+-D "$db"} ${base} -e ${sq(sql)}` : `Native mysql.exe -h $target -P $port -u $user $(if ($db) { '-D', $db }) ${base} -e ${pq(sql)}`;
    let bodyB: string[];
    let bodyP: string[];
    if (metric === "connections_percent") {
      bodyB = [
        "# Threads_connected as a % of max_connections.",
        ...timed(true, `out=$(${run(true, "SHOW GLOBAL STATUS LIKE 'Threads_connected'; SELECT @@max_connections")} 2>&1) || verdict DOWN "$out"`),
        "out=$(printf '%s\\n' \"$out\" | awk -F'\\t' 'NR == 1 { c = $2 } NR == 2 { m = $1 } END { if (m > 0) printf \"%.2f\", c * 100 / m }')",
      ];
      bodyP = ["# Threads_connected as a % of max_connections.", ...timed(false, `$rows = ${run(false, "SHOW GLOBAL STATUS LIKE 'Threads_connected'; SELECT @@max_connections")}; $ok = $LASTEXITCODE -eq 0`), "if (-not $ok) { Verdict 'DOWN' ($rows | Out-String).Trim() }", "$out = [math]::Round([double](($rows[0] -split \"`t\")[1]) * 100 / [double]$rows[1], 2)"];
    } else if (metric === "replication_lag_seconds") {
      bodyB = [
        "# Seconds_Behind_Source from SHOW REPLICA STATUS (SHOW SLAVE STATUS on older servers).",
        ...timed(true, `out=$(${run(true, "SHOW REPLICA STATUS\\G").replace(" -N -B", "")} 2>/dev/null || ${run(true, "SHOW SLAVE STATUS\\G").replace(" -N -B", "")} 2>&1) || verdict DOWN "$out"`),
        '[ -n "$out" ] || verdict WARN "Not a replica"',
        "out=$(printf '%s\\n' \"$out\" | sed -n 's/^ *Seconds_Behind_\\(Source\\|Master\\): *//p')",
        '[ "$out" != NULL ] || verdict WARN "Replication is not running"',
      ];
      bodyP = [
        "# Seconds_Behind_Source from SHOW REPLICA STATUS (SHOW SLAVE STATUS on older servers).",
        ...timed(false, `$rows = ${run(false, "SHOW REPLICA STATUS\\G").replace(" -N -B", "")}; if ($LASTEXITCODE) { $rows = ${run(false, "SHOW SLAVE STATUS\\G").replace(" -N -B", "")} }; $ok = $LASTEXITCODE -eq 0`),
        "if (-not $ok) { Verdict 'DOWN' ($rows | Out-String).Trim() }",
        "if (-not $rows) { Verdict 'WARN' 'Not a replica' }",
        "$out = ($rows | Where-Object { $_ -match '^\\s*Seconds_Behind_(Source|Master):\\s*(.*)$' } | ForEach-Object { $Matches[2] }) | Select-Object -First 1",
        "if ($out -eq 'NULL') { Verdict 'WARN' 'Replication is not running' }",
      ];
    } else {
      const sql = dbSql(engine, metric, c);
      if (!sql) return unavailable(`${metric} isn't available for MySQL / MariaDB`);
      bodyB = [`sql=${sq(sql)}`, ...timed(true, `out=$(MYSQL_PWD="$LOOKSEE_DB_PASSWORD" mysql -h "$target" -P "$port" -u "$user" \${db:+-D "$db"} ${base} -e "$sql" 2>&1) || verdict DOWN "$out"`), "out=$(printf '%s\\n' \"$out\" | grep -v '^mysql: \\[Warning\\]' | head -n 1 | cut -f1)"];
      bodyP = [`$sql = ${pq(sql)}`, ...timed(false, `$rows = Native mysql.exe -h $target -P $port -u $user $(if ($db) { '-D', $db }) ${base} -e $sql; $ok = $LASTEXITCODE -eq 0`), "if (-not $ok) { Verdict 'DOWN' ($rows | Out-String).Trim() }", "$out = ((@($rows | Where-Object { $_ -notmatch '^mysql: \\[Warning\\]' })[0]) -split \"`t\")[0]"];
    }
    return {
      value: {},
      latency: true,
      secrets: [pw],
      needs: { linux: "mysql or mariadb client", macos: "mysql-client (brew install mysql-client)", windows: "mysql.exe (MySQL Shell / Server command-line tools)" },
      notes: ["The password is passed in MYSQL_PWD, so the client may print a warning about it — harmless here."],
      bash: [...head(true), "# The mysql client reads the password from MYSQL_PWD; -N -B prints bare values.", ...bodyB, ...finishB(metric)],
      ps: [...head(false), "# The mysql client reads the password from MYSQL_PWD; -N -B prints bare values.", "$env:MYSQL_PWD = $dbPassword", ...bodyP, "Remove-Item Env:MYSQL_PWD", ...finishP(metric)],
    };
  }

  if (engine === "mssql") {
    const sql = dbSql(engine, metric, c);
    if (!sql) return unavailable(`${metric} isn't available for SQL Server`);
    // sqlcmd: -N encrypts (the engine's default for SQL Server), -C trusts
    // the server's certificate without checking it (also the engine's
    // default, since most SQL Servers use a self-signed one).
    const opts = `${tls ? " -N" : ""}${tls && insecure ? " -C" : ""} -l 8 -t 10 -h -1 -W -b`;
    return {
      value: {},
      latency: true,
      secrets: [pw],
      needs: { linux: "sqlcmd (go-sqlcmd or mssql-tools18)", macos: "sqlcmd (brew install sqlcmd)", windows: "sqlcmd.exe (winget install sqlcmd)" },
      bash: [
        ...head(true),
        `sql=${sq(`SET NOCOUNT ON; ${sql}`)}`,
        "# sqlcmd reads the password from SQLCMDPASSWORD; -h -1 -W prints bare values; -t 10 stops a query after 10 s.",
        ...timed(true, `out=$(SQLCMDPASSWORD="$LOOKSEE_DB_PASSWORD" sqlcmd -S "$target,$port" -U "$user" \${db:+-d "$db"}${opts} -Q "$sql" 2>&1) || verdict DOWN "$out"`),
        "out=$(printf '%s\\n' \"$out\" | head -n 1 | awk '{ print $1 }')",
        ...finishB(metric),
      ],
      ps: [
        ...head(false),
        `$sql = ${pq(`SET NOCOUNT ON; ${sql}`)}`,
        "# sqlcmd reads the password from SQLCMDPASSWORD; -h -1 -W prints bare values; -t 10 stops a query after 10 s.",
        "$env:SQLCMDPASSWORD = $dbPassword",
        ...timed(false, `$rows = Native sqlcmd.exe -S "$target,$port" -U $user $(if ($db) { '-d', $db })${opts} -Q $sql; $ok = $LASTEXITCODE -eq 0`),
        "Remove-Item Env:SQLCMDPASSWORD",
        "if (-not $ok) { Verdict 'DOWN' ($rows | Out-String).Trim() }",
        "$out = (\"$(@($rows)[0])\".Trim() -split '\\s+')[0]",
        ...finishP(metric),
      ],
    };
  }

  if (engine === "redis") {
    // PING for "connect", INFO for the rest — the same commands the engine
    // speaks over RESP. redis-cli reads the password from REDISCLI_AUTH.
    const infoField: Record<string, string> = {
      connections_percent: "c = info[\"connected_clients\"]; m = info[\"maxclients\"] + 0; if (m == 0) m = 10000; printf \"%.2f\", c * 100 / m",
      memory_mb: "printf \"%.2f\", info[\"used_memory\"] / 1048576",
      replication_lag_seconds: "if (info[\"role\"] != \"slave\") print 0; else if (info[\"master_link_status\"] == \"up\") print info[\"master_last_io_seconds_ago\"]",
    };
    if (!isConnect && !own(infoField, metric)) return unavailable(`${metric} isn't available for Redis`);
    const tlsB = tls ? ` --tls${insecure ? " --insecure" : ""}` : "";
    return {
      value: {},
      latency: true,
      secrets: [pw],
      needs: { linux: "redis-cli (redis-tools)", macos: "redis-cli (brew install redis)", windows: "nothing extra (talks to Redis directly)" },
      notes: ["Leave the password empty if the server has none."],
      bash: [
        ...head(true).filter((l) => !l.startsWith("db=")),
        `# redis-cli reads the password from REDISCLI_AUTH; ${isConnect ? "PING must answer PONG" : "INFO gives the server's statistics"}.`,
        ...timed(true, `out=$(REDISCLI_AUTH="$LOOKSEE_DB_PASSWORD" redis-cli -h "$target" -p "$port" \${user:+--user "$user"}${tlsB} ${isConnect ? "PING" : "INFO"} 2>&1 | tr -d '\\r')`),
        "case \"$out\" in *ERR*|*NOAUTH*|*WRONGPASS*|*'Could not connect'*|*refused*) verdict DOWN \"Redis: $out\" ;; esac",
        ...(isConnect
          ? ['[ "$out" = PONG ] || verdict DOWN "Redis: $out"', 'say "PONG"']
          : [
              `out=$(printf '%s\\n' "$out" | awk -F: '{ info[$1] = $2 } END { ${own(infoField, metric)} }')`,
              ...(metric === "replication_lag_seconds" ? ['[ -n "$out" ] || verdict WARN "Replication link is down"'] : []),
              `value=$out; say "${metric.replace(/_/g, " ")}: $value"`,
            ]),
      ],
      ps: [
        ...head(false).filter((l) => !l.startsWith("$db")),
        "# RESP, Redis's own protocol, spoken directly: AUTH (when a password is set), then PING or INFO.",
        "function Resp([string[]]$Parts) { \"*$($Parts.Count)`r`n\" + -join ($Parts | ForEach-Object { \"`$$([Text.Encoding]::UTF8.GetByteCount($_))`r`n$_`r`n\" }) }",
        `$cmds = ''; if ($dbPassword) { $cmds += Resp $(if ($user) { 'AUTH', $user, $dbPassword } else { 'AUTH', $dbPassword }) }; $cmds += Resp @(${isConnect ? "'PING'" : "'INFO'"})`,
        `$r = Tcp-Talk -TargetHost $target -Port $port -Seconds 8 -Send ([Text.Encoding]::UTF8.GetBytes($cmds)) -Until ${pq(isConnect ? "(?m)^-|\\+PONG\\r\\n" : "(?m)^-|# Keyspace[\\s\\S]*\\r\\n\\r\\n|\\r\\n\\r\\n$")}${tls ? " -Tls" : ""}${tls && insecure ? " -Insecure" : ""}`,
        "$latencyMs = $r.Ms",
        "if ($r.Text -match '(?m)^-(.*)$') { Verdict 'DOWN' \"Redis: $($Matches[1].Trim())\" }",
        ...(isConnect
          ? ["if ($r.Text -notmatch '\\+PONG') { Verdict 'DOWN' 'No PONG from Redis' }", "Say 'PONG'"]
          : [
              "$info = @{}; foreach ($l in $r.Text -split \"`r?`n\") { $i = $l.IndexOf(':'); if ($i -gt 0) { $info[$l.Substring(0, $i)] = $l.Substring($i + 1) } }",
              metric === "connections_percent"
                ? "$max = [double]$info['maxclients']; if (-not $max) { $max = 10000 }; $out = [math]::Round([double]$info['connected_clients'] * 100 / $max, 2)"
                : metric === "memory_mb"
                  ? "$out = [math]::Round([double]$info['used_memory'] / 1048576, 2)"
                  : "$out = if ($info['role'] -ne 'slave') { 0 } elseif ($info['master_link_status'] -eq 'up') { [double]$info['master_last_io_seconds_ago'] } else { Verdict 'WARN' 'Replication link is down' }",
              `$value = $out; Say "${metric.replace(/_/g, " ")}: $value"`,
            ]),
      ],
      helpers: ["tcp"],
    };
  }

  // MongoDB: mongosh runs a short script (the same admin commands the engine
  // uses). With a username, mongosh asks for the password itself.
  const dbName = db || "admin";
  const js: Record<string, string> = {
    connect: "print(db.adminCommand({ ping: 1 }).ok ? 'ping ok' : 'ping failed')",
    connections_percent: "const c = db.adminCommand({ serverStatus: 1 }).connections; print(Math.round(c.current / (c.current + c.available) * 10000) / 100)",
    memory_mb: "print(db.adminCommand({ serverStatus: 1 }).mem.resident)",
    database_size_mb: `print(db.getSiblingDB(${JSON.stringify(dbName)}).stats().dataSize / 1048576)`,
    replication_lag_seconds: "const s = db.adminCommand({ replSetGetStatus: 1 }); const p = s.members.find((m) => m.stateStr === 'PRIMARY'); if (!p) print('none'); else print(Math.max(0, ...s.members.filter((m) => m.stateStr === 'SECONDARY').map((m) => (p.optimeDate - m.optimeDate) / 1000)))",
  };
  if (!own(js, metric)) return unavailable(`${metric} isn't supported for MongoDB`);
  const hasUri = own(c, "uri") != null && own(c, "uri") !== "";
  const uriSecret: Secret = { env: "LOOKSEE_MONGO_URI", ps: "mongoUri", prompt: "MongoDB connection URI" };
  const tlsOpt = `${tls ? " --tls" : ""}${insecure ? " --tlsAllowInvalidCertificates" : ""}`;
  return {
    value: {},
    latency: true,
    secrets: hasUri ? [uriSecret] : [],
    needs: { linux: "mongosh", macos: "mongosh (brew install mongosh)", windows: "mongosh.exe" },
    notes: [hasUri ? "The connection URI is asked for when the script runs (it's stored as a secret) and passed to mongosh, so it's visible in the process list while mongosh runs." : user ? "mongosh asks for the password itself." : "No username set, so mongosh connects without logging in."],
    bash: [
      ...(hasUri ? ['uri="$LOOKSEE_MONGO_URI"  # Connection URI'] : [`uri=${sq(`mongodb://${urlHostM(host)}:${port}/${dbName}`)}  # Address, port and database`]),
      ...(user && !hasUri ? [`user=${sq(user)}  # Username`] : []),
      `js=${sq(own(js, metric))}`,
      ...timed(true, `out=$(mongosh "$uri"${user && !hasUri ? ' -u "$user" -p' : ""}${tlsOpt} --quiet --eval "$js" 2>&1 </dev/tty) || verdict DOWN "$(printf '%s\\n' "$out" | tail -n 1)"`),
      "out=$(printf '%s\\n' \"$out\" | tail -n 1)",
      ...(metric === "replication_lag_seconds" ? ['[ "$out" != none ] || verdict WARN "No primary"'] : []),
      ...(isConnect ? ['[ "$out" = "ping ok" ] || verdict DOWN "$out"', 'say "ping ok"'] : finishB(metric)),
    ],
    ps: [
      ...(hasUri ? ["$uri = $mongoUri  # Connection URI"] : [`$uri = ${pq(`mongodb://${urlHostM(host)}:${port}/${dbName}`)}  # Address, port and database`]),
      ...(user && !hasUri ? [`$user = ${pq(user)}  # Username`] : []),
      `$js = ${pq(own(js, metric))}`,
      ...timed(false, `$rows = Native mongosh.exe $uri${user && !hasUri ? " -u $user -p" : ""}${tlsOpt} --quiet --eval $js; $ok = $LASTEXITCODE -eq 0`),
      "$out = \"$(@($rows)[-1])\".Trim()",
      "if (-not $ok) { Verdict 'DOWN' $out }",
      ...(metric === "replication_lag_seconds" ? ["if ($out -eq 'none') { Verdict 'WARN' 'No primary' }"] : []),
      ...(isConnect ? ["if ($out -ne 'ping ok') { Verdict 'DOWN' $out }", "Say 'ping ok'"] : finishP(metric)),
    ],
  };
}

const urlHostM = (h: string) => (h.includes(":") && !h.startsWith("[") ? `[${h}]` : h);

// ---- Prometheus metric (probes/apps.ts probePrometheus) ----------------------------

// Perl that reads the exposition text on stdin and prints the matching
// samples' values, one per line — the same parsing and label matching as
// parsePrometheus / labelMatcher: = and != compare whole values; =~ and !~
// are regexes that must match the whole value.
const PROM_PERL =
  'my ($name, $spec) = ($ENV{M}, $ENV{L}); my @rules; for my $r (grep { length } map { s/^\\s+|\\s+$//gr } split /,/, $spec) { $r =~ /^([a-zA-Z_][a-zA-Z0-9_]*)\\s*(=~|!~|!=|=)\\s*"?(.*?)"?$/ or die "Bad label matcher: $r\\n"; push @rules, [$1, $2, $3] } ' +
  'while (<STDIN>) { chomp; s/\\r$//; next if /^#/ || !length; next unless /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\\{(.*)\\}|)\\s+(\\S+)/; next unless $1 eq $name; my ($l, $v) = ($2 // "", $3); my %lab; while ($l =~ /([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\\\]|\\\\.)*)"/g) { (my $x = $2) =~ s/\\\\"/"/g; $x =~ s/\\\\\\\\/\\\\/g; $lab{$1} = $x } ' +
  'my $ok = 1; for (@rules) { my ($k, $op, $want) = @$_; my $a = $lab{$k} // ""; $ok &&= $op eq "=" ? $a eq $want : $op eq "!=" ? $a ne $want : $op eq "=~" ? $a =~ /^(?:$want)$/ : $a !~ /^(?:$want)$/ } ' +
  'next unless $ok; $v = $v eq "+Inf" ? 9**9**9 : $v eq "-Inf" ? -9**9**9 : $v; print "$v\\n" if $v =~ /^[-+]?(\\d+\\.?\\d*|\\.\\d+)([eE][-+]?\\d+)?$|^[-+]?inf/i }';

/** awk program combining one number per line by sum / avg / min / max / count. */
const AGG_AWK = (how: string) =>
  `{ v = $1 + 0; n++; s += v; if (n == 1 || v < mn) mn = v; if (n == 1 || v > mx) mx = v } END { if (!n) exit 1; ${
    how === "count" ? "r = n" : how === "min" ? "r = mn" : how === "max" ? "r = mx" : how === "avg" ? "r = s / n" : "r = s"
  }; printf "%.6g\\n", r }`;

function headerPairs(c: Cfg): [string, string][] {
  // "Name: value" per line, the format of the HTTP check's Extra headers.
  return lines(c, "headers")
    .map((l) => [l.slice(0, l.indexOf(":")).trim(), l.slice(l.indexOf(":") + 1).trim()] as [string, string])
    .filter(([n]) => n && /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(n));
}

function prometheus(c: Cfg): Recipe {
  const url = str(c, "url");
  const metric = str(c, "metric");
  const labels = str(c, "labels");
  const how = str(c, "aggregation", "sum");
  const rate = flag(c, "rate");
  const insecure = flag(c, "insecureSkipVerify");
  const hasToken = own(c, "bearerToken") != null && own(c, "bearerToken") !== "";
  const headers = headerPairs(c);
  const secrets: Secret[] = hasToken ? [{ env: "LOOKSEE_BEARER_TOKEN", ps: "bearerToken", prompt: "Bearer token" }] : [];
  const st = stateName("prom", url, metric, labels);
  return {
    value: {},
    latency: true,
    secrets,
    needs: { linux: "curl and perl" },
    notes: rate ? ["Per-second rate: the first run only records a baseline; run it again to get the rate (Looksee does the same between check runs)."] : [],
    bash: [
      ...(hasToken ? CURL_HEADER_BASH : []),
      ...(rate ? RATE_BASH : []),
      `url=${sq(url)}  # Metrics URL`,
      `metric=${sq(metric)}  # Metric name`,
      `labels=${sq(labels)}  # Label filter (blank = every series)`,
      'tmp=$(mktemp); trap \'rm -f "$tmp"\' EXIT',
      `set -- $(curl -s -o "$tmp"${insecure ? " -k" : ""} -A Looksee-Monitor --max-time 30 -w '%{http_code} %{time_total}'${hasToken ? ' -K <(curl_header "Authorization: Bearer $LOOKSEE_BEARER_TOKEN")' : ""}${headers.map(([n, v]) => ` -H ${sq(`${n}: ${v}`)}`).join("")} "$url") || verdict DOWN "Couldn't reach $url"`,
      "latency_ms=$(awk -v s=\"$2\" 'BEGIN { printf \"%d\", s * 1000 }')",
      '[ "$1" = 200 ] || verdict DOWN "Scrape returned HTTP $1"',
      "# Every sample of the metric whose labels match, then combined.",
      `vals=$(M="$metric" L="$labels" perl -e ${sq(PROM_PERL)} < "$tmp") || verdict UNKNOWN "$vals"`,
      '[ -n "$vals" ] || verdict DOWN "No samples for $metric${labels:+{$labels\\}}"',
      "series=$(printf '%s\\n' \"$vals\" | wc -l | tr -d ' ')",
      `value=$(printf '%s\\n' "$vals" | awk ${sq(AGG_AWK(how))})  # Combine series by ${how}`,
      ...(rate ? [`value=$(rate_of ${sq(st)} "$value"); [ -n "$value" ] || verdict UP "Collecting a baseline for the rate — run it again"  # It's a counter: per-second rate`] : []),
      `say "$metric = $value${rate ? "/s" : ""} ($series series)"`,
    ],
    ps: [
      ...(rate ? RATE_PS : []),
      `$url = ${pq(url)}  # Metrics URL`,
      `$metric = ${pq(metric)}  # Metric name`,
      `$labels = ${pq(labels)}  # Label filter (blank = every series)`,
      `$headers = @{ ${headers.map(([n, v]) => `${pq(n)} = ${pq(v)}`).join("; ")} }${hasToken ? "; $headers.Authorization = \"Bearer $bearerToken\"" : ""}`,
      `$r = Invoke-Http -Url $url -Headers $headers -Timeout 30${insecure ? " -Insecure" : ""}; $latencyMs = $r.Ms`,
      "if ($r.Status -ne 200) { Verdict 'DOWN' \"Scrape returned HTTP $($r.Status)\" }",
      "# The label rules: = and != compare whole values, =~ and !~ are regexes matching the whole value.",
      "# (@() keeps a single rule as a list of one rule, not unrolled into its three parts.)",
      "$rules = @(foreach ($s in ($labels -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })) { if ($s -notmatch '^([a-zA-Z_][a-zA-Z0-9_]*)\\s*(=~|!~|!=|=)\\s*\"?(.*?)\"?$') { Verdict 'UNKNOWN' \"Bad label matcher: $s\" }; , @($Matches[1], $Matches[2], $Matches[3]) })",
      "$vals = foreach ($line in $r.Body -split \"`r?`n\") {",
      "  if ($line -match '^#' -or $line -cnotmatch '^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\\{(.*)\\}|)\\s+(\\S+)' -or $Matches[1] -cne $metric) { continue }",
      "  $v = $Matches[3]; $lab = @{}; foreach ($m in [regex]::Matches([string]$Matches[2], '([a-zA-Z_][a-zA-Z0-9_]*)=\"((?:[^\"\\\\]|\\\\.)*)\"')) { $lab[$m.Groups[1].Value] = $m.Groups[2].Value.Replace('\\\"', '\"').Replace('\\\\', '\\') }",
      "  $ok = $true; foreach ($x in $rules) { $a = [string]$lab[$x[0]]; $ok = $ok -and $(switch ($x[1]) { '=' { $a -ceq $x[2] } '!=' { $a -cne $x[2] } '=~' { $a -cmatch \"^(?:$($x[2]))$\" } default { $a -cnotmatch \"^(?:$($x[2]))$\" } }) }",
      "  $n = 0.0; if ($ok -and [double]::TryParse(($v -replace '^\\+Inf$', 'Infinity' -replace '^-Inf$', '-Infinity'), [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$n)) { $n }",
      "}",
      "if (-not $vals) { Verdict 'DOWN' \"No samples for $metric$(if ($labels) { \"{$labels}\" })\" }",
      `$m = $vals | Measure-Object -Sum -Average -Minimum -Maximum; $value = ${how === "count" ? "$m.Count" : how === "min" ? "$m.Minimum" : how === "max" ? "$m.Maximum" : how === "avg" ? "$m.Average" : "$m.Sum"}  # Combine series by ${how}`,
      ...(rate ? [`$value = Rate-Of ${pq(st)} $value; if ($null -eq $value) { Verdict 'UP' 'Collecting a baseline for the rate — run it again' }  # It's a counter: per-second rate`] : []),
      `Say "$metric = $([math]::Round($value, 2))${rate ? "/s" : ""} ($(@($vals).Count) series)"`,
    ],
    helpers: ["http"],
  };
}

// ---- Web server status page (probes/apps.ts probeWebserverStatus) ------------------------

function webserverStatus(c: Cfg): Recipe {
  const kind = str(c, "kind", "nginx");
  const metric = str(c, "metric", "requests_per_sec");
  const insecure = flag(c, "insecureSkipVerify");
  let url = str(c, "url");
  // Apache's mod_status gives machine-readable output with ?auto.
  if (kind === "apache" && !url.includes("?auto")) url = `${url}${url.includes("?") ? "&" : "?"}auto`;
  const st = (k: string) => stateName("web", url, k);
  // Per kind: how to pull each value and counter out of the page.
  const parseB: Record<string, string[]> = {
    nginx: [
      'grep -q "Active connections:" "$tmp" || verdict DOWN "Response isn\'t nginx stub_status output"',
      'active_connections=$(sed -n \'s/^Active connections: *\\([0-9]*\\).*/\\1/p\' "$tmp")',
      'waiting=$(sed -n \'s/.*Waiting: *\\([0-9]*\\).*/\\1/p\' "$tmp")',
      "# The accepts / handled / requests totals line: dropped = accepts - handled.",
      'set -- $(grep -E \'^ *[0-9]+ +[0-9]+ +[0-9]+ *$\' "$tmp" | head -n 1)',
      "requests=$3; dropped=$(( $1 - $2 ))",
    ],
    apache: [
      'grep -q "^BusyWorkers:" "$tmp" || verdict DOWN "Response isn\'t Apache mod_status ?auto output"',
      'busy_workers=$(sed -n \'s/^BusyWorkers: *//p\' "$tmp" | tr -d \'\\r\'); idle=$(sed -n \'s/^IdleWorkers: *//p\' "$tmp" | tr -d \'\\r\')',
      'busy_percent=$(awk -v b="$busy_workers" -v i="$idle" \'BEGIN { t = b + i; if (t < 1) t = 1; printf "%.2f", b * 100 / t }\')',
      'requests=$(sed -n \'s/^Total Accesses: *//p\' "$tmp" | tr -d \'\\r\')',
    ],
    caddy: [
      'grep -q "^caddy_" "$tmp" || verdict DOWN "No caddy_* metrics at this URL (enable the metrics global option)"',
      "sumof() { awk -v n=\"$1\" '$1 == n || index($1, n \"{\") == 1 { s += $NF } END { printf \"%.0f\", s }' \"$tmp\"; }",
      "active_connections=$(sumof caddy_http_requests_in_flight); requests=$(sumof caddy_http_requests_total); errors=$(sumof caddy_http_request_errors_total)",
    ],
  };
  const parseP: Record<string, string[]> = {
    nginx: [
      "if ($b -notmatch 'Active connections:\\s*(\\d+)') { Verdict 'DOWN' \"Response isn't nginx stub_status output\" }",
      "$v = @{ active_connections = [double]$Matches[1] }",
      "if ($b -match 'Waiting:\\s*(\\d+)') { $v.waiting = [double]$Matches[1] }",
      "# The accepts / handled / requests totals line: dropped = accepts - handled.",
      "if ($b -match '\\n\\s*(\\d+)\\s+(\\d+)\\s+(\\d+)\\s*\\n') { $counters = @{ requests = [double]$Matches[3]; dropped = [double]$Matches[1] - [double]$Matches[2] } }",
    ],
    apache: [
      "$kv = @{}; foreach ($l in $b -split \"`r?`n\") { $i = $l.IndexOf(':'); if ($i -gt 0) { $kv[$l.Substring(0, $i).Trim()] = $l.Substring($i + 1).Trim() } }",
      "if ($null -eq $kv.BusyWorkers) { Verdict 'DOWN' \"Response isn't Apache mod_status ?auto output\" }",
      "$v = @{ busy_workers = [double]$kv.BusyWorkers }; $v.busy_percent = [math]::Round($v.busy_workers * 100 / [math]::Max(1, $v.busy_workers + [double]$kv.IdleWorkers), 2)",
      "$counters = @{}; if ($kv['Total Accesses']) { $counters.requests = [double]$kv['Total Accesses'] }",
    ],
    caddy: [
      "if ($b -notmatch '(?m)^caddy_') { Verdict 'DOWN' 'No caddy_* metrics at this URL (enable the metrics global option)' }",
      "function SumOf([string]$n) { $s = 0.0; foreach ($l in $b -split \"`r?`n\") { if ($l -match \"^$n(\\{| )\") { $s += [double]($l -split '\\s+')[-1] } }; $s }",
      "$v = @{ active_connections = SumOf 'caddy_http_requests_in_flight' }; $counters = @{ requests = SumOf 'caddy_http_requests_total'; errors = SumOf 'caddy_http_request_errors_total' }",
    ],
  };
  const counters = kind === "nginx" ? ["requests", "dropped"] : kind === "apache" ? ["requests"] : ["requests", "errors"];
  const isRate = metric.endsWith("_per_sec");
  return {
    value: {},
    latency: true,
    notes: isRate ? ["Per-second rates: the first run only records a baseline; run it again to get the rate (Looksee does the same between check runs)."] : [],
    needs: { linux: "curl" },
    bash: [
      ...RATE_BASH,
      `url=${sq(url)}  # Status URL (${kind})`,
      'tmp=$(mktemp); trap \'rm -f "$tmp"\' EXIT',
      `set -- $(curl -s -o "$tmp"${insecure ? " -k" : ""} -A Looksee-Monitor --max-time 10 -w '%{http_code} %{time_total}' "$url") || verdict DOWN "Couldn't reach $url"`,
      "latency_ms=$(awk -v s=\"$2\" 'BEGIN { printf \"%d\", s * 1000 }')",
      '[ "$1" = 200 ] || verdict DOWN "Status page returned HTTP $1"',
      ...(own(parseB, kind) ?? parseB.nginx),
      "# Counters become per-second rates since the previous run.",
      ...counters.map((k) => `${k}_per_sec=$(rate_of ${sq(st(k))} "\${${k}:-0}")`),
      `value=$${metric.replace(/[^a-z_]/g, "")}  # Metric: ${metric}`,
      `[ -n "$value" ] || verdict UP ${sq(`Collecting a baseline for ${metric} — run it again`)}`,
      `say "${metric.replace(/_/g, " ")} $value"`,
    ],
    ps: [
      ...RATE_PS,
      `$url = ${pq(url)}  # Status URL (${kind})`,
      `$r = Invoke-Http -Url $url -Timeout 10${insecure ? " -Insecure" : ""}; $latencyMs = $r.Ms; $b = $r.Body`,
      "if ($r.Status -ne 200) { Verdict 'DOWN' \"Status page returned HTTP $($r.Status)\" }",
      "$counters = @{}",
      ...(own(parseP, kind) ?? parseP.nginx),
      "# Counters become per-second rates since the previous run.",
      ...counters.map((k) => `if ($null -ne $counters.${k}) { $v.${k}_per_sec = Rate-Of ${pq(st(k))} $counters.${k} }`),
      `$value = $v[${pq(metric)}]  # Metric: ${metric}`,
      `if ($null -eq $value) { Verdict 'UP' ${pq(`Collecting a baseline for ${metric} — run it again`)} }`,
      `Say "${metric.replace(/_/g, " ")} $value"`,
    ],
    helpers: ["http"],
  };
}

// ---- App integration (probes/apps.ts probeAppIntegration) ------------------------------

function appIntegration(c: Cfg): Recipe {
  const app = str(c, "app", "nextcloud");
  const base = str(c, "url").replace(/\/$/, "");
  const metric = str(c, "metric", "status");
  const insecure = flag(c, "insecureSkipVerify");
  const k = insecure ? " -k" : "";
  const hasToken = own(c, "token") != null && own(c, "token") !== "";
  const tok: Secret = { env: "LOOKSEE_APP_TOKEN", ps: "appToken", prompt: app === "pihole" ? "Pi-hole app password" : "API token" };
  // get PATH [curl options]: GET base+PATH as JSON; a 401/403 or 4xx/5xx
  // answer fails the check like the engine's getJson.
  const getB = [
    ...CURL_HEADER_BASH,
    `base=${sq(base)}  # Base URL`,
    'tmp=$(mktemp); trap \'rm -f "$tmp"\' EXIT; start=$(now_ms)',
    "get() {",
    `  local path=$1; shift; local code; code=$(curl -s -o "$tmp"${k} -A Looksee-Monitor --max-time 10 -H 'Accept: application/json' -w '%{http_code}' "$@" "$base$path") || verdict DOWN "Couldn't reach $base$path"`,
    `  case "$code" in 401|403) verdict DOWN ${sq(`${app} rejected the credentials`)}" (HTTP $code)" ;; [45]*) verdict DOWN "$path returned HTTP $code" ;; esac`,
    '  cat "$tmp"',
    "}",
  ];
  const getP = [
    `$base = ${pq(base)}  # Base URL`,
    "$sw = [Diagnostics.Stopwatch]::StartNew()",
    "function Get-Json([string]$Path, [hashtable]$Headers = @{}, [string]$Method = 'GET', [string]$Body) {",
    `  $Headers.Accept = 'application/json'; $r = Invoke-Http -Url ($base + $Path) -Method $Method -Headers $Headers -Body $Body -Timeout 10${insecure ? " -Insecure" : ""}`,
    `  if ($r.Status -eq 401 -or $r.Status -eq 403) { Verdict 'DOWN' "${app} rejected the credentials (HTTP $($r.Status))" }`,
    "  if ($r.Status -ge 400) { Verdict 'DOWN' \"$Path returned HTTP $($r.Status)\" }",
    "  # ForEach-Object hands back a JSON list item by item (Windows PowerShell 5.1 would return it as one object).",
    "  $r.Body | ConvertFrom-Json | ForEach-Object { $_ }",
    "}",
  ];
  const endB = ["latency_ms=$(( $(now_ms) - start ))"];
  const endP = ["$latencyMs = $sw.ElapsedMilliseconds"];
  const auth = (h: string) => `-K <(curl_header "${h}: $LOOKSEE_APP_TOKEN")`;
  let bash: string[];
  let ps: string[];
  let secrets: Secret[] = hasToken ? [tok] : [];
  switch (app) {
    case "home_assistant": {
      const entity = str(c, "entityId");
      const expected = str(c, "expectedState");
      secrets = [tok];
      bash = [
        ...getB,
        `api=$(get /api/ ${auth("Authorization: Bearer")} | jq -r '.message // "API running"')`,
        ...(entity
          ? [
              `entity=${sq(entity)}  # Entity`,
              `expected=${sq(expected)}  # Expected state (blank = any)`,
              `get "/api/states/$entity" ${auth("Authorization: Bearer")} > "$tmp.s"`,
              "state=$(jq -r '.state' \"$tmp.s\"); unit=$(jq -r '.attributes.unit_of_measurement // \"\"' \"$tmp.s\"); rm -f \"$tmp.s\"",
              ...endB,
              "printf '%s' \"$state\" | grep -Eq '^-?[0-9.]+$' && value=$state",
              '[ -z "$expected" ] || [ "$state" = "$expected" ] || verdict DOWN "$entity is \\"$state\\", expected \\"$expected\\""',
              'case "$state" in unavailable|unknown) verdict DOWN "$entity is $state" ;; esac',
              'say "$entity = $state$unit"',
            ]
          : [...endB, 'say "$api"']),
      ];
      ps = [
        ...getP,
        "$h = @{ Authorization = \"Bearer $appToken\" }",
        "$api = Get-Json '/api/' $h",
        ...(entity
          ? [
              `$entity = ${pq(entity)}  # Entity`,
              `$expected = ${pq(expected)}  # Expected state (blank = any)`,
              "$s = Get-Json \"/api/states/$entity\" $h; $state = [string]$s.state",
              ...endP,
              "$n = 0.0; if ([double]::TryParse($state, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$n)) { $value = $n }",
              "if ($expected -and $state -cne $expected) { Verdict 'DOWN' \"$entity is `\"$state`\", expected `\"$expected`\"\" }",
              "if ($state -eq 'unavailable' -or $state -eq 'unknown') { Verdict 'DOWN' \"$entity is $state\" }",
              "Say \"$entity = $state$($s.attributes.unit_of_measurement)\"",
            ]
          : [...endP, "Say $(if ($api.message) { $api.message } else { 'API running' })"]),
      ];
      break;
    }
    case "plex":
      bash = [
        ...getB,
        "version=$(get /identity | jq -r '.MediaContainer.version // \"\"')",
        ...(metric === "status"
          ? [...endB, 'say "Plex $version up"']
          : ["# Active streams: sessions now playing (the token goes in the X-Plex-Token header).", `n=$(get /status/sessions ${auth("X-Plex-Token")} | jq -r '.MediaContainer.size // 0')`, ...endB, 'value=$n; say "$n active stream(s)"']),
      ];
      ps = [
        ...getP,
        "$id = Get-Json '/identity'",
        ...(metric === "status" ? [...endP, "Say \"Plex $($id.MediaContainer.version) up\""] : ["# Active streams: sessions now playing.", "$n = [int](Get-Json '/status/sessions' @{ 'X-Plex-Token' = $appToken }).MediaContainer.size", ...endP, '$value = $n; Say "$n active stream(s)"']),
      ];
      break;
    case "jellyfin":
      bash = [
        ...getB,
        "info=$(get /System/Info/Public | jq -r '\"\\(.ProductName // \"Jellyfin\") \\(.Version)\"')",
        ...(metric === "status" ? [...endB, 'say "$info up"'] : ["# Active streams: sessions with something playing.", `n=$(get /Sessions ${auth("X-Emby-Token")} | jq '[.[] | select(.NowPlayingItem)] | length')`, ...endB, 'value=$n; say "$n active stream(s)"']),
      ];
      ps = [
        ...getP,
        "$info = Get-Json '/System/Info/Public'",
        ...(metric === "status" ? [...endP, "Say \"$(if ($info.ProductName) { $info.ProductName } else { 'Jellyfin' }) $($info.Version) up\""] : ["# Active streams: sessions with something playing.", "$n = @(Get-Json '/Sessions' @{ 'X-Emby-Token' = $appToken } | Where-Object { $_.NowPlayingItem }).Count", ...endP, '$value = $n; Say "$n active stream(s)"']),
      ];
      break;
    case "pihole": {
      secrets = [tok];
      const field = metric === "queries_today" ? "queries_today" : "percent_blocked";
      bash = [
        ...getB,
        "# Pi-hole v6: log in with the app password to get a session id (sent as a JSON body from a file, not the command line).",
        'printf \'{"password":%s}\' "$(printf \'%s\' "$LOOKSEE_APP_TOKEN" | jq -Rs .)" > "$tmp.b"',
        "sid=$(curl -s" + k + " --max-time 10 -H 'Content-Type: application/json' --data-binary @\"$tmp.b\" \"$base/api/auth\" | jq -r '.session.sid // empty'); rm -f \"$tmp.b\"",
        'if [ -n "$sid" ]; then',
        "  blocking=$(get /api/dns/blocking -K <(curl_header \"sid: $sid\") | jq -r '.blocking')",
        "  get /api/stats/summary -K <(curl_header \"sid: $sid\") > \"$tmp.s\"; pct=$(jq -r '.queries.percent_blocked // 0' \"$tmp.s\"); total=$(jq -r '.queries.total // 0' \"$tmp.s\"); rm -f \"$tmp.s\"",
        "else",
        "  # Pi-hole v5: the older API, with the token in the URL.",
        '  get "/admin/api.php?summaryRaw&auth=$(printf \'%s\' "$LOOKSEE_APP_TOKEN" | jq -sRr @uri)" > "$tmp.s"',
        "  blocking=$(jq -r '.status // \"unknown\"' \"$tmp.s\"); pct=$(jq -r '.ads_percentage_today // 0' \"$tmp.s\"); total=$(jq -r '.dns_queries_today // 0' \"$tmp.s\"); rm -f \"$tmp.s\"",
        "fi",
        ...endB,
        '[ "$blocking" = enabled ] || verdict DOWN "Ad blocking is $blocking"',
        ...(metric === "status" ? [] : [`value=$${field === "queries_today" ? "total" : "pct"}`]),
        'say "Blocking enabled — $(printf \'%.2f\' "$pct")% of $total queries blocked"',
      ];
      ps = [
        ...getP,
        "# Pi-hole v6: log in with the app password to get a session id.",
        "$sid = $null; try { $sid = (Get-Json '/api/auth' @{ 'Content-Type' = 'application/json' } 'POST' (@{ password = $appToken } | ConvertTo-Json)).session.sid } catch { }",
        "if ($sid) {",
        "  $blocking = (Get-Json '/api/dns/blocking' @{ sid = $sid }).blocking; $s = Get-Json '/api/stats/summary' @{ sid = $sid }",
        "  $pct = [double]$s.queries.percent_blocked; $total = [double]$s.queries.total",
        "} else {",
        "  # Pi-hole v5: the older API, with the token in the URL.",
        "  $s = Get-Json ('/admin/api.php?summaryRaw&auth=' + [Uri]::EscapeDataString($appToken)); $blocking = if ($s.status) { $s.status } else { 'unknown' }",
        "  $pct = [double]$s.ads_percentage_today; $total = [double]$s.dns_queries_today",
        "}",
        ...endP,
        "if ($blocking -ne 'enabled') { Verdict 'DOWN' \"Ad blocking is $blocking\" }",
        ...(metric === "status" ? [] : [`$value = ${field === "queries_today" ? "$total" : "[math]::Round($pct, 2)"}`]),
        "Say \"Blocking enabled — $([math]::Round($pct, 2))% of $total queries blocked\"",
      ];
      break;
    }
    case "custom_json": {
      const path = str(c, "path", "/");
      const jp = str(c, "jsonPath", "$");
      const tokens = jsonPathTokens(jp);
      bash = [
        ...getB,
        `path=${sq(path)}  # Path`,
        `jp=${sq(jp)}  # JSON path`,
        `get "$path"${hasToken ? ` ${auth("Authorization: Bearer")}` : ""} > "$tmp.j"`,
        ...endB,
        "# Walk the JSON path (the same steps as the check); a number there is the value.",
        `actual=$(jq -c --argjson p ${sq(JSON.stringify(tokens))} 'reduce $p[] as $k (.; if type == "array" then .[($k | tonumber? // -1)] elif type == "object" then .[$k] else null end)' "$tmp.j"); rm -f "$tmp.j"`,
        "printf '%s' \"$actual\" | grep -Eq '^-?[0-9.]+([eE][-+]?[0-9]+)?$' && value=$actual",
        'say "$jp = $actual"',
      ];
      ps = [
        ...getP,
        `$path = ${pq(path)}  # Path`,
        `$jp = ${pq(jp)}  # JSON path`,
        `$json = Get-Json $path ${hasToken ? "@{ Authorization = \"Bearer $appToken\" }" : "@{}"}`,
        ...endP,
        "# Walk the JSON path (the same steps as the check); a number there is the value.",
        `$tokens = ${psList(tokens)}`,
        ...psJsonWalk("$tokens", "$json"),
        "$n = 0.0; if ($found -and [double]::TryParse($actual, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$n)) { $value = $n }",
        "Say \"$jp = $(if ($found) { $actual } else { 'null' })\"",
      ];
      break;
    }
    default: {
      // Nextcloud: status.php for health; the serverinfo API (NC-Token) for
      // the numbers.
      const pick: Record<string, string> = {
        free_space_gb: ".ocs.data.nextcloud.system.freespace | if . == null then null else . / 1e9 end",
        active_users: ".ocs.data.activeUsers.last5minutes",
        updates_available: ".ocs.data.nextcloud.system.apps.num_updates_available",
      };
      const pickP: Record<string, string> = {
        free_space_gb: "if ($null -ne $d.nextcloud.system.freespace) { $d.nextcloud.system.freespace / 1e9 }",
        active_users: "$d.activeUsers.last5minutes",
        updates_available: "$d.nextcloud.system.apps.num_updates_available",
      };
      if (metric !== "status") secrets = [tok];
      bash = [
        ...getB,
        'get /status.php > "$tmp.s"',
        "jq -e '.maintenance == true' \"$tmp.s\" >/dev/null && verdict WARN \"Nextcloud is in maintenance mode\"",
        "jq -e '.needsDbUpgrade == true' \"$tmp.s\" >/dev/null && verdict WARN \"Nextcloud needs a database upgrade (run occ upgrade)\"",
        "version=$(jq -r '.versionstring' \"$tmp.s\"); rm -f \"$tmp.s\"",
        ...(metric === "status" || !own(pick, metric)
          ? [...endB, 'say "Nextcloud $version OK"']
          : [
              `v=$(get '/ocs/v2.php/apps/serverinfo/api/v1/info?format=json' -H 'OCS-APIRequest: true' ${auth("NC-Token")} | jq -r ${sq(own(pick, metric))})`,
              ...endB,
              `[ "$v" != null ] || verdict WARN ${sq(`${metric} not reported by serverinfo`)}`,
              `value=$(printf '%.2f' "$v"); say "${metric.replace(/_/g, " ")}: $value"`,
            ]),
      ];
      ps = [
        ...getP,
        "$st = Get-Json '/status.php'",
        "if ($st.maintenance) { Verdict 'WARN' 'Nextcloud is in maintenance mode' }",
        "if ($st.needsDbUpgrade) { Verdict 'WARN' 'Nextcloud needs a database upgrade (run occ upgrade)' }",
        ...(metric === "status" || !own(pickP, metric)
          ? [...endP, "Say \"Nextcloud $($st.versionstring) OK\""]
          : [
              "$d = (Get-Json '/ocs/v2.php/apps/serverinfo/api/v1/info?format=json' @{ 'NC-Token' = $appToken; 'OCS-APIRequest' = 'true' }).ocs.data",
              `$v = ${own(pickP, metric)}`,
              ...endP,
              `if ($null -eq $v) { Verdict 'WARN' ${pq(`${metric} not reported by serverinfo`)} }`,
              `$value = [math]::Round([double]$v, 2); Say "${metric.replace(/_/g, " ")}: $value"`,
            ]),
      ];
    }
  }
  return { value: {}, latency: true, secrets, helpers: ["http"], needs: { linux: "curl and jq", macos: "curl and jq (built into macOS 15+, or brew install jq)" }, bash, ps };
}

export const APP_RECIPES: Record<string, (c: Cfg) => Recipe> = {
  database,
  prometheus,
  webserver_status: webserverStatus,
  app_integration: appIntegration,
};
