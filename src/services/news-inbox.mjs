import { createPublicKey, verify } from "node:crypto";
import { ApiError } from "../domain/errors.mjs";
import { hashObject } from "../domain/hash.mjs";
import { isMarketEditorialSource } from "../domain/market-editorial-sources.mjs";
import { JsonStore } from "../storage/json-store.mjs";

export const NEWS_READER_PRESENTATION_V2 = 2;
export const OWNER_DIRECT_NEWS = "owner_direct";
const DAY = 86_400_000;
const MANDATE = /^mandate-[a-f0-9]{40,64}$/;
const TASK = /^task-[a-f0-9]{40,64}$/;
const HASH = /^[a-f0-9]{64}$/;
export function isNewsSiteOrigin(value) {
  if (typeof value !== "string") return false;
  const url = URL.parse(value);
  return Boolean(url?.protocol === "https:" && url.origin === value && !url.username && !url.password);
}
const REVIEW_STAGES = ["reader_quality", "source_check", "visual_render", "source_review",
  "media_review", "edition_review", "publication_review", "public_readback"];
const requireValue = (ok, status, code, message) => { if (!ok) throw new ApiError(status, code, message); };
const text = (s, n) => typeof s === "string" && s.trim().length > 0 && s.length <= n;
const day = at => new Date(at + 8 * 3_600_000).toISOString().slice(0, 10);
const grantFor = (state, id) => state.newsInboxGrants?.find(row => row.mandateId === id);
const jobFor = (state, id) => state.newsInboxEntries?.find(row => row.taskId === id);
function costReceipt(row) {
  const currency = "CNY";
  if (!["blocked", "public_verified"].includes(row.state)) return { currency, state: "pending" };
  const costs = row.costs || [];
  if (costs.some(cost => cost.state !== "settled")) return { currency, state: "unknown" };
  const ledger = costs.map(({ id, actualMinor, receiptRef, providerRef }) => ({ id, actualMinor, receiptRef, providerRef }));
  return { currency, state: "settled", actualMinor: ledger.reduce((sum, cost) => sum + cost.actualMinor, 0),
    receiptRef: hashObject({ mandateId: row.mandateId, taskId: row.taskId, briefHash: row.briefHash, currency, ledger }) };
}

const receipt = row => ({ ...(row.publicationMode && { publicationMode:row.publicationMode }), schema: "pengmanager.news-receipt/v1", mandateId: row.mandateId, taskId: row.taskId,
  briefHash: row.briefHash, state: row.state, cost: costReceipt(row), ...(row.code && { code: row.code }),
  ...(REVIEW_STAGES.includes(row.progress?.siteStage) && { siteStage: row.progress.siteStage }), ...row.result });

function checkBrief(brief, now, publicationMode) {
  const issued = Date.parse(brief?.issuedAt);
  requireValue(brief?.schema === "pengmanager.news-brief/v1" && text(brief.title, 120) && text(brief.intro, 750) &&
    Number.isFinite(issued) && issued <= now + 60_000 && issued >= now - DAY &&
    Array.isArray(brief.sections) && Array.isArray(brief.figure?.entries) && Array.isArray(brief.sources) && brief.sources.length > 0 && brief.sources.length <= 5 &&
    brief.sources.length === brief.sections?.length && brief.sources.length === brief.figure?.entries?.length &&
    text(brief.figure.alt, 2000) && text(brief.figure.caption, 240), 422, "NEWS_BRIEF_INVALID", "图文资料不完整或已过期。");
  const { digest, ...article } = brief;
  requireValue(HASH.test(digest) && digest === hashObject(article), 422, "NEWS_BRIEF_INVALID", "图文摘要不一致。");
  const sources = new Set();
  brief.sources.forEach((source, index) => {
    const section = brief.sections[index], entry = brief.figure.entries[index], published = Date.parse(source?.publishedAt);
    const url = URL.parse(source?.url);
    const githubRelease = url?.origin === "https://github.com" && !url.search && !url.hash && !url.username && !url.password &&
      /^\/[a-z0-9._-]+\/[a-z0-9._-]+\/releases\/tag\/[^?#\s]+$/iu.test(url.pathname);
    const marketSource = publicationMode === OWNER_DIRECT_NEWS && isMarketEditorialSource(source?.url);
    requireValue((githubRelease || marketSource) && !sources.has(source.url) &&
      published <= now && published >= now - 7 * DAY && HASH.test(source.sourceDigest) && HASH.test(source.reviewHash) &&
      HASH.test(source.excerptHash) && text(source.claimId, 150) && text(source.label, 250) &&
      text(section?.heading, 120) && text(section.body, 3000) && section.sourceUrl === source.url &&
      (source.claimText === undefined || text(source.claimText, 1200)) &&
      Array.isArray(section.evidence) && section.evidence.length > 0 && section.evidence.length <= 4 &&
      section.evidence.every(point => text(point, 240)) && text(entry?.label, 170) && entry.value === section.evidence.length,
    422, "NEWS_BRIEF_INVALID", "正文、图表或公开信源不一致。");
    sources.add(source.url);
  });
}

function active(grant, now, expiresAt, receivedAt) {
  requireValue(grant?.state === "active", 403, "GRANT_REVOKED", "本条投稿授权已关闭。");
  requireValue(receivedAt === undefined || day(receivedAt) === day(now), 403, "NEWS_ISSUE_DAY_ENDED", "本期北京时间自然日已经结束。");
  requireValue(Math.min(grant.expiresAt, expiresAt) > now, 403, "GRANT_EXPIRED", "投稿授权或本次任务已到期。");
}

export function createNewsInbox({ store, publicOrigin, siteOrigin = publicOrigin, publish, recover, reviewPricing, calculateReviewCost,
  directMandateIds = "", now = Date.now, log = console }) {
  const siteConfigured = isNewsSiteOrigin(siteOrigin) && siteOrigin === publicOrigin;
  const directMandates = new Set(directMandateIds.split(",").map(value => value.trim()).filter(Boolean));
  if ([...directMandates].some(id => !MANDATE.test(id))) throw new TypeError("Invalid owner direct news mandate ID.");
  const assertDirect = (id, mode) => requireValue(mode !== OWNER_DIRECT_NEWS || directMandates.has(id),
    403, "NEWS_DIRECT_AUTHORIZATION_DISABLED", "此委托未启用站主签名直发。");
  const snapshot = (...keys) => store.snapshot(keys);
  const change = async (type, actor, payload, fn) =>
    (await store.mutate({ type: "news_inbox." + type, actor, payload, includeState: false }, fn)).result;
  const onSite = () => requireValue(siteConfigured, 409, "NEWS_SITE_SCOPE", "请在已指定的正式官网管理此委托。");
  let running, timer, stopped = true;

  function overview() {
    const state = snapshot("newsInboxGrants", "newsInboxEntries");
    return { grants: (state.newsInboxGrants || []).map(({ publicKey, ...row }) => row),
      entries: (state.newsInboxEntries || []).map(job => ({ ...receipt(job), receivedAt: job.receivedAt, title: job.brief.title })) };
  }
  async function grant(input, actor) {
    onSite();
    requireValue(MANDATE.test(input.mandateId) && input.confirm === true && Number.isSafeInteger(input.expiresAt) &&
      input.expiresAt > now() && input.expiresAt <= now() + 7 * DAY && Number.isInteger(input.maxIssues) &&
      input.maxIssues > 0 && input.maxIssues <= 7 && Number.isInteger(input.reviewBudgetMinor) &&
      input.reviewBudgetMinor >= 0 && input.reviewBudgetMinor <= 2000 &&
      typeof input.publicKey === "string" && /^-----BEGIN PUBLIC KEY-----\s+[A-Za-z0-9+/=\s]+-----END PUBLIC KEY-----\s*$/u.test(input.publicKey) &&
      input.publicKey.length <= 300, 422, "NEWS_GRANT_INVALID", "请核对委托编号、公钥、有效期、期数、预算与签发确认。");
    let key;
    try { key = createPublicKey(input.publicKey); } catch { throw new ApiError(422, "NEWS_KEY_INVALID", "请输入有效的 Ed25519 公钥。"); }
    requireValue(key.asymmetricKeyType === "ed25519", 422, "NEWS_KEY_INVALID", "投稿公钥应使用 Ed25519。");
    const publicKey = key.export({ type: "spki", format: "pem" });
    const { mandateId, expiresAt, maxIssues, reviewBudgetMinor } = input;
    return change("granted", actor, { mandateId }, state => {
      const expected = { mandateId, expiresAt, maxIssues, reviewBudgetMinor, publicKey, origin: siteOrigin };
      const old = grantFor(state, mandateId);
      if (old) {
        requireValue(old.state === "active" && Object.entries(expected).every(([k,v]) => old[k] === v),
          409, "NEWS_GRANT_CONFLICT", "该委托已登记，不能使用新的范围覆盖历史授权。");
        return JsonStore.noChange({ mandateId, state: old.state });
      }
      requireValue(state.destinations?.some(d => d.id === "official-site" && d.platformId === "official-site" &&
        d.kind === "owned_origin" && d.status === "active" && d.visibility === "public" && d.identityReview?.status === "verified" &&
        d.policyStatus === "reviewed" && d.locator?.origin === siteOrigin), 409, "NEWS_DESTINATION_UNAVAILABLE", "官网目的地尚未通过本站身份和规则核对。");
      (state.newsInboxGrants ??= []).push({ ...expected, state: "active", createdAt: now(), issuedBy: actor });
      return { mandateId, state: "active" };
    });
  }
  async function revoke(mandateId, actor) {
    return change("revoked", actor, { mandateId }, state => {
      const g = grantFor(state, mandateId);
      requireValue(g, 404, "NEWS_GRANT_NOT_FOUND", "没有此授权。");
      if (g.state === "revoked") return JsonStore.noChange({ mandateId, state: g.state });
      g.state = "revoked"; g.revokedAt = now(); return { mandateId, state: g.state };
    });
  }
  async function submit(input) {
    onSite();
    const { schema, audience, mandateId, taskId, expiresAt, brief, budget, signature, publicationMode } = input;
    requireValue(schema === "pengmanager.news-submission/v1" && audience === siteOrigin && MANDATE.test(mandateId) &&
      TASK.test(taskId) && Number.isSafeInteger(expiresAt) && brief && typeof brief === "object" &&
      (publicationMode === undefined || publicationMode === OWNER_DIRECT_NEWS && budget?.limitMinor === 0) &&
      budget?.currency === "CNY" && Number.isInteger(budget.limitMinor) && budget.limitMinor >= 0 && budget.limitMinor <= 2000 && typeof signature === "string" && /^[a-zA-Z0-9_-]{86}$/.test(signature),
      401, "AUTH_REQUIRED", "需要此委托的有效签名。");
    const g = grantFor(snapshot("newsInboxGrants"), mandateId);
    requireValue(g, 401, "AUTH_REQUIRED", "需要此委托的有效签名。");
    const payload = { schema, audience, mandateId, taskId, expiresAt, brief, budget,
      ...(publicationMode && { publicationMode }) };
    requireValue(verify(null, Buffer.from(hashObject(payload)), g.publicKey, Buffer.from(signature, "base64url")),
      401, "AUTH_REQUIRED", "需要此委托的有效签名。");
    const briefHash = hashObject(brief);
    function replay(row) {
      requireValue(row.briefHash === briefHash && row.mandateId === mandateId &&
        row.expiresAt === expiresAt && row.limitMinor === budget.limitMinor && row.publicationMode === publicationMode,
        409, "TASK_CONTENT_CONFLICT", "该任务已有不同的提交。");
      return receipt(row);
    }
    const old = jobFor(snapshot("newsInboxEntries"), taskId);
    if (old) {
      const publishedOrigin = URL.parse(old.result?.url)?.origin;
      requireValue((old.origin ?? publishedOrigin) === siteOrigin, 409, "NEWS_SITE_SCOPE", "此投稿的签名范围与当前官网不同。");
      return replay(old);
    }
    requireValue(g.origin === siteOrigin, 409, "NEWS_SITE_SCOPE", "此委托未绑定当前官网。");
    assertDirect(mandateId, publicationMode);
    const at = now(); active(g, at, expiresAt);
    requireValue(expiresAt <= at + DAY, 422, "NEWS_SUBMISSION_EXPIRY", "每次任务签名最长有效 24 小时。");
    checkBrief(brief, at, publicationMode);
    return change("accepted", "signed-news-submitter", { mandateId, taskId, briefHash, ...(publicationMode && { publicationMode }) }, state => {
      const prior = jobFor(state, taskId);
      if (prior) {
        requireValue(prior.origin === siteOrigin, 409, "NEWS_SITE_SCOPE", "此投稿的签名范围与当前官网不同。");
        return JsonStore.noChange(replay(prior));
      }
      const grant = grantFor(state, mandateId);
      requireValue(grant?.origin === siteOrigin, 409, "NEWS_SITE_SCOPE", "此委托未绑定当前官网。");
      const receivedAt = now();
      active(grant, receivedAt, expiresAt);
      const jobs = (state.newsInboxEntries ??= []).filter(job => job.mandateId === mandateId);
      requireValue(jobs.length < grant.maxIssues && !jobs.some(job => day(job.receivedAt) === day(receivedAt)),
        409, "DAILY_LIMIT", "这条委托已用完当日或全期发稿额度。");
      // Pin the display bytes before the worker can upload an asset or reserve a review.
      const row = { mandateId, taskId, briefHash, brief, origin: siteOrigin, limitMinor: budget.limitMinor, expiresAt, receivedAt, state: "accepted",
        ...(publicationMode && { publicationMode }), progress: { readerPresentationVersion: NEWS_READER_PRESENTATION_V2 } };
      state.newsInboxEntries.push(row);
      return receipt(row);
    });
  }

  async function settleReview(job, { id, actualMinor, receiptRef, providerRef }) {
    const { mandateId, taskId } = job;
    requireValue(Number.isSafeInteger(actualMinor) && actualMinor >= 0 && text(receiptRef, 300) && text(providerRef, 300),
      422, "NEWS_REVIEW_COST_INVALID", "审核实耗须绑定原供应商和签署回执。");
    return change("review_settled", "news-editorial-worker", { mandateId, taskId, id, actualMinor }, state => {
      const cost = jobFor(state, taskId).costs?.find(item => item.id === id);
      requireValue(cost && actualMinor <= cost.maxMinor, 409, "NEWS_REVIEW_COST_RECONCILE", "缺少原预占或供应商计费超过上界。");
      if (cost.state === "settled") {
        requireValue(cost.actualMinor === actualMinor && cost.receiptRef === receiptRef && cost.providerRef === providerRef,
          409, "NEWS_REVIEW_COST_CONFLICT", "此请求已有不同的结算凭据。");
        return JsonStore.noChange(cost);
      }
      const other = state.newsInboxEntries.flatMap(job => job.costs || []).some(item => item !== cost &&
        (item.providerRef === providerRef || item.receiptRef === receiptRef));
      requireValue(!other, 409, "NEWS_REVIEW_COST_CONFLICT", "回执已用于其他审核请求。");
      Object.assign(cost, { state: "settled", actualMinor, receiptRef, providerRef });
      return cost;
    });
  }

  function workerJob(reviewId, state) {
    return state.newsInboxEntries?.find(job => job.costs?.some(cost => cost.id === reviewId));
  }
  function assertWorkerDispatch(reviewId) {
    const state = snapshot("newsInboxEntries", "newsInboxGrants");
    const job = workerJob(reviewId, state);
    if (!job) return;
    requireValue(siteConfigured && job.origin === siteOrigin,
      409, "NEWS_SITE_SCOPE", "此投稿的签名范围与当前官网不同。");
    active(grantFor(state, job.mandateId), now(), job.expiresAt, job.receivedAt);
    requireValue(!stopped && job.state === "processing" && job.costs.some(cost => cost.id === reviewId && cost.state === "reserved"),
      409, "NEWS_WORKER_DISPATCH_CLOSED", "此任务未保留有效审核预占。");
    return true;
  }
  async function settleWorkerResult(reviewId, statement) {
    const job = workerJob(reviewId, snapshot("newsInboxEntries"));
    if (!job) return;
    const hold = job.costs.find(cost => cost.id === reviewId);
    return settleReview(job, calculateReviewCost(hold.pricing, statement, reviewId, hold.reservedAt));
  }

  async function processNext() {
    const rows = snapshot("newsInboxEntries").newsInboxEntries || [];
    const next = rows.find(job => ["accepted", "processing"].includes(job.state) && !(job.nextTryAt > now()));
    if (!next) return;
    const { taskId, mandateId, briefHash, brief, expiresAt, publicationMode } = next;
    const assertActive = state => {
      requireValue(next.origin === siteOrigin,
        409, "NEWS_SITE_SCOPE", "此投稿的签名范围与当前官网不同。");
      if (stopped) throw new ApiError(503, "APPLICATION_STOPPING", "站内队列正在停止。");
      const g = grantFor(state ?? snapshot("newsInboxGrants"), mandateId);
      requireValue(g?.origin === siteOrigin, 409, "NEWS_SITE_SCOPE", "此委托未绑定当前官网。");
      assertDirect(mandateId, publicationMode);
      active(g, now(), expiresAt, next.receivedAt);
      return g;
    };
    const update = (patch, type) => change(type, "news-editorial-worker", { mandateId, taskId, briefHash }, state => {
      const row = jobFor(state, taskId);
      Object.assign(row, patch);
      return receipt(row);
    });
    const recoverPublished = () => next.origin !== siteOrigin ? null
      : recover?.({ taskId, mandateId, briefHash, publicationMode, previous: jobFor(snapshot("newsInboxEntries"), taskId).progress });
    async function finish(result) {
      const url = URL.parse(result?.url);
      requireValue(text(result?.releaseId, 100) && HASH.test(result.snapshotHash) && url?.origin === siteOrigin &&
        !url.username && !url.password && !url.search && !url.hash && /^\/zh\/(?:visuals|articles)\/[a-z0-9-]+$/u.test(url.pathname),
        409, "NEWS_READBACK_INCOMPLETE", "公开回执尚未核实。");
      await update({ state: "public_verified", result: { url: result.url, releaseId: result.releaseId, snapshotHash: result.snapshotHash } }, "public_verified");
    }
    try {
      if (next.state === "processing") {
        const found = await recoverPublished();
        if (found) { await finish(found); return; }
      }
      assertActive();
      await update({ state: "processing", code: null }, "processing");
      const checkpoint = patch => change("checkpoint", "news-editorial-worker", { mandateId, taskId, briefHash }, state => {
        const row = jobFor(state, taskId);
        row.progress = { ...row.progress, ...patch };
        return row.progress;
      });
      let stageIndex = REVIEW_STAGES.indexOf(next.progress?.siteStage);
      async function stage(value) {
        const index = REVIEW_STAGES.indexOf(value);
        if (index <= stageIndex) return;
        await change("stage", "news-editorial-worker", { mandateId, taskId, siteStage: value }, state => {
          assertActive(state);
          jobFor(state, taskId).progress.siteStage = value;
        });
        stageIndex = index;
      }
      async function reserveReview({ id, maxMinor, pricing }) {
        requireValue(text(id, 230) && Number.isSafeInteger(maxMinor) && maxMinor > 0, 422, "NEWS_REVIEW_HOLD_INVALID", "审核预占必须绑定准确请求上界。");
        return change("review_reserved", "news-editorial-worker", { mandateId, taskId, id, maxMinor }, state => {
          const g = assertActive(state), row = jobFor(state, taskId), holds = row.costs ??= [];
          const saved = holds.find(cost => cost.id === id);
          if (saved) {
            requireValue(saved.maxMinor === maxMinor && hashObject(saved.pricing ?? null) === hashObject(pricing ?? null), 409, "NEWS_REVIEW_COST_CONFLICT", "原审批请求的预算上界已变化。");
            return JsonStore.noChange(saved);
          }
          requireValue(!workerJob(id, state), 409, "NEWS_REVIEW_COST_CONFLICT", "此审核工单已经绑定其他投稿。");
          const used = state.newsInboxEntries.filter(job => job.mandateId === mandateId)
            .flatMap(job => job.costs || []).reduce((sum, cost) => sum + (cost.actualMinor ?? cost.maxMinor), 0);
          const taskUsed = holds.reduce((sum, cost) => sum + (cost.actualMinor ?? cost.maxMinor), 0);
          requireValue(taskUsed + maxMinor <= row.limitMinor && used + maxMinor <= g.reviewBudgetMinor, 409, "NEWS_REVIEW_BUDGET_EXCEEDED", "本站审核费余额不足。");
          const cost = { id, maxMinor, ...(pricing && { pricing }), state: "reserved", reservedAt: now() };
          holds.push(cost); return cost;
        });
      }
      const hasReview = id => (jobFor(snapshot("newsInboxEntries"), taskId)?.costs ?? []).some(hold => hold.id === id);
      const result = await publish({ brief, mandateId, taskId, briefHash, expiresAt, publicationMode, assertActive, checkpoint, previous: next.progress,
        reviewPricing, reserveReview, hasReview, stage, settleReview: cost => settleReview(next, cost) });
      await finish(result);
    } catch (error) {
      if (error.code === "APPLICATION_STOPPING") return;
      const found = await recoverPublished();
      if (found) { await finish(found); return; }
      const code = /^[A-Z][A-Z0-9_]{1,90}$/.test(error.code) ? error.code : "NEWS_PUBLICATION_FAILED";
      const retry = error.retryable === true;
      await update({ state: retry ? "processing" : "blocked", code, nextTryAt: retry ? now() + 60_000 : null }, "publication_pending");
    }
  }
  function tick() {
    if (running || stopped) return running;
    running = processNext().catch(error => log.error?.("官网收稿队列读写失败", error.code || "INBOX_ERROR")).finally(() => { running = null; });
    return running;
  }
  function publicHash(detail) {
    if (!siteConfigured) return undefined;
    const rows = snapshot("newsInboxEntries").newsInboxEntries || [];
    return rows.find(row => row.state === "public_verified" && row.result.releaseId === detail.releaseId &&
      row.result.snapshotHash === detail.snapshotHash && row.result.url === siteOrigin + detail.canonicalPath)?.briefHash;
  }
  return { grant, revoke, submit, overview, publicHash, assertWorkerDispatch, settleWorkerResult,
    publicPageDetail(detail) {
      const newsBriefHash = publicHash(detail);
      return newsBriefHash ? { ...detail, newsBriefHash } : detail;
    },
    start() { if (!siteConfigured || !stopped) return; stopped = false; timer = setInterval(tick, 4000); timer.unref(); tick(); },
    tick, async close() { stopped = true; clearInterval(timer); await running; } };
}
