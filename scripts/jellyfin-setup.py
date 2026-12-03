"""Run inside the lab's recs pod (python3 -I - <operator's Jellyfin user id>, script on stdin) by apps/hq/src/jellyfin-setup.ts.
The pod has the lab's own Jellyfin URL and admin API key in its environment. This makes (or finds) one more API key named
"Headquarters" and prints it on a line "HQTOKEN:<key>" for the setup program, which reads it over the pipe into HQ's sealed credential
store. Every other line is safe to show. It changes nothing else in Jellyfin. Revoke the key any time in Dashboard > API Keys."""
import json
import os
import sys
import urllib.parse
import urllib.request

url = os.environ["JELLYFIN_URL"].rstrip("/")
admin = os.environ["JELLYFIN_API_KEY"]
user = sys.argv[1] if len(sys.argv) > 1 else ""
APP = "Headquarters"


def call(method, path):
    req = urllib.request.Request(url + path, method=method, headers={"Authorization": 'MediaBrowser Token="%s"' % admin})
    with urllib.request.urlopen(req, timeout=20) as r:
        body = r.read()
    return json.loads(body) if body else None


def keys():
    return [k for k in call("GET", "/Auth/Keys")["Items"] if k.get("AppName") == APP and k.get("AccessToken")]


if not user:
    print("no user id given")
    sys.exit(2)
try:
    who = call("GET", "/Users/" + urllib.parse.quote(user))
except Exception:
    print("Jellyfin has no user with that id")
    sys.exit(3)
print("user: " + str(who.get("Name")))
found = keys()
if found:
    print("an API key named %s already exists: reusing it" % APP)
else:
    call("POST", "/Auth/Keys?app=" + APP)
    found = keys()
    print("made an API key named " + APP)
if not found:
    print("the key could not be read back")
    sys.exit(4)
print("HQTOKEN:" + sorted(found, key=lambda k: k.get("DateCreated", ""))[-1]["AccessToken"])
