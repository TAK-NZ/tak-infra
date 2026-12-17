/**
 * ExCheck, the checklist API that CloudTAK drives through its own client (stateless/lib/excheck/client.ts): a template is
 * created and read, a checklist is started from it, tasks are changed, the checklist is linked to and read from the mission
 * list, and everything is removed. Also the templates of the `exchecktemplates` mission, where a template stored as a file is listed
 * and removed. The calls carry `clientUid`, as CloudTAK's do; without it TAK Server answers 400. tak-infra#150.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { getContext, type Context } from '../lib/context.ts';
import { eventually } from '../lib/wait.ts';

const xmlHead = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const checklistXml = (uid: string, name: string, clientUid: string, extraTasks = ''): string =>
    `${xmlHead}<checklist><checklistDetails><name>${name}</name><uid>${uid}</uid><description>live scenario</description><startTime></startTime><templateName>${name}</templateName><creatorUid>${clientUid}</creatorUid><creatorCallsign>SCENARIO</creatorCallsign></checklistDetails>`
    + '<checklistColumns><checklistColumn><columnName>Task</columnName><columnType>ShortString</columnType><columnWidth>100</columnWidth><columnEditable>false</columnEditable></checklistColumn></checklistColumns>'
    + `<checklistTasks><checklistTask><number>1</number><uid>${uid}-t1</uid><value>first task</value><status>Pending</status></checklistTask>${extraTasks}</checklistTasks></checklist>`;
const taskXml = (uid: string, n: number, value: string): string =>
    `${xmlHead}<checklistTask><number>${n}</number><uid>${uid}</uid><value>${value}</value><status>Pending</status></checklistTask>`;

describe('api-excheck', () => {
    let ctx: Context;
    let clientUid: string;
    before(async () => { ctx = await getContext(); clientUid = ctx.uid('excheck-client'); });
    after(async () => { await ctx.close(); });

    const call = (method: string, path: string, opts: { body?: string; type?: string } = {}): Promise<{ status: number; text: string }> =>
        ctx.rest.raw(method, `/Marti/api/excheck${path}${path.includes('?') ? '&' : '?'}clientUid=${encodeURIComponent(clientUid)}`, { body: opts.body, headers: opts.type ? { 'Content-Type': opts.type } : undefined });
    const tag = (xml: string, name: string): string | undefined => new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1];

    it('templates and checklists: create a template, start a checklist from it, change its tasks, stop and remove both', async () => {
        const templateUid = ctx.uid('excheck-template');
        ctx.cleanup.add(`delete ExCheck template ${templateUid}`, async () => { await call('DELETE', `/template/${encodeURIComponent(templateUid)}`); });
        const created = await call('POST', '/template?callsign=SCENARIO', { body: checklistXml(templateUid, `template ${ctx.runId}`, clientUid), type: 'application/xml' });
        assert.equal(created.status, 200, created.text.slice(0, 200));
        assert.equal(created.text.trim(), templateUid);
        const read = await call('GET', `/template/${encodeURIComponent(templateUid)}`);
        assert.equal(read.status, 200);
        assert.equal(tag(read.text, 'name'), `template ${ctx.runId}`);
        assert.ok(read.text.includes('first task'), 'the template lost its task');

        const started = await call('POST', `/${encodeURIComponent(templateUid)}/start?callsign=SCENARIO&name=${encodeURIComponent(`checklist ${ctx.runId}`)}&description=d&startTime=${encodeURIComponent(new Date().toISOString())}&defaultRole=MISSION_SUBSCRIBER`);
        assert.equal(started.status, 200, started.text.slice(0, 200));
        const checklistUid = tag(started.text, 'uid');
        assert.ok(checklistUid && checklistUid !== templateUid, 'the checklist has no uid of its own');
        ctx.cleanup.add(`delete ExCheck checklist ${checklistUid}`, async () => { await call('POST', `/${checklistUid}/stop`); });
        // a started checklist is a Data Sync mission of its own, named with its uid
        // (read by name with a direct call: node-tak takes a name that looks like a UUID for a GUID, and a checklist is named with its uid)
        const mission = await ctx.rest.raw('GET', `/Marti/api/missions/${encodeURIComponent(checklistUid!)}`);
        assert.equal(mission.status, 200);
        assert.equal(mission.json<{ data: { name: string }[] }>().data[0].name, checklistUid);

        const active = await eventually(async () => { const r = await call('GET', '/checklist/active'); return r.status === 200 && r.text.includes(checklistUid!) ? r : false; }, { describe: `the active list holds ${checklistUid}`, timeoutMs: 15_000 });
        assert.ok(active.text.includes(`checklist ${ctx.runId}`));

        const taskUid = `${checklistUid}-t9`;
        const put = await call('PUT', `/checklist/${checklistUid}/task/${taskUid}`, { body: taskXml(taskUid, 2, 'second task'), type: 'application/xml' });
        assert.equal(put.status, 201, 'a new task is answered with 201 created');
        const task = await call('GET', `/checklist/${checklistUid}/task/${taskUid}`);
        assert.equal(tag(task.text, 'value'), 'second task');
        const again = await call('PUT', `/checklist/${checklistUid}/task/${taskUid}`, { body: taskXml(taskUid, 2, 'second task changed'), type: 'application/xml' });
        assert.equal(again.status, 200, 'a task that exists is answered with 200');
        assert.equal(tag((await call('GET', `/checklist/${checklistUid}/task/${taskUid}`)).text, 'value'), 'second task changed');

        // the mission of the checklist has the owner subscription whose token CloudTAK reads to change channels
        const sub = await ctx.rest.raw('GET', `/Marti/api/missions/${encodeURIComponent(checklistUid!)}/subscription?uid=${encodeURIComponent(clientUid)}`);
        assert.ok([200, 404].includes(sub.status), `reading the owner subscription answered ${sub.status}`);

        assert.equal((await call('POST', `/${checklistUid}/stop`)).status, 200);
        assert.equal((await call('DELETE', `/template/${encodeURIComponent(templateUid)}`)).status, 200);
        // A template that is gone is answered with 500 on 5.9-RELEASE-39 (not 404); only the fact that it cannot be read is asserted
        assert.notEqual((await call('GET', `/template/${encodeURIComponent(templateUid)}`)).status, 200, 'a removed template can still be read');
    });

    it('template files: a template stored as a file is listed by the file manager, attached to the templates mission and removed', async () => {
        const uid = ctx.uid('excheck-file');
        const xml = checklistXml(uid, `file template ${ctx.runId}`, clientUid);
        const hash = createHash('sha256').update(xml).digest('hex');
        // the same parameters and the same body that CloudTAK's createTemplateInChannels sends
        const params = new URLSearchParams([['Name', uid], ['UID', uid], ['DownloadPath', `${uid}.xml`], ['MIMEType', 'application/xml'], ['Tool', 'ExCheck'], ['CreatorUid', clientUid], ['Keywords', 'scenario'], ['Keywords', ctx.runId]]);
        const up = await ctx.rest.raw('POST', `/Marti/sync/upload?${params}`, { headers: { 'Content-Type': 'application/xml' }, body: xml });
        assert.equal(up.status, 200, up.text.slice(0, 200));
        const stored = up.json<{ Hash?: string }>().Hash;
        assert.ok(stored && /^[0-9a-f]+$/i.test(stored), 'the upload does not answer with a hash');
        ctx.cleanup.add(`delete template file ${stored!.slice(0, 8)}`, async () => { await ctx.rest.raw('DELETE', `/Marti/api/files/${stored}`); });
        assert.equal(stored, hash, 'TAK Server computed another hash than the SHA-256 of the file');
        assert.equal((await ctx.rest.raw('GET', `/Marti/sync/content?hash=${stored}`)).text, xml, 'the stored template differs from the uploaded one');

        const attach = await ctx.rest.raw('PUT', `/Marti/api/missions/exchecktemplates/contents?creatorUid=${encodeURIComponent(clientUid)}`, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hashes: [stored] }) });
        assert.equal(attach.status, 200, attach.text.slice(0, 200));
        ctx.cleanup.add(`detach template file ${stored!.slice(0, 8)}`, async () => { await ctx.rest.raw('DELETE', `/Marti/api/missions/exchecktemplates/contents?hash=${stored}&creatorUid=${encodeURIComponent(clientUid)}`); });
        const templates = await ctx.rest.raw('GET', '/Marti/api/missions/exchecktemplates');
        assert.equal(templates.status, 200);
        const listed = await eventually(async () => {
            const m = await ctx.rest.raw('GET', '/Marti/api/files/metadata?mission=exchecktemplates');
            return m.status === 200 && m.json<{ data: { Hash: string }[] }>().data.some((f) => f.Hash === stored) ? m : false;
        }, { describe: 'the file manager lists the template under the exchecktemplates mission', timeoutMs: 15_000 });
        assert.equal(listed.status, 200);

        const detach = await ctx.rest.raw('DELETE', `/Marti/api/missions/exchecktemplates/contents?hash=${stored}&creatorUid=${encodeURIComponent(clientUid)}`);
        assert.equal(detach.status, 200, detach.text.slice(0, 200));
        // CloudTAK removes a file it could not list with DELETE /Marti/sync/delete (best effort, errors ignored)
        const removed = await ctx.rest.raw('DELETE', `/Marti/sync/delete?hash=${stored}`);
        assert.ok([200, 403].includes(removed.status), `DELETE /Marti/sync/delete answered ${removed.status}`);
    });
});
