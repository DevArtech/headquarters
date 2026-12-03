/**
 * The real proof for credentials: a real session, the real daemon, the pilot's real tool server, real Windows Edge as the approving
 * device on a real page of a throwaway HQ. Never the live HQ, and only ever the session it's given. Fake data, and the test card number.
 * Not part of `pnpm test`.
 *   New-Session.ps1 -Name credtest
 *   tsx src/censor-daemon.ts --session credtest --url http://localhost:8801/login.html     (keep it running)
 *   credential-test-pages.ps1 -Session credtest, beside this file
 *   node --import tsx test/browser/credentials-live.ts credtest <dir for screenshots>
 * Exit 0: every check passed. Exit 1: one failed, and it's listed.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import WebSocket from "ws";
import { CensorClient, type CensorFieldInfo } from "../../src/censor-client.ts";
import { Sandbox, freePort, repoRoot, sleep, waitFor } from "../helpers.ts";

const EDGE = "/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const WIN_TEMP = `C:\\Users\\${process.env.WINDOWS_USER ?? "operator"}\\AppData\\Local\\Temp`;
const WSL_TEMP = `/mnt/c/Users/${process.env.WINDOWS_USER ?? "operator"}/AppData/Local/Temp`;
const POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const session = process.argv[2] ?? "credtest";
const proof = process.argv[3] ?? path.join(repoRoot, "../cred-proof");
const skipExpiry = process.argv.includes("--skip-expiry");
const HQ_DIR = path.join(repoRoot, "apps/hq");
const TEST_CARD = "4111111111111111";
const FAKE_USER = `fakeuser${crypto.randomBytes(4).toString("hex")}`;
const FAKE_PASS = `fakepass-${crypto.randomBytes(6).toString("hex")}`;
const FAKE_POSTAL = "90210";
fs.mkdirSync(proof, { recursive: true });

let failures = 0;
const check = (name: string, ok: unknown, detail?: unknown) => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${detail === undefined ? "" : `  [${typeof detail === "string" ? detail : JSON.stringify(detail)}]`}`);
};
const section = (s: string) => console.log(`\n${s}`);

// ── the guest's page, through a relay of its own: the test's hand, and how the fake values are checked ──
class GuestPage {
  private child!: ChildProcess;
  private next = 1;
  private calls = new Map<number, (v: any) => void>();
  private sessionId?: string;
  async start() {
    const port = fs.readFileSync(path.join(os.homedir(), ".hq-censor", `${session.toLowerCase()}.port`), "utf8").trim();
    const script = spawnSync("wslpath", ["-w", path.join(HQ_DIR, "src/censor-relay.ps1")], { encoding: "utf8" }).stdout.trim();
    this.child = spawn(POWERSHELL, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-Session", session, "-Port", port], { cwd: "/mnt/c", stdio: ["pipe", "pipe", "ignore"] });
    await new Promise<void>((resolve) => {
      readline.createInterface({ input: this.child.stdout! }).on("line", (l) => {
        const m = JSON.parse(l);
        if (m.bridge === "up") this.child.stdin!.write('{"bridge":"connect"}\n');
        if (m.bridge === "connected") resolve();
        if (m.id && this.calls.has(m.id)) {
          this.calls.get(m.id)!(m.result ?? m);
          this.calls.delete(m.id);
        }
      });
    });
    await this.attach();
  }
  private async attach() {
    const { targetInfos } = await this.send("Target.getTargets");
    const page = targetInfos.find((t: { type: string; url: string }) => t.type === "page" && t.url.includes(":8801")) ?? targetInfos.find((t: { type: string }) => t.type === "page");
    this.sessionId = (await this.send("Target.attachToTarget", { targetId: page.targetId, flatten: true })).sessionId;
  }
  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = this.next++;
    return new Promise((resolve) => {
      this.calls.set(id, resolve);
      this.child.stdin!.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + "\n");
    });
  }
  async eval(expression: string, sessionId = this.sessionId) {
    const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId);
    return r.result?.value;
  }
  /** In the payment box, which is another process's frame and so a target of its own. */
  async evalInBox(expression: string) {
    const { targetInfos } = await this.send("Target.getTargets");
    const box = targetInfos.find((t: { type: string; url: string }) => t.type === "iframe" && t.url.includes(":8802"));
    if (!box) return undefined;
    const { sessionId } = await this.send("Target.attachToTarget", { targetId: box.targetId, flatten: true });
    const value = await this.eval(expression, sessionId);
    await this.send("Target.detachFromTarget", { sessionId });
    return value;
  }
  async go(url: string) {
    await this.send("Page.navigate", { url }, this.sessionId);
    await sleep(2500);
  }
  stop() {
    this.child?.stdin?.end();
  }
}

// ── the pilot's real tool server, pointed at the sandbox's socket ──
class Pilot {
  private child: ChildProcess;
  private next = 1;
  private calls = new Map<number, (v: any) => void>();
  constructor(secretsDir: string) {
    this.child = spawn(process.execPath, ["--no-warnings", path.join(os.homedir(), "cua-win/mcp.mjs"), session], { stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, HQ_SECRETS_DIR: secretsDir } });
    readline.createInterface({ input: this.child.stdout! }).on("line", (l) => {
      const m = JSON.parse(l);
      this.calls.get(m.id)?.(m.result);
      this.calls.delete(m.id);
    });
  }
  private rpc(method: string, params: object): Promise<any> {
    const id = this.next++;
    return new Promise((resolve) => {
      this.calls.set(id, resolve);
      this.child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  async init() {
    await this.rpc("initialize", { protocolVersion: "2024-11-05" });
    return ((await this.rpc("tools/list", {})).tools as Array<{ name: string }>).map((t) => t.name);
  }
  async tool(name: string, args: object = {}): Promise<{ ok: boolean; text: string }> {
    const r = await this.rpc("tools/call", { name, arguments: args });
    return { ok: !r.isError, text: r.content[0].text ?? "" };
  }
  async shot(name?: string): Promise<string | undefined> {
    const r = await this.rpc("tools/call", { name: "screenshot", arguments: {} });
    if (r.isError || r.content[0].type !== "image") return undefined;
    if (name) fs.writeFileSync(path.join(proof, `${name}.png`), Buffer.from(r.content[0].data, "base64"));
    return r.content[0].data;
  }
  stop() {
    this.child.stdin!.end();
  }
}

// ── Edge on the host: the approving device ──
class Cdp {
  private next = 1;
  private calls = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  constructor(private ws: WebSocket) {
    ws.on("message", (d) => {
      const m = JSON.parse(d.toString());
      const c = m.id && this.calls.get(m.id);
      if (!c) return;
      this.calls.delete(m.id);
      if (m.error) c.reject(new Error(JSON.stringify(m.error)));
      else c.resolve(m.result);
    });
  }
  send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
}
class Tab {
  constructor(private cdp: Cdp, private id: string) {}
  send(method: string, params: object = {}) {
    return this.cdp.send(method, params, this.id);
  }
  async eval<T = any>(expr: string): Promise<T> {
    const r = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(`${expr.slice(0, 80)}: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value;
  }
  until = async (expr: string, ms = 10_000): Promise<boolean> => {
    const end = Date.now() + ms;
    for (;;) {
      if (await this.eval(`!!(${expr})`)) return true;
      if (Date.now() > end) return false;
      await sleep(50);
    }
  };
  screenshot = async (name: string) => fs.writeFileSync(path.join(proof, `${name}.png`), Buffer.from((await this.send("Page.captureScreenshot", { format: "png" })).data, "base64"));
  /** Through the browser's own input, as typing would be. */
  async typeInto(labelStart: string, text: string) {
    const ok = await this.eval(`(() => { const l = [...document.querySelectorAll(".credential-form label")].find((x) => x.textContent.startsWith(${JSON.stringify(labelStart)})); const i = l && l.querySelector("input"); if (!i) return false; i.focus(); return true; })()`);
    if (!ok) throw new Error(`no field labelled ${labelStart}`);
    await this.send("Input.insertText", { text });
  }
  clickButton = (words: string) => this.eval(`(() => { const b = [...document.querySelectorAll("button")].find((x) => x.textContent.trim() === ${JSON.stringify(words)}); if (!b) return false; b.click(); return true; })()`);
}
async function startVite(root: string) {
  process.env.HQ_ORIGIN = "http://127.0.0.1:1";
  const web = path.join(repoRoot, "apps/web");
  const { createServer } = (await import(createRequire(path.join(web, "package.json")).resolve("vite").replace(/index\.cjs$/, "dist/node/index.js"))) as { createServer(config: object): Promise<{ listen(): Promise<unknown>; close(): Promise<void> }> };
  const port = await freePort();
  const server = await createServer({ root: web, cacheDir: path.join(root, "vite-cache"), logLevel: "error", server: { port, strictPort: true, host: "127.0.0.1", watch: null, hmr: false } });
  await server.listen();
  return { port, close: () => server.close() };
}
async function connect(profile: string): Promise<{ cdp: Cdp; relay: ChildProcess; ws: WebSocket }> {
  const file = `${WSL_TEMP}/${profile}/DevToolsActivePort`;
  const [port, wsPath] = await waitFor("Edge's DevTools port", () => {
    try {
      const l = fs.readFileSync(file, "utf8").trim().split(/\r?\n/);
      return l.length === 2 ? l : undefined;
    } catch {
      return undefined;
    }
  }, { timeout: 30_000 });
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const local = (srv.address() as net.AddressInfo).port;
  const relay = spawn(POWERSHELL, ["-NoProfile", "-Command", `$a=New-Object Net.Sockets.TcpClient('127.0.0.1',${local});$b=New-Object Net.Sockets.TcpClient('127.0.0.1',${port});$x=$a.GetStream();$y=$b.GetStream();$t=$x.CopyToAsync($y);$u=$y.CopyToAsync($x);[Threading.Tasks.Task]::WaitAny(@($t,$u))|Out-Null`], { stdio: "ignore" });
  const sock = await new Promise<net.Socket>((resolve, reject) => {
    srv.once("connection", resolve);
    setTimeout(() => reject(new Error("the tunnel to Edge never came up")), 20_000);
  });
  srv.close();
  const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`, { createConnection: () => sock, perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 } as never);
  await new Promise((resolve, reject) => (ws.once("open", resolve), ws.once("error", reject)));
  return { cdp: new Cdp(ws), relay, ws };
}

/** Counts the magenta only test fields have, in a pilot's PNG, so a leak can be counted. */
const PIXELS = `
window.__magentaIn = async (b64) => { const b = await createImageBitmap(await (await fetch("data:image/png;base64," + b64)).blob()); const c = document.createElement("canvas"); c.width = b.width; c.height = b.height; const g = c.getContext("2d"); g.drawImage(b, 0, 0); const d = g.getImageData(0, 0, b.width, b.height).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] > 190 && d[i+1] < 90 && d[i+2] > 190) n++; return n; };
`;

async function fields(): Promise<CensorFieldInfo[]> {
  const c = new CensorClient(session);
  try {
    await c.connect();
    return await c.fields();
  } catch {
    return [];
  } finally {
    c.close();
  }
}

async function main() {
  const sb = new Sandbox();
  const profile = `hq-cred-live-${crypto.randomBytes(6).toString("hex")}`;
  let vite: Awaited<ReturnType<typeof startVite>> | undefined;
  let relay: ChildProcess | undefined;
  let ws: WebSocket | undefined;
  let guest: GuestPage | undefined;
  let pilot: Pilot | undefined;
  let edge: ChildProcess | undefined;
  try {
    section("SETTING UP");
    guest = new GuestPage();
    await guest.start();
    vite = await startVite(sb.root);
    const hq = await sb.startHq({ HQ_DEV_UI_PORT: String(vite.port), HQ_CENSOR_DIR: path.join(os.homedir(), ".hq-censor") });
    const base = `http://127.0.0.1:${sb.port}`;
    pilot = new Pilot(sb.secretsDir);
    check("the pilot's tools", (await pilot.init()).join() === "screenshot,click,drag,scroll,type,key,wait,list_credentials,fill_credential");
    edge = spawn(EDGE, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--remote-debugging-port=0", "--window-size=1400,1000", `--user-data-dir=${WIN_TEMP}\\${profile}`, `${base}/login?token=${sb.token}`], { cwd: WSL_TEMP, stdio: "ignore" });
    const c = await connect(profile);
    relay = c.relay;
    ws = c.ws;
    const { targetInfos } = await c.cdp.send("Target.getTargets");
    const { sessionId } = await c.cdp.send("Target.attachToTarget", { targetId: targetInfos.find((t: { type: string }) => t.type === "page").targetId, flatten: true });
    const tab = new Tab(c.cdp, sessionId);
    await tab.send("Page.enable");
    await tab.send("Runtime.enable");
    await tab.send("Page.addScriptToEvaluateOnNewDocument", { source: PIXELS });
    await tab.send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 1000, deviceScaleFactor: 1, mobile: false });
    await tab.send("Page.navigate", { url: `${base}/login?token=${sb.token}` });
    if (!(await tab.until(`document.querySelector(".stage")`, 60_000))) throw new Error("the page never came up");
    await sleep(6000);
    await tab.until(`document.querySelector(".stage")`, 30_000);
    const magenta = (b64?: string) => (b64 ? tab.eval<number>(`window.__magentaIn(${JSON.stringify(b64)})`) : Promise.resolve(-1));
    const shotMagenta = async (name: string) => magenta(await pilot!.shot(name));

    section("ENTERING A LOGIN, ON THE REAL SCREEN");
    await tab.eval(`document.querySelector(".gear").click()`);
    await tab.until(`[...document.querySelectorAll("button")].some((b) => b.textContent === "Open credentials")`);
    await tab.clickButton("Open credentials");
    await tab.until(`document.querySelector(".credentials")`);
    await tab.clickButton("Add a login");
    await tab.until(`document.querySelector(".credential-form")`);
    const formInputs = await tab.eval<Array<{ type: string; auto: string }>>(`[...document.querySelectorAll(".credential-form input")].map((i) => ({ type: i.type, auto: i.autocomplete }))`);
    check("every input has autocomplete off", formInputs.every((i) => i.auto === "off"), formInputs);
    await tab.typeInto("Name", "Test login");
    await tab.typeInto("Sites", "localhost");
    await tab.typeInto("Username", FAKE_USER);
    await tab.typeInto("Password", FAKE_PASS);
    const secretTypes = await tab.eval<string[]>(`[...document.querySelectorAll(".credential-form label")].filter((l) => /^(Username|Password)/.test(l.textContent)).map((l) => l.querySelector("input").type)`);
    check("the username and password boxes are masked", secretTypes.join() === "password,password", secretTypes);
    await tab.screenshot("10-login-form");
    await tab.clickButton("Save");
    check("it saves, and shows", await tab.until(`[...document.querySelectorAll(".credential-title")].some((t) => t.textContent.includes("Test login"))`));
    check("the page's text doesn't hold it", !(await tab.eval<string>(`document.body.innerText`)).includes(FAKE_PASS));
    const url = await tab.eval<string>(`location.href`);
    check("nor does its address", !url.includes(FAKE_PASS) && !url.includes(FAKE_USER), url);

    section("THE PILOT, WITH A LOGIN");
    const list = await pilot.tool("list_credentials");
    check("it can list names and kinds, and that's all", list.text === JSON.stringify([{ name: "Test login", kind: "login" }]), list.text);

    await guest.go("http://127.0.0.1:8801/login.html");
    const wrong = await pilot.tool("fill_credential", { name: "Test login", site: "localhost", url: "http://localhost:8801/login.html" });
    check("the wrong host, while claiming the right one: refused", !wrong.ok && /127\.0\.0\.1, isn't allowed/.test(wrong.text), wrong.text);
    check("and nothing went in", (await guest.eval(`document.getElementById("u").value + document.getElementById("p").value`)) === "");
    const noSuch = await pilot.tool("fill_credential", { name: "Nothing" });
    check("a name that doesn't exist: refused", !noSuch.ok, noSuch.text);

    await guest.go("http://localhost:8801/unknown.html");
    const unknown = await pilot.tool("fill_credential", { name: "Test login" });
    check("fields it can't place: refused", !unknown.ok && /no field here/.test(unknown.text), unknown.text);
    check("and nothing went in", (await guest.eval(`document.getElementById("c").value + document.getElementById("d").value`)) === "");

    await guest.go("http://localhost:8801/plaintext-password.html");
    const plain = await pilot.tool("fill_credential", { name: "Test login", field: "password" });
    check("a password box that shows its text and won't mask: refused", !plain.ok, plain.text);
    check("and nothing went in", (await guest.eval(`document.getElementById("pw").value`)) === "");

    await guest.go("http://localhost:8801/login.html");
    await sleep(800);
    const before = await shotMagenta("20-pilot-before-fill");
    // A fill in an earlier run on this session leaves its mark, which a daemon's restart mustn't lose
    const remembered = (await fields()).some((f) => f.name === "username" && f.kind === "filled");
    if (remembered) check("a box filled in an earlier run stays censored, across the daemon's restart", before >= 0 && before <= 20, before);
    else check("the control: an unfilled username box shows in the pilot's frame", before > 200, before);
    const good = await pilot.tool("fill_credential", { name: "Test login" });
    check("the right host: ok, and no value in the answer", good.ok && /^ok: filled username, password$/.test(good.text), good.text);
    check("the fields really hold the fake values", (await guest.eval(`document.getElementById("u").value`)) === FAKE_USER && (await guest.eval(`document.getElementById("p").value`)) === FAKE_PASS);
    check("the field it can't place was left alone", (await guest.eval(`document.getElementById("n").value`)) === "LEAVE-ME-ALONE");
    await sleep(1200);
    const after = await shotMagenta("21-pilot-after-fill");
    check("both are blacked out of the pilot's frame", after >= 0 && after <= 20, after);
    const listed = await fields();
    check("the username box is now marked as filled", listed.some((f) => f.name === "username" && f.kind === "filled"), listed.map((f) => `${f.name}:${f.kind}:${f.switched}`));
    check("and masked in the page too", (await guest.eval(`document.getElementById("u").type`)) === "password");
    const box = listed.find((f) => f.name === "username")?.rect;
    if (box) {
      await pilot.tool("click", { x: box.x + box.w / 2, y: box.y + box.h / 2 });
      await pilot.tool("key", { keys: "ctrl+a" });
      await pilot.tool("key", { keys: "ctrl+c" });
      await pilot.tool("key", { keys: "tab" });
      await pilot.tool("key", { keys: "tab" });
      await pilot.tool("key", { keys: "ctrl+v" });
      await sleep(600);
      const nickname = await guest.eval(`document.getElementById("n").value`);
      check("the pilot's copy and paste doesn't carry it to a plain field", typeof nickname === "string" && !nickname.includes(FAKE_USER), nickname);
    } else check("the username box had a rectangle", false);

    section("ENTERING A CARD, ON THE REAL SCREEN");
    await tab.clickButton("Add a card");
    await tab.until(`document.querySelector(".credential-form")`);
    check("the warning says what protects it", /only this browser holds its key[\s\S]*virtual card/.test(await tab.eval<string>(`document.querySelector(".warn-box").textContent`)));
    await tab.typeInto("Name", "Test card");
    await tab.typeInto("Sites", "localhost");
    await tab.typeInto("Payment box hosts", "127.0.0.1");
    await tab.typeInto("Card number", TEST_CARD);
    await tab.typeInto("Expiry", "12/30");
    await tab.typeInto("Security code", "123");
    await tab.typeInto("Postal code", FAKE_POSTAL);
    await tab.screenshot("30-card-form");
    await tab.clickButton("Seal and save");
    check("it saves, showing only its brand and last four", await tab.until(`[...document.querySelectorAll(".credential-title")].some((t) => t.textContent.includes("Visa ····1111"))`, 15_000));
    const storeText = fs.readFileSync(path.join(sb.secretsDir, "credentials/store.json"), "utf8");
    check("HQ's file has no card number, code or postal code in it", !storeText.includes(TEST_CARD) && !storeText.includes(FAKE_POSTAL) && !/"12\/30"/.test(storeText));
    const key = await tab.eval<{ extractable: boolean; algorithm: string; usages: string[]; exportRefused: boolean }>(`new Promise((resolve) => { const o = indexedDB.open("hq-credential-device"); o.onsuccess = () => { const g = o.result.transaction("device").objectStore("device").get("key"); g.onsuccess = async () => { const k = g.result; let exportRefused = false; try { await crypto.subtle.exportKey("raw", k); } catch { exportRefused = true; } o.result.close(); resolve({ extractable: k.extractable, algorithm: k.algorithm.name, usages: k.usages, exportRefused }); }; }; })`);
    check("the browser's key is non-extractable, and refuses to be exported", key.extractable === false && key.exportRefused, key);
    const persisted = await tab.eval<boolean>(`navigator.storage.persisted()`);
    console.log(`  in this headless Edge, the browser's persisted storage is: ${persisted}`);

    section("THE PILOT, WITH A CARD: DENIED");
    await guest.go("http://localhost:8801/checkout.html");
    await sleep(1000);
    const preCard = await shotMagenta("40-pilot-checkout-before");
    console.log(`  magenta before: ${preCard} px (the postal box, not yet known as sensitive)`);
    const firstUse = pilot.tool("fill_credential", { name: "Test card" });
    check("the request shows on the page", await tab.until(`document.querySelector(".card-approval")`, 15_000));
    await tab.screenshot("41-approval");
    const words = await tab.eval<string>(`document.querySelector(".card-approval").innerText`);
    check("it shows the site", /localhost/.test(words), words);
    check("and the card box's host", /127\.0\.0\.1/.test(words));
    check("and the top page", /http:\/\/localhost:8801\/checkout\.html/.test(words));
    check("and the label", /Visa ····1111/.test(words));
    check("and the amount, marked as unverified", /\$23\.47/.test(words) && /unverified/.test(words));
    check("nothing has gone in yet", (await guest.evalInBox(`document.getElementById("CardNumber").value`)) === "");
    await tab.clickButton("Deny");
    const denied = await firstUse;
    check("deny reaches the pilot as a plain refusal", !denied.ok && denied.text === "The operator denied this card use.", denied.text);
    check("and nothing went in", (await guest.evalInBox(`document.getElementById("CardNumber").value`)) === "");
    const tooSoon = await pilot.tool("fill_credential", { name: "Test card" });
    check("asking again at once is refused", !tooSoon.ok && /just denied/.test(tooSoon.text), tooSoon.text);
    await sleep(31_000);

    section("THE PILOT, WITH A CARD: A PAGE ON THE WRONG HOST");
    await guest.go("http://127.0.0.1:8801/checkout.html");
    const wrongCard = await pilot.tool("fill_credential", { name: "Test card" });
    check("the wrong top host: refused with no tap asked for", !wrongCard.ok && /127\.0\.0\.1, isn't allowed/.test(wrongCard.text), wrongCard.text);
    check("no request appeared", !(await tab.eval<boolean>(`!!document.querySelector(".card-approval")`)));

    section("THE PILOT, WITH A CARD: APPROVED");
    await guest.go("http://localhost:8801/checkout.html");
    const use = pilot.tool("fill_credential", { name: "Test card" });
    check("the request shows", await tab.until(`document.querySelector(".card-approval")`, 15_000));
    const approvalId = (await tab.eval<{ approvals: Array<{ id: string }> }>(`fetch("/api/credentials/approvals").then((r) => r.json())`)).approvals[0]?.id;
    await tab.clickButton("Approve");
    const filled = await use;
    check("approve: ok, across the iframe, and no value in the answer", filled.ok && /^ok: filled number, expiry, code, postal/.test(filled.text) && !filled.text.includes(TEST_CARD), filled.text);
    check("the card box holds the test number", (await guest.evalInBox(`document.getElementById("CardNumber").value`)) === TEST_CARD);
    check("its date mask came out right", (await guest.evalInBox(`document.getElementById("ExpirationDate").value`)) === "12/30");
    check("the security code went in", (await guest.evalInBox(`document.getElementById("SecurityCode").value`)) === "123");
    check("the postal code went on the top page", (await guest.eval(`document.getElementById("postal").value`)) === FAKE_POSTAL);
    await sleep(1200);
    const postCard = await shotMagenta("42-pilot-after-card");
    check("all of it is blacked out of the pilot's frame", postCard >= 0 && postCard <= 20, postCard);
    const reused = await tab.eval<number>(`fetch(${JSON.stringify(`/api/credentials/approvals/${approvalId}/approve`)}, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then((r) => r.status)`);
    check("the approval can't be used again", reused === 410, reused);
    await tab.screenshot("43-after-approve");

    if (skipExpiry) console.log("\n(expiry skipped)");
    else {
      section("THE PILOT, WITH A CARD: NOBODY TAPS, FOR THE WHOLE TWO MINUTES");
      await guest.go("http://localhost:8801/checkout.html");
      const started = Date.now();
      const late = pilot.tool("fill_credential", { name: "Test card" });
      check("the request shows", await tab.until(`document.querySelector(".card-approval")`, 15_000));
      const lateId = (await tab.eval<{ approvals: Array<{ id: string }> }>(`fetch("/api/credentials/approvals").then((r) => r.json())`)).approvals[0]?.id;
      const expired = await late;
      const took = Math.round((Date.now() - started) / 1000);
      check("expiry reaches the pilot as a plain refusal", !expired.ok && /within two minutes/.test(expired.text), expired.text);
      check("after two minutes", took >= 115 && took <= 135, `${took} s`);
      check("and nothing went in", (await guest.evalInBox(`document.getElementById("CardNumber").value`)) === "");
      const tooLate = await tab.eval<number>(`fetch(${JSON.stringify(`/api/credentials/approvals/${lateId}/approve`)}, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then((r) => r.status)`);
      check("an approval after that is refused", tooLate === 410, tooLate);
      check("and the page has taken the request down", await tab.until(`!document.querySelector(".card-approval")`, 6000));
    }

    section("THE PHONE'S DATA LOST: THE CARD CAN'T BE OPENED BY ANYONE");
    await tab.eval(`new Promise((resolve) => { const d = indexedDB.deleteDatabase("hq-credential-device"); d.onsuccess = d.onerror = d.onblocked = () => resolve(true); })`);
    await guest.go("http://localhost:8801/checkout.html");
    const orphan = pilot.tool("fill_credential", { name: "Test card" });
    check("the request shows", await tab.until(`document.querySelector(".card-approval")`, 15_000));
    check("this device can't approve, and says who holds the key", await tab.until(`/holds this card's key/.test(document.querySelector(".card-approval").innerText)`, 5000));
    check("the button is off", await tab.eval<boolean>(`[...document.querySelectorAll(".card-approval button")].find((b) => b.textContent === "Approve").disabled`));
    await tab.screenshot("50-key-gone");
    await tab.clickButton("Deny");
    check("and it ends in a refusal", !(await orphan).ok);

    section("THE AUDIT, AND LOOKING FOR THE VALUES");
    const audit = fs.readFileSync(path.join(sb.secretsDir, "credentials/audit.jsonl"), "utf8");
    console.log(audit.trim().split("\n").map((l) => `    ${l}`).join("\n"));
    check("the card's use was audited, with its site and device", /"credential":"Test card"[^\n]*"outcome":"filled"[^\n]*"site":"localhost"[^\n]*"device":"Edge on Windows/.test(audit));
    const canaries = [TEST_CARD, FAKE_USER, FAKE_PASS];
    const hits: string[] = [];
    const search = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) search(file);
        else if (entry.isFile()) for (const v of canaries) if (fs.readFileSync(file).includes(v)) hits.push(`${path.relative(sb.root, file)}: a value`);
      }
    };
    search(sb.dataDir);
    search(sb.secretsDir);
    search(path.join(os.homedir(), ".hq-censor"));
    check("no value in the data folder, the secrets folder or the censor's folder", hits.length === 0, hits);
    check("nor in HQ's output", !canaries.some((v) => hq.logs().includes(v)));
    const auditLine = fs.readFileSync(path.join(os.homedir(), "cua-win/run", `audit-${session}.jsonl`), "utf8");
    check("nor in the pilot's tool log", !canaries.some((v) => auditLine.includes(v)));
    check("nor anywhere in what the pilot got back", !canaries.some((v) => [wrong.text, good.text, filled.text].join().includes(v)));
  } catch (e) {
    check("the run itself", false, (e as Error).stack);
  }
  console.log(failures ? `\nFAILED: ${failures} check(s)` : "\nALL PASSED");
  if (failures) process.exitCode = 1;
  pilot?.stop();
  guest?.stop();
  ws?.terminate();
  relay?.kill();
  edge?.kill();
  await vite?.close().catch(() => {});
  spawnSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-Command", `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*${profile}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`], { timeout: 30_000 });
  sb.disposeNow();
  await sleep(1500);
  fs.rmSync(`${WSL_TEMP}/${profile}`, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}

await main();
process.exit();
