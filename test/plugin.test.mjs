import assert from "node:assert/strict";
import test from "node:test";
import { buildCookiesForHost, findBrowserExecutable } from "../src/browser.mjs";
import { create12ZxClient, mergeSetCookies, normalizeOrigins, quotaToUsd } from "../src/client.mjs";
import * as indexModule from "../src/index.mjs";
import Zx12Plugin from "../src/index.mjs";
import { PRICING_FALLBACK, buildModelCatalog, isChatCapableModel, resolveMagpiePluginUrl } from "../src/models.mjs";
import { runDailyTasksAndExchange, runExchangeStep } from "../src/tasks.mjs";

function jsonResp(body, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      ...headers,
    },
  });
}

test("normalizeOrigins and cookie helpers handle dual-site 12ZX domains cleanly", () => {
  const origins = normalizeOrigins({ baseURL: "https://api.12zx.net/v1/" });
  assert.equal(origins.apiOrigin, "https://api.12zx.net");
  assert.equal(origins.mainOrigin, "https://www.12zx.net");
  assert.equal(origins.v1Base, "https://api.12zx.net/v1");
  assert.equal(quotaToUsd(75_000_000, 500_000), 150);

  const merged = mergeSetCookies("a=1; old=val", [
    "session=xyz123; Path=/; HttpOnly",
    "old=; Path=/; Max-Age=0",
  ]);
  assert.equal(merged, "a=1; session=xyz123");

  const nowSec = Math.floor(Date.now() / 1000);
  const cdpCookies = [
    { name: "__Secure-next-auth.session-token", value: "main_tok", domain: "www.12zx.net", expires: nowSec + 3600 },
    { name: "shared_sso", value: "sso_1", domain: ".12zx.net", expires: nowSec + 3600 },
    { name: "api_sid", value: "api_99", domain: "api.12zx.net", expires: nowSec + 3600 },
    { name: "expired_cookie", value: "dead", domain: ".12zx.net", expires: nowSec - 100 },
  ];
  assert.equal(
    buildCookiesForHost(cdpCookies, "www.12zx.net"),
    "__Secure-next-auth.session-token=main_tok; shared_sso=sso_1"
  );
  assert.equal(
    buildCookiesForHost(cdpCookies, "api.12zx.net"),
    "shared_sso=sso_1; api_sid=api_99"
  );

  if (process.platform === "win32") {
    const detected = findBrowserExecutable("win32", process.env);
    if (detected) {
      assert.match(detected, /chrome\.exe$/i, "Windows login should prefer Chrome over Edge");
    }
  }
});

test("full daily lifecycle: silent OIDC first_login + daily check-in + strict forward /api/user/exchange redemption", async () => {
  let firstLoginCompleted = false;
  let checkedInToday = false;
  let availablePoints = 0;
  let relayQuota = 5_000_000; // $10.00 initial
  const seenExchangePayloads = [];
  const calledPaths = [];

  const mockFetch = async (urlStr, init = {}) => {
    const u = new URL(urlStr);
    const method = (init.method || "GET").toUpperCase();
    calledPaths.push(`${method} ${u.origin}${u.pathname}`);

    if (u.origin === "https://api.12zx.net") {
      if (u.pathname === "/api/status") {
        return jsonResp({
          success: true,
          data: {
            quota_per_unit: 500_000,
            platform_ledger: "public",
            oidc_client_id: "12zx-ai-public",
            oidc_authorization_endpoint: "https://www.12zx.net/oauth/authorize",
          },
        });
      }
      if (u.pathname === "/api/oauth/state") {
        return jsonResp(
          { success: true, data: "state_abc123" },
          { headers: { "set-cookie": "oidc_state=state_abc123; Path=/" } }
        );
      }
      if (u.pathname === "/api/oauth/oidc") {
        assert.equal(u.searchParams.get("code"), "auth_code_777");
        assert.equal(u.searchParams.get("state"), "state_abc123");
        if (!firstLoginCompleted) {
          firstLoginCompleted = true;
          availablePoints += 5; // +5 compute points from first_login once per day
        }
        return jsonResp(
          { success: true, data: { access_token: "at_fresh_oidc" } },
          { headers: { "set-cookie": "session=api_sess_ok; Path=/" } }
        );
      }
      if (u.pathname === "/api/user/self") {
        const authHeader = init.headers?.Authorization || init.headers?.authorization || "";
        const cookieHeader = init.headers?.Cookie || init.headers?.cookie || "";
        if (!authHeader.includes("at_fresh_oidc") && !cookieHeader.includes("api_sess_ok")) {
          return jsonResp({ success: false, message: "未登录" }, { status: 401 });
        }
        return jsonResp({
          success: true,
          data: { id: 42, username: "nomad", role: 1, quota: relayQuota, used_quota: 1_000_000 },
        });
      }
      if (u.pathname === "/api/user/growth-center") {
        return jsonResp({
          success: true,
          data: {
            available_points: availablePoints,
            daily_earned: (firstLoginCompleted ? 5 : 0) + (checkedInToday ? 10 : 0),
            growth_level: 2,
            checkin: {
              checked_in_today: checkedInToday,
              consecutive_days: checkedInToday ? 6 : 5,
            },
            tasks: [
              { id: "first_login", completed: firstLoginCompleted, reward: 5 },
              { id: "daily_login", completed: checkedInToday, reward: 10 },
            ],
          },
        });
      }
      if (u.pathname === "/api/user/checkin" && method === "POST") {
        checkedInToday = true;
        availablePoints += 10; // +10 compute points from daily check-in
        return jsonResp({
          success: true,
          data: { checkin_date: "2026-12-22", awarded_points: 10, awarded_experience: 10 },
        });
      }
      if (u.pathname.includes("/exchanges/redeem")) {
        throw new Error("MUST NEVER call reverse /api/user/exchanges/redeem!");
      }
    }

    if (u.origin === "https://www.12zx.net") {
      const cookie = init.headers?.Cookie || init.headers?.cookie || "";
      assert.match(cookie, /__Secure-next-auth\.session-token=main_ok/);

      if (u.pathname === "/api/auth/user") {
        return jsonResp({ id: "uuid-main-42", username: "nomad" });
      }
      if (u.pathname === "/oauth/authorize") {
        const st = u.searchParams.get("state");
        return new Response(null, {
          status: 302,
          headers: {
            location: `https://api.12zx.net/oauth/oidc?code=auth_code_777&state=${st}`,
          },
        });
      }
      if (u.pathname === "/api/user/exchange" && method === "GET") {
        return jsonResp({
          account: { userId: "uuid-main-42", available: availablePoints, earnedToday: 15, level: 2 },
          offers: [
            {
              id: "public-ai",
              enabled: true,
              online: true,
              linked: true,
              pending: false,
              minLevel: 1,
              rate: 10,
              maxPoints: 500,
            },
          ],
          orders: [],
        });
      }
      if (u.pathname === "/api/user/exchange" && method === "POST") {
        // Verify CSRF same-origin headers required by www.12zx.net
        const reqOrigin = init.headers?.Origin || init.headers?.origin || "";
        const reqReferer = init.headers?.Referer || init.headers?.referer || "";
        assert.equal(reqOrigin, "https://www.12zx.net");
        assert.equal(reqReferer, "https://www.12zx.net/products/exchange");

        const body = JSON.parse(init.body);
        seenExchangePayloads.push(body);
        // Verify strict 5-key Zod schema!
        assert.deepEqual(Object.keys(body).sort(), [
          "expectedUserId",
          "id",
          "points",
          "requestId",
          "units",
        ]);
        assert.equal(body.id, "public-ai");
        assert.equal(body.expectedUserId, "uuid-main-42");
        assert.equal(body.units, body.points * 10);

        availablePoints -= body.points;
        relayQuota += body.units * 500_000; // 15 points -> 150 USD -> +75,000,000 quota
        return jsonResp({
          requestId: body.requestId,
          id: "public-ai",
          points: body.points,
          units: body.units,
          status: "applied",
        });
      }
    }

    throw new Error(`Unexpected request: ${method} ${urlStr}`);
  };

  const client = create12ZxClient({
    fetchImpl: mockFetch,
    mainCookie: "__Secure-next-auth.session-token=main_ok",
  });

  let savedPending = null;
  const res = await runDailyTasksAndExchange({
    client,
    autoExchangeToBalance: true,
    pendingExchange: savedPending,
    onSavePending: async (p) => {
      savedPending = p;
    },
  });

  assert.equal(res.outcome, "claimed");
  assert.equal(res.credit, 150); // 15 points * $10/point = $150.00!
  assert.equal(res.streak, 6);
  assert.equal(typeof res.until, "number");
  assert.ok(res.until > Date.now());
  assert.equal(savedPending, null);
  assert.equal(seenExchangePayloads.length, 1);
  assert.equal(seenExchangePayloads[0].points, 15);
  assert.equal(seenExchangePayloads[0].units, 150);
  assert.equal(availablePoints, 0);
  assert.match(res.message, /每日首登 \+5 算力/);
  assert.match(res.message, /每日签到 \+10 算力/);
  assert.match(res.message, /兑换 15 算力 → \+\$150\.00/);

  // Running a second time on the same day should return outcome: "done" with no duplicate POSTs
  const second = await runDailyTasksAndExchange({
    client,
    autoExchangeToBalance: true,
    pendingExchange: savedPending,
    onSavePending: async (p) => {
      savedPending = p;
    },
  });
  assert.equal(second.outcome, "done");
  assert.equal(second.credit, 0);
  assert.equal(seenExchangePayloads.length, 1);
});

test("idempotent pendingExchange reconciliation prevents duplicate spend when prior order already applied", async () => {
  let postCalled = false;
  const client = create12ZxClient({
    mainCookie: "next-auth=ok",
    fetchImpl: async (urlStr, init = {}) => {
      const u = new URL(urlStr);
      const method = (init.method || "GET").toUpperCase();
      if (u.pathname === "/api/user/exchange" && method === "GET") {
        return jsonResp({
          account: { userId: "u-1", available: 0, level: 2 },
          offers: [{ id: "public-ai", enabled: true, online: true, linked: true, rate: 10, maxPoints: 100 }],
          orders: [
            {
              requestId: "req-existing-123",
              id: "public-ai",
              points: 8,
              units: 80,
              status: "applied",
            },
          ],
        });
      }
      if (u.pathname === "/api/user/exchange" && method === "POST") {
        postCalled = true;
      }
      throw new Error(`Unexpected ${method} ${urlStr}`);
    },
  });

  let persisted = {
    id: "public-ai",
    points: 8,
    units: 80,
    requestId: "req-existing-123",
    expectedUserId: "u-1",
    createdAt: Date.now() - 5_000,
  };
  const step = await runExchangeStep({
    client,
    pendingExchange: persisted,
    onSavePending: async (p) => {
      persisted = p;
    },
  });

  assert.equal(postCalled, false);
  assert.equal(persisted, null);
  assert.equal(step.status, "applied");
  assert.equal(step.points, 8);
  assert.equal(step.units, 80);
});

test("entry module exports ONLY the plugin factory so Agent2API compat loader never invokes helper functions", () => {
  const fnExports = Object.entries(indexModule)
    .filter(([, value]) => typeof value === "function")
    .map(([name]) => name)
    .sort();
  assert.deepEqual(fnExports, ["Zx12Plugin", "default"]);
  assert.equal(indexModule.Zx12Plugin, indexModule.default);
});

test("24h public-ledger magpie-auto token auto-rotation deletes expired token and mints fresh sk- key", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  let deletedIds = [];
  let createdBodies = [];
  let tokens = [
    {
      id: 101,
      name: "magpie-auto",
      status: 1,
      expired_time: nowSec - 60, // expired!
      unlimited_quota: true,
      bound_pool_id: 0,
    },
  ];

  const mockFetch = async (urlStr, init = {}) => {
    const u = new URL(urlStr);
    const method = (init.method || "GET").toUpperCase();
    if (u.pathname === "/api/status") {
      return jsonResp({ success: true, data: { platform_ledger: "public", quota_per_unit: 500_000 } });
    }
    if (u.pathname === "/api/user/self") {
      return jsonResp({ success: true, data: { id: 9, username: "rotator", role: 1, quota: 1_000_000, used_quota: 0 } });
    }
    if (u.pathname === "/api/token" && method === "GET") {
      return jsonResp({ success: true, data: tokens });
    }
    if (u.pathname === "/api/token/101" && method === "DELETE") {
      deletedIds.push(101);
      tokens = [];
      return jsonResp({ success: true });
    }
    if (u.pathname === "/api/token/" && method === "POST") {
      const body = JSON.parse(init.body);
      createdBodies.push(body);
      tokens = [
        {
          id: 202,
          name: "magpie-auto",
          status: 1,
          expired_time: nowSec + 86_400,
          unlimited_quota: true,
          bound_pool_id: 0,
        },
      ];
      return jsonResp({ success: true });
    }
    if (u.pathname === "/api/token/202/key" && method === "POST") {
      return jsonResp({ success: true, data: { key: "fresh24hkeyabcdef" } });
    }
    throw new Error(`Unexpected ${method} ${urlStr}`);
  };

  let persisted = null;
  const plugin = await Zx12Plugin(
    { client: { auth: { async set({ body }) { persisted = body; } } } },
    { fetch: mockFetch, skipModelsDev: true }
  );
  const rotated = await plugin.auth.action(
    async () => ({ accessToken: "pat_ok", metadata: { userId: "9" } }),
    null,
    { id: "rotate-api-key" }
  );

  assert.match(rotated.message, /已同步有效模型密钥/);
  assert.deepEqual(deletedIds, [101]);
  assert.equal(createdBodies.length, 1);
  assert.equal(createdBodies[0].expired_time, 0); // public ordinary user passes 0 -> server sets +24h
  assert.equal(createdBodies[0].unlimited_quota, true);
  assert.equal(persisted.key, "sk-fresh24hkeyabcdef");
  assert.equal(persisted.primaryExpiry, nowSec + 86_400);
});

test("stale route pool (线路组已停用或不存在) automatically switches to dynamic routing and retries request", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  let putBodies = [];
  let createdDynamic = false;
  let tokens = [
    {
      id: 901,
      name: "old-bound-key",
      status: 1,
      expired_time: nowSec + 72_000,
      unlimited_quota: true,
      bound_pool_id: 99, // disabled / deleted pool!
    },
  ];
  let responsesCalls = 0;

  const mockFetch = async (input, init = {}) => {
    const reqUrl = input instanceof Request ? input.url : String(input);
    const u = new URL(reqUrl);
    const method = (init.method || (input instanceof Request ? input.method : "GET")).toUpperCase();

    if (u.pathname === "/api/status") {
      return jsonResp({ success: true, data: { platform_ledger: "public", quota_per_unit: 500_000 } });
    }
    if (u.pathname === "/api/user/self") {
      return jsonResp({ success: true, data: { id: 7, username: "pooluser", role: 1, quota: 5_000_000, used_quota: 0 } });
    }
    if (u.pathname === "/api/user/self/groups") {
      return jsonResp({
        success: true,
        data: { groups: { active_pool: { Id: 5, Code: "active_pool", DisplayName: "主力线路", Ratio: 1 } } },
      });
    }
    if (u.pathname === "/api/token" && method === "GET") {
      return jsonResp({ success: true, data: tokens });
    }
    if (u.pathname === "/api/token/" && method === "POST") {
      const body = JSON.parse(init.body);
      assert.equal(body.bound_pool_id, 0);
      createdDynamic = true;
      tokens.push({
        id: 902,
        name: "magpie-auto",
        status: 1,
        expired_time: nowSec + 86_400,
        unlimited_quota: true,
        bound_pool_id: 0,
      });
      return jsonResp({ success: true });
    }
    if (u.pathname === "/api/token" && method === "PUT") {
      putBodies.push(JSON.parse(init.body));
      tokens[0].bound_pool_id = 0;
      return jsonResp({ success: true });
    }
    if (u.pathname === "/api/token/902/key" && method === "POST") {
      return jsonResp({ success: true, data: { key: "dynamic902ok" } });
    }
    if (u.pathname === "/v1/responses" && method === "POST") {
      responsesCalls += 1;
      const auth = new Headers(init.headers).get("authorization") || "";
      if (auth === "Bearer sk-stale901") {
        return jsonResp(
          { error: { message: "该令牌绑定的线路组已停用或不存在，请重新选择线路组", type: "one_api_error" } },
          { status: 503 }
        );
      }
      assert.equal(auth, "Bearer sk-dynamic902ok");
      return jsonResp({ id: "resp_healed", output: [] });
    }
    throw new Error(`Unexpected ${method} ${reqUrl}`);
  };

  let authState = {
    accessToken: "pat_ok",
    key: "sk-stale901",
    access: "sk-stale901",
    metadata: { userId: "7" },
  };

  const plugin = await Zx12Plugin(
    { client: { auth: { async set({ body }) { authState = body; } } } },
    { fetch: mockFetch, skipModelsDev: true }
  );
  const loaded = await plugin.auth.loader(async () => authState);
  const resp = await loaded.fetch("https://api.12zx.net/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-6.1-sol", input: "hello" }),
  });

  assert.equal(resp.status, 200);
  const body = await resp.json();
  assert.equal(body.id, "resp_healed");
  assert.equal(responsesCalls, 2);
  assert.equal(createdDynamic, true);
  assert.equal(putBodies.length, 0);
  assert.equal(authState.key, "sk-dynamic902ok");
});

test("Agent2API plugin integration: authorize, models, usage windows, checkin, and loader fetch rotation", async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  let storedAuth = null;
  let chatAuthHeader = "";

  const mockFetch = async (input, init = {}) => {
    const reqUrl = input instanceof Request ? input.url : String(input);
    const u = new URL(reqUrl);
    const method = (init.method || (input instanceof Request ? input.method : "GET")).toUpperCase();

    if (u.origin === "https://api.12zx.net") {
      if (u.pathname === "/api/status") {
        return jsonResp({
          success: true,
          data: { quota_per_unit: 500_000, platform_ledger: "public" },
        });
      }
      if (u.pathname === "/api/pricing/models") {
        return jsonResp({
          success: true,
          data: [
            {
              model_name: "claude-opus-4-6",
              type: "tokens",
              billing_mode: "token",
              capabilities: ["chat", "vision_input"],
              input_price: 5,
              output_price: 25,
              cache_read_price: 0.5,
              cache_write_price: 6.25,
            },
            {
              model_name: "gpt-6.1-sol",
              type: "tokens",
              billing_mode: "token",
              capabilities: ["chat", "vision_input"],
              input_price: 2,
              output_price: 10,
            },
            {
              model_name: "gemini-3.1-pro",
              type: "tokens",
              billing_mode: "token",
              capabilities: ["chat", "vision_input"],
              input_price: 2,
              output_price: 12,
            },
            {
              model_name: "text-embedding-3-large",
              type: "embedding",
              billing_mode: "token",
              capabilities: ["embedding"],
              input_price: 0.13,
              output_price: 0,
            },
          ],
        });
      }
      if (u.pathname === "/api/user/self") {
        return jsonResp({
          success: true,
          data: { id: 88, username: "zxtester", role: 1, quota: 80_000_000, used_quota: 20_000_000 },
        });
      }
      if (u.pathname === "/api/user/self/groups") {
        return jsonResp({
          success: true,
          data: {
            groups: {
              default: { Id: 0, Code: "default", DisplayName: "默认公益池", Ratio: 1 },
            },
          },
        });
      }
      if (u.pathname === "/api/user/models") {
        return jsonResp({
          success: true,
          data: { models: ["claude-opus-4-6", "gpt-6.1-sol", "gemini-3.1-pro", "text-embedding-3-large"] },
        });
      }
      if (u.pathname === "/api/token") {
        return jsonResp({
          success: true,
          data: [
            {
              id: 501,
              name: "magpie-auto",
              status: 1,
              expired_time: nowSec + 72_000,
              unlimited_quota: true,
              bound_pool_id: 0,
            },
          ],
        });
      }
      if (u.pathname === "/api/token/501/key" && method === "POST") {
        return jsonResp({ success: true, data: { key: "livekey501xyz" } });
      }
      if (u.pathname === "/api/user/growth-center") {
        return jsonResp({
          success: true,
          data: {
            available_points: 0,
            daily_earned: 15,
            growth_level: 3,
            checkin: { checked_in_today: true, consecutive_days: 12 },
            tasks: [{ id: "first_login", completed: true, reward: 5 }],
          },
        });
      }
      if (u.pathname === "/v1/responses" && method === "POST") {
        const h = new Headers(init.headers);
        chatAuthHeader = h.get("authorization") || "";
        return jsonResp({ id: "resp_1", output: [] });
      }
      if (u.pathname === "/v1/messages" && method === "POST") {
        const h = new Headers(init.headers);
        assert.equal(h.get("x-api-key"), "sk-livekey501xyz");
        assert.equal(h.get("anthropic-version"), "2023-06-01");
        return jsonResp({ id: "msg_1", content: [] });
      }
      if (u.pathname === "/v1beta/models/gemini-3.1-pro:streamGenerateContent" && method === "POST") {
        const h = new Headers(init.headers);
        assert.equal(h.get("x-goog-api-key"), "sk-livekey501xyz");
        return jsonResp({ candidates: [] });
      }
    }

    if (u.origin === "https://www.12zx.net") {
      if (u.pathname === "/api/auth/user") {
        return jsonResp({ id: "main-88", username: "zxtester" });
      }
      if (u.pathname === "/api/user/exchange" && method === "GET") {
        return jsonResp({
          account: { userId: "main-88", available: 0, earnedToday: 15, level: 3 },
          offers: [{ id: "public-ai", enabled: true, online: true, linked: true, rate: 10, maxPoints: 500 }],
          orders: [],
        });
      }
    }

    throw new Error(`Unhandled ${method} ${reqUrl}`);
  };

  const plugin = await Zx12Plugin(
    {
      client: {
        auth: {
          async set({ body }) {
            storedAuth = body;
          },
        },
      },
    },
    {
      fetch: mockFetch,
      skipModelsDev: true,
    }
  );

  assert.equal(plugin.provider.id, "12zx");
  assert.ok(plugin.auth.icon.startsWith("data:image/png;base64,"));

  const cfg = {};
  await plugin.config(cfg);
  assert.equal(cfg.provider["12zx"].name, "12ZX");
  assert.equal(cfg.provider["12zx"].api, "https://api.12zx.net/v1");

  // Manual dual-site login
  const manualMethod = plugin.auth.methods[1];
  const authRes = await manualMethod.authorize({
    mainCookie: "__Secure-next-auth.session-token=main_sess_88",
    apiTokenOrCookie: "access_tok_88",
  });
  assert.equal(authRes.type, "success");
  assert.equal(authRes.key, "sk-livekey501xyz");
  storedAuth = authRes;

  const getAuth = async () => storedAuth;

  // Models catalog filters non-chat embeddings, assigns native protocols (since /v1/chat/completions is disabled on 12ZX)
  const catalog = await plugin.provider.models(cfg.provider["12zx"], { auth: storedAuth });
  assert.ok(catalog["claude-opus-4-6"]);
  assert.equal(catalog["claude-opus-4-6"].api.npm, "@ai-sdk/anthropic");
  assert.equal(catalog["claude-opus-4-6"].api.url, "https://api.12zx.net/v1");
  assert.equal(catalog["gpt-6.1-sol"].api.npm, "@ai-sdk/openai");
  assert.equal(catalog["gpt-6.1-sol"].api.url, "https://api.12zx.net/v1");
  assert.equal(catalog["gemini-3.1-pro"].api.npm, "@ai-sdk/google");
  assert.equal(catalog["gemini-3.1-pro"].api.url, "https://api.12zx.net/v1beta");
  assert.deepEqual(catalog["claude-opus-4-6"].provider, {
    npm: "@ai-sdk/anthropic",
    api: "https://api.12zx.net/v1",
  });
  assert.deepEqual(catalog["gemini-3.1-pro"].provider, {
    npm: "@ai-sdk/google",
    api: "https://api.12zx.net/v1beta",
  });
  assert.deepEqual(catalog["gpt-6.1-sol"].provider, {
    npm: "@ai-sdk/openai",
    api: "https://api.12zx.net/v1",
  });
  assert.equal(cfg.provider["12zx"].models["claude-opus-4-6"].provider.npm, "@ai-sdk/anthropic");
  assert.equal(cfg.provider["12zx"].models["gemini-3.1-pro"].provider.npm, "@ai-sdk/google");
  assert.equal(cfg.provider["12zx"].models["gemini-3.1-pro"].provider.api, "https://api.12zx.net/v1beta");
  assert.equal(cfg.provider["12zx"].models["gpt-5.4"].provider.npm, "@ai-sdk/openai");
  assert.equal(catalog["text-embedding-3-large"], undefined);
  assert.equal(catalog["claude-opus-4-6"].cost.input, 5);
  assert.equal(catalog["claude-opus-4-6"].cost.output, 25);
  assert.deepEqual(catalog["claude-opus-4-6"].modalities.input, ["text", "image"]);
  assert.equal(isChatCapableModel("text-embedding-3-large", { type: "embedding" }), false);

  // Agent2API usage windows check
  const usageReport = await plugin.auth.usage(getAuth);
  assert.equal(usageReport.user, "zxtester");
  assert.equal(usageReport.balance, "160.00 USD");
  assert.equal(usageReport.windows.length, 3);
  assert.equal(usageReport.windows[0].name, "账户额度");
  assert.equal(usageReport.windows[0].balance, 160);
  assert.equal(usageReport.windows[0].amount, 40);
  assert.equal(usageReport.windows[1].name, "算力与兑换");
  assert.equal(usageReport.windows[1].aside, true);
  assert.equal(usageReport.windows[2].name, "每日任务");
  assert.equal(usageReport.windows[2].aside, true);
  assert.match(usageReport.windows[2].display, /连签12天/);

  // Loader routes Responses, Anthropic Messages, and Gemini Native with proper auth headers
  const loaded = await plugin.auth.loader(getAuth);
  await loaded.fetch("https://api.12zx.net/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-6.1-sol", input: "hi" }),
  });
  assert.equal(chatAuthHeader, "Bearer sk-livekey501xyz");

  await loaded.fetch("https://api.12zx.net/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-opus-4-6", messages: [{ role: "user", content: "hi" }] }),
  });
  await loaded.fetch("https://api.12zx.net/v1beta/models/gemini-3.1-pro:streamGenerateContent?alt=sse", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ contents: [{ parts: [{ text: "hi" }] }] }),
  });

  // Agent2API optionDefinitions contract: every auth.options[].key must match /^[a-z0-9_-]{1,40}$/
  const OPTION_KEY_RE = /^[a-z0-9_-]{1,40}$/;
  assert.ok(Array.isArray(plugin.auth.options) && plugin.auth.options.length === 3);
  for (const opt of plugin.auth.options) {
    assert.match(opt.key, OPTION_KEY_RE, `option key "${opt.key}" must be lowercase snake/kebab case`);
    assert.ok(typeof opt.label === "string" && opt.label.length > 0 && opt.label.length <= 60);
    assert.equal(opt.default, true);
  }
});

test("loader resolves Gemini pool keys from URL model id and rewrites /v1/models to /v1beta/models", async () => {
  const seen = [];
  const mockFetch = async (input, init = {}) => {
    const urlStr = input instanceof Request ? input.url : String(input);
    const u = new URL(urlStr);
    const h = new Headers(init.headers);
    seen.push({
      url: u,
      method: init.method,
      headers: h,
      body: init.body,
    });
    return jsonResp({ candidates: [{ content: { parts: [{ text: "ok" }] } }] });
  };

  const storedAuth = {
    type: "api",
    key: "sk-primary-default",
    access: "sk-primary-default",
    metadata: {
      userId: "zx-pool-test",
      modelPoolMap: {
        "gemini-3.1-pro": "11",
        "google/gemini-3-flash": "12",
      },
      byPoolId: {
        "11": "sk-pool-11-gemini",
        "12": "sk-pool-12-google",
      },
    },
  };

  const plugin = await Zx12Plugin(
    { client: { auth: { async set() {} } } },
    { fetch: mockFetch, skipModelsDev: true }
  );
  const loaded = await plugin.auth.loader(async () => storedAuth);

  assert.ok(!("baseURL" in loaded), "loader must omit baseURL so per-model api.url takes effect");
  assert.equal(loaded.apiKey, "sk-primary-default");

  // 1. Native Gemini body has no `model`; pool key must come from URL model id.
  await loaded.fetch("https://api.12zx.net/v1beta/models/gemini-3.1-pro:streamGenerateContent?alt=sse", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer caller-key" },
    body: JSON.stringify({ contents: [{ parts: [{ text: "hello" }] }] }),
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url.pathname, "/v1beta/models/gemini-3.1-pro:streamGenerateContent");
  assert.equal(seen[0].url.searchParams.get("alt"), "sse");
  assert.equal(seen[0].headers.get("x-goog-api-key"), "sk-pool-11-gemini");
  assert.equal(seen[0].headers.get("accept"), "text/event-stream");
  assert.equal(seen[0].headers.get("authorization"), null);

  // 2. Fallback rewrite from /v1/models/... to /v1beta/models/... even when target is a Request object.
  const req = new Request("https://api.12zx.net/v1/models/gemini-3.1-pro:generateContent", {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": "caller-key" },
    body: JSON.stringify({ contents: [{ parts: [{ text: "via Request" }] }] }),
  });
  await loaded.fetch(req);
  assert.equal(seen.length, 2);
  assert.equal(seen[1].url.pathname, "/v1beta/models/gemini-3.1-pro:generateContent");
  assert.equal(seen[1].method, "POST");
  assert.equal(seen[1].headers.get("x-goog-api-key"), "sk-pool-11-gemini");
  assert.equal(seen[1].headers.get("authorization"), null);

  // 3. Model id with a slash (namespace/model) and body without model still resolves pool.
  await loaded.fetch("https://api.12zx.net/v1/models/google/gemini-3-flash:countTokens", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ contents: [] }),
  });
  assert.equal(seen[2].url.pathname, "/v1beta/models/google/gemini-3-flash:countTokens");
  assert.equal(seen[2].headers.get("x-goog-api-key"), "sk-pool-12-google");

  // 4. Anthropic requests without /v1 are normalized to /v1/messages and still keep Anthropic headers.
  await loaded.fetch("https://api.12zx.net/messages", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-sonnet-4-6", messages: [] }),
  });
  assert.equal(seen[3].url.pathname, "/v1/messages");
  assert.equal(seen[3].headers.get("x-api-key"), "sk-primary-default");
  assert.equal(seen[3].headers.get("anthropic-version"), "2023-06-01");
});

test("Magpie URL join rule with omitted loader.baseURL lands on family-specific endpoints", () => {
  const catalog = buildModelCatalog({
    pricingList: PRICING_FALLBACK,
    allowedModelIds: ["claude-sonnet-4-6", "gemini-3.1-pro", "gpt-5.4"],
    v1Base: "https://api.12zx.net/v1",
  });
  const providerApi = "https://api.12zx.net/v1";

  const anthropicUrl = resolveMagpiePluginUrl({
    model: catalog["claude-sonnet-4-6"],
    providerApi,
    loaderBaseURL: "",
    rest: "/v1/messages",
  });
  assert.equal(anthropicUrl, "https://api.12zx.net/v1/messages");

  const openaiUrl = resolveMagpiePluginUrl({
    model: catalog["gpt-5.4"],
    providerApi,
    loaderBaseURL: "",
    rest: "/v1/responses",
  });
  assert.equal(openaiUrl, "https://api.12zx.net/v1/responses");

  const googleUrl = resolveMagpiePluginUrl({
    model: catalog["gemini-3.1-pro"],
    providerApi,
    loaderBaseURL: "",
    rest: "/models/gemini-3.1-pro:streamGenerateContent?alt=sse",
  });
  assert.equal(googleUrl, "https://api.12zx.net/v1beta/models/gemini-3.1-pro:streamGenerateContent?alt=sse");

  // Regression check: with the old loader baseURL (/v1), Google path would wrongly become /v1/models/...
  const wrongIfLoaderBaseSet = resolveMagpiePluginUrl({
    model: catalog["gemini-3.1-pro"],
    providerApi,
    loaderBaseURL: "https://api.12zx.net/v1",
    rest: "/models/gemini-3.1-pro:streamGenerateContent?alt=sse",
  });
  assert.equal(wrongIfLoaderBaseSet, "https://api.12zx.net/v1/models/gemini-3.1-pro:streamGenerateContent?alt=sse");
});
