import TAK from '@tak-ps/node-tak';
import CoT, { CoTParser } from '@tak-ps/node-cot';
import type { Identity } from './identity.ts';
import { recordStream } from './recorder.ts';
import type { Target } from './targets.ts';
import { eventually } from './wait.ts';

export interface ReceivedCot {
    uid: string;
    type: string;
    /** The event as XML, for assertions on the details. */
    xml: string;
    receivedAt: number;
}

export interface PliOptions {
    callsign?: string;
    lat?: number;
    lon?: number;
    staleSeconds?: number;
    /** Extra XML placed inside <detail>, for example `<marti><dest mission="m"/></marti>`. */
    detail?: string;
    type?: string;
}

const iso = (offsetSeconds = 0): string => new Date(Date.now() + offsetSeconds * 1000).toISOString();
const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

/** The CoT event of a position report (or another type), as the XML that goes on the wire. */
export function buildEvent(uid: string, opts: PliOptions = {}): string {
    const callsign = esc(opts.callsign ?? uid);
    return `<event version="2.0" uid="${esc(uid)}" type="${esc(opts.type ?? 'a-f-G-U-C')}" how="m-g" time="${iso()}" start="${iso()}" stale="${iso(opts.staleSeconds ?? 300)}">`
        + `<point lat="${opts.lat ?? -36.85}" lon="${opts.lon ?? 174.76}" hae="0" ce="10" le="10"/>`
        + `<detail><contact callsign="${callsign}" endpoint="*:-1:stcp"/>${opts.detail ?? ''}</detail></event>`;
}

/**
 * A client on the TLS CoT port (8089), built on the node-tak connection that CloudTAK uses.
 * It records everything it receives so a scenario can wait for a CoT with `waitFor`.
 */
export class CotClient {
    readonly name: string;
    readonly received: ReceivedCot[] = [];
    #tak: TAK;
    #closed = false;

    private constructor(name: string, tak: TAK) {
        this.name = name;
        this.#tak = tak;
        tak.on('cot', (cot: CoT) => {
            this.received.push({
                uid: String(cot.raw.event._attributes.uid ?? ''),
                type: String(cot.raw.event._attributes.type ?? ''),
                xml: CoTParser.to_xml(cot),
                receivedAt: Date.now(),
            });
        });
        // A socket error must not crash the test process; a scenario sees it as a missing CoT.
        tak.on('error', () => {});
    }

    static async connect(name: string, target: Target, identity: Identity, timeoutMs = 20_000): Promise<CotClient> {
        recordStream();
        const url = new URL(`ssl://${target.host}:${target.ports.cot}`);
        const tak = await TAK.connect(url, { cert: identity.cert, key: identity.key, rejectUnauthorized: false }, { id: name, type: 'live-test' });
        const client = new CotClient(name, tak);
        await eventually(() => tak.open, { describe: `${name}: the TAK Server answers the connection ping`, timeoutMs, intervalMs: 100 });
        return client;
    }

    /** The server version the TAK Server announced after the connection opened, if it did. */
    get serverVersion(): string | undefined {
        return this.#tak.version;
    }

    /** Send the exact XML to the server. */
    sendRaw(xml: string): void {
        if (this.#closed || !this.#tak.client) throw new Error(`${this.name}: connection is closed`);
        this.#tak.client.write(xml);
    }

    /** Send an event built with `buildEvent`. */
    sendEvent(uid: string, opts: PliOptions = {}): void {
        this.sendRaw(buildEvent(uid, opts));
    }

    /** Wait until a received CoT satisfies the predicate. Bounded; the failure message names what was awaited. */
    async waitFor(predicate: (c: ReceivedCot) => boolean, describe: string, timeoutMs = 15_000): Promise<ReceivedCot> {
        return eventually(() => this.received.find(predicate), { describe: `${this.name}: ${describe}`, timeoutMs, intervalMs: 100 });
    }

    has(predicate: (c: ReceivedCot) => boolean): boolean {
        return this.received.some(predicate);
    }

    close(): void {
        if (this.#closed) return;
        this.#closed = true;
        this.#tak.destroy();
    }
}
