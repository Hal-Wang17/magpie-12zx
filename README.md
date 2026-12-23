# magpie-12zx

<p align="center">
  <img src="./assets/logo.png" width="96" height="96" alt="12ZX Logo" />
</p>

**12ZX（`https://api.12zx.net` + `https://www.12zx.net`）** 的 Magpie / Agent2API 供应商插件（兼容 Bun 脚本插件运行时）。

## 核心特性

1. **双站统一登录与无感续期**
   - **浏览器网页登录（推荐）**：打开本地 Chrome / Edge 进入 `https://api.12zx.net/login`，使用 12ZX 统一登录后一次性自动捕获 `www.12zx.net` 主站 Cookie 与 `api.12zx.net` 中转站会话（全程由用户在真实浏览器内登录，不自动破解任何验证码）。
   - **双站会话 / 访问令牌登录**：支持粘贴 `www.12zx.net` Cookie（可自动通过 OIDC 统一登录同步到 `api.12zx.net`）及 `api.12zx.net` 访问令牌 / Cookie。
   - **24 小时令牌自动轮换**：针对 12ZX 公益站普通用户 `sk-` 令牌 24 小时有效期与最多 3 个启用令牌规则，自动清理已过期的 `magpie-auto` 令牌并在后台创建新令牌，避免每 24 小时手动换 Key。

2. **自动完成每日任务并兑换算力为中转站余额**
   - **每日首次登录（`first_login`）**：自动检查主站会话并执行静默 OIDC 统一登录握手（`/api/oauth/state` → `www.12zx.net/oauth/authorize` → `api.12zx.net/api/oauth/oidc`），自动触发「每日首次登录」算力奖励。
   - **每日签到（`daily_login`）**：自动查询成长中心状态并调用 `/api/user/checkin`（支持主站 `/api/users/me/checkin` 兜底）领取每日签到算力与经验。
   - **算力自动兑入中转站余额（`https://www.12zx.net/products/exchange`）**：自动查询主站兑换中心 `public-ai`（默认 `1 算力 = $10.00` AI 代币），带持久化 `requestId` 幂等保护，将可用算力自动兑换为 `https://api.12zx.net` 账户余额。

3. **Agent2API 账号页余额列状态透出与模型目录补全**
   - 在 Agent2API 账号页 `余额` 列同时展示：`中转站余额`、`算力与兑换`（含剩余算力与最近兑换结果）、`每日任务`（首登状态、连签天数、会员等级）。
   - 自动拉取 `/api/pricing/models` 真实输入/输出/缓存倍率价格并结合 `models.dev` 补全上下文窗口、视觉输入与推理标记，自动过滤非对话模型。
   - 按模型家族分流原生协议（上游已关闭 `/v1/chat/completions`）：Claude 走 `@ai-sdk/anthropic`（`/v1/messages`），Gemini 走 `@ai-sdk/google`（`/v1beta/models/...`），其余走 `@ai-sdk/openai`（`/v1/responses`）；loader 不写死 `baseURL`，由各模型 `api.url` 生效。

## 在 Agent2API 中安装

- 社区/GitHub 来源：
  ```text
  github:Hal-Wang17/magpie-12zx
  ```
- 若遇到社区来源限流（HTTP 429），可使用具体 40 位 Commit SHA 链接并选择 **「按兼容脚本插件（Bun 运行时）」** 安装。

## 本地测试

```bash
npm test
```

## License

MIT
