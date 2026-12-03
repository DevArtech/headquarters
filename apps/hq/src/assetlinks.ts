/**
 * /.well-known/assetlinks.json, which lets the G.A.R.T.H. Android app show Headquarters as a Trusted Web Activity with
 * no address bar (apps/car/README.md). It says only that this package may handle this site: certificate fingerprints
 * are public, and nothing else goes in it.
 */
const ANDROID_PACKAGE = "com.headquarters.garth.car";
const SHA256_FINGERPRINT = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;

/** HQ_ANDROID_FINGERPRINTS: SHA-256 certificate fingerprints, separated by commas or spaces. Malformed ones are left out. */
export function androidFingerprints(raw = process.env.HQ_ANDROID_FINGERPRINTS) {
  const named = (raw ?? "").split(/[\s,]+/).filter(Boolean).map((f) => f.toUpperCase());
  const valid = named.filter((f) => SHA256_FINGERPRINT.test(f));
  if (valid.length < named.length) console.warn(`[hq] HQ_ANDROID_FINGERPRINTS: ignored ${named.length - valid.length} that aren't SHA-256 fingerprints`);
  return [...new Set(valid)];
}

/** Read on each request, so it's the value from .env, which loads after this file does. With no fingerprints, an empty list. */
export function assetLinks() {
  const fingerprints = androidFingerprints();
  if (!fingerprints.length) return [];
  return [
    {
      relation: ["delegate_permission/common.handle_all_urls"],
      target: { namespace: "android_app", package_name: ANDROID_PACKAGE, sha256_cert_fingerprints: fingerprints },
    },
  ];
}
