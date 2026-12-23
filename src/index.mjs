import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { openBrowserSession } from "./browser.mjs";
import {
  DEFAULT_API_ORIGIN,
  DEFAULT_MAIN_ORIGIN,
  QUOTA_PER_USD,
  create12ZxClient,
  normalizeOrigins,
  quotaToUsd,
  sanitizeHeaderValue,
} from "./client.mjs";
import {
  PRICING_FALLBACK,
  buildModelCatalog,
  loadModelsDevIndex,
  lookupPoolId,
  modelIdFromUrl,
} from "./models.mjs";
import { beijingDateKey, runDailyTasksAndExchange, runExchangeStep } from "./tasks.mjs";

const PROVIDER_ID = "12zx";
const DISPLAY_NAME = "12ZX";
const ICON = `data:image/png;base64,${readFileSync(
  new URL("../assets/logo.png", import.meta.url)
).toString("base64")}`;

const TOKEN_RENEW_BUFFER_SEC = 300;
const MAX_PUBLIC_ACTIVE_TOKENS = 3;

function hashScope(raw) {
  return crypto.createHash("sha256").update(String(raw || "default")).digest("hex").slice(0, 16);
}

function ensureSkKey(raw) {
  const clean = sanitizeHeaderValue(String(raw || ""));
  if (!clean) return "";
  if (clean.startsWith("12zx-session:") || clean.startsWith("{")) return "";
  return clean.startsWith("sk-") ? clean : "";
}

function hasPanelSession(auth) {
  if (!auth || typeof auth !== "object") return false;
  return Boolean(auth.apiCookie || auth.mainCookie || auth.accessToken);
}

function isTokenActive(token, nowSec = Math.floor(Date.now() / 1000)) {
  if (!token || Number(token.status) !== 1) return false;
  const exp = Number(token.expired_time ?? -1);
  if (exp === -1) return true;
  return exp > nowSec + TOKEN_RENEW_BUFFER_SEC;
}

function isTokenExpired(token, nowSec = Math.floor(Date.now() / 1000)) {
  if (!token) return false;
  if (Number(token.status) === 3) return true;
  const exp = Number(token.expired_time ?? -1);
  return exp > 0 && exp <= nowSec + TOKEN_RENEW_BUFFER_SEC;
}

function normalizePools(groupsRaw = {}) {
  const pools = [];
  if (!groupsRaw || typeof groupsRaw !== "object") return pools;

  for (const [key, val] of Object.entries(groupsRaw)) {
    if (!val || typeof val !== "object") continue;
    const id = Number(val.Id ?? val.id ?? 0) || 0;
    const code = String(val.Code ?? val.code ?? key).trim();
    const label = String(val.DisplayName ?? val.display_name ?? val.desc ?? code).trim();
    const ratio = Number(val.Ratio ?? val.ratio ?? 1);
    if (!code) continue;
    pools.push({
      id,
      code,
      label: label || code,
      ratio: Number.isFinite(ratio) && ratio > 0 ? ratio : 1,
    });
  }
  return pools;
}

async function ensureActiveRelayTokens({
  client,
  user = null,
  statusInfo = null,
  pools = null,
  createKeysOnLogin = true,
  repairStalePool = false,
  cachedTokens = {},
  nowSec = Math.floor(Date.now() / 1000),
} = {}) {
  const rawTokens = await client?.listTokens?.();
  let tokens = Array.isArray(rawTokens) ? rawTokens : [];
  const isPublicLedger = String(statusInfo?.platform_ledger || "public") === "public";
  const userRole = Number(user?.role ?? 1);
  const isPublicOrdinaryUser = isPublicLedger && userRole < 10;

  const validPoolIds = Array.isArray(pools)
    ? new Set(pools.map((p) => Number(p?.id || 0)).filter((id) => id > 0))
    : null;
  const isPoolValid = (tok) => {
    const pid = Number(tok?.bound_pool_id || 0);
    if (pid <= 0) return true; // 0 = 动态路由 (dynamic routing)
    if (!validPoolIds) return true; // pools list unavailable, cannot judge
    return validPoolIds.has(pid);
  };

  // Clean up expired magpie-auto* tokens automatically so 24h TTL never clogs the user's list
  const expiredAutoTokens = tokens.filter(
    (t) => /^magpie-auto/i.test(String(t?.name || "")) && isTokenExpired(t, nowSec)
  );
  if (expiredAutoTokens.length > 0) {
    for (const expTok of expiredAutoTokens) {
      await client.deleteToken(expTok.id).catch(() => null);
    }
    const refreshed = await client.listTokens().catch(() => null);
    tokens = Array.isArray(refreshed) ? refreshed : tokens.filter((t) => !isTokenExpired(t, nowSec));
  }

  let activeTokens = tokens.filter((t) => isTokenActive(t, nowSec));
  let healthyTokens = activeTokens.filter(isPoolValid);

  // If no active token has a valid/dynamic route pool, either mint a dynamic-routing magpie-auto token
  // or (when at the 3-token public limit or explicitly repairing) rebind the stale token to dynamic routing (bound_pool_id: 0).
  if (healthyTokens.length === 0) {
    const canCreateNew =
      createKeysOnLogin && (!isPublicOrdinaryUser || activeTokens.length < MAX_PUBLIC_ACTIVE_TOKENS);
    if (canCreateNew) {
      await client.createToken({
        name: "magpie-auto",
        boundPoolId: 0,
        unlimitedQuota: true,
        remainQuota: 0,
        expiredTime: isPublicOrdinaryUser ? 0 : -1,
      });
      const createdList = await client.listTokens().catch(() => []);
      tokens = Array.isArray(createdList) ? createdList : [];
      activeTokens = tokens.filter((t) => isTokenActive(t, nowSec));
      healthyTokens = activeTokens.filter(isPoolValid);
    } else if ((repairStalePool || activeTokens.length > 0) && typeof client?.updateTokenPool === "function") {
      const targetTok =
        activeTokens.find((t) => /^magpie-auto/i.test(String(t?.name || ""))) || activeTokens[0];
      if (targetTok && Number(targetTok.bound_pool_id || 0) > 0) {
        await client.updateTokenPool(targetTok, 0).catch(() => null);
        const updatedList = await client.listTokens().catch(() => null);
        if (Array.isArray(updatedList)) {
          tokens = updatedList;
          activeTokens = tokens.filter((t) => isTokenActive(t, nowSec));
          healthyTokens = activeTokens.filter(isPoolValid);
        }
      }
    }
  }

  const candidateTokens = healthyTokens.length > 0 ? healthyTokens : activeTokens;

  candidateTokens.sort((a, b) => {
    const aValid = isPoolValid(a) ? 1 : 0;
    const bValid = isPoolValid(b) ? 1 : 0;
    if (aValid !== bValid) return bValid - aValid;
    const aDynamic = Number(a.bound_pool_id || 0) === 0 ? 1 : 0;
    const bDynamic = Number(b.bound_pool_id || 0) === 0 ? 1 : 0;
    if (aDynamic !== bDynamic) return bDynamic - aDynamic;
    const aUnlim = a.unlimited_quota ? 1 : 0;
    const bUnlim = b.unlimited_quota ? 1 : 0;
    if (aUnlim !== bUnlim) return bUnlim - aUnlim;
    const aAuto = /^magpie-auto/i.test(String(a.name || "")) ? 1 : 0;
    const bAuto = /^magpie-auto/i.test(String(b.name || "")) ? 1 : 0;
    if (aAuto !== bAuto) return bAuto - aAuto;
    return Number(b.id || 0) - Number(a.id || 0);
  });

  const nextCache = { ...cachedTokens };
  const resolvedByPoolId = {};
  let primaryKey = "";
  let primaryExpiry = -1;

  for (const tok of candidateTokens) {
    const poolId = String(Number(tok.bound_pool_id || 0));
    if (resolvedByPoolId[poolId] && primaryKey) continue;

    const cacheId = String(tok.id);
    let fullKey = "";
    const cached = nextCache[cacheId];
    if (
      cached?.key?.startsWith("sk-") &&
      (Number(tok.expired_time) === -1 || Number(cached.expiredTime) === Number(tok.expired_time))
    ) {
      fullKey = cached.key;
    } else {
      fullKey = await client.fetchTokenKey(tok.id).catch(() => "");
      if (!fullKey && typeof tok.key === "string" && tok.key && !tok.key.includes("*")) {
        fullKey = tok.key.startsWith("sk-") ? tok.key : `sk-${tok.key}`;
      }
      if (fullKey) {
        nextCache[cacheId] = {
          key: fullKey,
          expiredTime: Number(tok.expired_time ?? -1),
          boundPoolId: Number(poolId),
        };
      }
    }

    if (fullKey) {
      if (!resolvedByPoolId[poolId]) {
        resolvedByPoolId[poolId] = fullKey;
      }
      if (!primaryKey) {
        primaryKey = fullKey;
        primaryExpiry = Number(tok.expired_time ?? -1);
      }
    }
  }

  return {
    primaryKey,
    primaryExpiry,
    activeCount: activeTokens.length,
    byPoolId: resolvedByPoolId,
    tokenCache: nextCache,
  };
}

function formatExpiryCountdown(expiredTimeSec, nowSec = Math.floor(Date.now() / 1000)) {
  const exp = Number(expiredTimeSec ?? -1);
  if (exp < 0) return "长期有效";
  const diff = exp - nowSec;
  if (diff <= 0) return "即将自动轮换";
  const hours = Math.floor(diff / 3600);
  const mins = Math.floor((diff % 3600) / 60);
  return hours > 0 ? `${hours}h${mins}m` : `${mins}m`;
}

export const Zx12Plugin = async (input = {}, options = {}) => {
  const fetchImpl = options.fetch ?? input.fetch ?? globalThis.fetch;

  const flag = (key, fallback, legacyKey) => {
    if (typeof options[key] === "boolean") return options[key];
    if (legacyKey && typeof options[legacyKey] === "boolean") return options[legacyKey];
    if (typeof input.magpie?.options === "function") {
      const all = input.magpie.options(PROVIDER_ID);
      if (typeof all?.[key] === "boolean") return all[key];
    }
    if (typeof input.magpie?.option === "function") {
      return input.magpie.option(PROVIDER_ID, key) === true;
    }
    return fallback;
  };

  const defaultOrigins = normalizeOrigins({
    baseURL: options.baseUrl ?? options.apiOrigin ?? DEFAULT_API_ORIGIN,
    mainSiteURL: options.mainSiteUrl ?? options.mainOrigin ?? DEFAULT_MAIN_ORIGIN,
  });

  const cachedAuthByScope = new Map();
  const accountLocks = new Map();
  const inflightCheckins = new Map();
  const signingIn = new Map();

  function scopeOf(auth) {
    const uid = auth?.metadata?.userId || auth?.accountId || ensureSkKey(auth?.key ?? auth?.access) || "default";
    return hashScope(`${auth?.apiOrigin || defaultOrigins.apiOrigin}:${uid}`);
  }

  function latestAuth(auth) {
    if (!auth) return auth;
    const cached = cachedAuthByScope.get(scopeOf(auth));
    return cached ? { ...auth, ...cached } : auth;
  }

  async function persistAuth(auth, patch = {}) {
    const base = latestAuth(auth) || {};
    const merged = {
      ...base,
      ...patch,
      metadata: {
        ...(base.metadata || {}),
        ...(patch.metadata || {}),
      },
    };
    cachedAuthByScope.set(scopeOf(merged), merged);
    await input.client?.auth?.set?.({ path: { id: PROVIDER_ID }, body: merged }).catch(() => {});
    return merged;
  }

  function withAccountLock(scope, fn) {
    const prev = accountLocks.get(scope) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    accountLocks.set(scope, next);
    return next.finally(() => {
      if (accountLocks.get(scope) === next) {
        accountLocks.delete(scope);
      }
    });
  }

  function createBoundClient(auth) {
    const current = latestAuth(auth) || {};
    const origins = normalizeOrigins({
      baseURL: current.apiOrigin || defaultOrigins.apiOrigin,
      mainSiteURL: current.mainOrigin || defaultOrigins.mainOrigin,
    });
    return create12ZxClient({
      apiOrigin: origins.apiOrigin,
      mainOrigin: origins.mainOrigin,
      fetchImpl,
      apiCookie: current.apiCookie || "",
      mainCookie: current.mainCookie || "",
      accessToken: current.accessToken || "",
      apiKey: ensureSkKey(current.key ?? current.access),
      onSessionUpdate(snap) {
        if (current?.metadata?.userId || current?.accountId) {
          void persistAuth(current, {
            apiCookie: snap.apiCookie,
            mainCookie: snap.mainCookie,
            ...(snap.mainCookie ? { refresh: snap.mainCookie } : {}),
            accessToken: snap.accessToken,
          });
        }
      },
    });
  }

  function declaredModels() {
    return buildModelCatalog({
      pricingList: PRICING_FALLBACK,
      modelsDevIndex: new Map(),
      v1Base: defaultOrigins.v1Base,
    });
  }

  async function finalizeSessionLogin({
    origins,
    client,
    apiUser,
    mainUser = null,
    explicitKey = "",
  }) {
    const uid = String(apiUser.id);
    const prev = signingIn.get(uid) ?? Promise.resolve();
    const work = prev.catch(() => {}).then(async () => {
      const statusInfo = await client.apiStatus().catch(() => null);
      const quotaPerUnit = Number(statusInfo?.quota_per_unit || options.quotaPerUnit || QUOTA_PER_USD);
      const groupsRaw = await client.apiGroups().catch(() => null);
      const pools = groupsRaw ? normalizePools(groupsRaw) : [];
      const tokRes = explicitKey
        ? {
            primaryKey: explicitKey,
            primaryExpiry: -1,
            byPoolId: { "0": explicitKey },
            tokenCache: {},
          }
        : await ensureActiveRelayTokens({
            client,
            user: apiUser,
            statusInfo,
            pools: groupsRaw ? pools : null,
            createKeysOnLogin: flag("create_keys_on_login", true, "createKeysOnLogin"),
            repairStalePool: true,
          }).catch(() => ({
            primaryKey: "",
            primaryExpiry: -1,
            byPoolId: {},
            tokenCache: {},
          }));

      // Immediately run daily first_login + daily check-in + compute-to-balance redemption on login
      let pendingExchange = null;
      let lastExchangeSummary = "";
      let lastDailyDate = "";
      if (flag("auto_daily_tasks", true, "autoDailyTasks")) {
        const taskRes = await runDailyTasksAndExchange({
          client,
          autoExchangeToBalance: flag("auto_exchange_to_balance", true, "autoExchangeToBalance"),
          pendingExchange: null,
          onSavePending: async (p) => {
            pendingExchange = p;
          },
          quotaPerUnit,
        }).catch(() => null);

        if (taskRes?.details) {
          lastDailyDate = taskRes.details.date || "";
          lastExchangeSummary = taskRes.details.exchange?.message || "";
        }
      }

      const snap = client.getSession();
      const displayUser = String(
        apiUser.username || apiUser.display_name || mainUser?.username || `uid-${uid}`
      );
      const primaryKey = explicitKey || tokRes.primaryKey || "";
      const primaryExpiry = Number(tokRes.primaryExpiry ?? -1);

      const authResult = {
        type: "success",
        access: primaryKey,
        key: primaryKey,
        ...(primaryExpiry > 0 ? { expires: primaryExpiry * 1000, primaryExpiry } : {}),
        apiOrigin: origins.apiOrigin,
        mainOrigin: origins.mainOrigin,
        ...(snap.apiCookie ? { apiCookie: snap.apiCookie } : {}),
        ...(snap.mainCookie ? { mainCookie: snap.mainCookie, refresh: snap.mainCookie } : {}),
        ...(snap.accessToken ? { accessToken: snap.accessToken } : {}),
        ...(pendingExchange ? { pendingExchange } : {}),
        ...(lastExchangeSummary ? { lastExchangeSummary } : {}),
        ...(lastDailyDate ? { lastAutoTaskAttemptDate: lastDailyDate } : {}),
        accountId: displayUser,
        metadata: {
          userId: uid,
          ...(mainUser?.id ? { mainUserId: String(mainUser.id) } : {}),
          username: displayUser,
          pools,
          byPoolId: tokRes.byPoolId || {},
          tokenCache: tokRes.tokenCache || {},
        },
      };

      cachedAuthByScope.set(scopeOf(authResult), authResult);
      return authResult;
    });

    signingIn.set(uid, work);
    try {
      return await work;
    } finally {
      if (signingIn.get(uid) === work) signingIn.delete(uid);
    }
  }

  async function refreshHook(getAuth, { repairStalePool = false } = {}) {
    const current = latestAuth(await getAuth());
    if (!current || !hasPanelSession(current)) return undefined;

    return withAccountLock(scopeOf(current), async () => {
      const client = createBoundClient(current);
      const [statusInfo, user, groupsRaw] = await Promise.all([
        client.apiStatus().catch(() => null),
        client.apiSelf(),
        client.apiGroups().catch(() => null),
      ]);
      const pools = groupsRaw ? normalizePools(groupsRaw) : null;
      const tokRes = await ensureActiveRelayTokens({
        client,
        user,
        statusInfo,
        pools,
        createKeysOnLogin: flag("create_keys_on_login", true, "createKeysOnLogin"),
        repairStalePool,
        cachedTokens: repairStalePool ? {} : (current?.metadata?.tokenCache || {}),
      });

      const snap = client.getSession();
      const nextKey = tokRes.primaryKey || ensureSkKey(current.key ?? current.access);
      const nextExpiry = Number(tokRes.primaryExpiry ?? current.primaryExpiry ?? -1);

      return persistAuth(current, {
        ...(nextKey ? { access: nextKey, key: nextKey } : {}),
        ...(nextExpiry > 0 ? { expires: nextExpiry * 1000, primaryExpiry: nextExpiry } : {}),
        apiCookie: snap.apiCookie,
        mainCookie: snap.mainCookie,
        ...(snap.mainCookie ? { refresh: snap.mainCookie } : {}),
        accessToken: snap.accessToken,
        metadata: {
          ...(current.metadata || {}),
          ...(pools ? { pools } : {}),
          byPoolId: tokRes.byPoolId,
          tokenCache: tokRes.tokenCache,
        },
      });
    });
  }

  async function models(_provider, { auth: rawAuth, signal, refresh: refreshCatalog } = {}) {
    const auth = latestAuth(rawAuth);
    const client = createBoundClient(auth);
    const [pricingRaw, modelsDevIndex, statusInfo] = await Promise.all([
      client.pricingModels(),
      options.skipModelsDev ? Promise.resolve(new Map()) : loadModelsDevIndex(fetchImpl, signal),
      client.apiStatus().catch(() => null),
    ]);
    const pricingList = pricingRaw.length > 0 ? pricingRaw : PRICING_FALLBACK;

    if (!auth) {
      return buildModelCatalog({
        pricingList,
        modelsDevIndex,
        v1Base: client.v1Base,
      });
    }

    if (!hasPanelSession(auth)) {
      const staticKey = ensureSkKey(auth.key ?? auth.access);
      const v1List = staticKey ? await client.v1Models(staticKey).catch(() => []) : [];
      const allowedIds = v1List.map((m) => m?.id || m).filter(Boolean);
      return buildModelCatalog({
        pricingList,
        allowedModelIds: allowedIds.length > 0 ? allowedIds : null,
        modelsDevIndex,
        v1Base: client.v1Base,
        apiKey: staticKey,
      });
    }

    return withAccountLock(scopeOf(auth), async () => {
      const user = await client.apiSelf().catch(() => null);
      let activeKey = ensureSkKey(auth.key ?? auth.access);
      let pools = auth?.metadata?.pools || [];
      let byPoolId = auth?.metadata?.byPoolId || {};

      const nowSec = Math.floor(Date.now() / 1000);
      const tokenNeedsRefresh =
        !activeKey ||
        refreshCatalog ||
        (Number(auth.primaryExpiry) > 0 && Number(auth.primaryExpiry) <= nowSec + TOKEN_RENEW_BUFFER_SEC);

      if (user && (tokenNeedsRefresh || pools.length === 0)) {
        const groupsRaw = await client.apiGroups().catch(() => null);
        const freshPools = groupsRaw ? normalizePools(groupsRaw) : [];
        if (freshPools.length > 0) pools = freshPools;

        const tokRes = await ensureActiveRelayTokens({
          client,
          user,
          statusInfo,
          pools: groupsRaw ? freshPools : null,
          createKeysOnLogin: flag("create_keys_on_login", true, "createKeysOnLogin"),
          repairStalePool: true,
          cachedTokens: auth?.metadata?.tokenCache || {},
        }).catch(() => null);

        if (tokRes) {
          byPoolId = tokRes.byPoolId;
          if (tokRes.primaryKey) activeKey = tokRes.primaryKey;
          const snap = client.getSession();
          await persistAuth(auth, {
            ...(activeKey ? { access: activeKey, key: activeKey } : {}),
            ...(tokRes.primaryExpiry > 0
              ? { expires: tokRes.primaryExpiry * 1000, primaryExpiry: tokRes.primaryExpiry }
              : {}),
            apiCookie: snap.apiCookie,
            mainCookie: snap.mainCookie,
            ...(snap.mainCookie ? { refresh: snap.mainCookie } : {}),
            accessToken: snap.accessToken,
            metadata: {
              ...(auth.metadata || {}),
              pools,
              byPoolId,
              tokenCache: tokRes.tokenCache,
            },
          });
        }
      }

      const catalog = {};
      const modelPoolMap = {};

      if (pools.length > 1 && user) {
        for (const pool of pools) {
          const poolModels = await client.apiUserModels(pool.id || "").catch(() => []);
          const poolKey = byPoolId[String(pool.id)] || activeKey;
          const built = buildModelCatalog({
            pricingList,
            allowedModelIds: poolModels.length > 0 ? poolModels : null,
            modelsDevIndex,
            v1Base: client.v1Base,
            apiKey: poolKey,
            poolCode: pool.code,
            poolLabel: pool.label,
            poolRatio: pool.ratio,
            multiPool: true,
          });
          for (const [k, entry] of Object.entries(built)) {
            catalog[k] = entry;
            modelPoolMap[entry.id] = String(pool.id);
          }
        }
      } else {
        const allowed = user ? await client.apiUserModels("").catch(() => []) : [];
        Object.assign(
          catalog,
          buildModelCatalog({
            pricingList,
            allowedModelIds: allowed.length > 0 ? allowed : null,
            modelsDevIndex,
            v1Base: client.v1Base,
            apiKey: activeKey,
            poolRatio: pools[0]?.ratio ?? 1,
            multiPool: false,
          })
        );
      }

      if (Object.keys(modelPoolMap).length > 0) {
        await persistAuth(auth, {
          metadata: {
            ...(latestAuth(auth)?.metadata || {}),
            modelPoolMap,
          },
        });
      }

      return catalog;
    });
  }

  async function loader(getAuth) {
    const initial = latestAuth(await getAuth());
    if (!initial) return {};
    const client = createBoundClient(initial);
    const initialKey = ensureSkKey(initial.key ?? initial.access);
    if (!initialKey && !hasPanelSession(initial)) return {};

    return {
      // Do not return a fixed baseURL here: each model family declares its own
      // versioned base (…/v1 or …/v1beta) in model.api.url.
      apiKey: initialKey || "sk-pending-rotation",
      async fetch(target, init = {}) {
        const request = target instanceof Request ? target : undefined;
        const url = new URL(request?.url ?? String(target), `${client.v1Base}/`);
        const headers = new Headers(init.headers ?? request?.headers);
        for (const h of ["authorization", "x-api-key", "x-goog-api-key", "cookie", "new-api-user"]) {
          headers.delete(h);
        }

        if (url.origin !== new URL(client.v1Base).origin) {
          return fetchImpl(request ?? url, { ...init, headers, redirect: "manual" });
        }

        let current = latestAuth(await getAuth());
        const nowSec = Math.floor(Date.now() / 1000);
        const keyExpired =
          hasPanelSession(current) &&
          (!ensureSkKey(current?.key ?? current?.access) ||
            (Number(current?.primaryExpiry) > 0 &&
              Number(current.primaryExpiry) <= nowSec + 120));

        if (keyExpired) {
          const rotated = await refreshHook(getAuth).catch(() => null);
          if (rotated) current = rotated;
        }

        const bodyRaw = init.body ?? (request?.body ? await request.clone().text() : undefined);
        let modelId = "";
        if (
          typeof bodyRaw === "string" ||
          bodyRaw instanceof Uint8Array ||
          bodyRaw instanceof ArrayBuffer
        ) {
          if (!headers.get("content-type")?.includes("multipart")) {
            try {
              const text =
                typeof bodyRaw === "string" ? bodyRaw : new TextDecoder().decode(bodyRaw);
              modelId = String(JSON.parse(text)?.model ?? "");
            } catch {}
          }
        }
        if (!modelId) {
          modelId = modelIdFromUrl(url);
        }

        const modelPoolMap = current?.metadata?.modelPoolMap;
        const poolId = lookupPoolId(modelPoolMap, modelId);
        const selectedKey =
          (poolId && current?.metadata?.byPoolId?.[poolId]) ||
          ensureSkKey(current?.key ?? current?.access);

        if (!selectedKey) {
          throw new Error("尚未获取到有效的 12ZX 模型密钥（sk-...），请在账号操作中刷新密钥或重新登录");
        }

        const isAnthropic = /\/(?:v1\/)?messages\/?$/i.test(url.pathname);
        const isGemini =
          /(?:\/v1(?:beta)?)?\/models\/.+:(?:streamGenerateContent|generateContent|countTokens)$/i.test(
            url.pathname
          );
        const finalUrl = new URL(url);
        if (isGemini && !finalUrl.pathname.startsWith("/v1beta/")) {
          finalUrl.pathname = "/v1beta" + finalUrl.pathname.replace(/^\/v1/, "");
        } else if (isAnthropic && !finalUrl.pathname.startsWith("/v1/")) {
          finalUrl.pathname = "/v1" + finalUrl.pathname;
        }
        headers.delete("content-length");

        const sendWithKey = async (keyToUse) => {
          const reqHeaders = new Headers(headers);
          for (const h of ["authorization", "x-api-key", "x-goog-api-key"]) {
            reqHeaders.delete(h);
          }
          if (isGemini) {
            reqHeaders.set("x-goog-api-key", keyToUse);
            if (finalUrl.searchParams.get("alt") === "sse") {
              reqHeaders.set("accept", "text/event-stream");
            }
          } else if (isAnthropic) {
            reqHeaders.set("x-api-key", keyToUse);
            reqHeaders.set("authorization", `Bearer ${keyToUse}`);
            if (!reqHeaders.has("anthropic-version")) {
              reqHeaders.set("anthropic-version", "2023-06-01");
            }
          } else {
            reqHeaders.set("authorization", `Bearer ${keyToUse}`);
          }
          return fetchImpl(finalUrl, {
            ...init,
            ...(init.method || request ? { method: init.method ?? request.method } : {}),
            body: bodyRaw,
            headers: reqHeaders,
            signal: init.signal ?? request?.signal,
            redirect: "manual",
          });
        };

        const firstResp = await sendWithKey(selectedKey);

        // Self-heal if the selected token was bound to a disabled/deleted route pool (线路组已停用或不存在)
        if (!firstResp.ok && [400, 403, 503].includes(firstResp.status) && hasPanelSession(current)) {
          const errText = await firstResp.clone().text().catch(() => "");
          if (/线路组已停用或不存在|重新选择线路组|pool.*disabled/i.test(errText)) {
            const repaired = await refreshHook(getAuth, { repairStalePool: true }).catch(() => null);
            const repairedKey = ensureSkKey(repaired?.key ?? repaired?.access);
            if (repairedKey) {
              return sendWithKey(repairedKey);
            }
          }
        }

        return firstResp;
      },
    };
  }

  async function usage(getAuth) {
    const auth = latestAuth(await getAuth());
    if (!auth) return { error: "账号未登录", windows: [] };

    if (!hasPanelSession(auth)) {
      return {
        plan: "仅 API Key",
        windows: [
          {
            name: "自动首登签到与兑余额",
            display: "需使用浏览器网页登录或双站 Cookie 登录后启用",
            aside: true,
          },
        ],
      };
    }

    const scope = scopeOf(auth);
    try {
      return await withAccountLock(scope, async () => {
        let current = latestAuth(await getAuth()) || auth;
        const client = createBoundClient(current);
        const statusInfo = await client.apiStatus().catch(() => null);
        const quotaPerUnit = Number(statusInfo?.quota_per_unit || options.quotaPerUnit || QUOTA_PER_USD);

        let user = await client.apiSelf();
        let growth = await client.growthCenter(1).catch(() => null);

        const todayKey = beijingDateKey();
        const firstLoginInit = Boolean(
          Array.isArray(growth?.tasks) && growth.tasks.find((t) => t?.id === "first_login")?.completed
        );
        const checkedInInit = Boolean(growth?.checkin?.checked_in_today);
        const availInit = Math.floor(Number(growth?.available_points || 0));

        const autoTasks = flag("auto_daily_tasks", true, "autoDailyTasks");
        const autoExchange = flag("auto_exchange_to_balance", true, "autoExchangeToBalance");

        const shouldRunDailyTasks =
          autoTasks &&
          current.lastAutoTaskAttemptDate !== todayKey &&
          (!firstLoginInit || !checkedInInit);

        const shouldRedeemPoints =
          autoExchange &&
          Boolean(client.getSession().mainCookie) &&
          (availInit >= 1 || Boolean(current.pendingExchange)) &&
          Date.now() - Number(current.lastExchangeFailureAt || 0) > 5 * 60 * 1000;

        let latestExchangeSummary = current.lastExchangeSummary || "";

        if (shouldRunDailyTasks) {
          current = await persistAuth(current, { lastAutoTaskAttemptDate: todayKey });
          const taskRes = await runDailyTasksAndExchange({
            client,
            autoExchangeToBalance: autoExchange,
            pendingExchange: current.pendingExchange || null,
            onSavePending: async (pending) => {
              current = await persistAuth(current, { pendingExchange: pending });
            },
            quotaPerUnit,
          }).catch(() => null);

          if (taskRes?.details) {
            user = taskRes.details.user || user;
            growth = taskRes.details.growth || growth;
            if (taskRes.details.exchange?.message && taskRes.details.exchange?.attempted) {
              latestExchangeSummary = taskRes.details.exchange.message;
            }
            current = await persistAuth(current, {
              ...(latestExchangeSummary ? { lastExchangeSummary: latestExchangeSummary } : {}),
              lastExchangeFailureAt:
                taskRes.details.exchange?.status === "failed" ? Date.now() : 0,
            });
          }
        } else if (shouldRedeemPoints) {
          const exRes = await runExchangeStep({
            client,
            pendingExchange: current.pendingExchange || null,
            onSavePending: async (pending) => {
              current = await persistAuth(current, { pendingExchange: pending });
            },
          });
          if (exRes.attempted && exRes.status === "applied") {
            latestExchangeSummary = exRes.message;
            user = (await client.apiSelf({ allowOidcRetry: false }).catch(() => null)) || user;
            growth = (await client.growthCenter(1).catch(() => null)) || growth;
            current = await persistAuth(current, {
              lastExchangeSummary: latestExchangeSummary,
              lastExchangeFailureAt: 0,
            });
          } else if (exRes.status === "failed" || exRes.status === "overview_failed") {
            current = await persistAuth(current, { lastExchangeFailureAt: Date.now() });
          }
        }

        // Keep 24h relay token healthy
        const nowSec = Math.floor(Date.now() / 1000);
        const needKeyRefresh =
          !ensureSkKey(current.key ?? current.access) ||
          (Number(current.primaryExpiry) > 0 &&
            Number(current.primaryExpiry) <= nowSec + TOKEN_RENEW_BUFFER_SEC);
        if (needKeyRefresh) {
          const tokRes = await ensureActiveRelayTokens({
            client,
            user,
            statusInfo,
            createKeysOnLogin: flag("create_keys_on_login", true, "createKeysOnLogin"),
            cachedTokens: current?.metadata?.tokenCache || {},
          }).catch(() => null);
          if (tokRes?.primaryKey) {
            current = await persistAuth(current, {
              access: tokRes.primaryKey,
              key: tokRes.primaryKey,
              ...(tokRes.primaryExpiry > 0
                ? { expires: tokRes.primaryExpiry * 1000, primaryExpiry: tokRes.primaryExpiry }
                : {}),
              metadata: {
                ...(current.metadata || {}),
                byPoolId: tokRes.byPoolId,
                tokenCache: tokRes.tokenCache,
              },
            });
          }
        }

        const balanceUsd = quotaToUsd(user.quota, quotaPerUnit);
        const usedUsd = quotaToUsd(user.used_quota, quotaPerUnit);
        const limitUsd = Number((balanceUsd + usedUsd).toFixed(4));

        const level = Number(growth?.growth_level ?? growth?.applied_level ?? 1);
        const availablePoints = Math.floor(Number(growth?.available_points ?? 0));
        const dailyEarned = Number(growth?.daily_earned ?? 0);
        const streak = Number(growth?.checkin?.consecutive_days ?? 0);
        const checkedInToday = Boolean(growth?.checkin?.checked_in_today);
        const firstLoginDone = Boolean(
          Array.isArray(growth?.tasks) && growth.tasks.find((t) => t?.id === "first_login")?.completed
        );
        const hasMainCookie = Boolean(client.getSession().mainCookie);
        const keyTtl = formatExpiryCountdown(current.primaryExpiry ?? -1, nowSec);

        const exchangeBits = [`可用 ${availablePoints} 算力`, `今日获 +${dailyEarned} 算力`];
        if (!hasMainCookie) {
          exchangeBits.push("未配置主站 Cookie（网页重登可自动 1:10 兑余额）");
        } else if (latestExchangeSummary) {
          exchangeBits.push(latestExchangeSummary);
        } else {
          exchangeBits.push("自动 1:10 兑入中转站余额");
        }

        const taskBits = [
          firstLoginDone ? "首登已完成" : "首登待完成",
          checkedInToday ? `今日已签到${streak > 0 ? `(连签${streak}天)` : ""}` : "今日待签到",
          `密钥有效 ${keyTtl}`,
        ];

        const windows = [
          {
            name: "账户额度",
            balance: balanceUsd,
            amount: usedUsd,
            limit: limitUsd > 0 ? limitUsd : balanceUsd,
            unit: "USD",
          },
          {
            name: "算力与兑换",
            display: exchangeBits.join(" · "),
            aside: true,
          },
          {
            name: "每日任务",
            display: taskBits.join(" · "),
            aside: true,
          },
        ];

        const actions = [
          {
            id: "claim-and-exchange",
            label: "立即首登签到并兑余额",
            labels: { zh: "立即首登签到并兑余额", en: "Claim Tasks & Exchange" },
          },
          {
            id: "rotate-api-key",
            label: "轮换 24h 模型密钥",
            labels: { zh: "轮换 24h 模型密钥", en: "Refresh 24h API Key" },
          },
        ];

        const username = String(user.username || user.display_name || current.accountId || "").trim();
        return {
          ...(username ? { user: username } : {}),
          plan: `12ZX 公益站 · Lv.${level}`,
          balance: `${balanceUsd.toFixed(2)} USD`,
          windows,
          actions,
        };
      });
    } catch (error) {
      return {
        error: error?.message || "12ZX 账户额度读取失败",
        windows: [],
      };
    }
  }

  async function checkin(getAuth) {
    const auth = latestAuth(await getAuth());
    if (!auth || !hasPanelSession(auth)) {
      return {
        outcome: "ineligible",
        message: "请使用浏览器网页登录或双站会话 Cookie 登录后启用自动首登、签到与算力兑余额",
      };
    }

    const scope = scopeOf(auth);
    if (inflightCheckins.has(scope)) return inflightCheckins.get(scope);

    const job = withAccountLock(scope, async () => {
      let current = latestAuth(await getAuth()) || auth;
      const client = createBoundClient(current);
      const statusInfo = await client.apiStatus().catch(() => null);
      const quotaPerUnit = Number(statusInfo?.quota_per_unit || options.quotaPerUnit || QUOTA_PER_USD);

      const res = await runDailyTasksAndExchange({
        client,
        autoExchangeToBalance: flag("auto_exchange_to_balance", true, "autoExchangeToBalance"),
        pendingExchange: current.pendingExchange || null,
        onSavePending: async (pending) => {
          current = await persistAuth(current, { pendingExchange: pending });
        },
        quotaPerUnit,
      });

      const snap = client.getSession();
      const patch = {
        apiCookie: snap.apiCookie,
        mainCookie: snap.mainCookie,
        ...(snap.mainCookie ? { refresh: snap.mainCookie } : {}),
        accessToken: snap.accessToken,
        lastAutoTaskAttemptDate: res.details?.date || beijingDateKey(),
        ...(res.details?.exchange?.attempted && res.details?.exchange?.message
          ? { lastExchangeSummary: res.details.exchange.message }
          : {}),
      };

      if (res.details?.user) {
        const tokRes = await ensureActiveRelayTokens({
          client,
          user: res.details.user,
          statusInfo,
          createKeysOnLogin: flag("create_keys_on_login", true, "createKeysOnLogin"),
          cachedTokens: current?.metadata?.tokenCache || {},
        }).catch(() => null);

        if (tokRes?.primaryKey) {
          patch.access = tokRes.primaryKey;
          patch.key = tokRes.primaryKey;
          if (tokRes.primaryExpiry > 0) {
            patch.expires = tokRes.primaryExpiry * 1000;
            patch.primaryExpiry = tokRes.primaryExpiry;
          }
          patch.metadata = {
            ...(current.metadata || {}),
            byPoolId: tokRes.byPoolId,
            tokenCache: tokRes.tokenCache,
          };
        }
      }

      await persistAuth(current, patch);
      const { details: _details, ...report } = res;
      return report;
    });

    inflightCheckins.set(scope, job);
    try {
      return await job;
    } finally {
      if (inflightCheckins.get(scope) === job) inflightCheckins.delete(scope);
    }
  }

  async function action(getAuth, _provider, { id } = {}) {
    const auth = latestAuth(await getAuth());
    if (!auth || !hasPanelSession(auth)) {
      throw new Error("请先通过浏览器网页登录或双站会话 Cookie 登录 12ZX");
    }

    const scope = scopeOf(auth);
    return withAccountLock(scope, async () => {
      let current = latestAuth(await getAuth()) || auth;
      const client = createBoundClient(current);
      const statusInfo = await client.apiStatus().catch(() => null);
      const quotaPerUnit = Number(statusInfo?.quota_per_unit || options.quotaPerUnit || QUOTA_PER_USD);

      if (id === "claim-and-exchange") {
        const res = await runDailyTasksAndExchange({
          client,
          autoExchangeToBalance: true,
          pendingExchange: current.pendingExchange || null,
          onSavePending: async (pending) => {
            current = await persistAuth(current, { pendingExchange: pending });
          },
          quotaPerUnit,
        });
        if (res.details?.exchange?.attempted && res.details?.exchange?.message) {
          await persistAuth(current, { lastExchangeSummary: res.details.exchange.message });
        }
        return { message: res.message };
      }

      if (id === "rotate-api-key") {
        const [user, groupsRaw] = await Promise.all([
          client.apiSelf(),
          client.apiGroups().catch(() => null),
        ]);
        const pools = groupsRaw ? normalizePools(groupsRaw) : null;
        const tokRes = await ensureActiveRelayTokens({
          client,
          user,
          statusInfo,
          pools,
          createKeysOnLogin: true,
          repairStalePool: true,
          cachedTokens: {},
        });
        if (!tokRes.primaryKey) {
          throw new Error("未能获取到可用的 sk- 模型密钥（请检查是否已达 3 个活跃令牌上限）");
        }
        await persistAuth(current, {
          access: tokRes.primaryKey,
          key: tokRes.primaryKey,
          ...(tokRes.primaryExpiry > 0
            ? { expires: tokRes.primaryExpiry * 1000, primaryExpiry: tokRes.primaryExpiry }
            : {}),
          metadata: {
            ...(current.metadata || {}),
            byPoolId: tokRes.byPoolId,
            tokenCache: tokRes.tokenCache,
          },
        });
        return {
          message: `已同步有效模型密钥（剩余有效期 ${formatExpiryCountdown(tokRes.primaryExpiry)}）`,
        };
      }

      throw new Error(`未知操作：${id}`);
    });
  }

  return {
    async config(config) {
      config.provider ??= {};
      config.provider[PROVIDER_ID] = {
        ...config.provider[PROVIDER_ID],
        name: DISPLAY_NAME,
        npm: "@ai-sdk/openai",
        api: defaultOrigins.v1Base,
        models: declaredModels(),
      };
    },

    auth: {
      provider: PROVIDER_ID,
      icon: ICON,
      maxConcurrency: 4,
      refreshLead: 60_000,
      refresh: refreshHook,
      same(a, b) {
        const idA = a?.metadata?.userId;
        const idB = b?.metadata?.userId;
        if (idA && idB) return String(idA) === String(idB);
        return undefined;
      },
      options: [
        {
          key: "auto_daily_tasks",
          label: "自动完成每日首次登录与每日签到",
          description:
            "每日通过主站会话与统一登录（OIDC）自动触发「每日首次登录」并完成「每日签到」领取算力。",
          default: true,
          placement: "top",
        },
        {
          key: "auto_exchange_to_balance",
          label: "领完算力自动兑换为中转站余额",
          description:
            "自动前往 www.12zx.net/products/exchange 将可用算力按最优比例（1:10）幂等兑换进 api.12zx.net 钱包余额。",
          default: true,
          placement: "top",
        },
        {
          key: "create_keys_on_login",
          label: "自动创建并轮换 24 小时模型令牌",
          description:
            "当账号无有效令牌或自动创建的 magpie-auto 令牌满 24 小时到期时，自动清理旧令牌并补建新令牌。",
          default: true,
        },
      ],
      loader,
      usage,
      checkin,
      action,
      methods: [
        {
          type: "oauth",
          label: "浏览器网页登录（推荐 · 一次性同步双站自动签到与兑余额）",
          prompts: [],
          async authorize(_values = {}, { signal } = {}) {
            try {
              const browser = await openBrowserSession(`${defaultOrigins.apiOrigin}/login`, {
                apiOrigin: defaultOrigins.apiOrigin,
                mainOrigin: defaultOrigins.mainOrigin,
                fetchImpl,
                signal,
              });
              return {
                url: "",
                method: "auto",
                opened: true,
                instructions:
                  "请在弹出的本地浏览器窗口点击「使用 12ZX 登录」完成统一登录，插件会自动同步主站（算力兑换）与中转站会话。",
                async callback(_code, { signal: callbackSignal } = {}) {
                  try {
                    const activeSignal = callbackSignal ?? signal;
                    const captured = await browser.session(activeSignal);
                    if (!captured) {
                      return { type: "failed", error: "未检测到 12ZX 登录会话" };
                    }
                    const client = create12ZxClient({
                      apiOrigin: defaultOrigins.apiOrigin,
                      mainOrigin: defaultOrigins.mainOrigin,
                      fetchImpl,
                      apiCookie: captured.apiCookie,
                      mainCookie: captured.mainCookie,
                      accessToken: captured.accessToken,
                    });
                    const apiUser = captured.apiUser || (await client.apiSelf());
                    return await finalizeSessionLogin({
                      origins: defaultOrigins,
                      client,
                      apiUser,
                      mainUser: captured.mainUser,
                    });
                  } catch (error) {
                    return { type: "failed", error: error?.message || String(error) };
                  } finally {
                    await browser.close().catch(() => {});
                  }
                },
              };
            } catch (error) {
              return { type: "failed", error: error?.message || String(error) };
            }
          },
        },
        {
          type: "api",
          label: "双站会话 Cookie / 访问令牌登录（支持自动首登、签到与兑余额）",
          prompts: [
            {
              type: "password",
              key: "mainCookie",
              message: "主站 Cookie（www.12zx.net 请求头 Cookie，用于每日首登与 /products/exchange 算力兑余额）",
              placeholder: "__Secure-next-auth.session-token=...",
              optional: true,
            },
            {
              type: "password",
              key: "apiTokenOrCookie",
              message: "中转站访问令牌或 Cookie（留空则通过主站 Cookie 自动统一登录获取）",
              placeholder: "api.12zx.net 的个人访问令牌 / access_token / Cookie",
              optional: true,
            },
            {
              type: "password",
              key: "apiKey",
              message: "指定模型 API Key（可选，留空自动获取并轮换）",
              placeholder: "sk-…",
              optional: true,
            },
          ],
          async authorize(values = {}) {
            try {
              const mainCookie = sanitizeHeaderValue(values.mainCookie ?? "");
              const rawApi = sanitizeHeaderValue(values.apiTokenOrCookie ?? "");
              const explicitKey = ensureSkKey(values.apiKey ?? "");
              if (!mainCookie && !rawApi) {
                throw new Error("请至少填写 www.12zx.net 主站 Cookie 或 api.12zx.net 访问令牌/Cookie");
              }

              const looksLikeCookie =
                rawApi.includes("=") && (rawApi.includes(";") || /session|token|auth/i.test(rawApi));
              const client = create12ZxClient({
                apiOrigin: defaultOrigins.apiOrigin,
                mainOrigin: defaultOrigins.mainOrigin,
                fetchImpl,
                mainCookie,
                apiCookie: looksLikeCookie ? rawApi : "",
                accessToken: !looksLikeCookie ? rawApi : "",
              });

              let mainUser = null;
              if (mainCookie) {
                mainUser = await client.mainAuthUser().catch(() => null);
              }

              let apiUser = null;
              if (rawApi) {
                apiUser = await client.apiSelf().catch(() => null);
              }
              if (!apiUser && mainCookie) {
                const oidc = await client.silentOidcLogin();
                if (!oidc.ok) {
                  throw new Error(`通过主站 Cookie 统一登录中转站失败：${oidc.reason}`);
                }
                apiUser = await client.apiSelf({ allowOidcRetry: false });
              }
              if (!apiUser) {
                throw new Error("无法验证 12ZX 登录凭据，请检查 Cookie 或访问令牌是否有效");
              }

              return await finalizeSessionLogin({
                origins: defaultOrigins,
                client,
                apiUser,
                mainUser,
                explicitKey,
              });
            } catch (error) {
              return { type: "failed", error: error?.message || String(error) };
            }
          },
        },
        {
          type: "api",
          label: "仅模型 API Key 登录（不含每日签到与算力兑余额）",
          prompts: [
            {
              type: "password",
              key: "apiKey",
              message: "12ZX 模型 API Key",
              placeholder: "sk-…",
            },
          ],
          async authorize(values = {}) {
            try {
              const key = ensureSkKey(values.apiKey ?? "");
              if (!key) throw new Error("请填写以 sk- 开头的有效 API Key");
              return {
                type: "success",
                key,
                access: key,
                metadata: { keyId: hashScope(key) },
              };
            } catch (error) {
              return { type: "failed", error: error?.message || String(error) };
            }
          },
        },
      ],
    },

    provider: {
      id: PROVIDER_ID,
      models,
    },
  };
};

export default Zx12Plugin;
