/**
 * Bounded waits. TAK Server delivers CoT and applies Data Sync changes asynchronously, so a check
 * made right after a call can fail on a healthy server. Every "did X happen" assertion polls with
 * a limit and says what it waited for; nothing sleeps for a fixed time and hopes.
 */
export interface WaitOptions {
    /** What is awaited, used in the failure message. */
    describe: string;
    timeoutMs?: number;
    intervalMs?: number;
}

export class WaitTimeout extends Error {
    constructor(describe: string, timeoutMs: number, last: unknown) {
        super(`timed out after ${timeoutMs} ms waiting for: ${describe}${last === undefined ? '' : ` (last value: ${safe(last)})`}`);
        this.name = 'WaitTimeout';
    }
}

function safe(v: unknown): string {
    try {
        const s = typeof v === 'string' ? v : JSON.stringify(v);
        return s.length > 300 ? `${s.slice(0, 300)}...` : s;
    } catch {
        return String(v);
    }
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Poll `fn` until it returns a truthy value, and return that value. */
export async function eventually<T>(fn: () => Promise<T | false | null | undefined> | T | false | null | undefined, opts: WaitOptions): Promise<T> {
    const timeoutMs = opts.timeoutMs ?? 15_000;
    const intervalMs = opts.intervalMs ?? 500;
    const end = Date.now() + timeoutMs;
    let last: unknown;
    for (;;) {
        try {
            const v = await fn();
            last = v;
            if (v) return v;
        } catch (e) {
            last = e instanceof Error ? e.message : e;
        }
        if (Date.now() >= end) throw new WaitTimeout(opts.describe, timeoutMs, last);
        await sleep(intervalMs);
    }
}

export class NegativeCheckFailed extends Error {
    constructor(describe: string, reason: string) {
        super(`${describe} happened but must not (${reason})`);
        this.name = 'NegativeCheckFailed';
    }
}

/**
 * A negative check: `fn` must stay false for the whole window. A negative result cannot be told
 * from "has not arrived yet", so the window is long, and the reason for its length is required.
 */
export async function staysFalse(fn: () => Promise<boolean> | boolean, opts: { describe: string; reason: string; windowMs: number; intervalMs?: number }): Promise<void> {
    const intervalMs = opts.intervalMs ?? 500;
    const end = Date.now() + opts.windowMs;
    for (;;) {
        if (await fn()) throw new NegativeCheckFailed(opts.describe, opts.reason);
        if (Date.now() >= end) return;
        await sleep(intervalMs);
    }
}
