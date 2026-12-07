#!/usr/bin/env python3
"""Create (or remove) the load-test users and TAK groups in Authentik.

Each user ldNNNN is a service account (exempt from the app-password-only bind rule) and is the only member of the group tak_ldNNNN, so each user is one TAK group.
Needs AUTHENTIK_URL (for example https://account.dev.tak.nz) and AUTHENTIK_TOKEN in the
environment. Dev only: never run this against Test or Demo.

  [FIRST=<n>] [THREADS=3] provision-users.py create <last-user-number> <password>
  provision-users.py remove <last-user-number>
"""
import json, os, sys, urllib.request, urllib.error
from concurrent.futures import ThreadPoolExecutor

URL = os.environ['AUTHENTIK_URL'].rstrip('/')
TOKEN = os.environ['AUTHENTIK_TOKEN']
PFX = 'ld'


def api(method, path, body=None):
    req = urllib.request.Request(URL + '/api/v3' + path, method=method,
                                 data=json.dumps(body).encode() if body is not None else None,
                                 headers={'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            raw = r.read()
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        raise RuntimeError('%s %s -> %s %s' % (method, path, e.code, e.read()[:300]))


def create(i, pw):
    """Create a service-account user with a standing password, and its one-member TAK group.

    The TAK LDAP bind flow takes only app passwords from human users, and service accounts
    are exempt (auth-infra authentik/blueprints/tak-ldap-setup.yaml, policy tak-ldap-is-exempt).
    """
    u = '%s%04d' % (PFX, i)
    found = api('GET', '/core/users/?username=' + u)['results']
    if found and found[0]['type'] != 'service_account':
        remove(i); found = []
    if found:
        user = found[0]
    else:
        r = api('POST', '/core/users/service_account/', {'name': u, 'create_group': False, 'expiring': False})
        user = {'pk': r['user_pk']}
    api('POST', '/core/users/%d/set_password/' % user['pk'], {'password': pw})
    if not api('GET', '/core/groups/?name=tak_' + u)['results']:
        api('POST', '/core/groups/', {'name': 'tak_' + u, 'users': [user['pk']]})
    return u


def remove(i):
    u = '%s%04d' % (PFX, i)
    for g in api('GET', '/core/groups/?name=tak_' + u)['results']:
        api('DELETE', '/core/groups/%s/' % g['pk'])
    for t in api('GET', '/core/tokens/?identifier=' + u + '-app')['results']:
        api('DELETE', '/core/tokens/%s/' % t['identifier'])
    for x in api('GET', '/core/users/?username=' + u)['results']:
        api('DELETE', '/core/users/%d/' % x['pk'])
    return u


if __name__ == '__main__':
    cmd, n = sys.argv[1], int(sys.argv[2])
    first = int(os.environ.get('FIRST', '1'))  # first user number
    with ThreadPoolExecutor(int(os.environ.get('THREADS', '3'))) as ex:
        if cmd == 'create':
            done = list(ex.map(lambda i: create(i, sys.argv[3]), range(first, n + 1)))
        elif cmd == 'remove':
            done = list(ex.map(remove, range(first, n + 1)))
        else:
            sys.exit(__doc__)
    print('%s: %d users' % (cmd, len(done)))
