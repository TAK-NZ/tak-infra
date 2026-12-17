import { randomBytes } from 'node:crypto';

/** Everything the suite creates carries one of these prefixes, so a sweep can find leftovers. */
export const MISSION_PREFIX = 'test-scenario-';
export const UID_PREFIX = 'zz-scenario-';
export const USER_PREFIX = 'zz-scenario-';
/** Authentik group names. TAK Server removes the `tak_` prefix, so the TAK group is `zz-scenario-<run>-<label>`. */
export const GROUP_PREFIX = 'tak_zz-scenario-';

/** A short sortable id for one run, for example `20261217t031500-a1b2c3`. */
export function newRunId(now: Date = new Date()): string {
    const t = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '').toLowerCase();
    return `${t}-${randomBytes(3).toString('hex')}`;
}

export function missionName(runId: string, label: string): string {
    return `${MISSION_PREFIX}${runId}-${slug(label)}`;
}

export function uid(runId: string, label: string): string {
    return `${UID_PREFIX}${runId}-${slug(label)}`;
}

export function userName(runId: string, label: string): string {
    return `${USER_PREFIX}${runId}-${slug(label)}`;
}

/** The Authentik group for a TAK group label; the TAK group is the same name without `tak_`. */
export function groupName(runId: string, label: string): string {
    return `${GROUP_PREFIX}${runId}-${slug(label)}`;
}

export function takGroupName(authentikGroup: string): string {
    return authentikGroup.replace(/^tak_/, '');
}

export function slug(s: string): string {
    return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'x';
}

export function isScenarioMission(name: string): boolean {
    return name.startsWith(MISSION_PREFIX);
}

export function isScenarioUid(u: string): boolean {
    return u.startsWith(UID_PREFIX);
}

/** The run id inside a scenario name, or undefined. Used by the sweep to skip a run that may still be going. */
export function runIdOf(name: string): string | undefined {
    const m = /^(?:test-scenario-|zz-scenario-|tak_zz-scenario-)(\d{8}t\d{6}-[0-9a-f]{6})/.exec(name);
    return m?.[1];
}

export function runIdToDate(runId: string): Date | undefined {
    const m = /^(\d{4})(\d{2})(\d{2})t(\d{2})(\d{2})(\d{2})-/.exec(runId);
    if (!m) return undefined;
    return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
}
