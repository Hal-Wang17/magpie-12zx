export const DEFAULT_API_ORIGIN = "https://api.12zx.net";
export const DEFAULT_MAIN_ORIGIN = "https://www.12zx.net";
export const QUOTA_PER_USD = 500_000;
export const DEFAULT_HTTP_TIMEOUT_MS = 20_000;
export const TRANSIENT_STATUS_CODES = new Set([408, 425, 502, 503, 504, 520, 522, 524]);

export function normalizeOrigin(input, fallback = DEFAULT_API_ORIGIN) {
  const raw = String(input || fallback).trim();
  const withProto = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  const u = new URL(withProto);
  let basePath = u.pathname.replace(/\/+$/, "");
  if (basePath.endsWith("/v1")) {
    basePath = basePath.slice(0, -3);
  }
  return `${u.origin}${basePath}`;
}

export function normalizeOrigins(options = {}) {
  const apiOrigin = normalizeOrigin(options.baseURL || options.siteURL || DEFAULT_API_ORIGIN, DEFAULT_API_ORIGIN);
  let defaultMain = DEFAULT_MAIN_ORIGIN;
  try {
    const apiUrl = new URL(apiOrigin);
    if (apiUrl.hostname.startsWith("api.") && apiUrl.hostname.split(".").length >= 3) {
      defaultMain = `${apiUrl.protocol}//www.${apiUrl.hostname.slice(4)}`;
    }
  } catch {}
  const mainOrigin = normalizeOrigin(options.mainSiteURL || defaultMain, DEFAULT_MAIN_ORIGIN);
  return {
    apiOrigin,
    mainOrigin,
    v1Base: `${apiOrigin}/v1`,
  };
}

export function sanitizeHeaderValue(raw) {
  if (!raw || typeof raw !== "string") return "";
  return raw
    .trim()
    .replace(/^(cookie|authorization)\s*:\s*/i, "")
    .replace(/[\r\n]+/g, " ")
    .trim();
}

export function parseCookiePairs(cookieHeader) {
  const map = new Map();
  const clean = sanitizeHeaderValue(cookieHeader);
  if (!clean) return map;
  for (const part of clean.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (!name) continue;
    map.set(name, value);
  }
  return map;
}

export function serializeCookiePairs(map) {
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

export function getSetCookieList(headers) {
  if (!headers) return [];
  if (typeof headers.getSetCookie === "function") {
    const list = headers.getSetCookie();
    if (Array.isArray(list) && list.length > 0) return list;
  }
  const single = headers.get?.("set-cookie");
  if (!single) return [];
  return single.split(/,(?=\s*[!#$%&'*+\-.^_`|~0-9A-Za-z]+=)/g);
}

export function mergeSetCookies(existingCookieHeader, setCookieHeaders) {
  const jar = parseCookiePairs(existingCookieHeader);
  for (const raw of setCookieHeaders || []) {
    if (!raw || typeof raw !== "string") continue;
    const segments = raw.split(";").map((s) => s.trim()).filter(Boolean);
    if (segments.length === 0) continue;
    const firstEq = segments[0].indexOf("=");
    if (firstEq <= 0) continue;
    const name = segments[0].slice(0, firstEq).trim();
    const value = segments[0].slice(firstEq + 1).trim();
    if (!name) continue;

    let shouldDelete = value === "";
    for (const attr of segments.slice(1)) {
      const [k, v = ""] = attr.split("=");
      const key = k.trim().toLowerCase();
      const val = v.trim();
      if (key === "max-age" && Number(val) <= 0) shouldDelete = true;
      if (key === "expires") {
        const ts = Date.parse(val);
        if (Number.isFinite(ts) && ts <= Date.now() - 5_000) shouldDelete = true;
      }
    }
    if (shouldDelete) jar.delete(name);
    else jar.set(name, value);
  }
  return serializeCookiePairs(jar);
}

export function cookieMatchesHost(cookieDomain, targetHostname) {
  const cleanDomain = String(cookieDomain || "").trim().toLowerCase().replace(/^\.+/, "");
  const host = String(targetHostname || "").trim().toLowerCase();
  if (!cleanDomain || !host) return false;
  return host === cleanDomain || host.endsWith(`.${cleanDomain}`);
}

export function quotaToUsd(quota, quotaPerUnit = QUOTA_PER_USD) {
  const n = Number(quota || 0);
  const unit = Number(quotaPerUnit || QUOTA_PER_USD) || QUOTA_PER_USD;
  if (!Number.isFinite(n)) return 0;
  return Math.round((n / unit) * 10000) / 10000;
}

export class ZxApiError extends Error {
  constructor(message, { status = 0, payload = null, code = "" } = {}) {
    super(message);
    this.name = "ZxApiError";
    this.status = status;
    this.payload = payload;
    this.code = code;
  }
}

export function create12ZxClient({
  apiOrigin = DEFAULT_API_ORIGIN,
  mainOrigin = DEFAULT_MAIN_ORIGIN,
  fetchImpl = globalThis.fetch,
  apiCookie = "",
  mainCookie = "",
  accessToken = "",
  apiKey = "",
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  onSessionUpdate = null,
} = {}) {
  const origins = normalizeOrigins({ baseURL: apiOrigin, mainSiteURL: mainOrigin });

  let currentApiCookie = sanitizeHeaderValue(apiCookie);
  let currentMainCookie = sanitizeHeaderValue(mainCookie);
  let currentAccessToken = sanitizeHeaderValue(accessToken);
  let currentApiKey = sanitizeHeaderValue(apiKey);
  let cachedStatus = null;

  function notifyUpdate() {
    if (typeof onSessionUpdate === "function") {
      onSessionUpdate({
        apiCookie: currentApiCookie,
        mainCookie: currentMainCookie,
        accessToken: currentAccessToken,
        apiKey: currentApiKey,
      });
    }
  }

  function applyResponseCookies(target, headers) {
    const setCookies = getSetCookieList(headers);
    if (setCookies.length === 0) return;
    if (target === "api") {
      const next = mergeSetCookies(currentApiCookie, setCookies);
      if (next !== currentApiCookie) {
        currentApiCookie = next;
        notifyUpdate();
      }
    } else if (target === "main") {
      const next = mergeSetCookies(currentMainCookie, setCookies);
      if (next !== currentMainCookie) {
        currentMainCookie = next;
        notifyUpdate();
      }
    }
  }

  async function rawRequest(url, {
    target = "none",
    method = "GET",
    headers = {},
    body,
    redirect = "follow",
    retries = 1,
    retryDelayMs = 350,
  } = {}) {
    const finalHeaders = {
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
      ...headers,
    };

    if (target === "api") {
      if (currentApiCookie && !finalHeaders.Cookie) {
        finalHeaders.Cookie = currentApiCookie;
      }
      if (currentAccessToken && !finalHeaders.Authorization) {
        finalHeaders.Authorization = currentAccessToken;
      }
      if (method !== "GET" && method !== "HEAD") {
        if (!finalHeaders.Origin) finalHeaders.Origin = origins.apiOrigin;
        if (!finalHeaders.Referer) finalHeaders.Referer = `${origins.apiOrigin}/`;
      }
    } else if (target === "main") {
      if (currentMainCookie && !finalHeaders.Cookie) {
        finalHeaders.Cookie = currentMainCookie;
      }
      if (method !== "GET" && method !== "HEAD") {
        if (!finalHeaders.Origin) finalHeaders.Origin = origins.mainOrigin;
        if (!finalHeaders.Referer) finalHeaders.Referer = `${origins.mainOrigin}/`;
      }
    }

    let payloadBody = body;
    if (body !== undefined && body !== null && typeof body === "object" && !(body instanceof Uint8Array)) {
      finalHeaders["Content-Type"] = finalHeaders["Content-Type"] || "application/json";
      payloadBody = JSON.stringify(body);
    }

    let attempt = 0;
    while (true) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchImpl(url, {
          method,
          headers: finalHeaders,
          body: payloadBody,
          redirect,
          signal: controller.signal,
        });
        applyResponseCookies(target, res.headers);
        if (attempt < retries && TRANSIENT_STATUS_CODES.has(res.status)) {
          attempt += 1;
          if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
          continue;
        }
        return res;
      } catch (err) {
        if (attempt < retries) {
          attempt += 1;
          if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs * attempt));
          continue;
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }
  }

  async function rawJson(url, options = {}) {
    const res = await rawRequest(url, options);
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { status: res.status, ok: res.ok, headers: res.headers, data, text };
  }

  async function apiJson(path, {
    method = "GET",
    body,
    headers = {},
    allowOidcRetry = true,
    retries,
  } = {}) {
    const canAutoRetry = retries ?? (method === "GET" ? 1 : 0);
    let resp = await rawJson(`${origins.apiOrigin}${path}`, {
      target: "api",
      method,
      body,
      headers,
      retries: canAutoRetry,
    });

    // Fallback: if raw token returned 401 and did not have "Bearer " prefix, try Bearer once
    if (
      resp.status === 401 &&
      currentAccessToken &&
      !/^Bearer\s+/i.test(currentAccessToken) &&
      !headers.Authorization
    ) {
      const bearerResp = await rawJson(`${origins.apiOrigin}${path}`, {
        target: "api",
        method,
        body,
        headers: { ...headers, Authorization: `Bearer ${currentAccessToken}` },
        retries: 0,
      });
      if (bearerResp.ok && bearerResp.data?.success !== false) {
        currentAccessToken = `Bearer ${currentAccessToken}`;
        notifyUpdate();
        resp = bearerResp;
      }
    }

    // Automatic silent OIDC session recovery using main-site cookie
    if (resp.status === 401 && allowOidcRetry && currentMainCookie) {
      const recovered = await silentOidcLogin().catch(() => null);
      if (recovered?.ok) {
        resp = await rawJson(`${origins.apiOrigin}${path}`, {
          target: "api",
          method,
          body,
          headers,
          retries: canAutoRetry,
        });
      }
    }

    const { status, ok, data, text } = resp;
    if (!ok || (data && data.success === false)) {
      const msg =
        data?.message ||
        data?.error?.message ||
        (typeof data?.error === "string" ? data.error : "") ||
        (status === 401 ? "12ZX 中转站登录态已过期或无效，请重新登录" : `请求 ${path} 失败 (HTTP ${status || "ERR"})`);
      throw new ZxApiError(msg, {
        status,
        payload: data ?? text,
        code: status === 401 ? "AUTH_EXPIRED" : "API_ERROR",
      });
    }
    return data;
  }

  async function mainJson(path, {
    method = "GET",
    body,
    headers = {},
    retries,
  } = {}) {
    const canAutoRetry = retries ?? (method === "GET" ? 1 : 0);
    const { status, ok, data, text } = await rawJson(`${origins.mainOrigin}${path}`, {
      target: "main",
      method,
      body,
      headers,
      retries: canAutoRetry,
    });

    if (!ok || (data && data.success === false)) {
      const msg =
        data?.message ||
        data?.error?.message ||
        (typeof data?.error === "string" ? data.error : "") ||
        (status === 401 ? "12ZX 主站登录态已过期或未提供主站 Cookie" : `主站请求 ${path} 失败 (HTTP ${status || "ERR"})`);
      throw new ZxApiError(msg, {
        status,
        payload: data ?? text,
        code: status === 401 ? "MAIN_AUTH_EXPIRED" : "MAIN_API_ERROR",
      });
    }
    return data;
  }

  async function apiStatus({ force = false } = {}) {
    if (cachedStatus && !force) return cachedStatus;
    const { ok, data } = await rawJson(`${origins.apiOrigin}/api/status`, {
      target: "none",
      retries: 1,
    });
    if (ok && data?.success !== false) {
      cachedStatus = data?.data || data;
      return cachedStatus;
    }
    return null;
  }

  async function pricingModels() {
    const { ok, data } = await rawJson(`${origins.apiOrigin}/api/pricing/models`, {
      target: "none",
      retries: 1,
    });
    if (!ok || data?.success === false) return [];
    const list = data?.data ?? data;
    return Array.isArray(list) ? list : [];
  }

  async function v1Models(overrideKey = "") {
    const key = sanitizeHeaderValue(overrideKey || currentApiKey);
    if (!key) return [];
    const auth = /^Bearer\s+/i.test(key) ? key : `Bearer ${key}`;
    const { ok, status, data } = await rawJson(`${origins.v1Base}/models`, {
      target: "none",
      headers: { Authorization: auth },
      retries: 1,
    });
    if (!ok) {
      throw new ZxApiError(data?.error?.message || `获取 /v1/models 失败 (HTTP ${status})`, {
        status,
        payload: data,
      });
    }
    return Array.isArray(data?.data) ? data.data : [];
  }

  async function silentOidcLogin() {
    if (!currentMainCookie) {
      return { ok: false, reason: "missing_main_cookie" };
    }
    const statusInfo = await apiStatus().catch(() => null);
    const clientId = String(statusInfo?.oidc_client_id || "12zx-ai-public");
    const authEndpoint = String(
      statusInfo?.oidc_authorization_endpoint || `${origins.mainOrigin}/oauth/authorize`
    );
    const redirectUri = `${origins.apiOrigin}/oauth/oidc`;

    const stateResp = await rawJson(`${origins.apiOrigin}/api/oauth/state?intent=login`, {
      target: "api",
      retries: 1,
    });
    const state = String(stateResp.data?.data || "").trim();
    if (!stateResp.ok || !state) {
      return {
        ok: false,
        reason: "oauth_state_failed",
        status: stateResp.status,
      };
    }

    const authUrl = new URL(authEndpoint);
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("scope", "openid profile email");
    authUrl.searchParams.set("state", state);

    const apiHost = new URL(origins.apiOrigin).hostname.toLowerCase();
    const mainHost = new URL(origins.mainOrigin).hostname.toLowerCase();

    let currentUrl = authUrl.toString();
    let code = "";
    let returnedState = state;

    for (let hop = 0; hop < 6; hop += 1) {
      const parsed = new URL(currentUrl);
      if (
        parsed.hostname.toLowerCase() === apiHost &&
        parsed.pathname.replace(/\/+$/, "") === "/oauth/oidc" &&
        parsed.searchParams.get("code")
      ) {
        code = parsed.searchParams.get("code") || "";
        returnedState = parsed.searchParams.get("state") || state;
        break;
      }

      const hopTarget =
        parsed.hostname.toLowerCase() === mainHost
          ? "main"
          : parsed.hostname.toLowerCase() === apiHost
          ? "api"
          : "none";

      const res = await rawRequest(currentUrl, {
        target: hopTarget,
        method: "GET",
        redirect: "manual",
        retries: 1,
      });

      const location = res.headers.get("location");
      if (!location) {
        return {
          ok: false,
          reason: "authorize_no_redirect",
          status: res.status,
        };
      }

      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.searchParams.get("error")) {
        return {
          ok: false,
          reason: nextUrl.searchParams.get("error") || "oidc_error",
        };
      }
      if (
        nextUrl.hostname.toLowerCase() === apiHost &&
        nextUrl.pathname.replace(/\/+$/, "") === "/oauth/oidc" &&
        nextUrl.searchParams.get("code")
      ) {
        code = nextUrl.searchParams.get("code") || "";
        returnedState = nextUrl.searchParams.get("state") || state;
        break;
      }
      if (nextUrl.pathname.includes("/auth/sign-in") || nextUrl.pathname.includes("/login")) {
        return {
          ok: false,
          reason: "main_session_unauthenticated",
        };
      }
      currentUrl = nextUrl.toString();
    }

    if (!code) {
      return { ok: false, reason: "missing_oidc_code" };
    }

    const oidcCallbackUrl = `${origins.apiOrigin}/api/oauth/oidc?code=${encodeURIComponent(
      code
    )}&state=${encodeURIComponent(returnedState)}`;
    const callbackResp = await rawJson(oidcCallbackUrl, {
      target: "api",
      retries: 0,
    });

    if (!callbackResp.ok || callbackResp.data?.success === false) {
      return {
        ok: false,
        reason: callbackResp.data?.message || "oidc_callback_failed",
        status: callbackResp.status,
      };
    }

    const tokenCandidate =
      typeof callbackResp.data?.data === "string"
        ? callbackResp.data.data
        : callbackResp.data?.data?.access_token || callbackResp.data?.access_token || "";

    if (tokenCandidate) {
      currentAccessToken = sanitizeHeaderValue(String(tokenCandidate));
      notifyUpdate();
    } else if (!currentAccessToken && currentApiCookie) {
      await refreshUserAccessToken().catch(() => null);
    }

    return {
      ok: true,
      accessToken: currentAccessToken,
      apiCookie: currentApiCookie,
      user: callbackResp.data?.data,
    };
  }

  async function refreshUserAccessToken() {
    const resp = await rawJson(`${origins.apiOrigin}/api/user/token`, {
      target: "api",
      retries: 1,
    });
    if (resp.ok && resp.data?.success && typeof resp.data.data === "string" && resp.data.data.trim()) {
      currentAccessToken = sanitizeHeaderValue(resp.data.data);
      notifyUpdate();
      return currentAccessToken;
    }
    return "";
  }

  return {
    ...origins,
    getSession() {
      return {
        apiCookie: currentApiCookie,
        mainCookie: currentMainCookie,
        accessToken: currentAccessToken,
        apiKey: currentApiKey,
      };
    },
    setSession({ apiCookie: ac, mainCookie: mc, accessToken: at, apiKey: ak } = {}) {
      if (ac !== undefined) currentApiCookie = sanitizeHeaderValue(ac);
      if (mc !== undefined) currentMainCookie = sanitizeHeaderValue(mc);
      if (at !== undefined) currentAccessToken = sanitizeHeaderValue(at);
      if (ak !== undefined) currentApiKey = sanitizeHeaderValue(ak);
      notifyUpdate();
    },

    apiStatus,
    pricingModels,
    v1Models,
    silentOidcLogin,
    refreshUserAccessToken,

    // Relay station (api.12zx.net) endpoints
    async apiSelf(opts = {}) {
      const res = await apiJson("/api/user/self", opts);
      return res?.data ?? res;
    },
    async apiGroups() {
      const res = await apiJson("/api/user/self/groups");
      return res?.data?.groups ?? res?.data ?? {};
    },
    async apiUserModels(poolId = "") {
      const suffix = poolId !== undefined && poolId !== null && String(poolId) !== ""
        ? `?pool_id=${encodeURIComponent(String(poolId))}`
        : "";
      const res = await apiJson(`/api/user/models${suffix}`);
      const list = res?.data?.models ?? res?.data ?? [];
      return Array.isArray(list) ? list : [];
    },
    async publicQuotaSummary() {
      const res = await apiJson("/api/user/self/public-quota/summary");
      return res?.data ?? res;
    },
    async listTokens() {
      const res = await apiJson("/api/token");
      const raw = res?.data;
      if (Array.isArray(raw)) return raw;
      if (Array.isArray(raw?.items)) return raw.items;
      if (Array.isArray(raw?.data)) return raw.data;
      return [];
    },
    async fetchTokenKey(id) {
      const res = await apiJson(`/api/token/${encodeURIComponent(String(id))}/key`, {
        method: "POST",
        retries: 1,
      });
      const rawKey = String(res?.data?.key ?? res?.key ?? "").trim();
      if (!rawKey) return "";
      return rawKey.startsWith("sk-") ? rawKey : `sk-${rawKey}`;
    },
    async createToken({
      name = "magpie-auto",
      boundPoolId = 0,
      unlimitedQuota = true,
      remainQuota = 0,
      expiredTime = 0,
      concurrentLimit = 0,
      models = "",
    } = {}) {
      return apiJson("/api/token/", {
        method: "POST",
        body: {
          name,
          remain_quota: Number(remainQuota) || 0,
          unlimited_quota: Boolean(unlimitedQuota),
          quota_limit_5h: 0,
          quota_limit_24h: 0,
          quota_limit_7d: 0,
          expired_time: Number(expiredTime),
          concurrent_limit: Number(concurrentLimit) || 0,
          bound_pool_id: Number(boundPoolId) || 0,
          ...(models ? { models: String(models) } : {}),
        },
      });
    },
    async deleteToken(id) {
      return apiJson(`/api/token/${encodeURIComponent(String(id))}`, {
        method: "DELETE",
      });
    },
    async updateTokenPool(token, boundPoolId = 0) {
      return apiJson("/api/token", {
        method: "PUT",
        body: {
          id: Number(token.id),
          name: String(token.name || "magpie-auto").trim(),
          concurrent_limit: Number(token.concurrent_limit) || 0,
          models: String(token.models || "").trim(),
          bound_pool_id: Number(boundPoolId) || 0,
          subnet: String(token.subnet || "").trim(),
        },
      });
    },
    async growthCenter(page = 1) {
      const res = await apiJson(`/api/user/growth-center?page=${Number(page) || 1}`);
      return res?.data ?? res;
    },
    async apiCheckinStatus() {
      const res = await apiJson("/api/user/checkin");
      return res?.data ?? res;
    },
    async apiCheckinClaim() {
      const res = await apiJson("/api/user/checkin", { method: "POST" });
      return res?.data ?? res;
    },

    // Main platform (www.12zx.net) endpoints
    async mainAuthUser() {
      return mainJson("/api/auth/user");
    },
    async mainCheckinStatus() {
      return mainJson("/api/users/me/checkin");
    },
    async mainCheckinClaim() {
      return mainJson("/api/users/me/checkin", { method: "POST" });
    },
    async exchangeOverview(page = 1) {
      const suffix = page > 1 ? `?page=${Number(page)}` : "";
      return mainJson(`/api/user/exchange${suffix}`);
    },
    async exchangeRedeem({ points, units, requestId, expectedUserId }) {
      const intPoints = Math.floor(Number(points));
      const intUnits = Math.floor(Number(units));
      if (!Number.isFinite(intPoints) || intPoints < 1) {
        throw new ZxApiError("兑换算力数量必须为大于等于 1 的整数", { code: "INVALID_EXCHANGE_POINTS" });
      }
      if (!Number.isFinite(intUnits) || intUnits < 1) {
        throw new ZxApiError("兑换目标额度必须为大于等于 1 的整数", { code: "INVALID_EXCHANGE_UNITS" });
      }
      if (!requestId || typeof requestId !== "string") {
        throw new ZxApiError("缺少兑换幂等 requestId", { code: "MISSING_REQUEST_ID" });
      }
      if (!expectedUserId || typeof expectedUserId !== "string") {
        throw new ZxApiError("缺少主站 expectedUserId", { code: "MISSING_EXPECTED_USER_ID" });
      }

      // Strict Zod schema on www.12zx.net/api/user/exchange — ONLY these 5 keys are permitted!
      // Note: NEVER call api.12zx.net/api/user/exchanges/redeem (that is reverse balance -> points).
      return mainJson("/api/user/exchange", {
        method: "POST",
        retries: 1,
        headers: {
          Origin: origins.mainOrigin,
          Referer: `${origins.mainOrigin}/products/exchange`,
          "Sec-Fetch-Site": "same-origin",
          "Sec-Fetch-Mode": "cors",
          "Sec-Fetch-Dest": "empty",
        },
        body: {
          id: "public-ai",
          points: intPoints,
          units: intUnits,
          requestId,
          expectedUserId,
        },
      });
    },
  };
}
