export const MODELS_DEV_URL = "https://models.dev/api.json";
const MODELS_DEV_TTL_MS = 6 * 3600 * 1000;

let modelsDevCache = {
  fetchedAt: 0,
  byId: null,
};

export const PRICING_FALLBACK = [
  { model_name: "claude-opus-4-6", capabilities: ["chat", "vision_input"], input_price: 5, output_price: 25, cache_read_price: 0.5, cache_write_price: 6.25 },
  { model_name: "claude-sonnet-4-6", capabilities: ["chat", "vision_input"], input_price: 3, output_price: 15, cache_read_price: 0.3, cache_write_price: 3.75 },
  { model_name: "claude-haiku-4-5-20251001", capabilities: ["chat", "vision_input"], input_price: 1, output_price: 5, cache_read_price: 0.1, cache_write_price: 1.25 },
  { model_name: "gpt-5.4", capabilities: ["chat", "vision_input"], input_price: 2.5, output_price: 15, cache_read_price: 0.25, cache_write_price: 2.5 },
  { model_name: "gpt-5.3-codex", capabilities: ["chat"], input_price: 1.75, output_price: 14, cache_read_price: 0.175, cache_write_price: 1.75 },
  { model_name: "gemini-3.1-pro", capabilities: ["chat", "vision_input"], input_price: 2, output_price: 12, cache_read_price: 0.2, cache_write_price: 2 },
  { model_name: "gemini-3-flash", capabilities: ["chat", "vision_input"], input_price: 0.5, output_price: 3, cache_read_price: 0.05, cache_write_price: 0.5 },
  { model_name: "grok-4.7", capabilities: ["chat"], input_price: 2, output_price: 6, cache_read_price: 0.2, cache_write_price: 2 },
];

const NON_CHAT_PATTERNS = [
  /(?:^|[-_/])text-embedding/i,
  /(?:^|[-_/])embed(?:ding)?s?(?:[-_/]|$)/i,
  /(?:^|[-_/])rerank(?:er)?(?:[-_/]|$)/i,
  /(?:^|[-_/])bge-(?:large|base|m3|reranker)/i,
  /(?:^|[-_/])whisper(?:[-_/]|$)/i,
  /(?:^|[-_/])tts(?:[-_/]|$)/i,
  /(?:^|[-_/])dall-e/i,
  /(?:^|[-_/])midjourney/i,
  /(?:^|[-_/])flux[-_.]/i,
  /(?:^|[-_/])stable-diffusion/i,
  /(?:^|[-_/])moderation/i,
  /(?:^|[-_/])sora(?:[-_/]|$)/i,
  /(?:^|[-_/])veo(?:[-_/]|$)/i,
];

export function isChatCapableModel(modelId, pricingItem = null) {
  const id = String(modelId || "").trim();
  if (!id) return false;

  if (pricingItem && typeof pricingItem === "object") {
    const type = String(pricingItem.type || "").toLowerCase();
    if (type === "image" || type === "audio" || type === "video" || type === "embedding") {
      return false;
    }
    const caps = Array.isArray(pricingItem.capabilities) ? pricingItem.capabilities : [];
    if (caps.length > 0 && !caps.includes("chat")) {
      return false;
    }
  }

  for (const re of NON_CHAT_PATTERNS) {
    if (re.test(id)) return false;
  }
  return true;
}

function normalizeLookupCandidates(modelId) {
  const raw = String(modelId || "").trim().toLowerCase();
  const strippedPrefix = raw.includes("/") ? raw.split("/").pop() : raw;
  const withoutSuffix = strippedPrefix.replace(
    /-(?:thinking|high|medium|low|minimal|xhigh|max|app|luna|tiered)$/i,
    ""
  );
  return [...new Set([raw, strippedPrefix, withoutSuffix].filter(Boolean))];
}

export async function loadModelsDevIndex(fetchImpl = globalThis.fetch, signal) {
  const now = Date.now();
  if (modelsDevCache.byId && now - modelsDevCache.fetchedAt < MODELS_DEV_TTL_MS) {
    return modelsDevCache.byId;
  }

  const byId = new Map();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6_000);
    if (signal) {
      signal.addEventListener("abort", () => controller.abort(), { once: true });
    }
    try {
      const res = await fetchImpl(MODELS_DEV_URL, { signal: controller.signal });
      if (res.ok) {
        const json = await res.json();
        for (const provider of Object.values(json || {})) {
          const models = provider?.models;
          if (!models || typeof models !== "object") continue;
          for (const [key, meta] of Object.entries(models)) {
            if (!meta || typeof meta !== "object") continue;
            const normKey = String(meta.id || key).toLowerCase();
            const shortKey = normKey.includes("/") ? normKey.split("/").pop() : normKey;
            if (!byId.has(normKey)) byId.set(normKey, meta);
            if (shortKey && !byId.has(shortKey)) byId.set(shortKey, meta);
          }
        }
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {}

  modelsDevCache = { fetchedAt: now, byId };
  return byId;
}

function inferFallbackLimits(modelId) {
  const id = String(modelId || "").toLowerCase();
  if (id.includes("gemini")) return { context: 1_048_576, output: 65_536 };
  if (id.includes("claude")) return { context: 200_000, output: 32_000 };
  if (id.includes("gpt-5") || id.includes("codex")) return { context: 400_000, output: 128_000 };
  if (id.includes("grok")) return { context: 256_000, output: 32_768 };
  if (id.includes("deepseek") || id.includes("qwen") || id.includes("kimi")) {
    return { context: 131_072, output: 32_768 };
  }
  return { context: 128_000, output: 16_384 };
}

function roundPrice(num) {
  const n = Number(num);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n * 1_000_000) / 1_000_000;
}

function inferProtocol(modelId) {
  const id = String(modelId || "").toLowerCase().replace(/^models\//, "");
  if (/^claude(?:[-_.]|$)/i.test(id)) return "@ai-sdk/anthropic";
  if (/^gemini(?:[-_.]|$)/i.test(id)) return "@ai-sdk/google";
  // api.12zx.net disables /v1/chat/completions; OpenAI/Grok/Codex models use /v1/responses (@ai-sdk/openai)
  return "@ai-sdk/openai";
}

// Extract a model id from a Gemini-style request path (/.../models/<id>:<method>),
// since native Gemini bodies do not carry a top-level `model` field.
export function modelIdFromUrl(rawUrl) {
  let pathname = "";
  try {
    pathname = new URL(String(rawUrl || ""), "http://localhost").pathname;
  } catch {
    return "";
  }
  const raw = pathname.match(/\/models\/([^:/]+(?:\/[^:/]+)?):/)?.[1] ?? "";
  if (!raw) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

// Look up the bound route pool for a model id, tolerating `models/` prefixes.
export function lookupPoolId(modelPoolMap, modelId) {
  if (!modelPoolMap || typeof modelPoolMap !== "object") return undefined;
  const raw = String(modelId || "").trim();
  if (!raw) return undefined;
  const bare = raw.replace(/^models\//, "");
  for (const key of [raw, bare, `models/${bare}`]) {
    if (Object.prototype.hasOwnProperty.call(modelPoolMap, key) && modelPoolMap[key] !== undefined) {
      return modelPoolMap[key];
    }
  }
  return undefined;
}

// Mirrors Magpie's pluginRequestBase + pluginFetch URL construction
// (internal/provider/plugins.go) so tests can verify per-model api.url routing.
export function resolveMagpiePluginUrl({
  model = {},
  providerApi = "",
  loaderBaseURL = "",
  rest = "",
} = {}) {
  const npm = model?.provider?.npm || model?.api?.npm || "";
  const modelUrl = String(model?.provider?.api || model?.api?.url || "").replace(/\/+$/, "");
  let base = String(loaderBaseURL || modelUrl || providerApi || "").replace(/\/+$/, "");
  if (loaderBaseURL && npm === "@ai-sdk/anthropic" && modelUrl.endsWith("/v1") && !base.endsWith("/v1")) {
    base += "/v1";
  }
  if (rest.startsWith("/v1internal:")) {
    const apiId = String(model?.api?.id || model?.id || "").replace(/^models\//, "");
    return `${base}/models/${apiId}:streamGenerateContent?alt=sse`;
  }
  if (rest.startsWith("/v1/")) {
    return `${base}${rest.slice(3)}`;
  }
  return `${base}${rest}`;
}

function versionedBase(v1Base, version) {
  const clean = String(v1Base || "").replace(/\/+$/, "");
  if (clean.endsWith("/v1")) {
    return `${clean.slice(0, -3)}/${version}`;
  }
  return `${clean}/${version}`;
}

export function buildModelCatalog({
  pricingList = [],
  allowedModelIds = null,
  modelsDevIndex = new Map(),
  v1Base,
  apiKey = "",
  poolCode = "",
  poolLabel = "",
  poolRatio = 1,
  multiPool = false,
} = {}) {
  const pricingMap = new Map();
  for (const item of pricingList || []) {
    const name = String(item?.model_name || item?.id || "").trim();
    if (name) pricingMap.set(name, item);
  }

  const candidateIds =
    Array.isArray(allowedModelIds) && allowedModelIds.length > 0
      ? allowedModelIds
      : [...pricingMap.keys()];

  const ratio = Number.isFinite(Number(poolRatio)) && Number(poolRatio) > 0 ? Number(poolRatio) : 1;
  const result = {};

  for (const rawId of candidateIds) {
    const upstreamId = String(rawId || "").trim();
    if (!upstreamId) continue;
    const pItem = pricingMap.get(upstreamId) || null;
    if (!isChatCapableModel(upstreamId, pItem)) continue;

    let refMeta = null;
    for (const candidate of normalizeLookupCandidates(upstreamId)) {
      if (modelsDevIndex.has(candidate)) {
        refMeta = modelsDevIndex.get(candidate);
        break;
      }
    }

    const caps = Array.isArray(pItem?.capabilities) ? pItem.capabilities : [];
    const hasVision =
      caps.includes("vision_input") ||
      Boolean(refMeta?.modalities?.input?.includes?.("image")) ||
      /gemini|claude|gpt-4o|gpt-5|grok-4\.6|vl/i.test(upstreamId);

    const isReasoning =
      Boolean(refMeta?.reasoning) ||
      /thinking|reasoner|o1|o3|o4|gpt-5|claude-(?:opus|sonnet|fable)|gemini-(?:2\.5|3|4)|deepseek-r1|grok-4/i.test(
        upstreamId
      );

    const fallbackLimits = inferFallbackLimits(upstreamId);
    const contextLimit = Number(refMeta?.limit?.context || fallbackLimits.context);
    const outputLimit = Number(refMeta?.limit?.output || fallbackLimits.output);

    let cost;
    if (pItem) {
      const billingMode = String(pItem.billing_mode || "token").toLowerCase();
      if (billingMode === "token" || Number(pItem.input_price) > 0 || Number(pItem.output_price) > 0) {
        cost = {
          input: roundPrice(Number(pItem.input_price || 0) * ratio),
          output: roundPrice(Number(pItem.output_price || 0) * ratio),
          ...(Number(pItem.cache_read_price) > 0
            ? { cache_read: roundPrice(Number(pItem.cache_read_price) * ratio) }
            : {}),
          ...(Number(pItem.cache_write_price) > 0
            ? { cache_write: roundPrice(Number(pItem.cache_write_price) * ratio) }
            : {}),
        };
      }
    } else if (refMeta?.cost) {
      cost = {
        input: roundPrice(Number(refMeta.cost.input || 0) * ratio),
        output: roundPrice(Number(refMeta.cost.output || 0) * ratio),
      };
    }

    const catalogKey = multiPool && poolCode ? `${poolCode}/${upstreamId}` : upstreamId;
    const displayBase = String(refMeta?.name || upstreamId);
    const displayName =
      multiPool && (poolLabel || poolCode)
        ? `${displayBase} [${poolLabel || poolCode}]`
        : displayBase;

    const npm = inferProtocol(upstreamId);
    const apiUrl =
      npm === "@ai-sdk/google"
        ? versionedBase(v1Base, "v1beta")
        : v1Base;

    const entry = {
      id: upstreamId,
      name: displayName,
      family: refMeta?.family || upstreamId.split("-")[0] || "openai",
      attachment: hasVision,
      reasoning: isReasoning,
      tool_call: refMeta?.tool_call !== undefined ? Boolean(refMeta.tool_call) : true,
      temperature: refMeta?.temperature !== undefined ? Boolean(refMeta.temperature) : true,
      ...(cost ? { cost } : {}),
      limit: {
        context: contextLimit,
        output: outputLimit,
      },
      modalities: {
        input: hasVision ? ["text", "image"] : ["text"],
        output: ["text"],
      },
      api: {
        id: npm === "@ai-sdk/google" ? upstreamId.replace(/^models\//, "") : upstreamId,
        url: apiUrl,
        npm,
      },
      // Host config hook reads m.provider.npm / m.provider.api; models hook reads m.api.*
      provider: { npm, api: apiUrl },
      ...(apiKey ? { options: { apiKey } } : {}),
    };

    if (refMeta?.variants && typeof refMeta.variants === "object") {
      entry.variants = refMeta.variants;
    }

    result[catalogKey] = entry;
  }

  return result;
}
