#!/usr/bin/env node
/**
 * Build, sign and release the car app to Play's INTERNAL test track, on the operator's word. See apps/car/README.md.
 *
 *   node scripts/car-release.mjs --check             secrets in place, and Play answers; changes nothing
 *   node scripts/car-release.mjs --release --yes     tests, build, sign, verify, upload, roll out
 *
 * The track is fixed here: nothing in this script can reach production. Secrets stay in SECRETS, read only by this
 * process: the signing password goes to jarsigner through its environment, and the service account's key signs a token
 * request to Google's fixed address, whatever the key file says. No third-party code.
 */
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE = "com.headquarters.garth.car";
const TRACK = "internal";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE}`;
const UPLOAD = `https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/${PACKAGE}`;

const HOME = os.homedir();
const SECRETS = path.join(HOME, ".local/share/headquarters/car-signing");
const KEYSTORE = path.join(SECRETS, "garth-upload.p12");
const KEY_INFO = path.join(SECRETS, "upload-key.json");
const CERT = path.join(SECRETS, "garth-upload-certificate.pem");
const SERVICE_ACCOUNT = path.join(SECRETS, "play-service-account.json");
const JDK = path.join(HOME, ".local/jdk/bin");
const BUILD = path.join(HOME, "bin/hq-car-build");
const CAR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../apps/car");
const OUTPUT = path.join(HOME, ".local/share/headquarters/car-releases");

const die = (message) => {
  console.error(`car-release: ${message}`);
  process.exit(1);
};

/** Secrets must exist and be private to this user. */
function requireSecret(file) {
  if (!fs.existsSync(file)) die(`missing ${file}`);
  if (fs.statSync(file).mode & 0o077) die(`${file} must be private: chmod 600`);
}

function checkSecrets() {
  for (const file of [KEYSTORE, KEY_INFO, SERVICE_ACCOUNT]) requireSecret(file);
  if (!fs.existsSync(CERT)) die(`missing ${CERT}`);
}

async function accessToken() {
  const account = JSON.parse(fs.readFileSync(SERVICE_ACCOUNT, "utf8"));
  if (!account.client_email || !account.private_key) die("the service account file has no client_email or private_key");
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const body = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
    iss: account.client_email,
    scope: "https://www.googleapis.com/auth/androidpublisher",
    aud: TOKEN_URL,
    iat: now,
    exp: now + 3000,
  })}`;
  const signature = crypto.createSign("RSA-SHA256").update(body).sign(account.private_key, "base64url");
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${body}.${signature}` }),
  });
  if (!res.ok) die(`Google refused the service account (HTTP ${res.status})`);
  return (await res.json()).access_token;
}

/** One call to Play. Errors give Google's own message, which holds no secret. */
async function play(token, url, init = {}) {
  const res = await fetch(url, { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } });
  const text = await res.text();
  if (!res.ok) {
    let message = text.slice(0, 400);
    try {
      message = JSON.parse(text).error?.message ?? message;
    } catch {}
    throw new Error(`Play answered HTTP ${res.status}: ${message}`);
  }
  return text ? JSON.parse(text) : {};
}
const json = (method, body) => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });

function appVersion(dir) {
  const gradle = fs.readFileSync(path.join(dir, "app/build.gradle.kts"), "utf8");
  const code = Number(gradle.match(/versionCode\s*=\s*(\d+)/)?.[1]);
  const name = gradle.match(/versionName\s*=\s*"([^"]+)"/)?.[1];
  if (!code || !name) die("couldn't read versionCode and versionName");
  return { code, name };
}

async function trackVersions(token) {
  const edit = await play(token, `${API}/edits`, json("POST"));
  try {
    const track = await play(token, `${API}/edits/${edit.id}/tracks/${TRACK}`);
    return (track.releases ?? []).flatMap((r) => r.versionCodes ?? []).map(Number);
  } finally {
    await play(token, `${API}/edits/${edit.id}`, { method: "DELETE" }).catch(() => {});
  }
}

const fingerprint = (args) =>
  execFileSync(path.join(JDK, "keytool"), ["-printcert", ...args], { encoding: "utf8" }).match(/SHA256:\s*(\S+)/)?.[1];

/** Signs a copy; the result must verify, with the upload certificate. */
function sign(input, output) {
  const { alias, password } = JSON.parse(fs.readFileSync(KEY_INFO, "utf8"));
  const signed = spawnSync(
    path.join(JDK, "jarsigner"),
    ["-keystore", KEYSTORE, "-storetype", "PKCS12", "-storepass:env", "HQ_CAR_KEY", "-digestalg", "SHA-256", "-sigalg", "SHA256withRSA", "-signedjar", output, input, alias],
    { env: { ...process.env, HQ_CAR_KEY: password }, encoding: "utf8" },
  );
  if (signed.status !== 0) die("jarsigner failed");
  const verified = execFileSync(path.join(JDK, "jarsigner"), ["-verify", output], { encoding: "utf8" });
  if (!verified.includes("jar verified")) die("the signature didn't verify");
  const expected = fingerprint(["-file", CERT]);
  if (!expected || fingerprint(["-jarfile", output]) !== expected) die("the bundle's certificate isn't the upload certificate");
}

async function check() {
  checkSecrets();
  const token = await accessToken();
  const versions = await trackVersions(token);
  const here = appVersion(CAR);
  console.log(`Play answered. ${TRACK} track holds version codes: ${versions.join(", ") || "none"}.`);
  console.log(`This tree is ${here.name} (code ${here.code}): ${versions.some((v) => v >= here.code) ? "bump versionCode before releasing" : "ready to release"}.`);
}

async function release() {
  checkSecrets();
  const token = await accessToken();
  const here = appVersion(CAR);
  const versions = await trackVersions(token);
  if (versions.some((v) => v >= here.code)) die(`code ${here.code} isn't newer than the track's ${Math.max(...versions)}: bump versionCode`);

  // built from a copy, so other work in the tree can't change it halfway
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "hq-car-release-"));
  try {
    const dir = path.join(work, "car");
    fs.cpSync(CAR, dir, { recursive: true, filter: (f) => !/(^|\/)(build|\.gradle|\.kotlin|local\.properties)$/.test(f.slice(CAR.length)) });
    for (const mode of ["test", "release"]) {
      console.log(`Running ${mode}...`);
      execFileSync(BUILD, [mode, dir], { stdio: "inherit" });
    }
    fs.mkdirSync(OUTPUT, { recursive: true });
    const bundle = path.join(OUTPUT, `GARTH-${here.name}-internal.aab`);
    sign(path.join(dir, "app/build/outputs/bundle/release/app-release.aab"), bundle);
    const bytes = fs.readFileSync(bundle);
    console.log(`Signed ${path.basename(bundle)}, sha256 ${crypto.createHash("sha256").update(bytes).digest("hex")}. Uploading...`);

    const edit = await play(token, `${API}/edits`, json("POST"));
    try {
      const uploaded = await play(token, `${UPLOAD}/edits/${edit.id}/bundles?uploadType=media`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: bytes,
      });
      if (Number(uploaded.versionCode) !== here.code) throw new Error(`Play read version code ${uploaded.versionCode}, expected ${here.code}`);
      await play(token, `${API}/edits/${edit.id}/tracks/${TRACK}`, json("PUT", {
        track: TRACK,
        releases: [{ name: here.name, versionCodes: [String(here.code)], status: "completed" }],
      }));
      await play(token, `${API}/edits/${edit.id}:validate`, json("POST"));
      await play(token, `${API}/edits/${edit.id}:commit`, json("POST"));
    } catch (e) {
      await play(token, `${API}/edits/${edit.id}`, { method: "DELETE" }).catch(() => {});
      throw e;
    }
    console.log(`Released ${here.name} (code ${here.code}) to the ${TRACK} track.`);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
const run = args.includes("--check") ? check : args.includes("--release") && args.includes("--yes") ? release : null;
if (!run) die("use --check, or --release --yes");
run().catch((e) => die(e.message));
