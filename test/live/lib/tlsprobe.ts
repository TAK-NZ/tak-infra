import tls from 'node:tls';
export interface ProbeResult {
    /** The server closed the connection or answered with a TLS alert before `waitMs` was over. */
    refused: boolean;
    /** The TLS error code or "open" / "closed", for the failure message. */
    detail: string;
}
export interface ProbeOptions {
    host: string;
    port: number;
    /** PEM certificate and key to present, or none to connect without a client certificate. */
    cert?: string;
    key?: string;
    /** How long a connection has to stay open to count as admitted. TLS 1.3 reports a refused client certificate after the handshake, about half a second later. */
    waitMs?: number;
}
/**
 * Open a TLS connection and report whether the server let it stay. The server certificate is not checked (the dev-test stacks
 * have a Let's Encrypt staging certificate that no client trusts); what is tested is whether the server accepts the client.
 */
export function probeTls(o: ProbeOptions): Promise<ProbeResult> {
    return new Promise((resolve) => {
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const socket = tls.connect({ host: o.host, port: o.port, rejectUnauthorized: false, ...(o.cert && o.key ? { cert: o.cert, key: o.key } : {}) });
        const end = (r: ProbeResult): void => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            socket.destroy();
            resolve(r);
        };
        socket.on('secureConnect', () => {
            timer = setTimeout(() => end({ refused: false, detail: 'open' }), o.waitMs ?? 4_000);
        });
        socket.on('error', (e: NodeJS.ErrnoException) => end({ refused: true, detail: e.code ?? e.message }));
        socket.on('close', () => end({ refused: true, detail: 'closed' }));
    });
}
