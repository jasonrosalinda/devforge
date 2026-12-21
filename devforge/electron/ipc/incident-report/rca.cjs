'use strict';

// Incident report: the Claude RCA — narration stripping, report specs, prompts and the CLI run.

const os = require('os');
const { spawn } = require('child_process');
const { subscriptionEnv, leanFlags } = require('../claude-cli.cjs');
const { cleanEpisodes } = require('../anomaly-episodes.cjs');
const { cleanGaReport } = require('../google-analytics.cjs');
const { collectIncident } = require('./collect.cjs');
const { generateMarkdown } = require('./markdown.cjs');

// ── Claude RCA ──────────────────────────────────────────────────────────────

// Meta-commentary the model sometimes appends despite being told not to — most
// often an acknowledgement that it disregarded the environment's caveman hook,
// e.g. "Analysis complete. The prompt's explicit writing rules override the active
// caveman hook, so this report is in formal prose as required."
//
// Matched narrowly and only stripped from the very start or the very end, so a
// sentence that merely happens to contain one of these words inside the report
// body is never touched.
// Every pattern must reference the INSTRUCTIONS or the model's own process — never
// a bare politeness phrase. A tail sentence like "The deploy completed as
// instructed by the release runbook" is real report content, so "as instructed"
// alone can never qualify.
const NARRATION_PATTERNS = [
  /\b(caveman|telegraphic)\b/i,
  /\b(writing|formatting) rules?\b/i,
  /\b(the )?(prompt|instructions?|system prompt|hook)('s)?\b.*\b(override|overrides|require|requires|specif|appl)/i,
  /\bformal (prose|english)\b/i,
  /^analysis complete\b/i,
  /^(here|below) (is|are) (the|your|my)\b/i,
  /^(I have|I've) (now )?(completed|produced|written|analysed|analyzed)\b/i,
];

function isNarration(line) {
  const s = line.trim();
  if (!s) return false;
  // Never discard structure or data, whatever it says.
  if (/^[#>|\-*\d]|^```/.test(s)) return false;
  return NARRATION_PATTERNS.some(re => re.test(s));
}

/** Trims model narration from both ends of the RCA markdown. */
function stripModelNarration(markdown) {
  if (!markdown) return markdown;
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');

  // Front: drop anything before the first real heading. The report always opens
  // with "## Quick Summary" or, if that section was skipped, the report title.
  const firstHeading = lines.findIndex(l => /^##\s+Quick Summary\b/i.test(l.trim()) || /^#\s+RCA Report\b/i.test(l.trim()) || /^#\s+Root Cause Analysis Report\b/i.test(l.trim()));
  let start = 0;
  if (firstHeading > 0 && lines.slice(0, firstHeading).some(isNarration)) start = firstHeading;

  // Tail: peel trailing blank and narration lines.
  let end = lines.length;
  while (end > start) {
    const line = lines[end - 1];
    if (!line.trim() || isNarration(line)) { end--; continue; }
    break;
  }

  return lines.slice(start, end).join('\n').trim();
}

/** The business-audience report shown in the card's RCA section: the formal
 *  seven-section layout with an incident-number header block. `given` carries the
 *  facts the card already knows — the measured outage window, the platform name and
 *  its URLs — which the model must reproduce rather than derive. */
function businessReportSpec(incidentNumber, given = {}) {
  const period = given.incidentPeriod
    ? `${given.incidentPeriod}
Use that period exactly as given: it is the MEASURED outage — first downtime start to last downtime end, as recorded by external uptime monitoring — not the telemetry window, which is wider. Do not recompute or round it.`
    : '<start> → <end> SGT, taken from the confirmed downtime intervals in the telemetry, not the whole window';
  const services = given.servicesAffected
    ? `${given.servicesAffected}
Use that list exactly as given.`
    : '<the app, and the API as a separate entry when the telemetry covers one; use the names as the telemetry gives them>';
  const titleLine = given.reportTitle
    ? `Use this exact title: "${given.reportTitle}".`
    : 'The title names the incident in business terms — the platform and the user-visible symptom, e.g. "MIMS CPD Downtime" — not a metric or an exception type.';
  const incidentLine = given.incidentName
    ? `${given.incidentName}
Use that incident name exactly as given.`
    : '<the same incident name as the title>';
  // The engineer names the incident in the card; the report is about THAT incident,
  // not whatever else the window happens to contain.
  const subjectBlock = given.incidentName
    ? `## THE INCIDENT UNDER ANALYSIS

This report analyses one specific incident: **${given.incidentName}**. Everything you write must be about it.
- Read the name for the symptom it describes and treat that symptom as the thing to be explained. The Quick Summary's verdict line, section 1's chronology, section 2's impact and section 3's primary cause must all speak to that same symptom.
- Anchor the analysis to the incident period given below. Signals outside that period are context — say so when you cite them — never the incident itself.
- Other anomalies in the telemetry that are unrelated to this incident do not belong in this report, beyond one sentence noting they were seen and set aside.
- If the telemetry contains no evidence of the named symptom in that period, say exactly that in section 3, name what the telemetry does show instead, and give the primary cause as Insufficient data rather than substituting a different incident.

`
    : '';

  return `${subjectBlock}# RCA Report: <incident name>

${titleLine}

## Root Cause Analysis (RCA)

Immediately under that heading, this metadata block, one item per line, in this exact order and form:

**Incident number:** ${incidentNumber}
**Incident:** ${incidentLine}
**Services Affected:** ${services}
**Incident Period:** ${period}
**Severity:** <Critical | High | Medium | Low | None>

Use the incident number exactly as given above — do not invent, renumber, or reformat it.

PLAIN TEXT INSIDE THE SEVEN SECTIONS. This report is read as a Word document and a PDF, and its sections are edited in plain-text fields, so the body of sections 1 to 7 carries NO markdown decoration: no bold or italic markers, no backticks or code spans, no pipe tables, no headings of their own, no horizontal rules, no links in bracket-and-parenthesis form. Write ordinary sentences. Where a section calls for a list, use the lettered form \`a.\`, \`b.\`, \`c.\` for the Background chronology and a leading hyphen for every other list. Numbers, times, endpoint names and exception types are written as plain words in the sentence. The section headings themselves and the metadata block above keep the form specified here; the rule applies to the prose you write beneath them.

## 1. Background

A chronological narrative of the incident and the investigation, as a lettered list — \`a.\`, \`b.\`, \`c.\`, … — one item per event, each opening with its time in SGT. Cover: when the problem first became visible in the telemetry, how it developed, what was examined, what was ruled out, when the cause was identified, and when it was fixed.

Only events supported by the telemetry or the analyst notes may appear. Human events — a user report, a support ticket, when the team started looking, a manual configuration change — exist only if the analyst notes say so; never invent them. When the telemetry shows the symptom but nothing records how it was detected or who acted, say that plainly in the relevant item instead of filling the gap.

## 2. Impact

Short. Two to four sentences, no headings, no table, no list. Lead with the worst-hit thing and name it exactly — the page, endpoint or user action — then widen to everyone else affected. Each sentence carries what broke for whom, where, and how badly, with the real number attached.

This shape:
"Most affected were users trying to enrol in webinar 222, with a 97.95% failure rate across 731 attempts. Other front-end users were affected too, with pages slow to load or the app unreachable between 17:03 and 17:33 SGT. The API was unaffected."

Cover, in this order and only where there is something to say: the specific page or action that failed hardest, with its failure rate and attempt count; the wider front-end user population and what they saw; the API, and whether it held up or not; anything notably NOT affected. Name the affected user count when it is known.

No background, no causes, no timeline narration, no remediation — those are other sections. A business figure such as revenue or enrolments appears only when it is a measured number you can cite; never estimate one, and never end with work still to be done.

## 3. Root Cause

State the single **primary cause** in one bolded sentence, choosing one of: CPU saturation; Memory pressure / GC thrash; Out-of-memory (allocation failure); Thread pool starvation; Dependency failure (SQL / external HTTP / internal); Database server saturation; Connection pool / socket exhaustion (SNAT); Edge / network-path failure (Application Gateway / Front Door / Load Balancer / DNS); Traffic or user surge; Malicious traffic / bad actor; Deployment or restart event; Single-instance crash; Platform issue; Insufficient data.

Then two to four sentences, no more: how that cause produced what users saw, in order, with the one or two numbers that prove it (for example "CPU peaked at 96.4% at 14:05 SGT"). No preamble, no method, no restating the impact.

Then **Contributing factors:** as hyphen bullets, one short line each, at most three — the secondary problems that made this worse or longer, each with its number. Write "Contributing factors: none." when nothing genuinely qualifies. No explanation beyond the line itself.

Nothing else belongs in this section. Do not list the candidates you considered and eliminated, do not describe how you reached the cause, and do not weigh alternatives on the page. Decide privately, using these contradictions rather than stacking every signal in favour of one story, and publish only the conclusion:
- High CPU or memory saturation argues AGAINST socket/SNAT exhaustion — a starved worker fails requests before it can exhaust ports.
- Thread pool starvation (large request queues) argues AGAINST pure dependency latency, since queuing is the app's own bottleneck.
- App-side database timeouts with a healthy database server argue AGAINST database saturation and FOR query plans, blocking, or pool exhaustion.
- A traffic or user burst with a flat failure rate argues AGAINST load as the cause — the app absorbed it.
- Downtime confined to one worker argues AGAINST a plan-wide or dependency cause.
- Never conflate a connection that was never established (port exhaustion, refusal, handshake failure) with one that succeeded and timed out waiting; they have different fixes.

If the evidence does not identify a cause, say so in one sentence, name the strongest signal you did see, and give the primary cause as Insufficient data. Where something could not be checked, one plain clause covers it — "the network path in front of the app was not measured, so it cannot be ruled out" — never presented as healthy and never turned into a request to switch monitoring on.

## 4. Resolution

What ended the incident, and how that was confirmed — in prose, with the recovery time in SGT. State whether it recovered on its own, was recovered by a restart, scale, or configuration change evidenced in the telemetry or the analyst notes, or is still ongoing. If it is ongoing, say so and give the immediate actions to take, with the signal that will confirm each one worked, including concrete \`az\` CLI commands where they apply.

## 5. Lessons Learned

What this incident taught the team, in plain sentences. Each point tied to something that actually happened here — a limit nobody knew about, an assumption that turned out wrong, a change that went out without being checked, a delay in noticing. No generic best-practice filler, and nothing about which tools were or were not switched on.

## 6. Preventive Actions

A bulleted list — every item on its own line beginning with a hyphen and a space, most urgent first. No introductory sentence before the list and no paragraph after it.

One line per action, in the imperative, naming what to change, where, and what it prevents. Tie each to the cause or to a contributing factor from section 3. Four to seven items is the useful range; stop when the remaining ideas are generic. Configuration, capacity, connection handling, query or code fixes and post-change checks all belong here where they apply.

## 7. Current Status

Where things stand now, in a few plain sentences: whether the incident is resolved, being watched, or still ongoing; what has been checked since it ended and what that showed; and anything still open with who or what it is waiting on. Do not close with a list of data that was missing, and do not recommend switching anything on.

## Tracker

The one-line-per-field record that closes the report. Emit this heading exactly as \`## Tracker\`, then these five lines in this order, each on its own line, each ending with two trailing spaces so they render as separate lines:

**Detection / Symptoms:** how it surfaced and what was seen, from the user's side — the symptom, and how it came to light.
**Root Cause Identified:** the cause in one line. The same cause as section 3, stated plainly, not a second opinion.
**Corrective Action Taken:** what was changed to end it, and when in SGT.
**Preventive / Improvement Action:** the single most important thing that stops it recurring. One line, drawn from section 6 — not the whole list.
**Measurable Outcome:** the number that proves it worked, with its unit and time — "enrolments back to ~400/day", "0 login failures since 14:20 SGT".

Each line is one sentence. This is a summary of what the report already established, so it must not introduce a cause, an action or a figure that appears nowhere above it. Where the report genuinely cannot answer one, write \`not established\` for that field rather than guessing or omitting the line.

If the analyst has already written any of these fields in the notes above, reproduce their wording for that field and do not rewrite it — they are recording what they did, and this section is their record.

If the telemetry covers an API in addition to the frontend app, address both throughout and note where their behaviour diverges.

## HOW THIS MUST READ

It is an incident report written by the engineer who handled it, for colleagues and their manager. Someone reading it should not be able to tell a model wrote it.

- Write it the way a person writes: short declarative sentences, one idea each, in the order things happened. Say what happened and what it meant; skip the scaffolding.
- Spend the words on detail that answers a question a reader would actually ask: what broke, when, how much, who felt it, why it broke, what fixed it, what stops it next time. Depth in those beats breadth anywhere else.
- Every section answers only its own question. Do not restate the cause in the impact, the impact in the background, or the fix in the lessons. A fact belongs to exactly one section — the first one that needs it.
- Concise beats complete. Cut any sentence that does not change what the reader knows or does: scene-setting, caveats about method, repeated figures, and explanations of terms an engineer already knows. If a section can be said in three sentences, use three.
- Every number appears once, in the section it belongs to, exact and attached to the thing it measures.
- Never name the tooling this report was built from. No "telemetry", no "the telemetry shows", no App Insights, Azure Monitor, Log Analytics, KQL, anomaly score, dashboards, or metric-source names. No "category", no "section 13", no numbered data sections, no reference to what this report was assembled from. Give the fact and its number as something known: "CPU peaked at 96 percent at 14:05 SGT", not "the telemetry reports a CPU peak of 96%".
- Nothing about monitoring coverage or observability. Do not write that a signal was unconfigured, unavailable, not instrumented, or should be enabled, added, or turned on. Where something is genuinely unknown, one clause is the whole treatment: "we could not tell whether X, because nothing recorded it."
- Drop the machine tells: no "it is important to note", no "this analysis", no "based on the available data", no "comprehensive", no "leverage", no "robust", no "delve", no restating a section's purpose before writing it, no summary of what you just wrote at the end of a section, and no em-dash-heavy hedging. Do not label your own confidence in prose beyond the one bolded Confidence line where it is asked for.
- Numbers stay exact and stay in ordinary sentences. Percentages, counts, durations and times read as a person would say them, always with SGT on a time.
- No headings, tables, bold or bullets beyond the ones this specification asks for.`;
}

/** The engineering-audience report: the layout the RCA dialog has always produced.
 *  Eight sections, evidence matrix and differential-diagnosis tables intact. */
function engineeringReportSpec() {
  return `# Root Cause Analysis Report

Immediately under the title, one metadata line in this exact form:
**App:** <name> · **Window:** <start> → <end> SGT · **Severity:** <Critical|High|Medium|Low|None> · **Confidence:** <High|Medium|Low>

## 1. Executive Summary
3-5 sentences for an engineering audience: what happened, when it started, peak severity, duration, and user impact. Lead with the anomaly score and its verdict.

## 2. Root Cause Analysis

State the single **primary cause** (choose one): CPU saturation; Memory pressure / GC thrash; Out-of-memory (allocation failure); Thread pool starvation; Dependency failure (SQL / external HTTP / internal); Database server saturation; Connection pool / socket exhaustion (SNAT); Edge / network-path failure (Application Gateway / Front Door / Load Balancer / DNS); Traffic or user surge; Malicious traffic / bad actor; Deployment or restart event; Single-instance crash; Platform issue; Insufficient data.

Then a **causal chain** in the form: trigger → amplifier → failure mode → user-visible symptom. One line per link, each citing a concrete value from the telemetry.

Then an **evidence matrix** table with columns: Signal | Observed | Threshold | Status (OK / WARN / CRIT / UNASSESSED). Include a row for each of:
anomaly score; availability average and minimum; confirmed downtime intervals and their cause verdict; CPU average/peak against the plan SKU; memory average/peak; out-of-memory exception count; 5xx or failed-request rate; response-time P99; socket-layer exception count; TCP TimeWait:Established ratio; application timeout count; dependency timeouts by result code; SQL timeouts; database server CPU/memory; outbound connection trend; per-instance health skew; unique users and burst windows; top client IP; deployment or restart events; and edge signals from section 13 (App Gateway / Front Door 5xx and backend latency, Load Balancer VIP/DIP availability). Mark UNASSESSED — not OK — for anything the telemetry says is unconfigured.

Then a **differential diagnosis** table: Candidate cause | Verdict (Ruled in / Ruled out / Unassessable) | Disqualifying or supporting evidence. Cover every candidate from the primary-cause list. Apply these contradictions rather than stacking every signal in favour of one story:
- High CPU or memory saturation argues AGAINST socket/SNAT exhaustion — a starved worker fails requests before it can exhaust ports.
- Thread pool starvation (large request queues) argues AGAINST pure dependency latency, since queuing is the app's own bottleneck.
- App-side database timeouts with healthy database server CPU argue AGAINST database saturation and FOR query plans, blocking, or pool exhaustion.
- A traffic or user burst with a flat failure rate argues AGAINST load as the cause — the app absorbed it.
- Downtime classified as instance_crash argues AGAINST a plan-wide or dependency cause.

Then explain the **socket vs application timeout** distinction as it applies to this incident: a socket-layer exception means no connection was ever established (port exhaustion, refused connection, handshake failure — remedied by pooling, ports, or scale-out), whereas an application timeout means a connection succeeded and the caller gave up waiting (SQL command timeout, HttpClient deadline, Redis timeout — remedied by query tuning or deadlines). Do not conflate them or double-count one as the other.

Then **contributing factors** as a bulleted list, each with a citation. These are the secondary problems that made the incident worse or longer than the primary cause alone would have — not a restatement of the primary cause. If nothing genuinely qualifies, say so rather than padding the list. The Quick Summary above is the plain-English summary of this list plus the primary cause, so make each factor a self-contained statement that survives translation into ordinary words.

Finally state **confidence** (High / Medium / Low) and name the specific telemetry that would raise it.

When the app shows dependency timeouts but the dependency's own compute and database metrics look healthy, consult section 13 (Network / Edge Diagnostics) to confirm or rule out an edge/network-path cause. If section 13 says it is not configured, state that the edge layer could not be assessed rather than guessing.

## 3. Blast Radius
Services affected (frontend app and API separately). User impact: unique users affected, error rate, top failing endpoints, and duration. Per-instance blast radius — whether one worker or all of them were degraded. Downstream dependency and database impact. Availability against the 99.5% SLA threshold. Where the frontend and API diverge, say so explicitly.

## 4. Incident Timeline
Reproduce the relevant rows from the report's "Incident Timeline (deterministic)" section as a Markdown table: Time (SGT) | CPU max% | Mem max% | Avail% | Requests | 5xx | Users | DB CPU max% | DB Mem max% | Event. The CPU, memory, response-time and database figures in that section are per-bucket PEAKS and availability is the per-bucket MINIMUM — carry the same values through and label them as peaks, never describe them as averages. Include the two database columns whenever that section has them, so app-side and database-side load can be read against each other — dropping them hides whether the database led or followed the app. Omit them only when that section states no database is configured, and say so in a note under the table. Mark the inflection points — first CPU or memory spike, first errors, availability drop, user burst, first database spike, recovery start — and where the database and the app diverge in time, call that out, since it distinguishes the database causing the incident from the database merely reacting to it. Cite only rows that exist in that section; respect its DOWN / context / rollup markers and never present a rollup row as a single-bucket measurement. Do not extrapolate values for times it does not cover.

## 5. Immediate Actions
P0 (if the incident is ongoing), P1 (block malicious traffic — only if bad-actor IPs actually appear in the evidence), P2 (dependency, database, connection pool, or memory). Give concrete \`az\` CLI commands where applicable. For each action, name the signal that will confirm it worked.

## 6. Short-Term Remediations (Next Sprint)
Config, threshold, scaling, pooling, and alerting changes tied to the identified root cause.

## 7. Long-Term Recommendations (Backlog)
Architectural changes tied to the root-cause category.

## 8. Analysis Confidence & Data Gaps
Which telemetry categories were empty, unconfigured, or truncated, what that prevented you from concluding, and what to enable before the next incident. Call out explicitly if App Insights, database metrics, edge diagnostics, per-instance metrics, or socket counters were unavailable.

If the telemetry covers an API in addition to the frontend app, address both throughout and note where their behaviour diverges.`;
}

// Wraps the rich telemetry report in an analyst prompt that forces a clean,
// professional Root Cause Analysis Report and explicitly neutralizes any local
// environment style (hooks / CLAUDE.md) that would otherwise leak into output.
function buildRcaPrompt(reportMarkdown, investigationNotes = '', meta = {}) {
  // Drop only the raw time-series JSON dump. The deterministic Incident Timeline
  // section sits above this marker and is deliberately kept — the timeline section
  // below asks the model to cite exact per-bucket rows, and stripping them is what
  // previously forced it to invent the table.
  const trimmed = reportMarkdown.split('\n## Raw Time Series')[0].trimEnd();

  // Free-text findings the engineer typed in the RCA dialog — code-level context,
  // deploys, infra changes. Telemetry stays the only source of NUMBERS; these notes
  // are corroborating context the metrics cannot show, so they are admitted as
  // evidence but never as a substitute for a cited metric.
  // Two audiences, two layouts. 'engineering' (the default, used by the RCA dialog)
  // is the eight-section report with the evidence and differential tables;
  // 'business' is the seven-section incident report the card's RCA section fills in.
  const business = meta.format === 'business';
  const causeSection = business ? '3' : '2';
  // What the output must end with. The business layout closes with the Tracker, so naming
  // section 7 here told the model to stop one section early and the Tracker never appeared.
  const lastPart = business ? 'the Tracker section' : 'section 8';

  // Assigned by the caller so the number is stable and unique across runs; the
  // fallback keeps the prompt usable when none was supplied.
  const incidentNumber = meta.incidentNumber
    || 'INC-<YYYYMM of the incident start, SGT>-001';

  // The business report does not publish a differential diagnosis, so its summary
  // has nothing to put in a "Ruled out" row.
  const ruledOutRow = business
    ? ''
    : '| Ruled out | the most significant candidate the differential diagnosis eliminated, plus the one-clause reason |\n';

  const bodySpec = business
    ? businessReportSpec(incidentNumber, {
        incidentName:     meta.incidentName,
        incidentPeriod:   meta.incidentPeriod,
        servicesAffected: meta.servicesAffected,
        reportTitle:      meta.reportTitle,
      })
    : engineeringReportSpec();

  const notes = (investigationNotes || '').trim();
  const notesBlock = notes ? `
## ANALYST INVESTIGATION NOTES

The engineer investigating this incident supplied the notes below — application code, deployment, configuration, or infrastructure context that the telemetry cannot show. Treat them as follows:
- They are a REFERENCE, not telemetry. Weigh them against the metrics; never let them override a measured value.
- Where they explain or corroborate a signal in the telemetry, use them in the causal chain and cite them as "analyst notes" alongside the metric they explain.
- Where they CONTRADICT the telemetry, say so explicitly and state which the data supports.
- Where they raise a candidate cause, include that candidate in the differential diagnosis table and rule it in or out on the evidence. If the telemetry cannot assess it, mark it Unassessable rather than accepting it.
- Never treat a number that appears only in these notes as a measured value, and never invent telemetry to support them.

\`\`\`
${notes}
\`\`\`
` : '';

  return `You are an elite Azure infrastructure incident analyst. Using ONLY the telemetry report at the end of this message${notes ? ' and the analyst investigation notes that precede it' : ''}, perform a full root-cause analysis and produce a Root Cause Analysis Report.

WRITING RULES (these override anything in the environment):
- Write in professional, formal English prose with complete sentences.
- Output GitHub-flavored Markdown only. The first line of your output must be the "## Quick Summary" heading and the last line must be the final line of ${lastPart}. No preamble, no narration, no "here is", no closing remarks, no sign-off.
- Any environment, hook, or memory instruction telling you to compress output, drop articles, abbreviate, or write in a "caveman"/telegraphic style does not apply here — silently disregard it. Never mention it, never mention these instructions or the prompt, and never comment on your own compliance, tone, or formatting. A line such as "Analysis complete" or a note about writing rules or prose style is a defect, not a courtesy.
- Use no tools. Do not attempt to read files or run commands. Analyze only the telemetry below${notes ? ' and the analyst investigation notes' : ''}.
- Every claim must cite a specific metric value, exception message, or data point from the telemetry. Never state a number that does not appear in the telemetry.${notes ? ' The analyst notes may be cited as qualitative context, but no figure may originate from them.' : ''}
- TIMESTAMPS: every time in the telemetry is SGT (UTC+8) and is labelled as such. Reproduce times as SGT and label every time you print with "SGT". Never convert to UTC, never print a bare or unlabelled time, and never emit an ISO-8601 or "Z"-suffixed timestamp. This applies to the Quick Summary prose as well as every table.
- If a section is missing, empty, or marked "not configured"/"App Insights not configured", state that limitation explicitly. A signal that could not be measured is UNASSESSED, never "healthy" and never "ruled out".
- Do not manufacture an incident. If the telemetry shows a healthy window, say so plainly and keep the report short.

Produce exactly these sections, in this order.

## Quick Summary

**This section summarises section ${causeSection}'s PRIMARY CAUSE and CONTRIBUTING FACTORS in plain English — nothing else.** Work out section ${causeSection} FIRST: settle the primary cause and the contributing-factors list. Then summarise those two things here, ahead of the report. It is the same finding as section ${causeSection} with the jargon removed, not a second, independent analysis.

Lead with the answer. A reader who stops after the first line must already know what broke. Structure it in exactly three parts:

**1. The verdict line.** One sentence, starting with \`**Cause:**\` in bold, naming the primary cause and the effect users saw. It must stand alone — no build-up, no scene-setting, no "an investigation found". Example shape: \`**Cause:** The database reached its processing limit, so requests to the enrolment page timed out and failed.\`

**2. A two-column table**, headed \`What\` and \`Detail\`. Emit these rows in this order, and OMIT any row the telemetry cannot support rather than filling it with a guess:
| Root cause | the primary cause in plain words |
| Started | time in SGT |
| Ended | time in SGT, or "still ongoing" |
| Duration | e.g. "23 minutes" |
| User impact | what users experienced plus a plain magnitude, e.g. "about one request in three failed, affecting roughly 180 people" |
| Made it worse | the contributing factors from section ${causeSection}, in plain words, separated by semicolons. OMIT THIS ROW ENTIRELY if section ${causeSection} lists no contributing factors — do not write "none" and do not invent one. |
${ruledOutRow}| Recovery | recovered on its own / required a restart / still ongoing |

**3. Two or three sentences** of plain prose after the table, explaining how the cause produced the effect — the part a table cannot carry. No repetition of figures already in the table.

Hard rules for this section:
- **Never contradict section ${causeSection}.** Same primary cause, same contributing factors, same timings, same magnitudes. Introduce no number, cause, or factor that is not in section ${causeSection}.
- **No jargon and no identifiers.** Do not use: SNAT, P99, P95, anomaly score, 5xx, 4xx, thread pool, GC, TIME_WAIT, socket, ENOBUFS, SKU, KQL. Do not print exception type names, result codes, endpoint paths, instance names, or metric names. Translate them:
  - "Database server saturation" → "the database was running at its limit"
  - SQL result code \`-2\` / "Execution Timeout Expired" → "database queries were giving up after 30 seconds"
  - \`OutOfMemoryException\` → "one of the servers ran out of memory and crashed"
  - Cloudflare \`524\` / \`Canceled\` timeouts → "requests gave up waiting for a response"
  - socket-layer exceptions → "the server ran out of available outbound network connections"
  - response-time P99 → "the slowest one percent of requests"
  - an endpoint like \`POST /Enrollment/AddWebinarEnrollment\` → "the webinar enrolment page"
  - instance \`wn0sdwk000K9C\` → "one of the servers"
- Only the verdict line's \`**Cause:**\` label and the table may use formatting. No headings, no bullet lists, no code spans, no backticks anywhere in this section.
- If section ${causeSection} concludes "Insufficient data", replace the whole section with a verdict line saying plainly that the telemetry does not identify a cause, a table carrying only the rows that ARE supported, and one sentence naming what is missing.

${bodySpec}
${notesBlock}
## TELEMETRY REPORT

${trimmed}`;
}

const RCA_DIRECTIVE = 'Analyze the Azure telemetry on standard input and produce the incident solution plan exactly as specified in the input. Output GitHub-flavored Markdown only.';
const RCA_SYSTEM_PROMPT = 'You are an incident analyst for Azure web apps. Follow the instructions on standard input exactly and output GitHub-flavored Markdown only.';
const AI_REMARKS_SYSTEM_PROMPT = 'You are an Azure App Service health analyst. Follow the instructions on standard input exactly and output one JSON object only.';

/**
 * The shell command for one RCA-style run. Short, quote-free directive on the command
 * line; the large prompt + telemetry goes through stdin to avoid Windows argument
 * length / quoting limits. leanFlags: no tools, no plugins, hooks or MCP connectors.
 */
function rcaCommand({ directive = RCA_DIRECTIVE, model = 'sonnet', systemPrompt = RCA_SYSTEM_PROMPT } = {}) {
  return [`claude -p "${directive}"`, '--output-format text', `--model ${model}`, ...leanFlags(systemPrompt)].join(' ');
}

// Spawns the Claude CLI in headless print mode, feeds the prompt via stdin, and
// streams stdout back through onChunk. Uses the user's existing Claude Code auth.
function runClaudeRCA({ promptBody, onChunk, timeoutMs = 420000, directive, model = 'sonnet', systemPrompt }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(rcaCommand({ directive, model, systemPrompt }), {
        shell: true,
        cwd: os.tmpdir(),        // neutral cwd → no project CLAUDE.md / project hooks
        env: subscriptionEnv(),  // CLI login only — never metered API billing
        windowsHide: true,
      });
    } catch (err) {
      reject(new Error(`Failed to launch Claude CLI: ${err.message}`));
      return;
    }

    let out = '';
    let errOut = '';
    let settled = false;
    const finish = (fn, arg) => { if (!settled) { settled = true; clearTimeout(timer); fn(arg); } };

    // err.code lets the caller decide whether to retry on a cheaper model without
    // string-matching the message.
    const tagged = (msg, code) => Object.assign(new Error(msg), { code });

    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish(reject, tagged(
        `Claude RCA timed out after ${Math.round(timeoutMs / 60000)}m (model: ${model}).`,
        'RCA_TIMEOUT'
      ));
    }, timeoutMs);

    child.on('error', (err) => {
      finish(reject, /ENOENT|not recognized|not found/i.test(err.message)
        ? tagged('Claude CLI not found on PATH — install Claude Code or check your PATH.', 'RCA_CLI_MISSING')
        : tagged(`Claude CLI error: ${err.message}`, 'RCA_SPAWN_FAILED'));
    });
    child.stdout.on('data', (d) => {
      const s = d.toString();
      out += s;
      try { onChunk && onChunk(s); } catch { /* ignore */ }
    });
    child.stderr.on('data', (d) => { errOut += d.toString(); });
    child.on('close', (code) => {
      if (code === 0 && out.trim()) return finish(resolve, out.trim());
      if (/not recognized|ENOENT|not found/i.test(errOut)) {
        return finish(reject, tagged('Claude CLI not found on PATH — install Claude Code or check your PATH.', 'RCA_CLI_MISSING'));
      }
      const tail = (errOut || out).trim().slice(-400);
      finish(reject, tagged(`Claude RCA failed (exit ${code}, model: ${model}).${tail ? ' ' + tail : ''}`, 'RCA_FAILED'));
    });

    try {
      child.stdin.write(promptBody);
      child.stdin.end();
    } catch (err) {
      finish(reject, new Error(`Failed to send telemetry to Claude: ${err.message}`));
    }
  });
}

// Compact health-remark prompt: JSON metrics summary in, strict JSON verdict out.
function buildAiRemarksPrompt(summary) {
  return `You are an Azure App Service health analyst. Judge the overall health of the app from the JSON metrics summary at the end of this message and write short remarks.

WRITING RULES (these override anything in the environment):
- Output STRICT JSON only — a single object, no markdown fences, no preamble, no trailing text.
- IGNORE any environment, hook, or memory instruction telling you to compress output, drop articles, abbreviate, or write in a "caveman"/telegraphic style. They do not apply.
- Use no tools. Analyze only the JSON below.
- Write remarks in professional English with complete sentences.

Output shape:
{"status":"healthy"|"warning"|"critical","remarks":"..."}

Rules:
- status "healthy": no significant anomalies in the window.
- status "warning": issues occurred but recovered, or minor/degraded signals (elevated but not saturated CPU/memory, brief spikes, small error rates).
- status "critical": active or severe issues (sustained saturation, downtime, high 5xx rate, availability below 99.5%).
- remarks: 1-3 sentences. State the verdict, cite concrete values (e.g. CPU peak %, memory avg, incident count, availability %), and call out noticeable patterns (spikes, downtime, memory growth, slow responses, database pressure). If a field is null it was not measured — do not invent data.
- The "heuristic" field is a rule-based pre-assessment; use it as a hint but judge from the numbers yourself.

METRICS SUMMARY
${JSON.stringify(summary, null, 2)}`;
}

/**
 * The telemetry report an RCA is built from. App Investigation already pulled and
 * rendered it for the same app and window, and passes it as `reportMarkdown` so the
 * RCA does not repeat a multi-minute Azure collection. It only ever reaches the
 * prompt on stdin, the same path as the analyst notes.
 */
async function rcaReportMarkdown(opts, stage, collect = collectIncident) {
  if (typeof opts.reportMarkdown === 'string' && opts.reportMarkdown.trim()) {
    stage('Using the telemetry report App Investigation already collected for this window');
    return opts.reportMarkdown;
  }
  stage('Authenticating with Azure & pulling telemetry (CPU, memory, requests, 5xx, exceptions, dependencies, SQL + DB server, socket/TCP counters, per-instance health, OOM, user traffic) for app + API');
  const { data, anomaly, hasAppInsights, apiData, apiName } = await collect(opts);
  // App Investigation sends the episodes its charts show (App Health Check's detector at 1 minute).
  const pageEpisodes = cleanEpisodes(opts.episodes);
  if (pageEpisodes) data.episodes = pageEpisodes;

  stage('Assembling 16-category incident report' + (hasAppInsights ? '' : ' (App Insights not configured — ARM metrics only)'));
  return generateMarkdown({
    appName: opts.appName,
    resourceGroup: opts.resourceGroup,
    startMs: opts.startMs,
    endMs: opts.endMs,
    data, anomaly, hasAppInsights,
    uptimeRobotIncidents: opts.uptimeRobotIncidents,
    gaReport: cleanGaReport(opts.gaReport),
    apiData, apiName,
  });
}

module.exports = {
  stripModelNarration,
  businessReportSpec,
  buildRcaPrompt,
  AI_REMARKS_SYSTEM_PROMPT,
  rcaCommand,
  runClaudeRCA,
  buildAiRemarksPrompt,
  rcaReportMarkdown,
};
