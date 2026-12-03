import { transformWithEsbuild, type Plugin } from "vite";

const SCRIPT = /\.[cm]?[jt]sx?$/;

/** Why this source can't compile, or null if it can. */
export async function compileError(code: string, file: string): Promise<string | null> {
  try {
    await transformWithEsbuild(code, file);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

/**
 * Agents edit this checkout while pages are open on it, and a save that doesn't compile would otherwise reload every
 * page onto code that can't start. A page already open stays on what it's running until the next save that compiles,
 * which reloads or hot-updates it as usual. A page opened meanwhile gets the boot guard (public/boot-guard.js).
 */
export function keepPagesOnBrokenCode(): Plugin {
  // changes when a page should pick up new code: a new server, or a save that compiles and touches what pages load
  const started = Date.now();
  let saves = 0;
  return {
    name: "hq:keep-pages-on-broken-code",
    enforce: "pre",
    configureServer(server) {
      server.middlewares.use(UI_VERSION_PATH, (_req, res) => {
        res.setHeader("content-type", "text/plain");
        res.setHeader("cache-control", "no-store");
        res.end(`${started}-${saves}`);
      });
    },
    transform(code, id) {
      if (!id.includes("vite/dist/client/client.mjs")) return;
      if (!code.includes(RELOAD_ON_RETURN)) {
        this.warn("[hq] Vite's client has changed: pages will reload whenever their connection returns");
        return;
      }
      return { code: CHECK_FOR_NEW_CODE + code.replace(RELOAD_ON_RETURN, RECONNECT_ON_RETURN), map: null };
    },
    async handleHotUpdate({ file, modules, read, server }) {
      const script = SCRIPT.test(file) && !file.includes("/node_modules/");
      const error = script ? await compileError(await read(), file) : null;
      if (error) {
        server.config.logger.warn(`[hq] not reloading open pages: this save doesn't compile yet: ${error.split("\n").slice(0, 3).join(" ")}`, { timestamp: true });
        return []; // no modules to update, so Vite sends the pages nothing
      }
      if (modules.length || file.endsWith(".html")) saves++;
    },
  };
}

const UI_VERSION_PATH = "/__hq_ui_version";

/** What Vite's client does when its connection returns: reload, whether or not anything changed. */
const RELOAD_ON_RETURN = `await waitForSuccessfulPing(protocol, hostAndPath);
      location.reload();`;

/**
 * A phone suspends a page in the background, which drops this connection, so that reload ran on nearly every return to
 * the app. Now a page only reloads if the code moved on while it was away; if it can't tell, it reloads as before.
 */
const RECONNECT_ON_RETURN = `await waitForSuccessfulPing(protocol, hostAndPath);
      if (await __hqSameCode()) {
        socket = setupWebSocket(protocol, hostAndPath);
        return;
      }
      location.reload();`;

const CHECK_FOR_NEW_CODE = `const __hqUiVersion = () => fetch(${JSON.stringify(UI_VERSION_PATH)}, { cache: "no-store" }).then((r) => (r.ok ? r.text() : null)).catch(() => null);
const __hqLoadedVersion = __hqUiVersion();
const __hqSameCode = async () => {
  const loaded = await __hqLoadedVersion;
  return !!loaded && loaded === (await __hqUiVersion());
};
`;
