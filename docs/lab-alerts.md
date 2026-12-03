# Homelab alerts into Headquarters

The lab (artzima) sends its alerts to one HQ webhook. Each alert becomes one short HQ notification. Code: `apps/hq/src/lab-alerts.ts`,
tests: `apps/hq/test/lab-alerts.test.ts`.

## The endpoint

`POST <HQ base>/hooks/lab/<token>`

- The token is 32 random bytes (base64url, 43 characters), made on HQ's first start with this code and kept in
  `<secrets>/lab-alerts.json` (`~/.hq-secrets` or `HQ_SECRETS_DIR`, mode 600) as `{"token": "…"}`. It is never logged and is not HQ_TOKEN.
  HQ_TOKEN doesn't open this route, and this token opens nothing else.
- A sender that can set headers may instead `POST <HQ base>/hooks/lab` with `Authorization: Bearer <token>`. Backrest can't set headers,
  and the lab keeps one URL for all three senders, so the path form is the one in use.
- Wrong or missing token: 401. Not POST: 405. Body over 256 KB: 413. A shape it doesn't know: 400, and nothing is posted.
- A request marked as coming from the internet (Tailscale Funnel or Cloudflare headers) gets 404, as for every other HQ route
  except Twilio's.
- The lab's copy of the full URL is Infisical `/k8s/alerts/WEBHOOK_URL` in the k8s project (artzima-iac `secrets.manifest.yaml`).
  To rotate: delete `lab-alerts.json`, restart HQ, and write the new URL to that key.

## What it accepts

| Sender | Shape | Becomes |
|---|---|---|
| Alertmanager (`webhook_configs`, `send_resolved: true`) | its version 4 JSON, `alerts[]` | one notification per alert; `Watchdog` and `InfoInhibitor` are dropped |
| Flux notification-controller (Provider `type: generic`) | one event: `involvedObject`, `severity`, `reason`, `message` | `error` is a warning; a later `info` event about the same object resolves it |
| Backrest (webhook hook) | plain text with `?source=backrest` on the URL, or HQ's JSON below | first line is the name; "error" or "fail" in it makes it a warning |
| anything else | `{"source": "…", "name": "…", "severity"?: "critical"\|"warning"\|"info", "status"?: "firing"\|"resolved", "summary"?, "key"?, "labels"?: {…}}` | one notification |

Alerts of one name, severity and state that arrive together become ONE notification, titled `Lab alert: <name> (<count>)`, listing the differing labels (for example every instance); each still de-dups and resolves on its own. Titles are `Lab alert: <name>`. The body is the severity and the key labels (namespace, then instance, pod, node, job or service, then
a PVC or workload), then the summary (Alertmanager's `summary`, else `description`, else `message`), cut to 300 characters.
A resolve is `Lab alert resolved: <name>` at level success.

## De-dup and push

- The key is Alertmanager's fingerprint, Flux's kind/namespace/name, or the given `key` (else the name). A firing alert is told at most
  once every 4 hours while it keeps firing. Its resolve is told once, and only if its firing was. The state is in `<data>/lab-alerts.json`
  (no token), so restarts don't repeat alerts. Alerts not seen for 7 days are forgotten.
- One request posts at most 5 alerts on their own; the rest go into one "Lab alert: N more" note. At most 20 lab notifications an hour;
  past that, one "Lab alerts are flooding" warning and then only HQ's log, until the hour is up.
- critical → level error and a push (an error passes quiet hours). warning (and Flux errors) → level warn and a push (held in quiet
  hours). info, none or no severity → no push. Resolved → no push. Never a call. "Push to phones: off" stops all of it.
- A critical alert also reaches G.A.R.T.H. as an `[event]` in General, its text quoted as data, telling him the operator already has the
  push.

## The lab side (artzima-iac)

What the lab needs, using the plan already in the repo (`/k8s/alerts/WEBHOOK_URL`, docs/backups.md "Alerts"):

1. Reachability: HQ over the tailnet as https (the same `.ts.net` name the car app uses, `HQ_CAR_URL`), from the cluster through the
   Tailscale operator's egress, or over the WireGuard site tunnel. Nothing public.
2. Infisical: `WEBHOOK_URL` = `https://<hq tailnet name>/hooks/lab/<token>`, written without printing it (pipe the token from
   `~/.hq-secrets/lab-alerts.json`).
3. Alertmanager (kube-prometheus-stack): a receiver with `webhook_configs: [{url_file: <mounted secret>, send_resolved: true}]`, the
   URL from an ExternalSecret; keep the chart's `Watchdog` route to `null`.
4. Flux: a `Provider` of `type: generic` whose `secretRef` holds `address` (the URL), and an `Alert` with `eventSeverity: error` over
   the Kustomizations and HelmReleases.
5. Backrest (on the NAS, Ansible role `nas_backup`): a webhook hook on the error conditions to `<URL>?source=backrest`, with a template
   whose first line names the plan and repo, for example `Backup error: {{ .Plan.Id }} on {{ .Repo.Id }}` and then the error. Check the
   variable names against the installed Backrest version.
