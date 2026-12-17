import type { TAKAPI } from '@tak-ps/node-tak';
import { recordPath, recordSdk } from './recorder.ts';

/**
 * Wrap the node-tak API object so that every call of an SDK method is recorded as `Namespace.method`
 * (for example `Mission.create`), and every call of `api.fetch` as a request path. The methods run
 * against the real objects, so what the SDK does inside is not recorded.
 */
export function instrumentApi(api: TAKAPI): TAKAPI {
    const namespaces = new Map<string, unknown>();
    return new Proxy(api, {
        get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver) as unknown;
            if (typeof prop !== 'string') return value;
            if (prop === 'fetch' && typeof value === 'function') {
                return (url: URL | string, ...rest: unknown[]) => {
                    try { recordPath(new URL(String(url), target.url).pathname); } catch { /* not a URL */ }
                    return (value as (...a: unknown[]) => unknown).call(target, url, ...rest);
                };
            }
            if (/^[A-Z]/.test(prop) && value && typeof value === 'object') {
                const cached = namespaces.get(prop);
                if (cached) return cached;
                const wrapped = new Proxy(value as object, {
                    get(ns, method) {
                        const fn = Reflect.get(ns, method) as unknown;
                        if (typeof method === 'string' && typeof fn === 'function' && method !== 'constructor') {
                            return (...args: unknown[]) => {
                                recordSdk(`${prop}.${method}`);
                                return (fn as (...a: unknown[]) => unknown).apply(ns, args);
                            };
                        }
                        return fn;
                    },
                });
                namespaces.set(prop, wrapped);
                return wrapped;
            }
            return value;
        },
    });
}
