/** Pure pieces of the RCA run shared by App Health Check and App Investigation. */

/** The card's RCA section is an editable form; its composed markdown wins over the raw stream. */
export function rcaOutputOf(draft: string, text: string): string {
    return draft.trim() ? draft : text;
}

/** Two RCA runs for the same app (the card and App Investigation) share channels; runId keeps them apart. */
export function acceptsRcaEvent(data: { appKey: string; runId?: string | undefined }, appKey: string, runId: string): boolean {
    return data.appKey === appKey && data.runId === runId;
}

export function newRunId(): string {
    return globalThis.crypto?.randomUUID?.() ?? `run-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * An App Investigation report is the findings (Summary … Gaps & Next Checks), the RCA,
 * which opens at its "# RCA Report:" title, then the Solution (the fix through the SDLC)
 * at "# Solution:". Older reports lack the later parts, so a missing part comes back empty
 * and the findings fall back to the whole text before the Solution.
 */
export function splitInvestigationReport(markdown: string): { findings: string; rca: string; solution: string } {
    const sol = markdown.search(/^#[ \t]+Solution:/m);
    const solution = sol < 0 ? '' : markdown.slice(sol).trim();
    const body = sol < 0 ? markdown : markdown.slice(0, sol).trim();
    const at = body.search(/^#[ \t]+RCA Report\b/m);
    if (at < 0) return { findings: body, rca: '', solution };
    const findings = body.slice(0, at).trim();
    return { findings: findings || body, rca: body.slice(at).trim(), solution };
}
