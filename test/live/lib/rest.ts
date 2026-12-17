import https from 'node:https';
import { APIAuthCertificate, TAKAPI } from '@tak-ps/node-tak';
import type { Identity } from './identity.ts';
import { instrumentApi } from './instrument.ts';
import { recordPath } from './recorder.ts';
import type { Target } from './targets.ts';

export interface RawResponse {
    status: number;
    headers: Record<string, string | string[] | undefined>;
    text: string;
    json<T = unknown>(): T;
}

export interface RawOptions {
    body?: string | Buffer;
    headers?: Record<string, string>;
    timeoutMs?: number;
}

/**
 * REST access to the TAK Server API on 8443. `api` is the node-tak SDK that CloudTAK uses, so the
 * scenarios go through the same client code. `raw` is for calls the SDK does not wrap and for
 * checks that need the exact status code.
 */
export class Rest {
    readonly api: TAKAPI;
    readonly baseUrl: URL;
    readonly identity: Identity;
    #agent: https.Agent;

    private constructor(api: TAKAPI, baseUrl: URL, identity: Identity) {
        this.api = api;
        this.baseUrl = baseUrl;
        this.identity = identity;
        this.#agent = new https.Agent({ cert: identity.cert, key: identity.key, rejectUnauthorized: false, keepAlive: false });
    }

    static async connect(target: Target, identity: Identity, port: number = target.ports.api): Promise<Rest> {
        const baseUrl = new URL(`https://${target.host}:${port}`);
        const api = instrumentApi(await TAKAPI.init(baseUrl, new APIAuthCertificate(identity.cert, identity.key)));
        return new Rest(api, baseUrl, identity);
    }

    raw(method: string, path: string, opts: RawOptions = {}): Promise<RawResponse> {
        const url = new URL(path, this.baseUrl);
        recordPath(url.pathname);
        return new Promise((resolve, reject) => {
            const req = https.request(url, { method, agent: this.#agent, headers: opts.headers, timeout: opts.timeoutMs ?? 30_000 }, (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (c: Buffer) => chunks.push(c));
                res.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    resolve({
                        status: res.statusCode ?? 0,
                        headers: res.headers,
                        text,
                        json: <T>() => JSON.parse(text) as T,
                    });
                });
            });
            req.on('timeout', () => req.destroy(new Error(`${method} ${url.pathname} timed out`)));
            req.on('error', reject);
            if (opts.body !== undefined) req.write(opts.body);
            req.end();
        });
    }

    /** The id of the TAK node that answered, taken from the version config. Differs between nodes of a cluster. */
    async nodeId(): Promise<string | undefined> {
        const res = await this.raw('GET', '/Marti/api/version/config');
        if (res.status !== 200) return undefined;
        return res.json<{ nodeId?: string }>().nodeId;
    }

    close(): void {
        this.#agent.destroy();
    }
}
