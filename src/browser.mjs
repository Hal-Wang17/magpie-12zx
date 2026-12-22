import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { cookieMatchesHost, create12ZxClient, normalizeOrigins } from "./client.mjs";

const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

export function findBrowserExecutable(platform = process.platform, env = process.env) {
  if (env.MAGPIE_BROWSER_PATH && fs.existsSync(env.MAGPIE_BROWSER_PATH)) {
    return env.MAGPIE_BROWSER_PATH;
  }

  const candidates = [];
  if (platform === "win32") {
    const pf = env.PROGRAMFILES || env.ProgramFiles || "C:\\Program Files";
    const pf86 = env["PROGRAMFILES(X86)"] || env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const local = env.LOCALAPPDATA || "";
    candidates.push(
      path.join(pf, "Google\\Chrome\\Application\\chrome.exe"),
      path.join(pf86, "Google\\Chrome\\Application\\chrome.exe"),
      path.join(local, "Google\\Chrome\\Application\\chrome.exe"),
      path.join(pf, "Microsoft\\Edge\\Application\\msedge.exe"),
      path.join(pf86, "Microsoft\\Edge\\Application\\msedge.exe"),
      path.join(local, "Microsoft\\Edge\\Application\\msedge.exe"),
      path.join(pf, "BraveSoftware\\Brave-Browser\\Application\\brave.exe"),
      path.join(local, "BraveSoftware\\Brave-Browser\\Application\\brave.exe")
    );
  } else if (platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Chromium.app/Contents/MacOS/Chromium"
    );
  } else {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/microsoft-edge",
      "/usr/bin/microsoft-edge-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium"
    );
  }

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForJsonEndpoint(url, timeoutMs = 12_000, fetchImpl = globalThis.fetch, signal) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("登录已取消");
    try {
      const res = await fetchImpl(url);
      if (res.ok) return await res.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("无法连接本地浏览器调试端口，请确认 Chrome 或 Edge 未被安全软件拦截");
}

function cdpCall(wsUrl, method, params = {}, timeoutMs = 6_000) {
  return new Promise((resolve, reject) => {
    const WS = globalThis.WebSocket;
    if (!WS) {
      reject(new Error("当前运行时不支持 WebSocket，请改用手动双站 Cookie/令牌登录"));
      return;
    }
    const ws = new WS(wsUrl);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch {}
      reject(new Error(`CDP 调用超时: ${method}`));
    }, timeoutMs);

    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ id: 1, method, params }));
    });

    ws.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(typeof event.data === "string" ? event.data : String(event.data));
        if (msg.id === 1 && !settled) {
          settled = true;
          clearTimeout(timer);
          try {
            ws.close();
          } catch {}
          if (msg.error) reject(new Error(msg.error.message || "CDP error"));
          else resolve(msg.result);
        }
      } catch {}
    });

    ws.addEventListener("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err instanceof Error ? err : new Error("CDP WebSocket error"));
    });
  });
}

export function buildCookiesForHost(cdpCookies, targetHostname) {
  const nowSec = Date.now() / 1000;
  const pairs = new Map();
  for (const c of cdpCookies || []) {
    if (!c?.name || typeof c.value !== "string") continue;
    if (!cookieMatchesHost(c.domain, targetHostname)) continue;
    if (typeof c.expires === "number" && c.expires > 0 && c.expires < nowSec) continue;
    pairs.set(c.name, c.value);
  }
  return [...pairs.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

export async function openBrowserSession(loginUrlInput, {
  apiOrigin,
  mainOrigin,
  fetchImpl = globalThis.fetch,
  timeoutMs = LOGIN_TIMEOUT_MS,
  browserPath = findBrowserExecutable(),
  signal,
} = {}) {
  const origins = normalizeOrigins({
    baseURL: apiOrigin || loginUrlInput,
    mainSiteURL: mainOrigin,
  });
  if (!browserPath) {
    throw new Error(
      "未找到本地 Chrome 或 Edge 浏览器。请改用「双站会话 Cookie / 访问令牌登录」，或设置环境变量 MAGPIE_BROWSER_PATH。"
    );
  }

  const apiHost = new URL(origins.apiOrigin).hostname.toLowerCase();
  const mainHost = new URL(origins.mainOrigin).hostname.toLowerCase();
  const port = await getFreePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "magpie-12zx-auth-"));
  const loginUrl = loginUrlInput || `${origins.apiOrigin}/login`;

  const child = spawn(
    browserPath,
    [
      `--remote-debugging-port=${port}`,
      "--remote-allow-origins=*",
      `--user-data-dir=${userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      `--app=${loginUrl}`,
    ],
    {
      detached: false,
      stdio: "ignore",
      windowsHide: false,
    }
  );

  let childExited = false;
  let closed = false;
  child.on("exit", () => {
    childExited = true;
  });

  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      if (!childExited && child.pid) {
        child.kill();
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 450));
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {}
  };

  if (signal) {
    signal.addEventListener("abort", () => {
      void close();
    }, { once: true });
  }

  await waitForJsonEndpoint(`http://127.0.0.1:${port}/json/version`, 12_000, fetchImpl, signal).catch(
    async (err) => {
      await close();
      throw err;
    }
  );

  async function session(waitSignal) {
    const activeSignal = waitSignal ?? signal;
    const deadline = Date.now() + timeoutMs;
    let bestPartial = null;
    let promptedMainLogin = false;

    try {
      while (Date.now() < deadline) {
        if (activeSignal?.aborted) {
          throw new Error("浏览器登录已取消");
        }
        if (childExited) {
          if (bestPartial) return bestPartial;
          throw new Error("浏览器窗口已关闭，未检测到有效的 12ZX 登录会话");
        }

        try {
          const listRes = await fetchImpl(`http://127.0.0.1:${port}/json/list`);
          const targets = listRes.ok ? await listRes.json() : [];
          const pages = Array.isArray(targets)
            ? targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl)
            : [];
          const activePage =
            pages.find((p) => String(p.url || "").includes(apiHost)) ||
            pages.find((p) => String(p.url || "").includes(mainHost)) ||
            pages[0];

          if (activePage) {
            const cookieRes = await cdpCall(activePage.webSocketDebuggerUrl, "Network.getAllCookies");
            const allCookies = cookieRes?.cookies || [];
            const apiCookie = buildCookiesForHost(allCookies, apiHost);
            const mainCookie = buildCookiesForHost(allCookies, mainHost);

            let accessToken = "";
            const apiPage = pages.find((p) => {
              try {
                return new URL(p.url).hostname.toLowerCase() === apiHost;
              } catch {
                return false;
              }
            });
            if (apiPage?.webSocketDebuggerUrl) {
              const evalRes = await cdpCall(apiPage.webSocketDebuggerUrl, "Runtime.evaluate", {
                expression: "window.localStorage.getItem('access_token') || ''",
                returnByValue: true,
              }).catch(() => null);
              accessToken = String(evalRes?.result?.value || "").trim();
            }

            if (apiCookie || mainCookie || accessToken) {
              const probe = create12ZxClient({
                apiOrigin: origins.apiOrigin,
                mainOrigin: origins.mainOrigin,
                fetchImpl,
                apiCookie,
                mainCookie,
                accessToken,
              });

              let mainUser = null;
              if (mainCookie) {
                mainUser = await probe.mainAuthUser().catch(() => null);
              }

              let apiUser = null;
              if (apiCookie || accessToken) {
                apiUser = await probe.apiSelf({ allowOidcRetry: false }).catch(() => null);
              }
              if (!apiUser && mainUser && mainCookie) {
                const oidc = await probe.silentOidcLogin().catch(() => null);
                if (oidc?.ok) {
                  apiUser = await probe.apiSelf({ allowOidcRetry: false }).catch(() => null);
                }
              }
              if (apiUser && !probe.getSession().accessToken) {
                await probe.refreshUserAccessToken().catch(() => null);
              }

              const snap = probe.getSession();
              if (apiUser?.id && mainUser?.id) {
                return {
                  apiCookie: snap.apiCookie,
                  mainCookie: snap.mainCookie,
                  accessToken: snap.accessToken,
                  apiUser,
                  mainUser,
                };
              }

              if (apiUser?.id) {
                bestPartial = {
                  apiCookie: snap.apiCookie,
                  mainCookie: snap.mainCookie,
                  accessToken: snap.accessToken,
                  apiUser,
                  mainUser: null,
                };
                if (!promptedMainLogin && apiPage?.webSocketDebuggerUrl) {
                  const pagePath = (() => {
                    try {
                      return new URL(apiPage.url).pathname;
                    } catch {
                      return "";
                    }
                  })();
                  if (pagePath && !pagePath.startsWith("/login") && !pagePath.startsWith("/oauth")) {
                    promptedMainLogin = true;
                    const targetMainUrl = `${origins.mainOrigin}/auth/sign-in?callbackUrl=${encodeURIComponent(
                      "/products/exchange"
                    )}`;
                    await cdpCall(apiPage.webSocketDebuggerUrl, "Page.navigate", {
                      url: targetMainUrl,
                    }).catch(() => null);
                  }
                }
              }
            }
          }
        } catch {}

        await new Promise((r) => setTimeout(r, 1_100));
      }

      if (bestPartial) return bestPartial;
      throw new Error("等待浏览器登录超时（5 分钟），请重试");
    } finally {
      await close();
    }
  }

  return { session, close };
}
