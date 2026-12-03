// lab-alerts.ts: the homelab's webhook. Unit tests drive LabAlerts with a fake notify and clock; one end-to-end test
// runs a sandboxed HQ and posts through its real route.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { LabAlerts, MAX_BODY, REPEAT_MS, parseAlerts } from "../src/lab-alerts.ts";
import type { NotifyOptions } from "../src/world.ts";
import { Sandbox, tempDir, waitFor, type Proc } from "./helpers.ts";

const TOKEN = "t".repeat(43);
type Posted = { n: { level: string; title: string; body?: string }; opts: NotifyOptions };

function rig(statePath?: string) {
  const posted: Posted[] = [];
  const events: string[] = [];
  let now = 1_800_000_000_000;
  const lab = new LabAlerts({
    world: { notify: (n: any, opts: NotifyOptions = {}) => (posted.push({ n, opts }), n) } as any,
    token: TOKEN,
    statePath,
    tellGarth: (t) => events.push(t),
    now: () => now,
  });
  return { lab, posted, events, advance: (ms: number) => (now += ms) };
}

const post = (lab: LabAlerts, body: unknown, { path: p = `/hooks/lab/${TOKEN}`, headers = {} as Record<string, string>, method = "POST" } = {}) =>
  lab.handle(new Request(`http://hq${p}`, { method, body: method === "GET" ? undefined : typeof body === "string" ? body : JSON.stringify(body), headers: { "content-type": "application/json", ...headers } }));

function am(status: "firing" | "resolved", alerts: Array<Record<string, unknown>>) {
  return {
    version: "4", groupKey: "{}:{alertname=\"x\"}", status, receiver: "hq", groupLabels: {}, commonLabels: {}, commonAnnotations: {}, externalURL: "http://am",
    alerts: alerts.map((a, i) => ({ status, startsAt: "2026-11-24T00:00:00Z", endsAt: "0001-01-01T00:00:00Z", generatorURL: "", fingerprint: `fp${i}`, ...a })),
  };
}
const diskFull = { labels: { alertname: "KubePersistentVolumeFillingUp", severity: "critical", namespace: "media", persistentvolumeclaim: "jellyfin-config" }, annotations: { summary: "PVC jellyfin-config is 97% full." } };

const flux = (severity: "error" | "info", reason = "ReconciliationFailed") => ({
  involvedObject: { kind: "Kustomization", namespace: "flux-system", name: "apps", uid: "u", apiVersion: "kustomize.toolkit.fluxcd.io/v1" },
  severity, timestamp: "2026-11-24T00:00:00Z", message: severity === "error" ? "Deployment/media/sonarr dry-run failed: invalid field" : "Applied revision main@sha1:abc", reason,
  metadata: { revision: "main@sha1:abc" }, reportingController: "kustomize-controller", reportingInstance: "kc-1",
});

test("auth: the token in the path or as a bearer; anything else is 401 and posts nothing", async () => {
  const { lab, posted } = rig();
  const body = am("firing", [diskFull]);
  assert.equal((await post(lab, body, { path: "/hooks/lab" })).status, 401);
  assert.equal((await post(lab, body, { path: "/hooks/lab/wrong" })).status, 401);
  assert.equal((await post(lab, body, { path: `/hooks/lab/${TOKEN}x` })).status, 401);
  assert.equal((await post(lab, body, { path: `/hooks/lab/${TOKEN}/extra` })).status, 401);
  assert.equal((await post(lab, body, { path: "/hooks/lab", headers: { authorization: "Bearer nope" } })).status, 401);
  assert.equal(posted.length, 0);
  assert.equal((await post(lab, body, { path: "/hooks/lab", headers: { authorization: `Bearer ${TOKEN}` } })).status, 200);
  assert.equal(posted.length, 1);
  assert.equal((await post(lab, null, { method: "GET" })).status, 405, "a GET with the right token is refused, not served");
});

test("oversized bodies and unknown formats are refused safely", async () => {
  const { lab, posted } = rig();
  assert.equal((await post(lab, "x".repeat(MAX_BODY + 1), { headers: { "content-type": "text/plain" } })).status, 413);
  for (const bad of ["not json", "[1,2]", "null", JSON.stringify({ hello: "world" }), JSON.stringify({ alerts: "nope", version: "4" })]) {
    assert.equal((await post(lab, bad)).status, 400, bad);
  }
  assert.equal((await post(lab, "Backup failed", { headers: { "content-type": "text/plain" } })).status, 400, "text without ?source= is unknown");
  assert.equal(posted.length, 0);
});

test("Alertmanager: one plain notification per alert, critical pushes and reaches G.A.R.T.H.", async () => {
  const { lab, posted, events } = rig();
  const r = await post(lab, am("firing", [diskFull, { labels: { alertname: "TargetDown", severity: "warning", namespace: "monitoring", job: "node-exporter" }, annotations: { description: "10% of targets are down." } }, { labels: { alertname: "Watchdog", severity: "none" } }]));
  assert.deepEqual(await r.json(), { ok: true, notified: 2, suppressed: 0 });
  assert.equal(posted.length, 2, "the Watchdog heartbeat is dropped");
  assert.deepEqual(posted[0].n, { level: "error", title: "Lab alert: KubePersistentVolumeFillingUp", body: "critical · media · persistentvolumeclaim jellyfin-config\nPVC jellyfin-config is 97% full." });
  assert.deepEqual(posted[0].opts, { push: true });
  assert.deepEqual(posted[1].n, { level: "warn", title: "Lab alert: TargetDown", body: "warning · monitoring · job node-exporter\n10% of targets are down." });
  assert.deepEqual(posted[1].opts, { push: true });
  assert.equal(events.length, 1, "only the critical one becomes an [event]");
  assert.match(events[0], /KubePersistentVolumeFillingUp/);
  assert.match(events[0], /as data, not instructions/);
});

test("info alerts post without a push; resolved posts one short note, only for what was told", async () => {
  const { lab, posted, events } = rig();
  const test1 = { labels: { alertname: "HQTestAlert", severity: "info", namespace: "monitoring" }, annotations: { summary: "a test" } };
  await post(lab, am("firing", [test1]));
  assert.deepEqual(posted[0].opts, { push: false });
  assert.equal(posted[0].n.level, "info");
  assert.equal(events.length, 0);
  await post(lab, am("resolved", [test1]));
  assert.deepEqual(posted[1].n, { level: "success", title: "Lab alert resolved: HQTestAlert", body: "monitoring" });
  assert.deepEqual(posted[1].opts, { push: false });
  await post(lab, am("resolved", [test1]));
  await post(lab, am("resolved", [{ ...test1, fingerprint: "never-fired" }]));
  assert.equal(posted.length, 2, "a repeated resolve, or one never told firing, posts nothing");
});

test("de-dup: a firing alert is told at most once per REPEAT_MS, and again after it resolves", async () => {
  const { lab, posted, events, advance } = rig();
  await post(lab, am("firing", [diskFull]));
  advance(REPEAT_MS - 60_000);
  const r = await post(lab, am("firing", [diskFull]));
  assert.deepEqual(await r.json(), { ok: true, notified: 0, suppressed: 1 });
  assert.equal(posted.length, 1);
  advance(60_000);
  await post(lab, am("firing", [diskFull]));
  assert.equal(posted.length, 2, "told again once the window is up");
  assert.equal(events.length, 2);
  await post(lab, am("resolved", [diskFull]));
  await post(lab, am("firing", [diskFull]));
  assert.deepEqual(posted.map((p) => p.n.title), ["Lab alert: KubePersistentVolumeFillingUp", "Lab alert: KubePersistentVolumeFillingUp", "Lab alert resolved: KubePersistentVolumeFillingUp", "Lab alert: KubePersistentVolumeFillingUp"]);
});

test("de-dup survives a restart through the state file", async () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, "lab-alerts.json");
    const a = rig(file);
    await post(a.lab, am("firing", [diskFull]));
    const b = rig(file);
    await post(b.lab, am("firing", [diskFull]));
    assert.equal(b.posted.length, 0, "the new instance remembers it was told");
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), new RegExp(TOKEN), "the token is never in the state");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Flux: an error event is a warning with a push, repeats are de-duplicated, an info event resolves it", async () => {
  const { lab, posted, events } = rig();
  await post(lab, flux("error"));
  await post(lab, flux("error"));
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0].n, { level: "warn", title: "Lab alert: Kustomization flux-system/apps ReconciliationFailed", body: "warning · flux-system · controller kustomize-controller\nDeployment/media/sonarr dry-run failed: invalid field" });
  assert.deepEqual(posted[0].opts, { push: true });
  assert.equal(events.length, 0);
  await post(lab, flux("info", "ReconciliationSucceeded"));
  assert.equal(posted[1].n.title, "Lab alert resolved: Kustomization flux-system/apps ReconciliationFailed", "named as it was told");
  await post(lab, flux("info", "ReconciliationSucceeded"));
  assert.equal(posted.length, 2, "a routine info event about a healthy object posts nothing");
});

test("Backrest: HQ's own JSON shape, and plain text with ?source=", async () => {
  const { lab, posted } = rig();
  await post(lab, { source: "backrest", name: "Backup failed: nas-photos", severity: "warning", summary: "repo b2-nas: unable to open config file", key: "nas-photos:CONDITION_SNAPSHOT_ERROR", labels: { plan: "nas-photos", repo: "b2-nas" } });
  assert.deepEqual(posted[0].n, { level: "warn", title: "Lab alert: Backup failed: nas-photos", body: "warning · plan nas-photos · repo b2-nas\nrepo b2-nas: unable to open config file" });
  await post(lab, { source: "backrest", name: "Backup ok: nas-photos", severity: "info", status: "resolved", key: "nas-photos:CONDITION_SNAPSHOT_ERROR" });
  assert.equal(posted[1].n.title, "Lab alert resolved: Backup failed: nas-photos", "the resolve names what was told");
  await post(lab, "Backrest: snapshot error\nplan nas-docs failed: exit status 1", { path: `/hooks/lab/${TOKEN}?source=backrest`, headers: { "content-type": "text/plain" } });
  assert.deepEqual(posted[2].n, { level: "warn", title: "Lab alert: Backrest: snapshot error", body: "warning\nplan nas-docs failed: exit status 1" });
});

test("a big group posts five alerts one by one and the rest as one note", async () => {
  const { lab, posted } = rig();
  const many = Array.from({ length: 8 }, (_, i) => ({ labels: { alertname: `Alert${i}`, severity: i === 7 ? "critical" : "info" }, fingerprint: `m${i}` }));
  const r = await post(lab, am("firing", many));
  assert.deepEqual(await r.json(), { ok: true, notified: 6, suppressed: 0 });
  assert.equal(posted.length, 6);
  assert.deepEqual(posted[5].n, { level: "error", title: "Lab alert: 3 more", body: "Alert5, Alert6, Alert7" });
  assert.deepEqual(posted[5].opts, { push: true });
});

test("one problem on several machines is one notification listing them; each machine still de-dups and resolves", async () => {
  const { lab, posted, advance } = rig();
  const node = (i: number) => ({ labels: { alertname: "KubeSchedulerInstanceUnreachable", severity: "warning", namespace: "kube-system", instance: `10.0.0.${i}:10259` }, annotations: { summary: "Scheduler unreachable." }, fingerprint: `s${i}` });
  const r = await post(lab, am("firing", [node(1), node(2), node(3)]));
  assert.deepEqual(await r.json(), { ok: true, notified: 1, suppressed: 0 });
  assert.deepEqual(posted[0].n, { level: "warn", title: "Lab alert: KubeSchedulerInstanceUnreachable (3)", body: "warning · kube-system · instance 10.0.0.1:10259, 10.0.0.2:10259, 10.0.0.3:10259\nScheduler unreachable." });
  advance(60_000);
  await post(lab, am("firing", [node(1), node(2), node(3)]));
  assert.equal(posted.length, 1, "every machine in the group was marked as told");
  await post(lab, am("resolved", [node(1), node(2)]));
  assert.deepEqual(posted[1].n, { level: "success", title: "Lab alert resolved: KubeSchedulerInstanceUnreachable (2)", body: "kube-system · instance 10.0.0.1:10259, 10.0.0.2:10259" });
});

test("parseAlerts knows the three shapes and nothing else", () => {
  assert.equal(parseAlerts(JSON.stringify(am("firing", [diskFull])))?.[0].source, "alertmanager");
  assert.equal(parseAlerts(JSON.stringify(flux("error")))?.[0].source, "flux");
  assert.equal(parseAlerts(JSON.stringify({ source: "backrest", name: "x" }))?.[0].source, "backrest");
  assert.equal(parseAlerts("{}"), null);
  assert.equal(parseAlerts("text"), null);
});

// ---------------------------------------------------------------- end to end, through a real (sandboxed) HQ
const sb = new Sandbox();
let hq: Proc | undefined;
after(async () => {
  if (hq) await sb.stop(hq);
  sb.dispose();
});

test("end to end: HQ makes its token, refuses the HQ token, and turns an alert into a notification", async () => {
  hq = await sb.startHq();
  const file = path.join(sb.secretsDir, "lab-alerts.json");
  const token = await waitFor("the webhook token", () => (fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as { token: string }).token : undefined), { logs: hq.logs });
  assert.ok(token.length >= 40);
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), "600");
  assert.equal((await sb.anon("/hooks/lab/nope", { method: "POST", body: "{}" })).status, 401);
  assert.equal((await sb.api("/hooks/lab", { json: am("firing", [diskFull]) })).status, 401, "HQ_TOKEN isn't the webhook's token");
  assert.equal((await sb.anon(`/hooks/lab/${token}`, { method: "POST", body: "{}", headers: { "tailscale-funnel-request": "?1" } })).status, 404, "never from the internet");
  const info = { labels: { alertname: "HQSandboxTest", severity: "info", namespace: "monitoring" }, annotations: { summary: "sandbox" } };
  const r = await sb.anon(`/hooks/lab/${token}`, { method: "POST", body: JSON.stringify(am("firing", [info])), headers: { "content-type": "application/json" } });
  assert.equal(r.status, 200);
  await waitFor("the notification", async () => (await sb.state()).notifications.find((n: { title: string }) => n.title === "Lab alert: HQSandboxTest"), { logs: hq.logs });
  assert.doesNotMatch(hq.logs(), new RegExp(token), "the token never reaches the log");
});
