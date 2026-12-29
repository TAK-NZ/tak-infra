/**
 * List what CloudTAK asks of TAK Server, by reading CloudTAK's TypeScript with the type checker
 * (so calls through variables, destructuring and wrappers are found, which a text search misses).
 *
 *   npm run coverage:extract -- --cloudtak /path/to/CloudTAK
 *
 * Writes coverage/cloudtak-calls.json. Re-run it, and review the diff, when CloudTAK or node-tak
 * changes. Three kinds of entries:
 *   sdk     a call that resolves into a @tak-ps/node-tak API class, id "Mission.create"
 *   direct  a "/Marti/..." path written in CloudTAK's own code, outside the SDK
 *   stream  a connection on the TLS CoT port ("TAK.connect")
 * and `sdkUnused`, the SDK methods CloudTAK never calls.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const here = dirname(fileURLToPath(import.meta.url));

/** node-tak API file (without extension) to the property name on TAKAPI. */
export const API_PROPERTY: Record<string, string> = {
    certificate: 'Certificate', citrap: 'CITrap', client: 'Client', contacts: 'Contacts', credentials: 'Credentials', excheck: 'ExCheck', export: 'Export', files: 'Files',
    groups: 'Group', iconsets: 'Iconsets', injectors: 'Injectors', locate: 'Locate', mission: 'Mission', 'mission-invite': 'MissionInvite',
    'mission-layer': 'MissionLayer', 'mission-log': 'MissionLog', 'mission-property': 'MissionProperty', oauth: 'OAuth', package: 'Package',
    profile: 'Profile', query: 'Query', repeater: 'Repeater', security: 'Security', subscriptions: 'Subscription',
    'user-management': 'UserManagement', video: 'Video',
};

const NODE_TAK_API = /\/@tak-ps\/node-tak\/(?:dist\/)?lib\/api\/([\w-]+)\.(?:d\.ts|ts)$/;
const NODE_TAK_INDEX = /\/@tak-ps\/node-tak\/(?:dist\/)?index\.(?:d\.ts|ts)$/;

interface Site { file: string; line: number }
type Sites = Map<string, Site[]>;

function add(m: Sites, id: string, site: Site): void {
    const list = m.get(id) ?? [];
    if (!list.some((s) => s.file === site.file && s.line === site.line)) list.push(site);
    m.set(id, list);
}

/** `/Marti/api/missions/{}/contents` from a path with substitutions; the query string is dropped. */
export function normalizeMartiPath(text: string): string | undefined {
    const i = text.indexOf('/Marti/');
    if (i < 0) return undefined;
    let p = text.slice(i).split('?')[0].split('#')[0];
    p = p.replace(/\{\}+/g, '{}').replace(/\/+$/, '');
    return p.length > '/Marti/'.length ? p : undefined;
}

function main(): void {
    const arg = (n: string): string | undefined => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
    const root = arg('cloudtak');
    if (!root) { console.error('usage: npm run coverage:extract -- --cloudtak <path to the CloudTAK checkout>'); process.exit(2); }
    const apiDir = join(root, 'api');
    const cfg = ts.readConfigFile(join(apiDir, 'tsconfig.json'), ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, apiDir);
    const program = ts.createProgram({ rootNames: parsed.fileNames, options: { ...parsed.options, noEmit: true } });
    const checker = program.getTypeChecker();

    const sdk: Sites = new Map();
    const direct: Sites = new Map();
    const stream: Sites = new Map();
    const all = new Set<string>();

    // every SDK method that exists in the node-tak version CloudTAK resolves
    for (const sf of program.getSourceFiles()) {
        const m = NODE_TAK_API.exec(sf.fileName);
        if (!m) continue;
        const prop = API_PROPERTY[m[1]];
        if (!prop) { if (m[1] !== 'types') console.error(`warning: node-tak API file ${m[1]} has no entry in API_PROPERTY`); continue; }
        ts.forEachChild(sf, function visit(n) {
            if (ts.isClassDeclaration(n) && n.name) {
                for (const member of n.members) {
                    if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name) && member.name.text !== 'cli'
                        && !member.modifiers?.some((x) => x.kind === ts.SyntaxKind.PrivateKeyword) && !ts.isPrivateIdentifier(member.name)) {
                        all.add(`${prop}.${member.name.text}`);
                    }
                }
            }
            ts.forEachChild(n, visit);
        });
    }

    const own = parsed.fileNames.filter((f) => !f.includes('/node_modules/') && !relative(apiDir, f).startsWith('test/'));
    for (const file of own) {
        const sf = program.getSourceFile(file);
        if (!sf) continue;
        const rel = relative(root, file);
        const siteOf = (n: ts.Node): Site => ({ file: rel, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1 });
        const visit = (n: ts.Node): void => {
            if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
                const decl = checker.getResolvedSignature(n)?.declaration;
                const name = decl && 'name' in decl && decl.name && ts.isIdentifier(decl.name as ts.Node) ? (decl.name as ts.Identifier).text : undefined;
                const dfile = decl?.getSourceFile().fileName ?? '';
                const api = NODE_TAK_API.exec(dfile);
                if (api && name && name !== 'cli' && API_PROPERTY[api[1]]) {
                    add(sdk, `${API_PROPERTY[api[1]]}.${name}`, siteOf(n));
                } else if (NODE_TAK_INDEX.test(dfile) && decl && (ts.isConstructorDeclaration(decl) || (ts.isMethodDeclaration(decl) && name === 'connect'))) {
                    const cls = ts.isClassDeclaration(decl.parent) ? decl.parent.name?.text : undefined;
                    if (cls === 'TAK') add(stream, 'TAK.connect', siteOf(n));
                }
            }
            if (ts.isTemplateExpression(n)) {
                const text = n.head.text + n.templateSpans.map((s) => `{}${s.literal.text}`).join('');
                const p = normalizeMartiPath(text);
                if (p) add(direct, p, siteOf(n));
                for (const s of n.templateSpans) visit(s.expression);
                return;
            }
            if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
                const p = normalizeMartiPath(n.text);
                if (p) add(direct, p, siteOf(n));
            }
            ts.forEachChild(n, visit);
        };
        visit(sf);
    }

    const commit = execFileSync('git', ['-C', root, 'rev-parse', '--short', 'HEAD']).toString().trim();
    const nodeTak = JSON.parse(readFileSync(join(apiDir, 'node_modules/@tak-ps/node-tak/package.json'), 'utf8')) as { version: string };
    const fmt = (m: Sites): { id: string; sites: string[] }[] => [...m.entries()].sort(([a], [b]) => a.localeCompare(b))
        .map(([id, s]) => ({ id, sites: s.sort((x, y) => x.file.localeCompare(y.file) || x.line - y.line).map((x) => `${x.file}:${x.line}`) }));
    const out = {
        source: { cloudtakCommit: commit, nodeTakVersion: nodeTak.version },
        sdk: fmt(sdk),
        direct: fmt(direct),
        stream: fmt(stream),
        sdkUnused: [...all].filter((id) => !sdk.has(id)).sort(),
    };
    writeFileSync(join(here, 'cloudtak-calls.json'), `${JSON.stringify(out, null, 2)}\n`);
    console.log(`CloudTAK ${commit}, node-tak ${nodeTak.version}: ${out.sdk.length} SDK methods used of ${all.size}, ${out.direct.length} direct paths, ${out.stream.length} stream call(s), ${out.sdkUnused.length} SDK methods unused`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
