#!/usr/bin/env python3
"""Synthetic TAK CoT load generator for the cluster capacity study (docs/CLUSTER_CAPACITY.md).

Runs inside one Fargate task (any image with python3, openssl and curl, for example
the TAK Server image). It enrols its own users, then opens streaming mTLS connections
to port 8089, holds them in steps, and prints one JSON stats line per interval.

Each user is one TAK group (LDAP group tak_<user>) of GROUP_SIZE connections. Connection 0
of every group is a probe sender: it sends a tagged event every PROBE_INTERVAL seconds, and
the other connections of the group measure end-to-end latency and loss. The group lives in
one task, so sender and receiver share one clock.

Environment:
  TAK_HOST, TAK_PORT=8089, ENROL_PORT=8446
  USER_PREFIX=ld  USER_FROM=1  USER_PASSWORD   (users ld0001.. are created by provision-users.py)
  GROUP_SIZE=50  STEPS=250,625,1250,2500 (connections per task, per step)  STEP_HOLD=900
  CERT_GET_URL / CERT_PUT_URL (presigned S3 URLs, cache of the enrolled keys and certificates)  ENROL_ONLY=1
  START_AT=<epoch>  PLI_INTERVAL=30  CHAT_INTERVAL=600  PROBE_INTERVAL=5  RAMP_PER_SEC=100  STATS_INTERVAL=30  ENROL_PAR=8
"""
import asyncio, json, os, re, ssl, subprocess, sys, time, random, tempfile, textwrap, base64
from datetime import datetime, timedelta, timezone

E = os.environ.get
HOST = E('TAK_HOST'); PORT = int(E('TAK_PORT', '8089')); EPORT = int(E('ENROL_PORT', '8446'))
PFX = E('USER_PREFIX', 'ld'); UFROM = int(E('USER_FROM', '1')); PW = E('USER_PASSWORD')
G = int(E('GROUP_SIZE', '50'))
STEPS = [int(x) for x in E('STEPS', '250').split(',')]
HOLD = int(E('STEP_HOLD', '900')); PLI = float(E('PLI_INTERVAL', '30'))
CHAT = float(E('CHAT_INTERVAL', '600')); PROBE = float(E('PROBE_INTERVAL', '5'))
RAMP = float(E('RAMP_PER_SEC', '100')); SI = float(E('STATS_INTERVAL', '30'))
TASK = E('TASK_ID', os.uname().nodename)
START_AT = float(E('START_AT', '0'))  # epoch: wait for it after enrolment so that all tasks start together
NG = (max(STEPS) + G - 1) // G
WORK = tempfile.mkdtemp(prefix='lg')

st = dict(up=0, target=0, step=0, disc=0, cfail=0, sent=0, chat=0, rx=0, rxb=0, psent=0, pexp=0, prx=0)
lat = []  # probe latencies in ms, current interval
live = {}  # group -> set of live connection indexes
probe_seq = {}
rxc = {}  # connection index -> events received since the last stats line (only for live connections)


def log(**kw):
    print(json.dumps(dict(ts=int(time.time()), task=TASK, **kw)), flush=True)


async def enrol(g):
    """Create key+CSR, sign it through the enrolment endpoint, return cert paths."""
    user = '%s%04d' % (PFX, UFROM + g)
    d = os.path.join(WORK, user); os.makedirs(d, exist_ok=True)
    k, c, o = d + '/k.pem', d + '/c.csr', d + '/c.pem'
    if os.path.exists(k) and os.path.exists(o):  # from the certificate cache
        return mkctx(o, k)
    p = await asyncio.create_subprocess_exec('openssl', 'req', '-newkey', 'rsa:2048', '-nodes', '-subj',
        '/CN=%s/O=TAK/OU=TAK Unit' % user, '-keyout', k, '-out', c, stderr=subprocess.DEVNULL)
    await p.wait()
    cfg = d + '/curl.cfg'
    open(cfg, 'w').write('user = "%s:%s"\n' % (user, PW))
    p = await asyncio.create_subprocess_exec('curl', '-sk', '-K', cfg, '-X', 'POST', '-H',
        'Content-Type: application/pkcs10', '--data-binary', '@' + c, '-o', d + '/e.json', '-w', '%{http_code}',
        'https://%s:%d/Marti/api/tls/signClient/v2?clientUid=%s-enrol' % (HOST, EPORT, user),
        stdout=subprocess.PIPE)
    out, _ = await p.communicate()
    os.unlink(cfg)
    if out.decode() != '200':
        raise RuntimeError('enrol %s http %s' % (user, out.decode()))
    j = json.load(open(d + '/e.json'))
    pem = lambda b: '-----BEGIN CERTIFICATE-----\n' + '\n'.join(textwrap.wrap(b, 64)) + '\n-----END CERTIFICATE-----\n'
    open(o, 'w').write(pem(j['signedCert']) + ''.join(pem(j[x]) for x in ('ca0', 'ca1', 'ca2') if x in j))
    NEW.append(user)
    return mkctx(o, k)


NEW = []


def mkctx(o, k):
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.check_hostname = False; ctx.verify_mode = ssl.CERT_NONE
    ctx.load_cert_chain(o, k)
    return ctx


def cache_get():
    url = E('CERT_GET_URL')
    if not url:
        return
    try:
        import urllib.request, tarfile, io
        data = urllib.request.urlopen(url, timeout=60).read()
        tarfile.open(fileobj=io.BytesIO(data), mode='r:gz').extractall(WORK)
        log(kind='cache_loaded', bytes=len(data))
    except Exception as e:
        log(kind='cache_miss', error=str(e)[:100])


def cache_put():
    url = E('CERT_PUT_URL')
    if not url or not NEW:
        return
    import urllib.request, tarfile, io
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode='w:gz') as t:
        for u in sorted(os.listdir(WORK)):
            for f in ('k.pem', 'c.pem'):
                if os.path.exists(os.path.join(WORK, u, f)):
                    t.add(os.path.join(WORK, u, f), arcname=u + '/' + f)
    req = urllib.request.Request(url, data=buf.getvalue(), method='PUT')
    urllib.request.urlopen(req, timeout=120).read()
    log(kind='cache_saved', bytes=len(buf.getvalue()), new_users=len(NEW))


def ev(uid, cs, typ, extra='', stale=120):
    n = datetime.now(timezone.utc)
    f = lambda t: t.strftime('%Y-%m-%dT%H:%M:%S.%f')[:-3] + 'Z'
    return ('<event version="2.0" uid="%s" type="%s" time="%s" start="%s" stale="%s" how="m-g">'
            '<point lat="%.5f" lon="%.5f" hae="0" ce="10" le="10"/><detail><contact callsign="%s"/>%s</detail></event>'
            % (uid, typ, f(n), f(n), f(n + timedelta(seconds=stale)), -36.85 + random.random() / 50,
               174.76 + random.random() / 50, cs, extra)).encode()


PR = re.compile(rb'PR\|(\w+)\|(\d+)\|(\d+)\|(\d+)\|')


async def reader(r, grp, ci):
    buf = b''
    while True:
        data = await r.read(65536)
        if not data:
            raise ConnectionError('eof')
        st['rxb'] += len(data)
        parts = (buf + data).split(b'</event>')
        buf = parts[-1]
        st['rx'] += len(parts) - 1
        rxc[ci] = rxc.get(ci, 0) + len(parts) - 1
        if b'PR|' in data:
            now = time.time_ns()
            for p in parts[:-1]:
                m = PR.search(p)
                if m and m.group(1) == TASK[-6:].encode() and int(m.group(2)) == grp:
                    lat.append((now - int(m.group(4))) / 1e6); st['prx'] += 1


async def conn(i, ctx):
    grp, idx = divmod(i, G)
    uid = '%s-%s-%05d' % ('LT', TASK[-6:], i)
    cs = 'LT%05d' % i
    while True:
        try:
            r, w = await asyncio.open_connection(HOST, PORT, ssl=ctx, server_hostname=HOST)
        except Exception as e:
            st['cfail'] += 1; await asyncio.sleep(5 + random.random() * 5); continue
        live.setdefault(grp, set()).add(idx); st['up'] += 1
        rxc[i] = 0
        rt = asyncio.ensure_future(reader(r, grp, i))
        try:
            w.write(ev(uid, cs, 'a-f-G-U-C')); st['sent'] += 1
            await asyncio.sleep(random.random() * PLI)
            nxt = {'pli': time.time() + PLI, 'chat': time.time() + random.random() * CHAT + 60,
                   'probe': time.time() + random.random() * PROBE}
            while True:
                now = time.time()
                if idx == 0 and now >= nxt['probe']:
                    nxt['probe'] = now + PROBE
                    probe_seq[grp] = probe_seq.get(grp, 0) + 1
                    tag = '<remarks>PR|%s|%d|%d|%d|</remarks>' % (TASK[-6:], grp, probe_seq[grp], time.time_ns())
                    w.write(ev(uid, cs, 'a-f-G-U-C', tag)); st['psent'] += 1
                    st['pexp'] += len(live.get(grp, ())) - 1
                if now >= nxt['pli']:
                    nxt['pli'] = now + PLI; w.write(ev(uid, cs, 'a-f-G-U-C')); st['sent'] += 1
                if now >= nxt['chat']:
                    nxt['chat'] = now + CHAT
                    w.write(ev(uid + '-chat', cs, 'b-t-f', '<__chat senderCallsign="%s" chatroom="All Chat Rooms" '
                               'id="All Chat Rooms" parent="RootContactGroup" groupOwner="false" messageId="%s">'
                               '<chatgrp uid0="%s" uid1="All Chat Rooms" id="All Chat Rooms"/></__chat>'
                               '<remarks source="%s" to="All Chat Rooms" time="x">load test message</remarks>'
                               % (cs, uid, uid, uid))); st['chat'] += 1
                await w.drain()
                if rt.done():
                    rt.result()
                await asyncio.sleep(min(5.0, max(0.05, min(nxt.values()) - time.time())))
        except Exception as e:
            st['disc'] += 1
        finally:
            st['up'] -= 1; live.get(grp, set()).discard(idx); rt.cancel(); rxc.pop(i, None)
            try:
                w.close()
            except Exception:
                pass
        await asyncio.sleep(2 + random.random() * 3)


async def stats():
    last = time.time(); cpu0 = sum(os.times()[:2]); lag = 0
    while True:
        t0 = time.time(); await asyncio.sleep(SI); now = time.time(); lag = now - t0 - SI
        deaf = sum(1 for v in rxc.values() if v == 0) if st['up'] else 0  # live connections that received nothing in this interval
        for k in rxc: rxc[k] = 0
        c = sum(os.times()[:2]); l = sorted(lat); lat.clear()
        q = lambda p: round(l[min(len(l) - 1, int(len(l) * p))], 1) if l else None
        log(kind='stats', **st, deaf=deaf, lag_s=round(lag, 3), cpu_pct=round(100 * (c - cpu0) / (now - last), 1),
            lat_n=len(l), lat_p50=q(.5), lat_p95=q(.95), lat_p99=q(.99), lat_max=q(1))
        last, cpu0 = now, c


async def main():
    log(kind='start', steps=STEPS, group_size=G, groups=NG, host=HOST)
    sem = asyncio.Semaphore(int(E('ENROL_PAR', '8')))

    async def one(g):
        async with sem:
            for attempt in range(3):
                try:
                    return await enrol(g)
                except Exception as e:
                    log(kind='enrol_failed', group=g, attempt=attempt, error=str(e))
                    await asyncio.sleep(10)
            return None  # this group is skipped
    cache_get()
    ctxs = await asyncio.gather(*[one(g) for g in range(NG)])
    cache_put()
    if E('ENROL_ONLY'):
        log(kind='enrol_only_done')
        return
    log(kind='enrolled', users=sum(1 for c in ctxs if c), wanted=NG)
    asyncio.ensure_future(stats())
    if START_AT > time.time():
        log(kind='waiting', until=START_AT)
        await asyncio.sleep(START_AT - time.time())
    started = 0
    for si, n in enumerate(STEPS):
        st['step'] = si + 1; st['target'] = n
        while started < n:
            if ctxs[started // G]:
                asyncio.ensure_future(conn(started, ctxs[started // G]))
                await asyncio.sleep(1.0 / RAMP)
            started += 1
        log(kind='step_started', step=si + 1, conns=n)
        await asyncio.sleep(HOLD)
    log(kind='done')


asyncio.run(main())
