import https from 'node:https';
import { recordPath } from './recorder.ts';

export interface RawResponse {
    status: number;
    headers: Record<string, string | string[] | undefined>;
    text: string;
    json<T = unknown>(): T;
}

export interface HttpOptions {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
    /** A client certificate and key (PEM) for mutual TLS. */
    cert?: string;
    key?: string;
    timeoutMs?: number;
}

/**
 * One HTTPS request. The server certificate is not verified: the dev-test stacks use a Let's
 * Encrypt staging certificate that no client trusts (see `serverCertificate` in the target file).
 * The path is recorded for the coverage report.
 */
/**
 * The headers of a request with a body. Node sends a body without a length as chunked, and some TAK Server servlets
 * (`/Marti/sync/upload`) refuse a chunked body with a bare 400, so a length is always sent.
 */
export function requestHeaders(headers: Record<string, string> | undefined, body: string | Buffer | undefined): Record<string, string> {
    const out = { ...(headers ?? {}) };
    if (body !== undefined && !Object.keys(out).some((k) => k.toLowerCase() === 'content-length')) out['Content-Length'] = String(Buffer.byteLength(body));
    return out;
}

export function httpsRequest(url: URL, opts: HttpOptions = {}): Promise<RawResponse> {
    recordPath(url.pathname);
    const agent = new https.Agent({ cert: opts.cert, key: opts.key, rejectUnauthorized: false, keepAlive: false });
    return new Promise((resolve, reject) => {
        const req = https.request(url, { method: opts.method ?? 'GET', agent, headers: requestHeaders(opts.headers, opts.body), timeout: opts.timeoutMs ?? 30_000 }, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => {
                agent.destroy();
                const text = Buffer.concat(chunks).toString('utf8');
                resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json: <T>() => JSON.parse(text) as T });
            });
        });
        req.on('timeout', () => req.destroy(new Error(`${opts.method ?? 'GET'} ${url.pathname} timed out`)));
        req.on('error', (e) => { agent.destroy(); reject(e); });
        if (opts.body !== undefined) req.write(opts.body);
        req.end();
    });
}
