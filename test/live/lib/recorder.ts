/**
 * Records what the scenarios ask of TAK Server, so that coverage of CloudTAK's calls is measured:
 * SDK calls (`Mission.create`), request paths, and CoT stream connections. Each scenario file runs
 * in its own process; the record is written when the process exits, into the directory named in
 * LIVE_COVERAGE_DIR (set by run.ts), and run.ts merges the files.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

export interface Recorded {
    /** SDK call id to the scenario files that made the call. */
    sdk: Record<string, string[]>;
    /** Request paths (no query string) to the scenario files. */
    paths: Record<string, string[]>;
    /** Scenario files that opened a CoT stream. */
    stream: string[];
}

const sdk = new Map<string, Set<string>>();
const paths = new Map<string, Set<string>>();
const stream = new Set<string>();
const scenario = (): string => basename(process.argv[1] ?? 'unknown').replace(/\.scenario\.ts$/, '');

function note(m: Map<string, Set<string>>, key: string): void {
    const s = m.get(key) ?? new Set<string>();
    s.add(scenario());
    m.set(key, s);
}

export function recordSdk(id: string): void {
    note(sdk, id);
}

export function recordPath(path: string): void {
    const p = path.split('?')[0].split('#')[0];
    let decoded = p;
    try { decoded = decodeURIComponent(p); } catch { /* keep as is */ }
    note(paths, decoded.replace(/\/+$/, ''));
}

export function recordStream(): void {
    stream.add(scenario());
}

const obj = (m: Map<string, Set<string>>): Record<string, string[]> =>
    Object.fromEntries([...m.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, [...v].sort()]));

export function snapshot(): Recorded {
    return { sdk: obj(sdk), paths: obj(paths), stream: [...stream].sort() };
}

/** Merge several recorded sets into one (used by run.ts over the files of all scenario processes). */
export function merge(list: Recorded[]): Recorded {
    const out: Recorded = { sdk: {}, paths: {}, stream: [] };
    const add = (target: Record<string, string[]>, src: Record<string, string[]>): void => {
        for (const [k, v] of Object.entries(src)) target[k] = [...new Set([...(target[k] ?? []), ...v])].sort();
    };
    for (const r of list) {
        add(out.sdk, r.sdk);
        add(out.paths, r.paths);
        out.stream = [...new Set([...out.stream, ...r.stream])].sort();
    }
    out.sdk = Object.fromEntries(Object.entries(out.sdk).sort(([a], [b]) => a.localeCompare(b)));
    out.paths = Object.fromEntries(Object.entries(out.paths).sort(([a], [b]) => a.localeCompare(b)));
    return out;
}

let registered = false;
/** Write this process's record when it exits. Called once by the context. */
export function flushOnExit(): void {
    if (registered) return;
    registered = true;
    process.on('exit', () => {
        const dir = process.env.LIVE_COVERAGE_DIR;
        if (!dir) return;
        try {
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, `${scenario()}-${process.pid}.json`), JSON.stringify(snapshot()));
        } catch { /* a failed write only loses coverage data */ }
    });
}
