import type { Recorded } from './recorder.ts';

export interface ManifestEntry { id: string; sites: string[] }
export interface Manifest {
    source: { cloudtakCommit: string; nodeTakVersion: string };
    sdk: ManifestEntry[];
    direct: ManifestEntry[];
    stream: ManifestEntry[];
    sdkUnused: string[];
}
export interface Exclusion { id: string; reason: string }

export type Kind = 'sdk' | 'direct' | 'stream' | 'unused';
export interface Row { kind: Kind; id: string; status: 'covered' | 'excluded' | 'missing'; by: string[]; reason?: string }

/** A manifest pattern such as `/Marti/api/missions/{}/subscription` as a regular expression. */
export function patternToRegex(pattern: string): RegExp {
    const esc = pattern.split('{}').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]+');
    return new RegExp(`^${esc}$`);
}

/** The number of fixed (non-wildcard) segments; the pattern with more of them is the better match. */
const specificity = (pattern: string): number => pattern.split('/').filter((s) => s !== '' && s !== '{}').length;

/**
 * Which manifest pattern a request path belongs to: the matching pattern with the most fixed segments. A pattern that CloudTAK
 * only uses as the start of longer paths (`const BASE = '/Marti/api/excheck'`) also takes the paths below it, when no pattern
 * matches them more closely.
 */
export function matchDirect(patterns: string[], path: string): string | undefined {
    const exact = patterns
        .filter((p) => patternToRegex(p).test(path))
        .sort((a, b) => specificity(b) - specificity(a))[0];
    if (exact) return exact;
    return patterns
        .filter((p) => !p.includes('{}') && path.startsWith(`${p}/`))
        .sort((a, b) => b.length - a.length)[0];
}

/**
 * What CloudTAK calls, and whether a scenario made the call. An exclusion (with a reason) takes
 * the place of a scenario. "Covered" means the call was made by a scenario file in the run; whether
 * the scenario asserts the right thing is a matter of review.
 */
export function computeCoverage(manifest: Manifest, recorded: Recorded, exclusions: Exclusion[], includeUnused = false): Row[] {
    const excluded = new Map(exclusions.map((e) => [e.id, e.reason]));
    const rows: Row[] = [];
    const row = (kind: Kind, id: string, by: string[]): void => {
        const reason = excluded.get(id);
        rows.push(by.length > 0
            ? { kind, id, status: 'covered', by }
            : reason ? { kind, id, status: 'excluded', by: [], reason } : { kind, id, status: 'missing', by: [] });
    };
    for (const e of manifest.sdk) row('sdk', e.id, recorded.sdk[e.id] ?? []);
    const patterns = manifest.direct.map((d) => d.id);
    const byPattern = new Map<string, Set<string>>();
    for (const [path, files] of Object.entries(recorded.paths)) {
        const p = matchDirect(patterns, path);
        if (p) byPattern.set(p, new Set([...(byPattern.get(p) ?? []), ...files]));
    }
    for (const e of manifest.direct) row('direct', e.id, [...(byPattern.get(e.id) ?? [])].sort());
    for (const e of manifest.stream) row('stream', e.id, recorded.stream);
    if (includeUnused) for (const id of manifest.sdkUnused) row('unused', id, recorded.sdk[id] ?? []);
    return rows;
}

/** Exclusions that name something the manifest no longer has. They would hide a gap if left. */
export function staleExclusions(manifest: Manifest, exclusions: Exclusion[]): string[] {
    const known = new Set([...manifest.sdk.map((e) => e.id), ...manifest.direct.map((e) => e.id), ...manifest.stream.map((e) => e.id), ...manifest.sdkUnused]);
    return exclusions.filter((e) => !known.has(e.id)).map((e) => e.id);
}

export function summarize(rows: Row[]): Record<Kind, { covered: number; excluded: number; missing: number; total: number }> {
    const out = {} as Record<Kind, { covered: number; excluded: number; missing: number; total: number }>;
    for (const k of ['sdk', 'direct', 'stream', 'unused'] as Kind[]) {
        const r = rows.filter((x) => x.kind === k);
        out[k] = { covered: r.filter((x) => x.status === 'covered').length, excluded: r.filter((x) => x.status === 'excluded').length, missing: r.filter((x) => x.status === 'missing').length, total: r.length };
    }
    return out;
}
