import { randomBytes } from 'node:crypto';
import { secretString } from './aws.ts';
import { GROUP_PREFIX, USER_PREFIX } from './names.ts';
import type { Target } from './targets.ts';

/** `appToken` is the app password token of a service account (only known when the suite created it). */
export interface AkUser { pk: number; username: string; appToken?: string }
export interface AkGroup { pk: string; name: string }

/**
 * The part of the Authentik API the suite needs: create and delete users and groups, and change
 * group membership. The API token comes from Secrets Manager. Users are service accounts, which the
 * LDAP bind flow of auth-infra lets bind with a standing password (an ordinary user needs an app
 * password). Only names that start with the scenario prefixes are ever created, changed or deleted.
 */
export class Authentik {
    readonly #base: string;
    readonly #token: string;

    private constructor(base: string, token: string) {
        this.#base = base.replace(/\/$/, '');
        this.#token = token;
    }

    static async connect(target: Target): Promise<Authentik> {
        const token = (await secretString(target, target.authentik.tokenSecret)).trim();
        return new Authentik(target.authentik.url, token);
    }

    async #call<T>(method: string, path: string, body?: unknown, okStatuses: number[] = [200, 201, 204]): Promise<T> {
        const res = await fetch(`${this.#base}/api/v3${path}`, {
            method,
            headers: { Authorization: `Bearer ${this.#token}`, 'Content-Type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: AbortSignal.timeout(30_000),
        });
        if (!okStatuses.includes(res.status)) {
            const text = await res.text();
            throw new Error(`Authentik ${method} ${path} -> ${res.status} ${text.slice(0, 200)}`);
        }
        const text = await res.text();
        return (text ? JSON.parse(text) : {}) as T;
    }

    /** Refuse to touch anything that is not a scenario name. */
    static assertUserName(name: string): void {
        if (!name.startsWith(USER_PREFIX)) throw new Error(`refusing to touch Authentik user "${name}": not a scenario name`);
    }
    static assertGroupName(name: string): void {
        if (!name.startsWith(GROUP_PREFIX)) throw new Error(`refusing to touch Authentik group "${name}": not a scenario name`);
    }

    static newPassword(): string {
        return randomBytes(24).toString('base64url');
    }

    async createServiceUser(username: string, password: string): Promise<AkUser> {
        Authentik.assertUserName(username);
        const made = await this.#call<{ user_pk: number; token?: string }>('POST', '/core/users/service_account/', { name: username, create_group: false, expiring: false });
        await this.#call('POST', `/core/users/${made.user_pk}/set_password/`, { password });
        return { pk: made.user_pk, username, appToken: made.token };
    }
    /** Whether an application with this slug exists (a stack without CloudTAK has no `cloudtak` application). */
    async hasApplication(slug: string): Promise<boolean> {
        const r = await this.#call<{ slug?: string }>('GET', `/core/applications/${encodeURIComponent(slug)}/`, undefined, [200, 404]);
        return r.slug === slug;
    }
    /**
     * An access token that the OAuth2 provider of an Authentik application issues to a service account of the suite
     * (the client credentials grant with the account's app password, which is how a machine gets a token for a user).
     * The client secret of the provider is read here and never returned or logged.
     */
    async accessToken(applicationSlug: string, user: AkUser): Promise<{ token: string; claims: Record<string, unknown> }> {
        Authentik.assertUserName(user.username);
        if (!user.appToken) throw new Error(`no app password token is known for ${user.username}`);
        const app = await this.#call<{ provider: number }>('GET', `/core/applications/${encodeURIComponent(applicationSlug)}/`);
        const provider = await this.#call<{ client_id: string; client_secret: string }>('GET', `/providers/oauth2/${app.provider}/`);
        const res = await fetch(`${this.#base}/application/o/token/`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ grant_type: 'client_credentials', client_id: provider.client_id, client_secret: provider.client_secret, username: user.username, password: user.appToken, scope: 'openid profile email groups' }),
            signal: AbortSignal.timeout(30_000),
        });
        const text = await res.text();
        if (res.status !== 200) throw new Error(`Authentik token endpoint for ${applicationSlug} -> ${res.status} ${text.replace(/client_secret=[^&\s"]*/g, '').slice(0, 160)}`);
        const token = (JSON.parse(text) as { access_token: string }).access_token;
        const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as Record<string, unknown>;
        return { token, claims };
    }

    async createGroup(name: string, userPks: number[] = []): Promise<AkGroup> {
        Authentik.assertGroupName(name);
        const made = await this.#call<{ pk: string }>('POST', '/core/groups/', { name, users: userPks });
        return { pk: made.pk, name };
    }

    async addUserToGroup(group: AkGroup, user: AkUser): Promise<void> {
        await this.#call('POST', `/core/groups/${group.pk}/add_user/`, { pk: user.pk }, [200, 204]);
    }

    async removeUserFromGroup(group: AkGroup, user: AkUser): Promise<void> {
        await this.#call('POST', `/core/groups/${group.pk}/remove_user/`, { pk: user.pk }, [200, 204]);
    }

    async deleteUser(user: AkUser): Promise<void> {
        Authentik.assertUserName(user.username);
        await this.#call('DELETE', `/core/users/${user.pk}/`, undefined, [204, 404]);
    }

    async deleteGroup(group: AkGroup): Promise<void> {
        Authentik.assertGroupName(group.name);
        await this.#call('DELETE', `/core/groups/${group.pk}/`, undefined, [204, 404]);
    }

    /** Users whose name starts with the scenario prefix. */
    async listScenarioUsers(): Promise<AkUser[]> {
        const r = await this.#call<{ results: { pk: number; username: string }[] }>('GET', `/core/users/?search=${encodeURIComponent(USER_PREFIX)}&page_size=200`);
        return r.results.filter((u) => u.username.startsWith(USER_PREFIX)).map((u) => ({ pk: u.pk, username: u.username }));
    }

    async listScenarioGroups(): Promise<AkGroup[]> {
        const r = await this.#call<{ results: { pk: string; name: string }[] }>('GET', `/core/groups/?search=${encodeURIComponent(GROUP_PREFIX)}&page_size=200`);
        return r.results.filter((g) => g.name.startsWith(GROUP_PREFIX)).map((g) => ({ pk: g.pk, name: g.name }));
    }
}
