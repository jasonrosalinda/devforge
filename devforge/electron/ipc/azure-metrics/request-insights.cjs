'use strict';

// getRequestInsights: the App Insights request / exception / dependency KQL for one app.

const { BOT_UA_PRED, CLIENT_UA_EXPR, DEFAULT_SLO_MS, NAME_CLEAN_EXPR, RC_4XX_EXPR, RC_5XX_EXPR } = require('./common.cjs');
const { withoutLoadTest } = require('../ai-query.cjs');

// ─── Exception bucket classifiers ────────────────────────────────────────────
// Shared with the incident report — see exception-buckets.cjs for the rules.
const {
  SOCKET_MATCH,
  TIMEOUT_ONLY_MATCH,
  OOM_ONLY_MATCH,
  GENERIC_MATCH,
  BUCKET_EXPR,
  TIMEOUT_RESULT_CODES,
} = require('../exception-buckets.cjs');

// ─── Throw-site resolution (KQL) ─────────────────────────────────────────────
// Reduces each exception to the one stack frame worth naming: the first frame
// belonging to our own code. Mirrors getMeaningfulFrame() in azureAppCard.tsx —
// same skip list, same "first match wins by array order" rule — so the chart and
// the drill-down below it never disagree about where a failure came from.
//
// Rows whose parsedStack is empty (App Insights drops it for some SDKs) are not
// dropped: they fall back to a synthetic single frame built from the exception's
// own assembly/method columns, which is what the UI would have shown anyway.
// startswith_cs, not startswith: the JS side uses String.startsWith, and Kusto's
// default startswith is case-insensitive — the case-sensitive form is what keeps
// the two implementations returning the same frame.
const FRAMEWORK_ASM_EXPR = [
  'System.', 'Microsoft.', 'mscorlib', 'netstandard',
].map(p => `asm startswith_cs "${p}"`).join(' or ');
// Throw sites plotted per bucket. Eight lines is already at the limit of what a
// 140px chart can separate by colour, and the tail below it is a long list of
// one-offs that would each draw a flat line at zero.
const EXC_LOC_TOP_N = 8;

// Throw sites listed under one exception type in the drill-down. A table can
// carry more rows than a chart can carry lines, and the whole reason for the
// table is that the old endpoint list buried the real sites.
const EXC_SITE_TOP_N = 25;
// Distinct line numbers collected per site. A site reporting more than this is
// not one defect being edited between deploys, it is a generated file.
const EXC_SITE_MAX_LINES = 20;

const MEANINGFUL_FRAME_EXPR =
  `extend rawStack = todynamic(tostring(details[0].parsedStack)) ` +
  `| extend frames = iff(array_length(rawStack) > 0, rawStack, ` +
    `pack_array(bag_pack("assembly", assembly, "method", method, "fileName", "", "line", 0))) ` +
  `| mv-apply with_itemindex = fi f = frames on ( ` +
    `extend asm = tostring(f.assembly) ` +
    // 0 sorts before 1, so an app frame always beats a framework frame; `fi`
    // breaks the tie by original stack order, exactly as Array.find would.
    `| extend isApp = iff(isnotempty(asm) and not(${FRAMEWORK_ASM_EXPR}), 0, 1) ` +
    // One composite sort key, because Kusto's `top` accepts exactly one sort
    // expression — `top 1 by isApp asc, fi asc` is a parse error, not a warning.
    // isApp dominates (app frame before framework frame), fi breaks the tie by
    // original stack order, which is what Array.find does on the JS side. The
    // multiplier only has to exceed the deepest stack we could ever see.
    `| top 1 by isApp * 100000 + fi asc ` +
    `| project fAsm = asm, fMethod = tostring(f.method), fFile = tostring(f.fileName), fLine = coalesce(toint(f.line), 0) ` +
  `)`;

// ─── Dependency classification ───────────────────────────────────────────────
// Static asset fetches — Blazor framework files and Razor class library content.
// They dominate a browser-side app's dependency list by volume while saying
// nothing about service health, so they get their own bucket instead of crowding
// out real calls in the internal / third-party top-10s.
// `contains`, not `has`: these are path fragments, not whole terms.
const ASSET_DEP_MATCH = '(name contains "_framework/" or name contains "_content/")';

/**
 * Flat `[t, url, count]` rows from the per-endpoint timeline query → one series per
 * endpoint. Buckets with no traffic are simply absent rather than zero-filled: the
 * chart draws them as gaps (connectNulls={false}), which reads as "no requests in
 * this bucket" instead of implying the endpoint returned zero.
 */
function groupUrlSeries(rows) {
  const byUrl = new Map();
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const [t, url, count] = row;
    const key = String(url ?? '(unknown)');
    let entry = byUrl.get(key);
    if (!entry) { entry = { url: key, total: 0, series: [] }; byUrl.set(key, entry); }
    const n = Number(count) || 0;
    entry.total += n;
    entry.series.push({ t: String(t ?? ''), count: n });
  }
  return [...byUrl.values()]
    .sort((a, b) => b.total - a.total)
    .map(({ url, series }) => ({ url, series: series.sort((a, b) => a.t.localeCompare(b.t)) }));
}


async function getRequestInsights(appId, credential, range, customStart, customEnd, summaryOnly = false, sloMs = DEFAULT_SLO_MS) {
  const msMap = { '30m': 30*60e3, '1h': 3600e3, '6h': 6*3600e3, '12h': 12*3600e3, '1d': 24*3600e3, '3d': 72*3600e3, '7d': 168*3600e3, '30d': 720*3600e3 };
  const spanMs = customStart && customEnd ? new Date(customEnd) - new Date(customStart) : (msMap[range] || msMap['1d']);
  const spanMins = spanMs / 60000;
  const timespanMap = { '30m':'PT30M','1h':'PT1H','6h':'PT6H','12h':'PT12H','1d':'P1D','3d':'P3D','7d':'P7D','30d':'P30D' };
  const timespan = customStart && customEnd
    ? `${new Date(customStart).toISOString()}/${new Date(customEnd).toISOString()}`
    : (timespanMap[range] || 'P1D');

  let aiToken;
  try {
    aiToken = (await credential.getToken('https://api.applicationinsights.io/.default')).token;
  } catch (e) {
    return { error: `Token error: ${e.message}` };
  }

  const headers = { Authorization: `Bearer ${aiToken}`, 'Content-Type': 'application/json' };
  const endpoint = `https://api.applicationinsights.io/v1/apps/${appId}/query`;

  async function runQuery(query) {
    try {
      const res = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ query: withoutLoadTest(query), timespan }) });
      if (!res.ok) { const t = await res.text().catch(() => ''); return { error: `${res.status}: ${t}` }; }
      const data = await res.json();
      if (data.error) return { error: data.error.message || JSON.stringify(data.error) };
      return data.tables?.[0]?.rows || [];
    } catch (e) { return { error: e.message }; }
  }

  const rpm = (n) => Math.round((n / spanMins) * 100) / 100;

  async function runQueryFull(query) {
    try {
      const res = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ query: withoutLoadTest(query), timespan }) });
      if (!res.ok) { const t = await res.text().catch(() => ''); return { error: `${res.status}: ${t}` }; }
      const data = await res.json();
      if (data.error) return { error: data.error.message || JSON.stringify(data.error) };
      const table = data.tables?.[0];
      return { columns: table?.columns?.map(c => c.name) ?? [], rows: table?.rows ?? [] };
    } catch (e) { return { error: e.message }; }
  }

  // Batch multiple KQL statements into one HTTP call.
  // App Insights returns tables[0..N] matching statement order.
  async function runBatch(queries) {
    const combined = queries.join(';\n');
    try {
      const res = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ query: withoutLoadTest(combined), timespan }) });
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        return queries.map(() => ({ error: `${res.status}: ${txt}` }));
      }
      const data = await res.json();
      if (data.error) return queries.map(() => ({ error: data.error.message || JSON.stringify(data.error) }));
      const tables = data.tables || [];
      return tables.map(t => t?.rows || []);
    } catch (e) {
      return queries.map(() => ({ error: e.message }));
    }
  }

  const insightKql = `let deps=dependencies|summarize TotalDependencies=count(),FailedDependencies=countif(success==false),DependencyFailureRate=todouble(countif(success==false))/count()*100,DependencyP95=percentile(duration,95),DependencyP99=percentile(duration,99);let reqs=requests|summarize TotalRequests=count(),FailedRequests=countif(success==false),RequestFailureRate=todouble(countif(success==false))/count()*100,RequestP95=percentile(duration,95),RequestP99=percentile(duration,99);let ex=exceptions|summarize SocketLayerExceptions=sumif(itemCount,${SOCKET_MATCH}),TimeoutExceptions=sumif(itemCount,${TIMEOUT_ONLY_MATCH}),OomExceptions=sumif(itemCount,${OOM_ONLY_MATCH}),GenericExceptions=sumif(itemCount,${GENERIC_MATCH}),TotalExceptions=sum(itemCount);let users=requests|extend dimIp=tostring(customDimensions["Client IP Address"])|extend ip=iff(isnotempty(dimIp) and dimIp !in ("::1","::","0.0.0.0"), dimIp, iff(isnotempty(client_IP) and client_IP !in ("::1","::","0.0.0.0"), client_IP, ""))|where isnotempty(ip)|summarize UniqueUsers=dcount(ip);deps|extend JoinKey=1|join kind=inner(reqs|extend JoinKey=1) on JoinKey|join kind=inner(ex|extend JoinKey=1) on JoinKey|join kind=inner(users|extend JoinKey=1) on JoinKey|project-away JoinKey,JoinKey1,JoinKey2|extend IncidentSummary=case(DependencyFailureRate>15 and DependencyP99>15000 and SocketLayerExceptions>0,"Critical: Severe dependency degradation with SNAT/socket exhaustion. Connections are being rejected at the network layer. Immediate action required.",DependencyFailureRate>10 and SocketLayerExceptions>0,"High: Elevated dependency failures combined with socket pressure. Likely SNAT port depletion or connection pool saturation causing fast-fail rejections.",DependencyFailureRate>15 and DependencyP99>10000,"High: Severe dependency latency and high failure rate. Downstream services are degraded — check DB, cache, and external API health.",DependencyFailureRate>10 and DependencyP99>8000,"Elevated dependency failures with significant latency spikes. Downstream services intermittently unresponsive — possible connection exhaustion or resource contention.",RequestP99>60000 and RequestFailureRate<5,"Warning: Extreme request latency (P99 > 1 min) with low failure rate. App is serving requests but resource saturation is causing severe queuing — possible CPU/memory pressure or slow dependency.",RequestP99>30000,"Warning: Severe request latency detected (P99 > 30s). Likely intermittent outages or resource saturation impacting tail requests.",DependencyFailureRate>5 and DependencyP95>5000,"Warning: Partial dependency degradation with elevated latency and intermittent failures. Downstream services are slow — investigate DB query performance or external API timeouts.",DependencyFailureRate>5,"Warning: Elevated dependency failure rate without major latency spike. Dependencies are rejecting connections quickly — possible quota exhaustion, misconfiguration, or fast-fail circuit breaker.",RequestP95>3000 and RequestFailureRate<2,"Info: Performance degradation with elevated response latency but low failure rates. App is under load — monitor for worsening.",RequestFailureRate>20,"Critical: Major application failure with high request failure rate. Immediate investigation required.",RequestFailureRate>5,"Warning: Elevated request failure rate. Application is returning errors — check exception logs and dependency health.","No significant degradation pattern detected in the selected time range.")`;

  // Group A: request/dependency-based (8 queries → 1 HTTP call)
  // Bucket width for the per-endpoint timelines (groupA[11..13]). Sized so any
  // window yields ~120 buckets per endpoint: ten endpoints × 1440 one-minute
  // buckets would put 14k rows on the wire for a single day.
  const topUrlBin = spanMins <= 120   ? '1m'
                  : spanMins <= 600   ? '5m'
                  : spanMins <= 1800  ? '15m'
                  : spanMins <= 7200  ? '1h'
                  : spanMins <= 43200 ? '6h'
                  : '1d';
  // Shared by each failure list and its matching timeline. Held in one place because
  // the timeline is only meaningful if it selects exactly the endpoints the list
  // ranks — a predicate that drifts between the two silently plots the wrong set.
  const nameCleanExpr = NAME_CLEAN_EXPR;
  const rc4xxExpr = RC_4XX_EXPR;
  const rc5xxExpr = RC_5XX_EXPR;
  const is4xx = `extend rc=toint(resultCode) | where ${rc4xxExpr}`;
  const is5xx = `extend rc=toint(resultCode) | where ${rc5xxExpr}`;
  const groupAKqls = [
    `requests | extend nameClean=iif(name has "?", substring(name, 0, indexof(name, "?")), name) | where success == false | summarize failCount=count(), p95=percentile(duration,95), p99=percentile(duration,99) by nameClean | join kind=leftouter (requests | extend nameClean=iif(name has "?", substring(name, 0, indexof(name, "?")), name) | summarize totalCount=count() by nameClean) on nameClean | project url=nameClean, totalCount=coalesce(totalCount,failCount), failCount, p95, p99 | order by failCount desc | take 10`,
    `requests | summarize avgMs=avg(duration), p99Ms=percentile(duration,99), maxMs=max(duration), n=count() by name | top 10 by maxMs desc | project url=name, avgMs=round(avgMs,1), p99Ms=round(p99Ms,1), maxMs=round(maxMs,1), count=n`,
    `requests | ${is4xx} | count`,
    `requests | ${is5xx} | count`,
    `exceptions | summarize count=count() by type | order by count desc | take 10`,
    `exceptions | project timestamp, type, outerMessage, method, assembly, operation_Name, innermostMessage, severityLevel, handledAt, cloud_RoleName, client_Browser, client_OS, innermostType, innermostMethod, parsedStack=tostring(details[0].parsedStack) | top 50 by timestamp desc`,
    `dependencies | where success == false | where resultCode in (${TIMEOUT_RESULT_CODES}) | extend nameClean = iif(name has "?", substring(name, 0, indexof(name, "?")), name) | summarize timeoutCount=sum(itemCount), p95=round(percentile(duration,95),0), maxMs=round(max(duration),0) by nameClean, resultCode, type | project name=nameClean, resultCode, type, p95, maxMs, timeoutCount | order by timeoutCount desc | take 15`,
  ];

  // Who counts as a distinct client. App Insights records the caller in two places and
  // neither is reliable alone: `customDimensions["Client IP Address"]` is set when the
  // app forwards it, `client_IP` is Azure's own view. '::1' is the loopback a warm-up
  // ping arrives as, and '0.0.0.0' / '::' are what App Insights stores when IP masking
  // blanks the address. Counting any of them puts one fake client in every bucket (and
  // geo-resolves it to a random country), so all three are dropped in every query below.
  //
  // Held in one const because "unique users", "top clients" and the Group B ranking all
  // have to agree on it — a definition that drifts between them produces a top-10 list
  // whose counts cannot be reconciled with the unique-user line above it.
  //
  // The key is an identity, not strictly an IP (the column is still called `ip`): behind a
  // proxy or ingress every request can carry the ingress address, or a blanked one, which
  // collapses the count. So prefer a real identity — authenticated id, then the browser
  // SDK's anonymous id — and fall back to the address chain above.
  // shortcut: a user with an id on some rows and none on others counts twice; upgrade by
  // resolving the id per session_Id if the probe shows partial coverage.
  const clientIpExpr =
    `extend dimIp=tostring(customDimensions["Client IP Address"]) ` +
    `| extend ip=iff(isnotempty(user_AuthenticatedId), user_AuthenticatedId, iff(isnotempty(user_Id), user_Id, ` +
      `iff(isnotempty(dimIp) and dimIp !in ("::1","::","0.0.0.0"), dimIp, iff(isnotempty(client_IP) and client_IP !in ("::1","::","0.0.0.0"), client_IP, "")))) ` +
    `| where isnotempty(ip)`;

  // The same user-agent source everywhere (CLIENT_UA_EXPR): the top-agent ranking, the
  // bot filter and the per-client agent list have to agree on it, or a client's agents
  // cannot be reconciled with the agent list beside them.
  const clientUaExpr = CLIENT_UA_EXPR;

  // Group B: client-based + SNAT + SQL/HTTP timeouts (6 queries → 1 HTTP call)
  const groupBKqls = [
    `requests | ${clientUaExpr} | where isnotempty(ua) | summarize n=count() by ua | top 10 by n desc | project userAgent=ua, count=n, rpm=round(todouble(n)/${spanMins},2)`,
    `requests | ${clientUaExpr} | where ${BOT_UA_PRED} | summarize n=count() by ua | top 10 by n desc | project userAgent=ua, count=n, rpm=round(todouble(n)/${spanMins},2)`,
    // High-frequency bursts identify by IP OR agent, unlike clientIpExpr which requires
    // an IP — a caller Azure could not resolve an address for is still a burst worth
    // seeing, so this one falls back to the agent as the identifier.
    `requests | ${clientUaExpr} | extend dimIp=tostring(customDimensions["Client IP Address"]) | extend rawIp=iff(isnotempty(dimIp) and dimIp !in ("::1","::","0.0.0.0"), dimIp, iff(isnotempty(client_IP) and client_IP !in ("::1","::","0.0.0.0"), client_IP, "")) | extend identifier=iff(isempty(rawIp), ua, rawIp) | where isnotempty(identifier) | summarize requestCount=count() by bin(timestamp,1m), identifier, client_CountryOrRegion, ua | summarize totalCount=sum(requestCount), peakRpm=max(requestCount), firstSeen=min(timestamp), lastSeen=max(timestamp) by identifier, client_CountryOrRegion, ua | where peakRpm > 5 | top 5 by totalCount desc | project timestamp=firstSeen, lastSeen, ip=identifier, country=client_CountryOrRegion, userAgent=ua, count=totalCount, rpm=todouble(peakRpm)`,
    `exceptions | where outerMessage has_any ("SocketException","No buffer space available","ENOBUFS","actively refused","Connection refused","timed out","ETIMEDOUT","SNAT") | project timestamp, type, outerMessage, method, assembly, operation_Name, innermostMessage, severityLevel, handledAt, cloud_RoleName, innermostType, innermostMethod, parsedStack=tostring(details[0].parsedStack) | top 50 by timestamp desc`,
    `exceptions | where outerMessage has_any ("timeout","Timeout","timed out","SqlException","SqlTimeout","TaskCanceledException","HttpRequestException","TimeoutException") | where not(outerMessage has_any ("SocketException","ENOBUFS","No buffer space available","actively refused","Connection refused","ETIMEDOUT","SNAT")) | project timestamp, type, outerMessage, method, assembly, operation_Name, innermostMessage, severityLevel, handledAt, cloud_RoleName, innermostType, innermostMethod, parsedStack=tostring(details[0].parsedStack) | top 50 by timestamp desc`,
  ];

  // Group C: socket-exception deep dive + socket-excluded generic exceptions
  // (8 queries → 1 HTTP call). Kept in its own batch so a failure here (e.g. an
  // unsupported column) cannot take down groups A/B.
  const socketBin = spanMins <= 60 ? '1m' : spanMins <= 360 ? '5m' : spanMins <= 1440 ? '15m' : spanMins <= 10080 ? '1h' : '6h';
  const socketProject = `project timestamp, type, outerMessage, method, assembly, operation_Name, innermostMessage, severityLevel, handledAt, cloud_RoleName, cloud_RoleInstance, innermostType, innermostMethod, operation_Id, itemCount, parsedStack=tostring(details[0].parsedStack)`;
  const groupCKqls = [
    // C0 — totals. trueCount uses sum(itemCount) so ingestion sampling does not undercount.
    `exceptions | where ${SOCKET_MATCH} | summarize records=count(), trueCount=sum(itemCount), instances=dcount(cloud_RoleInstance), operations=dcount(operation_Name), firstSeen=min(timestamp), lastSeen=max(timestamp)`,
    // C1 — which exception type / client library
    `exceptions | where ${SOCKET_MATCH} | extend exType=iff(isempty(innermostType), type, innermostType) | summarize records=count(), trueCount=sum(itemCount) by exType, assembly | order by trueCount desc | take 12`,
    // C2 — per instance: SNAT ports are allocated per worker, so skew matters
    `exceptions | where ${SOCKET_MATCH} | summarize records=count(), trueCount=sum(itemCount), operations=dcount(operation_Name), firstSeen=min(timestamp), lastSeen=max(timestamp) by instance=cloud_RoleInstance, roleName=cloud_RoleName | order by trueCount desc | take 20`,
    // C3 — burst vs steady leak
    `exceptions | where ${SOCKET_MATCH} | summarize trueCount=sum(itemCount) by bin(timestamp, ${socketBin}) | order by timestamp asc`,
    // C4 — which downstream target ate the ports (correlated via operation_Id)
    `exceptions | where ${SOCKET_MATCH} | distinct operation_Id | join kind=inner (dependencies | where success == false | project operation_Id, depTarget=target, depType=type, resultCode, duration, itemCount) on operation_Id | summarize count=sum(itemCount), avgDuration=round(avg(duration),0), p95=round(percentile(duration,95),0) by target=depTarget, depType, resultCode | order by count desc | take 15`,
    // C5 — raw records, full field set
    `exceptions | where ${SOCKET_MATCH} | ${socketProject} | top 50 by timestamp desc`,
    // C6 — generic types: neither socket-layer nor timeout (own tab)
    `exceptions | where ${GENERIC_MATCH} | summarize count=count(), trueCount=sum(itemCount) by type | order by count desc | take 10`,
    // C7 — generic records
    `exceptions | where ${GENERIC_MATCH} | project timestamp, type, outerMessage, method, assembly, operation_Name, innermostMessage, severityLevel, handledAt, cloud_RoleName, client_Browser, client_OS, innermostType, innermostMethod, parsedStack=tostring(details[0].parsedStack) | top 50 by timestamp desc`,
    // C8 — timeout totals
    `exceptions | where ${TIMEOUT_ONLY_MATCH} | summarize records=count(), trueCount=sum(itemCount), instances=dcount(cloud_RoleInstance), operations=dcount(operation_Name), firstSeen=min(timestamp), lastSeen=max(timestamp)`,
    // C9 — timeout types: which layer is timing out (SQL vs HTTP vs custom)
    `exceptions | where ${TIMEOUT_ONLY_MATCH} | summarize count=count(), trueCount=sum(itemCount) by type | order by count desc | take 10`,
    // C10 — timeout records
    `exceptions | where ${TIMEOUT_ONLY_MATCH} | project timestamp, type, outerMessage, method, assembly, operation_Name, innermostMessage, severityLevel, handledAt, cloud_RoleName, client_Browser, client_OS, innermostType, innermostMethod, parsedStack=tostring(details[0].parsedStack) | top 50 by timestamp desc`,
    // C11 — timeout over time
    `exceptions | where ${TIMEOUT_ONLY_MATCH} | summarize trueCount=sum(itemCount) by bin(timestamp, ${socketBin}) | order by timestamp asc`,
    // C12 — exact per-endpoint timeout totals and windows. Needed because the
    // detail records (C10) are capped at 50: counting groups from them understates
    // any endpoint with more than 50 records, and the summary's first/last seen is
    // the union across every endpoint, which cannot say which one started it.
    `exceptions | where ${TIMEOUT_ONLY_MATCH} | summarize records=count(), trueCount=sum(itemCount), firstSeen=min(timestamp), lastSeen=max(timestamp) by endpoint=operation_Name | order by trueCount desc | take 20`,
    // C13 — OOM totals
    `exceptions | where ${OOM_ONLY_MATCH} | summarize records=count(), trueCount=sum(itemCount), instances=dcount(cloud_RoleInstance), operations=dcount(operation_Name), firstSeen=min(timestamp), lastSeen=max(timestamp)`,
    // C14 — OOM records
    `exceptions | where ${OOM_ONLY_MATCH} | project timestamp, type, outerMessage, method, assembly, operation_Name, innermostMessage, severityLevel, handledAt, cloud_RoleName, client_Browser, client_OS, innermostType, innermostMethod, parsedStack=tostring(details[0].parsedStack) | top 50 by timestamp desc`,
  ];

  // Exceptions over time, grouped by throw site rather than by endpoint.
  //
  // The Group C lists rank endpoints, and an endpoint answers "which URL was hit",
  // not "which line threw". One faulty component reached from 300 pages reads as
  // 300 unremarkable endpoint rows; grouped by its frame it is a single tall line,
  // and the shape of that line says whether it is a deploy regression, a burst, or
  // a constant bleed.
  //
  // Sent on its own rather than appended to Group C, for the reason Group C is
  // itself separate: runBatch concatenates an array into ONE query, so any error —
  // an unsupported operator, a column this workspace lacks — fails every statement
  // in the batch. This is the most exotic query in the file, and it must not be
  // able to blank the Socket / Timeout / OOM tabs.
  //
  // Every bucket is computed in one pass (BUCKET_EXPR) so the UI can switch tabs
  // without a refetch. Shape: bin first, roll each site's bins into a list so the
  // ranking has one row per site to sort, keep the top ${EXC_LOC_TOP_N} per bucket,
  // then unpack. Ranking that way needs no second pass over the exceptions table —
  // the mv-apply resolving the frame is the expensive step and runs exactly once.
  //
  // row_number over a sorted stream rather than `partition by`: same top-N-per-
  // group result from operators with no strategy hints or partition-count limits.
  //
  // Grouped by FILE, not by frame — neither the line nor the method is part of the
  // key. A file reports several lines as it is edited between deploys, and several
  // methods because a component fails in more than one lifecycle hook; both split
  // one defect into lines that mean the same thing, share one legend label, and
  // halve each other's apparent height. A frame with no file (no PDB) falls back to
  // its method, which is then the only thing identifying it.
  //
  // The breakdown is not lost: excSiteKql below keeps method and line, as columns
  // of the drill-down table where they can be read rather than as a label.
  const excLocationKql =
    `exceptions | extend bucket = ${BUCKET_EXPR} | ${MEANINGFUL_FRAME_EXPR} ` +
    `| extend siteKey = iff(isnotempty(fFile), strcat(fAsm, " @ ", fFile), strcat(fAsm, " :: ", fMethod)) ` +
    // fAsm / fFile are functionally determined by siteKey, so grouping on them too
    // costs nothing and carries them through for the label without a second pass.
    // fMethod is NOT in the key — min() picks a representative, used only to label
    // a fileless frame, where siteKey already pins it to that one method.
    `| summarize binCount = sum(itemCount), methodAny = min(fMethod) ` +
      `by bucket, siteKey, fAsm, fFile, tb = bin(timestamp, ${socketBin}) ` +
    `| summarize bins = make_list(bag_pack("t", tb, "c", binCount)), total = sum(binCount), ` +
      `methodAny = min(methodAny) by bucket, siteKey, fAsm, fFile ` +
    `| order by bucket asc, total desc ` +
    `| extend rn = row_number(1, prev(bucket) != bucket) ` +
    `| where rn <= ${EXC_LOC_TOP_N} ` +
    `| mv-expand b = bins ` +
    `| project bucket, fAsm, methodAny, fFile, tb = tostring(b["t"]), trueCount = tolong(b["c"])`;

  // Per exception TYPE, the throw sites behind it — what the type drill-down
  // lists instead of one row per endpoint.
  //
  // The endpoint listing repeated the same stack frame for every URL that reached
  // it: a shared component threw on 300 pages and produced 300 rows reading "1",
  // burying the fact that it is one defect with 20,000 occurrences. Grouped by
  // frame it is one row, and the endpoint becomes an attribute of it — named when
  // it is the only one, counted when it is not.
  //
  // Counts are sampling-corrected totals over the whole window, not counts of the
  // 50 sampled detail records the old list could see.
  const excSiteKql =
    `exceptions | extend bucket = ${BUCKET_EXPR} | ${MEANINGFUL_FRAME_EXPR} ` +
    `| summarize trueCount = sum(itemCount), records = count(), ` +
      // make_set over the line numbers: the whole point of dropping the line from
      // the grouping key is that one site can carry several, listed together.
      `lineSet = make_set(fLine, ${EXC_SITE_MAX_LINES}), ` +
      `endpoints = dcount(operation_Name), sampleEndpoint = min(operation_Name) ` +
      `by bucket, type, fAsm, fMethod, fFile ` +
    `| order by bucket asc, type asc, trueCount desc ` +
    `| extend rn = row_number(1, prev(type) != type or prev(bucket) != bucket) ` +
    `| where rn <= ${EXC_SITE_TOP_N} ` +
    `| project bucket, type, fAsm, fMethod, fFile, lines = tostring(lineSet), endpoints, sampleEndpoint, trueCount, records`;

  // Group D: response-time breakdown (5 queries → 1 HTTP call). The Response row
  // only had avg / P99 / max for the whole app, which says a tail exists but not
  // where it comes from. These answer that: which endpoints own the time, how the
  // distribution is shaped, whether one worker is slow, and how much of the wait
  // is spent in downstream calls rather than in our own code.
  const groupDKqls = [
    // D0 — full percentile spread. Avg 200ms with P99 1.3s is a tail problem;
    // P50 sitting near P99 means everything is slow. Different investigations.
    `requests | summarize count=count(), avgMs=round(avg(duration),1), p50=round(percentile(duration,50),1), p75=round(percentile(duration,75),1), p95=round(percentile(duration,95),1), p99=round(percentile(duration,99),1), maxMs=round(max(duration),1)`,
    // D1 — total time contribution: count × avg, not max. Top-by-max finds one
    // freak request; this finds the endpoint actually costing users seconds.
    `requests | ${nameCleanExpr} | summarize count=count(), avgMs=round(avg(duration),1), p95=round(percentile(duration,95),1), totalMs=round(sum(duration),0) by nameClean | top 10 by totalMs desc | project url=nameClean, count, avgMs, p95, totalMs`,
    // D2 — App Insights stamps every request with a performanceBucket, so the whole
    // distribution shape is one summarize rather than a histogram query.
    `requests | where isnotempty(performanceBucket) | summarize count=count() by bucket=performanceBucket`,
    // D3 — per worker. Separates one bad instance from plan-wide degradation.
    `requests | where isnotempty(cloud_RoleInstance) | summarize count=count(), avgMs=round(avg(duration),1), p95=round(percentile(duration,95),1), p99=round(percentile(duration,99),1), maxMs=round(max(duration),1) by instance=cloud_RoleInstance | order by p95 desc | take 20`,
    // D4 — how much of the response was spent waiting on dependencies. Answers
    // "is this us or downstream" without opening a single trace.
    `requests | where isnotempty(operation_Id) | summarize reqMs=sum(duration) by operation_Id | join kind=leftouter (dependencies | summarize depMs=sum(duration) by operation_Id) on operation_Id | summarize totalReqMs=round(sum(reqMs),0), totalDepMs=round(sum(coalesce(depMs, 0.0)),0)`,
    // D5 — this site's own response timeline. The Response chart used to come from
    // the frontend's ARM metric, which has no API equivalent; querying it per App
    // Insights resource is what lets the FE and the API each have one.
    `requests | summarize avgMs=round(avg(duration),1), p95=round(percentile(duration,95),1) by bin(timestamp, ${topUrlBin}) | order by timestamp asc`,
    // D6 — the distributions split by outcome. Averaging successes together with
    // failures is how a burst of instant 500s makes a latency graph improve while
    // the service is down; this is the query that makes that visible.
    `requests | summarize count=count(), p50=round(percentile(duration,50),1), p95=round(percentile(duration,95),1), p99=round(percentile(duration,99),1), maxMs=round(max(duration),1) by success`,
    // D7 — error taxonomy. overSlo counts only successful responses, so a slow 500
    // is one explicit failure rather than one explicit plus one policy failure.
    `requests | summarize total=count(), failed=countif(success == false), fourXx=countif(toint(resultCode) >= 400 and toint(resultCode) < 500), fiveXx=countif(toint(resultCode) >= 500), overSlo=countif(success == true and duration > ${sloMs})`,
  ];

  // Group E: the Performance section (2 queries → 1 HTTP call).
  //
  // The existing Top / 4xx / 5xx lists answer three separate questions and cannot be
  // read together: an endpoint that is busy AND failing AND slow appears three times,
  // with a different metric each time and a different key each time (`urls` groups on
  // the raw name, the failure lists on nameClean). This merges them into one endpoint
  // set carrying all three golden signals — rate, errors, duration — so one row is
  // one endpoint and one chart can show whether its latency moved with its errors.
  //
  // Keyed on nameClean throughout. Merging the raw-name list with the nameClean lists
  // would emit '/order?id=1' and '/order' as two unrelated rows for one endpoint.
  const PERF_5XX_CAP = 50;
  // Every endpoint the section covers: the ten busiest, the ten worst 4xx, and every
  // endpoint with a 5xx up to the cap. Held in one const and joined by BOTH queries
  // below, because a row list and a timeline built from separately-derived key sets
  // drift silently — the chart plots endpoints no row can select, and vice versa.
  const perfKeyUnion =
    `union (requests | ${nameCleanExpr} | summarize c=count() by nameClean | top 10 by c desc | project nameClean), ` +
          `(requests | ${is4xx} | ${nameCleanExpr} | summarize c=count() by nameClean | top 10 by c desc | project nameClean), ` +
          `(requests | ${is5xx} | ${nameCleanExpr} | summarize c=count() by nameClean | top ${PERF_5XX_CAP} by c desc | project nameClean) ` +
    `| distinct nameClean`;
  const perfAggregates =
    `count=count(), c4=countif(${rc4xxExpr}), c5=countif(${rc5xxExpr}), ` +
    `avgMs=round(avg(duration),1), p95=round(percentile(duration,95),1)`;
  const groupEKqls = [
    // E0 — one row per endpoint, whole window. Ordered so a broken endpoint outranks a
    // busy one: an endpoint taking three requests and 500ing all three is the first
    // thing to look at, and sorting by traffic would bury it below fifty healthy rows.
    `requests | extend rc=toint(resultCode) | ${nameCleanExpr} ` +
    `| join kind=inner (${perfKeyUnion}) on nameClean | ${CLIENT_UA_EXPR} ` +
    // bots: of count, the requests from an automated client by user agent (BOT_UA_PRED).
    // Last, so the columns before it keep their positions.
    `| summarize ${perfAggregates}, p99=round(percentile(duration,99),1), maxMs=round(max(duration),1), bots=countif(${BOT_UA_PRED}) by nameClean ` +
    `| project url=nameClean, count, rpm=round(todouble(count)/${spanMins},2), fourXx=c4, fiveXx=c5, avgMs, p95, p99, maxMs, bots ` +
    `| order by fiveXx desc, fourXx desc, count desc`,
    // E1 — every request in the window as one timeline. This is what the chart draws before
    // any row is picked, so the section opens on the shape of the whole app's traffic rather
    // than on one arbitrary endpoint's.
    //
    // Deliberately NOT joined to perfKeyUnion: this is all endpoints, including the quiet
    // ones the merged set leaves out, so it will read higher than the request total printed
    // on the collapsed row — that figure is the merged set's. The panel says which is which.
    //
    // P95 here is a true app-wide percentile, unlike perfTotals' worstP95 — one KQL
    // percentile over the raw durations in the bucket, not a roll-up of per-endpoint
    // percentiles, which cannot be combined.
    `requests | extend rc=toint(resultCode) ` +
    `| summarize ${perfAggregates} by bin(timestamp, ${topUrlBin}) ` +
    `| project t=timestamp, count, c4, c5, avgMs, p95 | order by t asc`,
  ];

  // Group F: the Users section (2 queries → 1 HTTP call).
  //
  // Per App Insights resource, which is the whole point: the card's old app-level Users
  // row came from a frontend-only query, so an app's API had no user figures at all.
  const TOP_CLIENTS = 10;
  // The client ranking, in one place so F1's figures and F2's agents describe the same
  // ten addresses. Both join against it rather than each applying its own `top 10`.
  const topClientKey = `requests | ${clientIpExpr} | summarize n=count() by ip | top ${TOP_CLIENTS} by n desc | project ip`;
  // The agent ranking, matching Group B's userAgents list (also top 10 by count) — that
  // list supplies the rows the agent tab renders, and this supplies their lines.
  const topAgentKey = `requests | ${clientUaExpr} | where isnotempty(ua) | summarize n=count() by ua | top ${TOP_CLIENTS} by n desc | project ua`;
  const groupFKqls = [
    // F0 — distinct clients per bucket. dcount is approximate by design in KQL; that is
    // fine for a shape-of-traffic line and is why the figures below it are counts.
    `requests | ${clientIpExpr} | summarize users=dcount(ip) by bin(timestamp, ${topUrlBin}) | order by timestamp asc`,
    // F1 — the busiest clients, with enough detail to judge each one: how long it was
    // around, how many distinct endpoints it touched, and what it got back. One address
    // hitting one endpoint for an hour and collecting 404s is a prober; the same volume
    // spread over forty endpoints is a person.
    //
    // Country comes from max() rather than a group key: Azure's geo lookup can resolve one
    // IP to different regions across a window, and grouping on it would split a single
    // client into two rows that each look half as busy.
    `requests | ${clientIpExpr} | extend rc=toint(resultCode) ` +
    `| summarize n=count(), country=max(client_CountryOrRegion), firstSeen=min(timestamp), lastSeen=max(timestamp), ` +
      `urlCount=dcount(name), c4=countif(${rc4xxExpr}), c5=countif(${rc5xxExpr}) by ip ` +
    `| join kind=inner (${topClientKey}) on ip ` +
    `| project ip, country, count=n, rpm=round(todouble(n)/${spanMins},2), firstSeen, lastSeen, urlCount, fourXx=c4, fiveXx=c5 ` +
    `| order by count desc`,
    // F2 — each top client's dominant user agent, plus how many it presented.
    //
    // arg_max over a per-(ip, agent) count, not max(ua): max() on a string returns the
    // lexically largest agent, which is an arbitrary one. The dominant agent is the one
    // that identifies the client. `agents` counts the rest — a single address arriving
    // under a dozen agents is one machine rotating them, which is worth seeing.
    `requests | ${clientIpExpr} | ${clientUaExpr} | where isnotempty(ua) ` +
    `| join kind=inner (${topClientKey}) on ip ` +
    `| summarize uaN=count() by ip, ua ` +
    `| summarize arg_max(uaN, ua), agents=count() by ip ` +
    `| project ip, userAgent=ua, agents`,
    // F3 / F4 — per-client and per-agent request timelines, for the same ten of each that
    // the lists rank. These are what let a row be clicked and charted: the unique-user
    // line says traffic doubled, and only one client's own line says whether that was
    // everyone or one address.
    //
    // Inner-joined against the shared ranking consts rather than re-ranking, so every
    // listed row has a line and no line exists that no row can select.
    `requests | ${clientIpExpr} | join kind=inner (${topClientKey}) on ip ` +
    `| summarize n=count() by bin(timestamp, ${topUrlBin}), ip ` +
    `| project t=timestamp, key=ip, count=n | order by t asc`,
    `requests | ${clientUaExpr} | where isnotempty(ua) | join kind=inner (${topAgentKey}) on ua ` +
    `| summarize n=count() by bin(timestamp, ${topUrlBin}), ua ` +
    `| project t=timestamp, key=ua, count=n | order by t asc`,
  ];


  let failedUrlRows, slowUrlRows, total4xxRows, total5xxRows, errorTypeRows, errorDetailRows;
  let uaRows, botRows, hfRows, snatDetailRows, sqlHttpDetailRows;
  let depTimeoutRows;
  let insightResult;
  let groupCRows = null;
  let groupDRows = null;
  let groupERows = null;
  let groupFRows = null;
  let excLocationRows = null;
  let excSiteRows = null;

  if (summaryOnly) {
    // Only fetch summary aggregates needed for collapsed badges (2 HTTP calls)
    const [[t4xx, t5xx, etRows, dtRows], ins] = await Promise.all([
      runBatch([groupAKqls[2], groupAKqls[3], groupAKqls[4], groupAKqls[6]]),
      runQueryFull(insightKql),
    ]);
    total4xxRows = t4xx; total5xxRows = t5xx; errorTypeRows = etRows; depTimeoutRows = dtRows;
    insightResult = ins;
    failedUrlRows = null; slowUrlRows = null; errorDetailRows = null;
    uaRows = null; botRows = null; hfRows = null; snatDetailRows = null; sqlHttpDetailRows = null;
  } else {
    [[failedUrlRows, slowUrlRows, total4xxRows, total5xxRows, errorTypeRows, errorDetailRows, depTimeoutRows], [uaRows, botRows, hfRows, snatDetailRows, sqlHttpDetailRows], insightResult, groupCRows, groupDRows, groupERows, groupFRows, excLocationRows, excSiteRows] = await Promise.all([
      runBatch(groupAKqls),
      runBatch(groupBKqls),
      runQueryFull(insightKql),
      runBatch(groupCKqls),
      runBatch(groupDKqls),
      runBatch(groupEKqls),
      runBatch(groupFKqls),
      runQuery(excLocationKql),
      runQuery(excSiteKql),
    ]);
  }

  const parseOrErr = (rows, mapper) => Array.isArray(rows) ? rows.map(mapper) : rows;

  // ── Group C parse ──────────────────────────────────────────────────────────
  const cRows = (i) => (Array.isArray(groupCRows) && Array.isArray(groupCRows[i]) ? groupCRows[i] : null);
  const str = (v) => String(v ?? '');
  const num = (v) => Number(v) || 0;

  const socketDetailMapper = ([timestamp, type, outerMessage, method, assembly, operation_Name, innermostMessage, severityLevel, handledAt, cloud_RoleName, cloud_RoleInstance, innermostType, innermostMethod, operation_Id, itemCount, parsedStack]) => ({
    timestamp: str(timestamp), type: str(type) || 'Unknown', outerMessage: str(outerMessage), method: str(method),
    assembly: str(assembly), operation_Name: str(operation_Name), innermostMessage: str(innermostMessage),
    severityLevel: severityLevel != null ? Number(severityLevel) : null, handledAt: str(handledAt),
    cloud_RoleName: str(cloud_RoleName), cloud_RoleInstance: str(cloud_RoleInstance),
    innermostType: str(innermostType), innermostMethod: str(innermostMethod),
    operation_Id: str(operation_Id), itemCount: itemCount != null ? Number(itemCount) : 1,
    parsedStack: str(parsedStack),
  });

  const socketSummaryRow = cRows(0)?.[0] ?? null;
  const socketInsights = groupCRows == null ? null : {
    summary: socketSummaryRow ? {
      records:    num(socketSummaryRow[0]),
      trueCount:  num(socketSummaryRow[1]),
      instances:  num(socketSummaryRow[2]),
      operations: num(socketSummaryRow[3]),
      firstSeen:  str(socketSummaryRow[4]),
      lastSeen:   str(socketSummaryRow[5]),
    } : null,
    byType:     (cRows(1) ?? []).map(([exType, assembly, records, trueCount]) => ({ exType: str(exType) || 'Unknown', assembly: str(assembly), records: num(records), trueCount: num(trueCount) })),
    byInstance: (cRows(2) ?? []).map(([instance, roleName, records, trueCount, operations, firstSeen, lastSeen]) => ({ instance: str(instance) || 'unknown', roleName: str(roleName), records: num(records), trueCount: num(trueCount), operations: num(operations), firstSeen: str(firstSeen), lastSeen: str(lastSeen) })),
    timeline:   (cRows(3) ?? []).map(([t, count]) => ({ t: str(t), count: num(count) })),
    targets:    (cRows(4) ?? []).map(([target, depType, resultCode, count, avgDuration, p95]) => ({ target: str(target) || '(unknown)', depType: str(depType), resultCode: str(resultCode), count: num(count), avgDuration: num(avgDuration), p95: num(p95) })),
    details:    (cRows(5) ?? []).map(socketDetailMapper),
  };

  // ── Group D parse ──────────────────────────────────────────────────────────
  const dRows = (i) => (Array.isArray(groupDRows) && Array.isArray(groupDRows[i]) ? groupDRows[i] : null);
  const spreadRow = dRows(0)?.[0] ?? null;
  const depShareRow = dRows(4)?.[0] ?? null;
  const totalReqMs = depShareRow ? num(depShareRow[0]) : 0;
  const totalDepMs = depShareRow ? num(depShareRow[1]) : 0;
  const responseInsights = groupDRows == null ? null : {
    spread: spreadRow ? {
      count: num(spreadRow[0]),
      avgMs: num(spreadRow[1]),
      p50:   num(spreadRow[2]),
      p75:   num(spreadRow[3]),
      p95:   num(spreadRow[4]),
      p99:   num(spreadRow[5]),
      maxMs: num(spreadRow[6]),
    } : null,
    byTotalTime: (dRows(1) ?? []).map(([url, count, avgMs, p95, totalMs]) => ({
      url: str(url) || '(unknown)', count: num(count), avgMs: num(avgMs), p95: num(p95), totalMs: num(totalMs),
    })),
    buckets: (dRows(2) ?? []).map(([bucket, count]) => ({ bucket: str(bucket), count: num(count) })),
    byInstance: (dRows(3) ?? []).map(([instance, count, avgMs, p95, p99, maxMs]) => ({
      instance: str(instance) || 'unknown', count: num(count), avgMs: num(avgMs), p95: num(p95), p99: num(p99), maxMs: num(maxMs),
    })),
    // Dependency time can exceed request time when calls run in parallel, so the
    // share is capped — over 100% would read as a data error rather than as
    // "this endpoint fans out".
    dependencyShare: totalReqMs > 0 ? Math.min(100, Math.round(totalDepMs / totalReqMs * 1000) / 10) : null,
    series: (dRows(5) ?? []).map(([t, avgMs, p95]) => ({ t: str(t), avgMs: num(avgMs), p95: num(p95) })),
    seriesBin: Array.isArray(dRows(5)) ? topUrlBin : null,
    bySuccess: (() => {
      // KQL returns `success` as a bool or as the string "True" depending on the
      // schema version, so both spellings are accepted rather than assumed.
      const pick = (want) => {
        const row = (dRows(6) ?? []).find(r => String(r[0]).toLowerCase() === String(want));
        return row ? { count: num(row[1]), p50: num(row[2]), p95: num(row[3]), p99: num(row[4]), maxMs: num(row[5]) } : null;
      };
      return { ok: pick(true), failed: pick(false) };
    })(),
    errors: (() => {
      const row = dRows(7)?.[0];
      if (!row) return null;
      return { total: num(row[0]), failed: num(row[1]), fourXx: num(row[2]), fiveXx: num(row[3]), overSlo: num(row[4]) };
    })(),
    sloMs,
  };

  // ── Group E parse ──────────────────────────────────────────────────────────
  const eRows = (i) => (Array.isArray(groupERows) && Array.isArray(groupERows[i]) ? groupERows[i] : null);
  const perfEndpoints = (eRows(0) ?? []).map(([url, count, rpmVal, fourXx, fiveXx, avgMs, p95, p99, maxMs, bots]) => ({
    url: str(url) || '(unknown)',
    count: num(count), rpm: num(rpmVal),
    fourXx: num(fourXx), fiveXx: num(fiveXx),
    avgMs: num(avgMs), p95: num(p95), p99: num(p99), maxMs: num(maxMs),
    bots: num(bots),
  }));
  // The app-wide timeline behind the section's default chart. Empty rather than absent when
  // the query returns nothing, so the panel can tell "no traffic" from "no such query" —
  // `overallBin` is null only when E1 itself did not answer.
  const perfOverallSeries = (eRows(1) ?? []).map(([t, count, c4, c5, avgMs, p95]) => ({
    t: str(t),
    count: num(count), c4: num(c4), c5: num(c5),
    avgMs: num(avgMs), p95: num(p95),
  }));
  const performance = groupERows == null ? null : {
    endpoints: perfEndpoints,
    overallSeries: perfOverallSeries,
    overallBin: eRows(1) ? topUrlBin : null,
    // The 5xx arm of the key set is capped, so a wide outage can be trimmed. Reported
    // rather than silently truncated: a list that stops at exactly the cap reads as
    // "these are all of them" when it is not.
    fiveXxCap: PERF_5XX_CAP,
    fiveXxCapped: perfEndpoints.filter(e => e.fiveXx > 0).length >= PERF_5XX_CAP,
  };

  // ── Group F parse ──────────────────────────────────────────────────────────
  const fRows = (i) => (Array.isArray(groupFRows) && Array.isArray(groupFRows[i]) ? groupFRows[i] : null);
  // F2's agents are folded onto F1's rows here rather than shipped as a second list:
  // both describe the same ten clients, and one flat row is what the UI renders.
  const agentByIp = new Map((fRows(2) ?? []).map(([ip, userAgent, agents]) => [
    str(ip), { userAgent: str(userAgent), agents: num(agents) },
  ]));
  const userInsights = groupFRows == null ? null : {
    bin: Array.isArray(fRows(0)) ? topUrlBin : null,
    series: (fRows(0) ?? []).map(([t, users]) => ({ t: str(t), users: num(users) })),
    topIps: (fRows(1) ?? []).map(([ip, country, count, rpmVal, firstSeen, lastSeen, urlCount, fourXx, fiveXx]) => {
      const key = str(ip);
      const agent = agentByIp.get(key);
      return {
        ip: key || '(unknown)', country: str(country),
        count: num(count), rpm: num(rpmVal),
        firstSeen: str(firstSeen), lastSeen: str(lastSeen),
        urlCount: num(urlCount), fourXx: num(fourXx), fiveXx: num(fiveXx),
        userAgent: agent?.userAgent ?? '', agents: agent?.agents ?? 0,
      };
    }),
    // groupUrlSeries already turns flat [t, key, count] rows into one gap-preserving
    // series per key; only the field name differs, since these keys are addresses and
    // agents rather than URLs.
    clientSeries: (Array.isArray(fRows(3)) ? groupUrlSeries(fRows(3)) : []).map(({ url, series }) => ({ key: url, series })),
    agentSeries:  (Array.isArray(fRows(4)) ? groupUrlSeries(fRows(4)) : []).map(({ url, series }) => ({ key: url, series })),
  };

  const genericDetailMapper = ([timestamp, type, outerMessage, method, assembly, operation_Name, innermostMessage, severityLevel, handledAt, cloud_RoleName, client_Browser, client_OS, innermostType, innermostMethod, parsedStack]) => ({
    timestamp: str(timestamp), type: str(type) || 'Unknown', outerMessage: str(outerMessage), method: str(method),
    assembly: str(assembly), operation_Name: str(operation_Name), innermostMessage: str(innermostMessage),
    severityLevel: severityLevel != null ? Number(severityLevel) : null, handledAt: str(handledAt),
    cloud_RoleName: str(cloud_RoleName), client_Browser: str(client_Browser), client_OS: str(client_OS),
    innermostType: str(innermostType), innermostMethod: str(innermostMethod), parsedStack: str(parsedStack),
  });

  const timeoutSummaryRow = cRows(8)?.[0] ?? null;
  const timeoutInsights = groupCRows == null ? null : {
    summary: timeoutSummaryRow ? {
      records:    num(timeoutSummaryRow[0]),
      trueCount:  num(timeoutSummaryRow[1]),
      instances:  num(timeoutSummaryRow[2]),
      operations: num(timeoutSummaryRow[3]),
      firstSeen:  str(timeoutSummaryRow[4]),
      lastSeen:   str(timeoutSummaryRow[5]),
    } : null,
    types:    (cRows(9) ?? []).map(([type, count, trueCount]) => ({ type: str(type) || 'Unknown', count: num(count), trueCount: num(trueCount) })),
    details:  (cRows(10) ?? []).map(genericDetailMapper),
    timeline: (cRows(11) ?? []).map(([t, count]) => ({ t: str(t), count: num(count) })),
    byEndpoint: (cRows(12) ?? []).map(([endpoint, records, trueCount, firstSeen, lastSeen]) => ({ endpoint: str(endpoint) || '(unknown endpoint)', records: num(records), trueCount: num(trueCount), firstSeen: str(firstSeen), lastSeen: str(lastSeen) })),
  };

  const oomSummaryRow = cRows(13)?.[0] ?? null;
  const oomInsights = groupCRows == null ? null : {
    summary: oomSummaryRow ? {
      records:    num(oomSummaryRow[0]),
      trueCount:  num(oomSummaryRow[1]),
      instances:  num(oomSummaryRow[2]),
      operations: num(oomSummaryRow[3]),
      firstSeen:  str(oomSummaryRow[4]),
      lastSeen:   str(oomSummaryRow[5]),
    } : null,
    details: (cRows(14) ?? []).map(genericDetailMapper),
  };

  // Arrives as one row per (bucket, site, bin); the UI wants one entry per site
  // carrying its own series, so the bins are folded back together here.
  const excLocationSeries = (() => {
    const rows = excLocationRows;
    if (!Array.isArray(rows)) return null;
    const bySite = new Map();
    for (const [bucket, fAsm, fMethod, fFile, tb, trueCount] of rows) {
      // Keyed the way the query grouped: file when there is one, else method.
      const key = `${str(bucket)}|${str(fAsm)}|${str(fFile) || str(fMethod)}`;
      let site = bySite.get(key);
      if (!site) {
        site = {
          bucket: str(bucket) || 'generic',
          assembly: str(fAsm), method: str(fMethod), file: str(fFile),
          trueCount: 0, series: [],
        };
        bySite.set(key, site);
      }
      site.trueCount += num(trueCount);
      site.series.push({ t: str(tb), count: num(trueCount) });
    }
    const sites = [...bySite.values()];
    // KQL ordered by bin across all sites, so each site's own points are in
    // order but only incidentally — sort per site rather than rely on that.
    for (const s of sites) s.series.sort((a, b) => a.t.localeCompare(b.t));
    return sites.sort((a, b) => b.trueCount - a.trueCount);
  })();

  // Throw sites per exception type. `lines` arrives as a JSON array string from
  // make_set; 0 is the sentinel the frame expression uses for "no line info", so
  // it is dropped rather than displayed as line zero.
  const excSites = (() => {
    if (!Array.isArray(excSiteRows)) return null;
    return excSiteRows.map(([bucket, type, fAsm, fMethod, fFile, lines, endpoints, sampleEndpoint, trueCount, records]) => {
      let parsed = [];
      try {
        const raw = JSON.parse(str(lines) || '[]');
        if (Array.isArray(raw)) parsed = raw.map(n => Number(n) || 0).filter(n => n > 0).sort((a, b) => a - b);
      } catch { /* make_set always emits valid JSON; a malformed one just means no lines */ }
      return {
        bucket: str(bucket) || 'generic',
        type: str(type) || 'Unknown',
        assembly: str(fAsm), method: str(fMethod), file: str(fFile),
        lines: parsed,
        endpoints: num(endpoints),
        sampleEndpoint: str(sampleEndpoint),
        trueCount: num(trueCount),
        records: num(records),
      };
    });
  })();

  const errorTypesGeneric = cRows(6)
    ? cRows(6).map(([type, count, trueCount]) => ({ type: str(type) || 'Unknown', count: num(count), trueCount: num(trueCount) }))
    : null;
  const errorDetailsGeneric = cRows(7) ? cRows(7).map(genericDetailMapper) : null;

  let insight = null;
  if (insightResult && !insightResult.error && insightResult.rows?.length > 0) {
    const cols = insightResult.columns;
    const row = insightResult.rows[0];
    const get = (name) => { const i = cols.indexOf(name); return i >= 0 ? row[i] : null; };
    insight = {
      summary:               String(get('IncidentSummary') ?? ''),
      totalDependencies:     Number(get('TotalDependencies')     ?? 0),
      failedDependencies:    Number(get('FailedDependencies')    ?? 0),
      dependencyFailureRate: Number(get('DependencyFailureRate') ?? 0),
      dependencyP95:         Number(get('DependencyP95')         ?? 0),
      dependencyP99:         Number(get('DependencyP99')         ?? 0),
      totalRequests:         Number(get('TotalRequests')         ?? 0),
      failedRequests:        Number(get('FailedRequests')        ?? 0),
      requestFailureRate:    Number(get('RequestFailureRate')    ?? 0),
      requestP95:            Number(get('RequestP95')            ?? 0),
      requestP99:            Number(get('RequestP99')            ?? 0),
      socketLayerExceptions: Number(get('SocketLayerExceptions') ?? 0),
      timeoutExceptions:     Number(get('TimeoutExceptions')     ?? 0),
      oomExceptions:         Number(get('OomExceptions')         ?? 0),
      genericExceptions:     Number(get('GenericExceptions')     ?? 0),
      // Exact count of every exception row. errorCount only sums the top 10
      // types, so it undercounts whenever an app has more than 10 distinct types.
      totalExceptions:       Number(get('TotalExceptions')       ?? 0),
      uniqueUsers:           Number(get('UniqueUsers')           ?? 0),
    };
  }

  return {
    userAgents:  parseOrErr(uaRows,        ([ua, count, rpm])     => ({ userAgent: String(ua),  count: Number(count), rpm: Number(rpm) })),
    bots:        parseOrErr(botRows,       ([ua, count, rpm])     => ({ userAgent: String(ua),  count: Number(count), rpm: Number(rpm) })),
    highFreq:    parseOrErr(hfRows,        ([ts, lastSeen, ip, country, ua, count, rpm]) => ({ timestamp: String(ts), lastSeen: String(lastSeen), ip: String(ip), country: String(country), userAgent: String(ua), count: Number(count), rpm: Number(rpm) })),
    failedUrls:  parseOrErr(failedUrlRows, ([url, totalCount, failCount, p95, p99]) => ({ url: String(url), totalCount: Number(totalCount) || 0, count: Number(failCount) || 0, p95: Math.round(Number(p95) || 0), p99: Math.round(Number(p99) || 0) })),
    slowUrls:    parseOrErr(slowUrlRows,   ([url, avgMs, p99Ms, maxMs, count]) => ({ url: String(url), avgMs: Number(avgMs), p99Ms: Number(p99Ms), maxMs: Number(maxMs), count: Number(count) })),
    total4xx: Array.isArray(total4xxRows) && total4xxRows[0] ? Number(total4xxRows[0][0]) || 0 : null,
    total5xx: Array.isArray(total5xxRows) && total5xxRows[0] ? Number(total5xxRows[0][0]) || 0 : null,
    snatDetails: Array.isArray(snatDetailRows) ? snatDetailRows.map(([timestamp, type, outerMessage, method, assembly, operation_Name, innermostMessage, severityLevel, handledAt, cloud_RoleName, innermostType, innermostMethod, parsedStack]) => ({ timestamp: String(timestamp ?? ''), type: String(type ?? 'Unknown'), outerMessage: String(outerMessage ?? ''), method: String(method ?? ''), assembly: String(assembly ?? ''), operation_Name: String(operation_Name ?? ''), innermostMessage: String(innermostMessage ?? ''), severityLevel: severityLevel != null ? Number(severityLevel) : null, handledAt: String(handledAt ?? ''), cloud_RoleName: String(cloud_RoleName ?? ''), innermostType: String(innermostType ?? ''), innermostMethod: String(innermostMethod ?? ''), parsedStack: String(parsedStack ?? '') })) : null,
    sqlHttpDetails: Array.isArray(sqlHttpDetailRows) ? sqlHttpDetailRows.map(([timestamp, type, outerMessage, method, assembly, operation_Name, innermostMessage, severityLevel, handledAt, cloud_RoleName, innermostType, innermostMethod, parsedStack]) => ({ timestamp: String(timestamp ?? ''), type: String(type ?? 'Unknown'), outerMessage: String(outerMessage ?? ''), method: String(method ?? ''), assembly: String(assembly ?? ''), operation_Name: String(operation_Name ?? ''), innermostMessage: String(innermostMessage ?? ''), severityLevel: severityLevel != null ? Number(severityLevel) : null, handledAt: String(handledAt ?? ''), cloud_RoleName: String(cloud_RoleName ?? ''), innermostType: String(innermostType ?? ''), innermostMethod: String(innermostMethod ?? ''), parsedStack: String(parsedStack ?? '') })) : null,
    errorTypes: Array.isArray(errorTypeRows) ? errorTypeRows.map(([type, count]) => ({ type: String(type || 'Unknown'), count: Number(count) || 0 })) : null,
    errorCount: Array.isArray(errorTypeRows) ? errorTypeRows.reduce((s, [, c]) => s + (Number(c) || 0), 0) : null,
    errorDetails: Array.isArray(errorDetailRows) ? errorDetailRows.map(([timestamp, type, outerMessage, method, assembly, operation_Name, innermostMessage, severityLevel, handledAt, cloud_RoleName, client_Browser, client_OS, innermostType, innermostMethod, parsedStack]) => ({ timestamp: String(timestamp ?? ''), type: String(type ?? 'Unknown'), outerMessage: String(outerMessage ?? ''), method: String(method ?? ''), assembly: String(assembly ?? ''), operation_Name: String(operation_Name ?? ''), innermostMessage: String(innermostMessage ?? ''), severityLevel: severityLevel != null ? Number(severityLevel) : null, handledAt: String(handledAt ?? ''), cloud_RoleName: String(cloud_RoleName ?? ''), client_Browser: String(client_Browser ?? ''), client_OS: String(client_OS ?? ''), innermostType: String(innermostType ?? ''), innermostMethod: String(innermostMethod ?? ''), parsedStack: String(parsedStack ?? '') })) : null,
    dependencyTimeouts: Array.isArray(depTimeoutRows) ? depTimeoutRows.map(([name, resultCode, depType, p95, maxMs, count]) => ({ name: String(name ?? ''), resultCode: String(resultCode ?? ''), type: String(depType ?? ''), p95: Math.round(Number(p95) || 0), maxMs: Math.round(Number(maxMs) || 0), count: Number(count) || 0 })) : null,
    responseInsights,
    performance,
    userInsights,
    socketInsights,
    timeoutInsights,
    oomInsights,
    errorTypesGeneric,
    errorDetailsGeneric,
    excLocationSeries,
    excLocationBin: Array.isArray(excLocationRows) ? socketBin : null,
    excLocationTopN: EXC_LOC_TOP_N,
    // Surfaced rather than swallowed: the chart is the only consumer, and a silently
    // missing chart is indistinguishable from an app that simply has no exceptions.
    excLocationError: excLocationRows && excLocationRows.error ? String(excLocationRows.error) : null,
    excSites,
    excSiteTopN: EXC_SITE_TOP_N,
    excSiteError: excSiteRows && excSiteRows.error ? String(excSiteRows.error) : null,
    insight,
  };
}

module.exports = {
  getRequestInsights,
  groupUrlSeries,
};
