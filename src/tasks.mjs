import crypto from "node:crypto";
import { QUOTA_PER_USD, quotaToUsd } from "./client.mjs";

const BEIJING_OFFSET_MS = 8 * 3600 * 1000;
const STALE_PENDING_MS = 24 * 3600 * 1000;
const RETRY_ON_FAILURE_MS = 15 * 60 * 1000;
const MIN_ROLLING_HOLD_MS = 60 * 1000;
const DEFINITIVE_ERROR_STATUSES = new Set([400, 401, 403, 409, 422]);

export function beijingDateKey(nowMs = Date.now()) {
  const shifted = new Date(nowMs + BEIJING_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function nextBeijingMidnightMs(nowMs = Date.now()) {
  const shifted = new Date(nowMs + BEIJING_OFFSET_MS);
  const nextUtcMidnightShifted = Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate() + 1,
    0,
    0,
    10
  );
  return Math.max(nowMs + MIN_ROLLING_HOLD_MS, nextUtcMidnightShifted - BEIJING_OFFSET_MS);
}

function isAlreadyCheckedInError(err) {
  const msg = String(err?.message || "").toLowerCase();
  return (
    err?.status === 409 ||
    msg.includes("已签到") ||
    msg.includes("已经签到") ||
    msg.includes("重复签到") ||
    msg.includes("already checked") ||
    msg.includes("already signed")
  );
}

function findTask(growth, taskId) {
  const tasks = Array.isArray(growth?.tasks) ? growth.tasks : [];
  return tasks.find((t) => t?.id === taskId) || null;
}

export async function runExchangeStep({
  client,
  pendingExchange = null,
  onSavePending = async () => {},
  nowMs = Date.now(),
} = {}) {
  const session = client.getSession();
  if (!session.mainCookie) {
    return {
      attempted: false,
      status: "skipped_no_main_cookie",
      points: 0,
      units: 0,
      availableAfter: null,
      message: "未配置主站 Cookie，跳过算力兑余额",
    };
  }

  let overview;
  try {
    overview = await client.exchangeOverview(1);
  } catch (err) {
    return {
      attempted: false,
      status: "overview_failed",
      points: 0,
      units: 0,
      availableAfter: null,
      error: err?.message || String(err),
      message: `读取主站兑换中心失败：${err?.message || err}`,
    };
  }

  const account = overview?.account || null;
  const offers = Array.isArray(overview?.offers) ? overview.offers : [];
  const orders = Array.isArray(overview?.orders) ? overview.orders : [];
  const offer = offers.find((o) => o?.id === "public-ai") || null;

  if (!account?.userId) {
    return {
      attempted: false,
      status: "unauthenticated",
      points: 0,
      units: 0,
      availableAfter: null,
      overview,
      message: "主站兑换中心未识别到登录态，请重新网页登录同步主站 Cookie",
    };
  }

  let activePending = pendingExchange && typeof pendingExchange === "object" ? { ...pendingExchange } : null;

  // 1. Reconcile any persisted pendingExchange before creating a new order
  if (activePending?.requestId) {
    const isExpired =
      activePending.expectedUserId !== String(account.userId) ||
      nowMs - Number(activePending.createdAt || 0) > STALE_PENDING_MS;

    if (isExpired) {
      activePending = null;
      await onSavePending(null);
    } else {
      const matched = orders.find((o) => o?.requestId === activePending.requestId);
      if (matched) {
        if (matched.status === "applied") {
          const appliedPts = Number(matched.points || activePending.points || 0);
          const appliedUnits = Number(matched.units || activePending.units || 0);
          await onSavePending(null);
          const availNow = Math.floor(Number(account.available || 0));
          if (availNow < 1) {
            return {
              attempted: true,
              status: "applied",
              points: appliedPts,
              units: appliedUnits,
              availableAfter: availNow,
              overview,
              message: `前序兑换单已入账：-${appliedPts} 算力 → +$${appliedUnits.toFixed(2)}`,
            };
          }
          activePending = null;
        } else if (matched.status === "refunded") {
          activePending = null;
          await onSavePending(null);
        } else if (matched.status === "pending") {
          return {
            attempted: false,
            status: "pending",
            points: Number(matched.points || activePending.points || 0),
            units: Number(matched.units || activePending.units || 0),
            availableAfter: Math.floor(Number(account.available || 0)),
            overview,
            message: `存在处理中算力兑换单（${matched.points || activePending.points} 算力）`,
          };
        }
      }
    }
  }

  const availableInt = Math.floor(Number(account.available || 0));
  if (!offer) {
    return {
      attempted: false,
      status: "offer_missing",
      points: 0,
      units: 0,
      availableAfter: availableInt,
      overview,
      message: "主站兑换中心未找到公益 AI 中转站（public-ai）兑换项",
    };
  }

  if (offer.pending) {
    return {
      attempted: false,
      status: "pending",
      points: 0,
      units: 0,
      availableAfter: availableInt,
      overview,
      message: "当前已有处理中兑换订单，等待入账确认",
    };
  }

  if (offer.enabled === false || offer.online === false) {
    return {
      attempted: false,
      status: "offer_offline",
      points: 0,
      units: 0,
      availableAfter: availableInt,
      overview,
      message: offer.statusText || "公益中转站兑换通道当前维护或离线",
    };
  }

  if (offer.linked === false) {
    return {
      attempted: false,
      status: "not_linked",
      points: 0,
      units: 0,
      availableAfter: availableInt,
      overview,
      message: "主站账号尚未绑定公益中转站，请先通过统一登录进入 api.12zx.net",
    };
  }

  const userLevel = Number(account.level ?? 1);
  const minLevel = Number(offer.minLevel ?? 1);
  if (userLevel < minLevel) {
    return {
      attempted: false,
      status: "level_insufficient",
      points: 0,
      units: 0,
      availableAfter: availableInt,
      overview,
      message: `主站等级 Lv.${userLevel} 未达兑换要求（需 Lv.${minLevel}）`,
    };
  }

  const maxOfferPoints =
    offer.maxPoints !== undefined && offer.maxPoints !== null
      ? Math.floor(Number(offer.maxPoints))
      : availableInt;
  const rate = Math.max(1, Math.floor(Number(offer.rate || 10)));

  if (availableInt < 1 || maxOfferPoints < 1) {
    return {
      attempted: false,
      status: "no_points",
      points: 0,
      units: 0,
      availableAfter: availableInt,
      overview,
      rate,
      message: availableInt < 1 ? "当前可用算力为 0" : "今日可兑换算力上限已满",
    };
  }

  let points = Math.min(availableInt, maxOfferPoints, 1_000_000);
  let units = points * rate;
  let requestId = crypto.randomUUID();

  if (
    activePending?.requestId &&
    activePending.expectedUserId === String(account.userId) &&
    Number.isInteger(activePending.points) &&
    activePending.points >= 1 &&
    activePending.points <= points &&
    activePending.units === activePending.points * rate
  ) {
    points = activePending.points;
    units = activePending.units;
    requestId = activePending.requestId;
  }

  const nextPending = {
    id: "public-ai",
    points,
    units,
    requestId,
    expectedUserId: String(account.userId),
    createdAt: activePending?.createdAt || nowMs,
  };
  await onSavePending(nextPending);

  try {
    const res = await client.exchangeRedeem({
      points,
      units,
      requestId,
      expectedUserId: String(account.userId),
    });
    const orderStatus = String(res?.status || "applied");
    const redeemedPoints = Number(res?.points ?? points);
    const redeemedUnits = Number(res?.units ?? units);

    if (orderStatus === "applied" || orderStatus === "refunded") {
      await onSavePending(null);
    }

    if (orderStatus === "refunded") {
      return {
        attempted: true,
        status: "refunded",
        points: 0,
        units: 0,
        availableAfter: availableInt,
        overview,
        rate,
        message: "算力兑换单已退回（算力已返还主站账户）",
      };
    }

    const remainingAfter = Math.max(0, availableInt - redeemedPoints);
    return {
      attempted: true,
      status: orderStatus,
      points: redeemedPoints,
      units: redeemedUnits,
      availableAfter: remainingAfter,
      overview,
      rate,
      requestId: res?.requestId || requestId,
      message:
        orderStatus === "pending"
          ? `已提交 ${redeemedPoints} 算力兑换单（预计 +$${redeemedUnits.toFixed(2)}）`
          : `兑换 ${redeemedPoints} 算力 → +$${redeemedUnits.toFixed(2)}`,
    };
  } catch (err) {
    if (DEFINITIVE_ERROR_STATUSES.has(err?.status)) {
      await onSavePending(null);
    }
    return {
      attempted: true,
      status: "failed",
      points: 0,
      units: 0,
      availableAfter: availableInt,
      overview,
      rate,
      error: err?.message || String(err),
      message: `算力兑换失败（${err?.message || err}）`,
    };
  }
}

export async function runDailyTasksAndExchange({
  client,
  autoExchangeToBalance = true,
  pendingExchange = null,
  onSavePending = async () => {},
  quotaPerUnit = QUOTA_PER_USD,
  nowMs = Date.now(),
} = {}) {
  const actions = [];
  const warnings = [];
  let newlyCompletedFirstLogin = false;
  let newlyCheckedIn = false;
  let awardedFirstLoginPoints = 0;
  let awardedCheckinPoints = 0;

  let beforeSelf = await client.apiSelf({ allowOidcRetry: false }).catch(() => null);
  let growth = beforeSelf ? await client.growthCenter(1).catch(() => null) : null;

  // Step 1: 每日首次登录 (first_login) — main site auth touch + unified OIDC sign-in
  const hasMainCookie = Boolean(client.getSession().mainCookie);
  if (hasMainCookie) {
    const mainUser = await client.mainAuthUser().catch((err) => {
      warnings.push(`主站会话检查失败（${err?.message || err}）`);
      return null;
    });

    const firstLoginBefore = findTask(growth, "first_login");
    const needOidc = !beforeSelf || !firstLoginBefore?.completed;

    if (mainUser && needOidc) {
      let preOidcPoints = growth ? Number(growth.available_points ?? 0) : null;
      if (preOidcPoints === null) {
        const preEx = await client.exchangeOverview(1).catch(() => null);
        if (preEx?.account && preEx.account.available !== undefined) {
          preOidcPoints = Number(preEx.account.available);
        }
      }

      const oidc = await client.silentOidcLogin().catch((err) => ({
        ok: false,
        reason: err?.message || String(err),
      }));
      if (oidc?.ok) {
        if (!beforeSelf) {
          beforeSelf = await client.apiSelf({ allowOidcRetry: false }).catch(() => null);
        }
        const refreshedGrowth = await client.growthCenter(1).catch(() => null);
        if (refreshedGrowth) {
          const firstLoginAfter = findTask(refreshedGrowth, "first_login");
          const postOidcPoints = Number(refreshedGrowth.available_points ?? 0);
          const transitionedFromIncomplete = Boolean(growth && !firstLoginBefore?.completed && firstLoginAfter?.completed);
          const gainedPointsDuringOidc =
            !growth &&
            Boolean(firstLoginAfter?.completed) &&
            (preOidcPoints === null || postOidcPoints > preOidcPoints);

          if (transitionedFromIncomplete || gainedPointsDuringOidc) {
            newlyCompletedFirstLogin = true;
            awardedFirstLoginPoints =
              preOidcPoints !== null && postOidcPoints > preOidcPoints
                ? postOidcPoints - preOidcPoints
                : Number(firstLoginAfter.reward || 0);
            actions.push(
              awardedFirstLoginPoints > 0
                ? `每日首登 +${awardedFirstLoginPoints} 算力`
                : "每日首登已完成"
            );
          }
          growth = refreshedGrowth;
        }
      }
    }
  } else if (growth) {
    const firstLoginBefore = findTask(growth, "first_login");
    if (!firstLoginBefore?.completed) {
      warnings.push("未提供主站 Cookie，无法自动完成「每日首次登录」");
    }
  }

  // Step 2: 每日签到 (daily_login)
  let checkedInToday = Boolean(growth?.checkin?.checked_in_today);
  let streak = Number(growth?.checkin?.consecutive_days || 0);

  if (!growth && beforeSelf) {
    const st = await client.apiCheckinStatus().catch(() => null);
    if (st) {
      checkedInToday = Boolean(st.checked_in_today);
      streak = Number(st.consecutive_days || streak || 0);
    }
  }

  if (!checkedInToday) {
    let claimed = false;
    if (beforeSelf || client.getSession().apiCookie || client.getSession().accessToken) {
      try {
        const res = await client.apiCheckinClaim();
        claimed = true;
        newlyCheckedIn = true;
        awardedCheckinPoints = Number(res?.awarded_points || 0);
        actions.push(
          awardedCheckinPoints > 0
            ? `每日签到 +${awardedCheckinPoints} 算力`
            : "每日签到成功"
        );
      } catch (err) {
        if (isAlreadyCheckedInError(err)) {
          claimed = true;
          checkedInToday = true;
        } else if (!hasMainCookie) {
          warnings.push(`签到失败（${err?.message || err}）`);
        }
      }
    }

    if (!claimed && hasMainCookie) {
      try {
        const mainRes = await client.mainCheckinClaim();
        claimed = true;
        newlyCheckedIn = true;
        const pts = Number(mainRes?.awarded_points ?? mainRes?.points_awarded ?? 0);
        awardedCheckinPoints = pts;
        actions.push(pts > 0 ? `主站签到 +${pts} 算力` : "主站签到成功");
      } catch (err) {
        if (isAlreadyCheckedInError(err)) {
          checkedInToday = true;
        } else {
          warnings.push(`主站签到失败（${err?.message || err}）`);
        }
      }
    }
  }

  if (beforeSelf || client.getSession().apiCookie || client.getSession().accessToken) {
    const postCheckinGrowth = await client.growthCenter(1).catch(() => null);
    if (postCheckinGrowth) {
      growth = postCheckinGrowth;
      checkedInToday = Boolean(postCheckinGrowth?.checkin?.checked_in_today ?? checkedInToday);
      streak = Number(postCheckinGrowth?.checkin?.consecutive_days || streak || 0);
    }
  }

  // Step 3: 自动将算力兑换为中转站余额 (www.12zx.net/products/exchange -> public-ai)
  let exchangeResult = null;
  if (autoExchangeToBalance) {
    exchangeResult = await runExchangeStep({
      client,
      pendingExchange,
      onSavePending,
      nowMs,
    });
    if (exchangeResult.status === "applied" && exchangeResult.points > 0) {
      actions.push(exchangeResult.message);
    } else if (exchangeResult.status === "pending" && exchangeResult.attempted) {
      actions.push(exchangeResult.message);
    } else if (
      exchangeResult.status === "failed" ||
      exchangeResult.status === "overview_failed" ||
      exchangeResult.status === "unauthenticated"
    ) {
      warnings.push(exchangeResult.message);
    }
  }

  const afterSelf = await client.apiSelf({ allowOidcRetry: false }).catch(() => beforeSelf);
  const finalGrowth =
    exchangeResult?.attempted && (afterSelf || growth)
      ? await client.growthCenter(1).catch(() => growth)
      : growth;

  const beforeUsd = beforeSelf ? quotaToUsd(beforeSelf.quota, quotaPerUnit) : null;
  const afterUsd = afterSelf ? quotaToUsd(afterSelf.quota, quotaPerUnit) : null;

  let creditUsd = 0;
  if (beforeUsd !== null && afterUsd !== null && afterUsd > beforeUsd) {
    creditUsd = Number((afterUsd - beforeUsd).toFixed(4));
  } else if (exchangeResult?.status === "applied" && exchangeResult.units > 0) {
    creditUsd = Number(exchangeResult.units.toFixed(4));
  }

  const didClaimAnything =
    newlyCompletedFirstLogin ||
    newlyCheckedIn ||
    creditUsd > 0 ||
    (exchangeResult?.status === "applied" && exchangeResult.points > 0) ||
    (exchangeResult?.status === "pending" && exchangeResult.attempted);

  const firstLoginDone = Boolean(findTask(finalGrowth, "first_login")?.completed || newlyCompletedFirstLogin);
  const finalCheckedIn = Boolean(finalGrowth?.checkin?.checked_in_today || checkedInToday || newlyCheckedIn);
  const remainingPoints =
    exchangeResult?.availableAfter !== null && exchangeResult?.availableAfter !== undefined
      ? exchangeResult.availableAfter
      : Math.floor(Number(finalGrowth?.available_points ?? 0));

  const finishNowMs = Date.now();
  const transientError =
    exchangeResult?.status === "failed" || exchangeResult?.status === "overview_failed";

  if (!didClaimAnything && !finalCheckedIn && warnings.length > 0) {
    return {
      outcome: "failed",
      until: finishNowMs + RETRY_ON_FAILURE_MS,
      message: warnings.join(" · "),
      details: {
        date: beijingDateKey(finishNowMs),
        firstLoginDone,
        checkedIn: finalCheckedIn,
        streak,
        remainingPoints,
        exchange: exchangeResult,
        balanceUsd: afterUsd,
        user: afterSelf,
        growth: finalGrowth,
      },
    };
  }

  const summaryParts = [];
  if (actions.length > 0) {
    summaryParts.push(...actions);
  } else {
    summaryParts.push(
      firstLoginDone ? "首登已完成" : "首登待完成",
      finalCheckedIn ? `今日已签到${streak > 0 ? `(连签${streak}天)` : ""}` : "未签到",
      `剩余 ${remainingPoints} 算力`
    );
  }
  if (afterUsd !== null) {
    summaryParts.push(`钱包 $${afterUsd.toFixed(2)}`);
  }
  if (warnings.length > 0) {
    summaryParts.push(...warnings);
  }

  const until = transientError
    ? finishNowMs + RETRY_ON_FAILURE_MS
    : nextBeijingMidnightMs(finishNowMs);

  return {
    outcome: didClaimAnything ? "claimed" : "done",
    credit: creditUsd,
    ...(streak > 0 ? { streak } : {}),
    until,
    message: summaryParts.join(" · "),
    details: {
      date: beijingDateKey(finishNowMs),
      firstLoginDone,
      newlyCompletedFirstLogin,
      awardedFirstLoginPoints,
      checkedIn: finalCheckedIn,
      newlyCheckedIn,
      awardedCheckinPoints,
      streak,
      remainingPoints,
      exchange: exchangeResult,
      balanceUsd: afterUsd,
      user: afterSelf,
      growth: finalGrowth,
    },
  };
}
