import { APIAuthCertificate, TAKAPI } from '@tak-ps/node-tak';
import type { Identity } from './identity.ts';
import { httpsRequest, type RawResponse } from './http.ts';
import { instrumentApi } from './instrument.ts';
import type { Target } from './targets.ts';

export type { RawResponse };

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

    private constructor(api: TAKAPI, baseUrl: URL, identity: Identity) {
        this.api = api;
        this.baseUrl = baseUrl;
        this.identity = identity;
    }

    static async connect(target: Target, identity: Identity, port: number = target.ports.api): Promise<Rest> {
        const baseUrl = new URL(`https://${target.host}:${port}`);
        const api = instrumentApi(await TAKAPI.init(baseUrl, new APIAuthCertificate(identity.cert, identity.key)));
        return new Rest(api, baseUrl, identity);
    }

    raw(method: string, path: string, opts: RawOptions = {}): Promise<RawResponse> {
        return httpsRequest(new URL(path, this.baseUrl), { method, headers: opts.headers, body: opts.body, timeoutMs: opts.timeoutMs, cert: this.identity.cert, key: this.identity.key });
    }

    /** The id of the TAK node that answered, taken from the version config. Differs between nodes of a cluster. */
    async nodeId(): Promise<string | undefined> {
        const res = await this.raw('GET', '/Marti/api/version/config');
        if (res.status !== 200) return undefined;
        return res.json<{ nodeId?: string }>().nodeId;
    }

    close(): void {
        // requests do not keep connections open; nothing to release
    }
}
