import type { CapturedConfig } from './capture.ts';
import type { Recorded } from './recorder.ts';

export type Outcome = 'pass' | 'fail' | 'skip';

export interface ScenarioResult {
    /** The full name: file, suite and test, joined with " > ". */
    name: string;
    outcome: Outcome;
    durationMs: number;
    /** The failure message, first lines only. */
    error?: string;
}

export interface RunResult {
    runId: string;
    startedAt: string;
    finishedAt: string;
    config: CapturedConfig;
    results: ScenarioResult[];
    /** What the scenarios called, merged over all scenario processes (see lib/recorder.ts). */
    coverage?: Recorded;
}

export interface Known {
    /** Scenario name that is expected to fail, with the reason and a link. */
    name: string;
    reason: string;
    link: string;
}

export interface Comparison {
    regressions: string[];
    fixes: string[];
    unchanged: string[];
    added: string[];
    removed: string[];
    /** Marked known-failing and passing now. Flag these so the mark can go. */
    knownNowPassing: string[];
    /** Failing, not known, and not in the baseline (a new scenario that fails). */
    newFailures: string[];
    configDifferences: string[];
}

/**
 * Compare a run with a baseline run. A regression passed in the baseline and fails now; a fix
 * failed and passes now. A failure that is marked known is not a regression.
 */
export function compare(baseline: RunResult | undefined, current: RunResult, known: Known[] = []): Comparison {
    const base = new Map((baseline?.results ?? []).map((r) => [r.name, r]));
    const cur = new Map(current.results.map((r) => [r.name, r]));
    const knownNames = new Set(known.map((k) => k.name));
    const out: Comparison = { regressions: [], fixes: [], unchanged: [], added: [], removed: [], knownNowPassing: [], newFailures: [], configDifferences: [] };
    for (const [name, r] of cur) {
        const b = base.get(name);
        if (knownNames.has(name) && r.outcome === 'pass') out.knownNowPassing.push(name);
        if (!b) {
            out.added.push(name);
            if (r.outcome === 'fail' && !knownNames.has(name)) out.newFailures.push(name);
        } else if (b.outcome === 'pass' && r.outcome === 'fail' && !knownNames.has(name)) {
            out.regressions.push(name);
        } else if (b.outcome === 'fail' && r.outcome === 'pass') {
            out.fixes.push(name);
        } else {
            out.unchanged.push(name);
        }
    }
    for (const name of base.keys()) if (!cur.has(name)) out.removed.push(name);
    if (baseline) out.configDifferences = diffConfig(baseline.config, current.config);
    return out;
}

/** The values that decide behaviour, listed when they differ from the baseline run. */
export function diffConfig(a: CapturedConfig, b: CapturedConfig): string[] {
    const diffs: string[] = [];
    const one = (label: string, x: unknown, y: unknown): void => {
        if (JSON.stringify(x) !== JSON.stringify(y)) diffs.push(`${label}: ${JSON.stringify(x)} -> ${JSON.stringify(y)}`);
    };
    one('TAK Server version', a.takServer.version, b.takServer.version);
    one('cluster mode', a.clusterMode, b.clusterMode);
    one('node count', a.nodeIdsSeen.length, b.nodeIdsSeen.length);
    one('security config', a.security, b.security);
    const keys = new Set([...Object.keys(a.taskEnvironment), ...Object.keys(b.taskEnvironment)]);
    for (const k of [...keys].sort()) one(`task env ${k}`, a.taskEnvironment[k], b.taskEnvironment[k]);
    const ea = a.s3EnvFile === 'absent-or-empty' ? {} : a.s3EnvFile;
    const eb = b.s3EnvFile === 'absent-or-empty' ? {} : b.s3EnvFile;
    for (const k of [...new Set([...Object.keys(ea), ...Object.keys(eb)])].sort()) one(`S3 env ${k}`, ea[k], eb[k]);
    return diffs;
}

export function formatComparison(c: Comparison): string {
    const lines: string[] = [];
    const sect = (title: string, items: string[]): void => {
        if (items.length === 0) return;
        lines.push(`${title} (${items.length})`, ...items.map((i) => `  - ${i}`));
    };
    sect('REGRESSIONS (passed in the baseline, fail now)', c.regressions);
    sect('NEW FAILURES (not in the baseline)', c.newFailures);
    sect('FIXES (failed in the baseline, pass now)', c.fixes);
    sect('KNOWN-FAILING MARKS THAT PASS NOW (remove the mark)', c.knownNowPassing);
    sect('ADDED', c.added);
    sect('REMOVED', c.removed);
    sect('CONFIG DIFFERENCES FROM THE BASELINE', c.configDifferences);
    lines.push(`unchanged: ${c.unchanged.length}`);
    return lines.join('\n');
}

/** True when the run must exit non-zero. */
export function isFailure(c: Comparison): boolean {
    return c.regressions.length > 0 || c.newFailures.length > 0;
}
