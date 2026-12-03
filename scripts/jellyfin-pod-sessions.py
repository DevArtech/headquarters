"""Read-only look at Jellyfin's sessions and API keys, run inside the lab's recs pod (which has the lab's own Jellyfin key in its
environment): scripts/jellyfin-pod.sh scripts/jellyfin-pod-sessions.py. Prints no secrets and changes nothing."""
import json
import os
import urllib.request

u = os.environ["JELLYFIN_URL"]
k = os.environ["JELLYFIN_API_KEY"]


def g(p):
    r = urllib.request.Request(u + p, headers={"Authorization": 'MediaBrowser Token="%s"' % k})
    return json.load(urllib.request.urlopen(r, timeout=15))


print(u)
print(json.dumps(g("/System/Info/Public")))
for s in g("/Sessions"):
    keep = ["Id", "UserName", "UserId", "Client", "DeviceName", "LastActivityDate", "LastPlaybackCheckInDate", "SupportsRemoteControl", "IsActive", "PlayableMediaTypes", "SupportedCommands"]
    print(json.dumps({x: s.get(x) for x in keep}), "NP:", (s.get("NowPlayingItem") or {}).get("Name"))
print(json.dumps([{a: x.get(a) for a in ("AppName", "DateCreated")} for x in g("/Auth/Keys")["Items"]]))
