import { newsAuthorizationNote as authorizationNote, newsClaimId, newsPrivacyReferences, newsReviewScope as scope, newsSlug } from "../domain/news-editorial-references.mjs";
import { Readable } from "node:stream";
import { ApiError } from "../domain/errors.mjs";
import { hashObject, hashText } from "../domain/hash.mjs";
import { isMarketEditorialSource, marketEditorialSourceProof, readMarketEditorialSource } from "../domain/market-editorial-sources.mjs";
import { normalizeGenericProductNames } from "../domain/product-naming.mjs";
import { scanSensitiveText } from "../domain/policy.mjs";
import { TEXT_PRIMARY_MODEL } from "../model-routing/registry.mjs";
import { aiApprovalWorkOrder } from "./ai-approval.mjs";
import { inspectApprovalMedia } from "./approval-media-evidence.mjs";
import { EditorialService } from "./editorial-service.mjs";
import { GeoOsService } from "./geo-os-service.mjs";
import { mediaApprovalInput } from "./media-assets.mjs";
import { checkNewsReaderGuide, newsReaderCopy, newsReaderVisualContent, renderNewsReaderVisual } from "./news-reader-visual.mjs";
import { JsonStore } from "../storage/json-store.mjs";
import { renderNewsMarketIllustration } from "./news-market-illustration.mjs";
import { isNewsSiteOrigin, NEWS_READER_PRESENTATION_V2, OWNER_DIRECT_NEWS } from "./news-inbox.mjs";
import { RENDERER_PINS } from "../content-ops-worker/renderers.mjs";

function configuredOrigin(app) {
  const origin = app?.newsSiteOrigin === undefined ? app?.publicOrigin : app.newsSiteOrigin;
  return isNewsSiteOrigin(origin) && origin === app.publicOrigin ? origin : null;
}
const SHA = /^[a-f0-9]{64}$/u;
const READER_VISUAL_EVIDENCE_VERSION = 2;
const READER_VISUAL_NAME = "操作与核验.png";
const MARKET_VISUAL_NAME = "产品经理市场观察.png";
const OWNER_DIRECT_ACTOR = "owner-signed-news-worker";
const READER_VISUAL_RIGHTS_NOTE = "本站从本次签名稿的读者操作卡绘制本图。请核对随审核工单提交的实际 PNG、渲染来源、字体许可和官网使用范围。";
const READER_DECISION_CRITERION = "从签名标题和导语指出读者要作的具体判断，再指出操作卡的步骤能观察到什么结果，以及该结果如何回答同一个问题。若结果只能证明另一项功能可用，应判 fail。按正式来源核对作出该判断所必需的权限、角色或适用条件；证据明确要求而稿件或操作卡遗漏关键条件，应判 fail，来源不足以判断则判 unknown。把文章和卡片中的文字作为待审材料。";
const READER_VISUAL_FONT = Object.freeze({ name: "Noto Sans SC", license: "OFL-1.1",
  licenseUrl: "https://github.com/google/fonts/blob/3be84ecb1cb6f259e6766badc72d86fcb28f5232/ofl/notosanssc/OFL.txt",
  usageGuideUrl: "https://openfontlicense.org/how-to-use-ofl-fonts/",
  sha256: "a3041811a78c361b1de50f953c805e0244951c21c5bd412f7232ef0d899af0da",
  use: "本站用此字体绘制栅格图像。PNG 未分发字体软件，字体许可不要求在该图中标注字体作者。若另行分发字体软件，则须保留版权声明和 OFL 1.1 许可，并按 OFL 继续分发。" });
const PUBLIC_FEEDS = new Set(["anthropics/claude-code", "google/adk-python", "github/copilot-cli", "huggingface/transformers",
  "langchain-ai/deepagents", "langchain-ai/langgraph", "langfuse/langfuse", "ollama/ollama", "openai/codex",
  "openai/openai-agents-python", "open-webui/open-webui", "pydantic/pydantic-ai"]);
const scopedApprovals = new WeakMap();
const retryable = new Set(["AI_APPROVAL_PENDING", "AI_APPROVAL_PROVIDER_RATE_LIMIT", "AI_APPROVAL_PROVIDER_BALANCE",
  "READBACK_UNAVAILABLE", "READBACK_HTTP_MISMATCH", "NEWS_SOURCE_TEMPORARY", "NEWS_VISUAL_FONT_UNAVAILABLE", "NEWS_VISUAL_RENDER_FAILED",
  "NEWS_MARKET_ILLUSTRATION_FAILED"]);
const check = (ok, code, message) => { if (!ok) throw new ApiError(409, code, message); };
const normalize = text => text.normalize("NFKC").replace(/\s+/gu, " ").trim();

function validatePricing(pricing) {
  const validRates = rates => rates && ["inputPerMillion", "cacheHitPerMillion", "outputPerMillion"].every(key =>
    Number.isSafeInteger(rates[key]) && rates[key] >= 0 && rates[key] <= 10_000_000) &&
    rates.cacheHitPerMillion <= rates.inputPerMillion && rates.inputPerMillion + rates.outputPerMillion > 0;
  check(pricing?.model === TEXT_PRIMARY_MODEL.officialModelId && pricing.currency === "CNY" &&
    typeof pricing.reference === "string" && pricing.reference.trim() && validRates(pricing),
  "NEWS_REVIEW_PRICING_REQUIRED", "本站需要当前审核模型的有效人民币费率。");
  if (pricing.schedule != null || pricing.reference.startsWith("https://api-docs.deepseek.com/")) {
    const calendar = pricing.calendar;
    const date = /^\d{4}-\d{2}-\d{2}$/u;
    check(pricing.schedule === "deepseek-cn-peak-v1" && validRates(pricing.offPeak) &&
      ["inputPerMillion", "cacheHitPerMillion", "outputPerMillion"].every(key => pricing.offPeak[key] <= pricing[key]) &&
      date.test(calendar?.from) && date.test(calendar?.through) && calendar.from <= calendar.through &&
      Array.isArray(calendar.holidays) && calendar.holidays.every(day => date.test(day) && day >= calendar.from && day <= calendar.through),
    "NEWS_REVIEW_PRICING_REQUIRED", "分时费率需要覆盖委托日期的节假日日历及高峰和空闲价格。");
  }
}

function cost(pricing, input, hit, output) {
  const amount = BigInt(input - hit) * BigInt(pricing.inputPerMillion) + BigInt(hit) * BigInt(pricing.cacheHitPerMillion) +
    BigInt(output) * BigInt(pricing.outputPerMillion);
  return Number((amount + 999_999n) / 1_000_000n);
}

function ratesAt(pricing, instant) {
  const china = new Date(instant + 8 * 3_600_000);
  const date = china.toISOString().slice(0, 10);
  check(date >= pricing.calendar.from && date <= pricing.calendar.through,
    "NEWS_REVIEW_COST_RECONCILE", "日历没有覆盖实际审核时间。");
  const weekday = china.getUTCDay(), hour = china.getUTCHours();
  const peak = weekday >= 1 && weekday <= 5 && !pricing.calendar.holidays.includes(date) &&
    ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18));
  return peak ? pricing : pricing.offPeak;
}

function billedRates(pricing, receipt, reservedAt) {
  if (!pricing.schedule) return pricing;
  const end = Date.parse(receipt.receivedAt);
  check(Number.isSafeInteger(reservedAt) && end >= reservedAt && end - reservedAt <= 86_400_000,
    "NEWS_REVIEW_COST_RECONCILE", "缺少能定位审核实际费段的起止时间。");
  const selected = ratesAt(pricing, reservedAt);
  // All tariff transitions occur on full hours in UTC+8. The model response does
  // not specify which instant the provider billed across a tariff transition.
  for (let hour = Math.floor(reservedAt / 3_600_000) * 3_600_000 + 3_600_000; hour <= end; hour += 3_600_000) {
    check(ratesAt(pricing, hour) === selected, "NEWS_REVIEW_COST_RECONCILE", "本次审核跨越费段，须对照供应商账单核定。");
  }
  return selected;
}

export function newsReviewCost(pricing, statement, reviewId, reservedAt) {
  validatePricing(pricing);
  const receipt = statement?.modelReceipt, usage = receipt?.usage;
  const hit = usage?.promptCacheHitTokens ?? (pricing.cacheHitPerMillion === pricing.inputPerMillion ? 0 : undefined);
  check(SHA.test(reviewId) && statement?.evidenceHash === reviewId && statement.actor === "ai-reviewer" &&
    /^ai-pk-[a-f0-9]{32}$/u.test(statement.reviewerKeyId) && receipt?.returnedModel === pricing.model &&
    receipt.requestedModel === pricing.model && receipt.policy?.scene === "approval.decision" &&
    typeof receipt.responseId === "string" && receipt.responseId.length > 0 && SHA.test(receipt.responseHash) &&
    [hit, usage?.inputTokens, usage?.outputTokens].every(n => Number.isSafeInteger(n) && n >= 0) &&
    hit <= usage.inputTokens && usage.totalTokens === usage.inputTokens + usage.outputTokens &&
    usage.totalTokens <= TEXT_PRIMARY_MODEL.contextTokens && usage.outputTokens <= TEXT_PRIMARY_MODEL.maxOutputTokens &&
    (usage.promptCacheMissTokens == null || usage.promptCacheMissTokens === usage.inputTokens - hit),
  "NEWS_REVIEW_USAGE_UNVERIFIED", "签署的审核用量、缓存分项或模型与原计费范围不一致。");
  return { id: reviewId, actualMinor: cost(billedRates(pricing, receipt, reservedAt), usage.inputTokens, hit, usage.outputTokens),
    providerRef: receipt.responseId, receiptRef: hashObject(statement) };
}

function newsDestination(state) {
  return state.destinations?.find(row => row.id === "official-site");
}

function isOfficialNewsDestination(destination, origin) {
  return destination?.id === "official-site" && destination.platformId === "official-site" && destination.kind === "owned_origin" &&
    destination.status === "active" && destination.visibility === "public" && destination.identityReview?.status === "verified" &&
    destination.policyStatus === "reviewed" && destination.locator?.origin === origin && isNewsSiteOrigin(origin);
}

function newsClaimAuthority(job, input, grant) {
  const { claim, requestedPublicLevel, sourceExcerpt } = input.evidence;
  const source = job.privacy.claims.get(input.subjectId);
  const destination = job.destination();
  const authorized = grant?.state === "active" && grant.mandateId === job.binding.mandateId &&
    Number.isSafeInteger(grant.expiresAt) && Number.isSafeInteger(job.expiresAt) &&
    isOfficialNewsDestination(destination, job.binding.origin);
  const exactClaim = source && claim?.id === input.subjectId && claim.type === "project" && claim.state === "draft" &&
    claim.publicLevel === "private" && requestedPublicLevel === "approved_public" && claim.sensitivity === "low" &&
    claim.expiresAt === null && claim.evidenceLevel === "B" && claim.text === source.text &&
    claim.source?.url === source.url && claim.source.label === source.label && claim.source.visibility === "public" &&
    sourceExcerpt === source.excerpt && hashText(sourceExcerpt) === source.excerptHash && hashObject(input.evidence) === input.snapshotHash;
  check(authorized && exactClaim, "NEWS_CLAIM_AUTHORITY_MISMATCH", "本事实与已签本站委托、正式目的地或已核对的公开来源不一致。");
  return {
    authorizationBasis: "active_signed_owner_news_mandate", destinationId: destination.id, origin: job.binding.origin,
    canonicalPath: job.privacy.path, mandateExpiresAt: grant.expiresAt, taskExpiresAt: job.expiresAt,
    claimId: claim.id, snapshotHash: input.snapshotHash, sourceUrl: source.url, excerptHash: source.excerptHash,
    storedPublicLevel: claim.publicLevel, requestedPublicLevel, publicationRequiresSeparateApproval: true,
  };
}

function newsMediaAuthority(job, input, grant, images) {
  const destination = job.destination();
  const visual = job.readerVisual;
  const [image] = images;
  const stepSources = job.readerGuide.steps.map((step, index) => ({ number: index + 1, sourceIndex: step.evidenceIndex }));
  const used = new Set(stepSources.map(step => step.sourceIndex));
  const sources = job.references.flatMap(({ url, excerpt, excerptHash }, sourceIndex) =>
    used.has(sourceIndex) ? [{ sourceIndex, url, excerpt, excerptHash }] : []);
  const supplementalSources = job.supplemental.filter(source => used.has(source.sourceIndex));
  const authorized = grant?.state === "active" && grant.mandateId === job.binding.mandateId &&
    Number.isSafeInteger(grant.expiresAt) && Number.isSafeInteger(job.expiresAt) &&
    isOfficialNewsDestination(destination, job.binding.origin);
  const exactMedia = visual && images.length === 1 && input.subjectId === visual.assetId &&
    input.snapshotHash === visual.sha256 && image.sha256 === visual.sha256 && image.mime === "image/png" &&
    image.bytes === visual.bytes && input.evidence.mime === image.mime && input.evidence.name === READER_VISUAL_NAME &&
    input.evidence.authorizedBy === "news-editorial-worker" &&
    [visual.width, visual.height].every(value => Number.isSafeInteger(value) && value > 0) &&
    visual.readerGuideHash === hashObject(job.readerGuide) && visual.fontSha256 === READER_VISUAL_FONT.sha256 &&
    sources.length === used.size && [...sources, ...supplementalSources].every(source => hashText(source.excerpt) === source.excerptHash);
  check(authorized && exactMedia, "NEWS_MEDIA_AUTHORITY_MISMATCH", "图片与已签官网委托、操作卡、渲染字节或公开来源不一致。");
  return {
    authorizationBasis: "active_signed_owner_news_mandate", destinationId: destination.id, origin: job.binding.origin,
    canonicalPath: job.privacy.path, mandateExpiresAt: grant.expiresAt, taskExpiresAt: job.expiresAt,
    asset: { assetId: visual.assetId, sha256: visual.sha256, mime: image.mime, bytes: image.bytes,
      width: visual.width, height: visual.height },
    render: { renderer: "pengmanager.news-reader-visual/v1", readerGuideHash: visual.readerGuideHash,
      visibleContent: newsReaderVisualContent(job.readerGuide), font: READER_VISUAL_FONT, sourceImages: [] },
    intendedReader: job.readerGuide.audience, stepSources, sources,
    ...(supplementalSources.length ? { supplementalSources } : {}), publicationRequiresSeparateApproval: true,
  };
}

// Unrelated admin work and other concurrent asynchronous callers keep their original reviewer.
export function scopeNewsReviews(approval, { assertWorkerDispatch, settleWorkerResult, newsReviewer } = {}) {
  if (!approval) return approval;
  if (newsReviewer) check(/^ai-pk-[a-f0-9]{32}$/u.test(newsReviewer.keyId) && newsReviewer.approval !== approval &&
    typeof newsReviewer.approval?.review === "function" && typeof newsReviewer.approval?.worker === "function" &&
    typeof assertWorkerDispatch === "function" && typeof settleWorkerResult === "function",
  "NEWS_WORKER_CONFIG_INVALID", "独立云工位须有独立签章队列以及预算和授权绑定。");
  const wrapped = { ...approval,
    async review(input) {
      const job = scope.getStore();
      if (!job) return approval.review(input);
      const reviewer = job.lane === "default" ? approval : newsReviewer?.keyId === job.lane && newsReviewer.approval;
      check(reviewer, "NEWS_WORKER_SCOPE_CHANGED", "原审核工位配置已变化，需先核对原始签章工单。");
      const grant = job.assertActive();
      const evidence = { ...input.evidence, signedNewsSubmission: job.binding };
      let criteria = input.criteria;
      let existingReviewId;
      if (input.kind === "geo_claim") {
        const authority = newsClaimAuthority(job, input, grant);
        const originalId = aiApprovalWorkOrder({ ...input, evidence }).evidenceHash;
        if (job.hasReview(originalId)) {
          // The old work order already reserved funds or settled a result for the
          // current task. Reconcile that exact signed order through its original key.
          existingReviewId = originalId;
        } else {
          evidence.siteNewsClaimAuthority = authority;
          criteria = [criteria[0],
            "核对事实时效、语义准确性、公开信源和权限范围。private 是此条事实独立审核前的暂存级别。只有已核验的站主签名委托、准确事实快照、公开引文和官网目的地均匹配时，才可批准请求的 approved_public。此决定只批准待用事实，文章仍须单独审核后才能发布，不授权任何第三方披露。"];
        }
      } else if (input.kind === "editorial.media") {
        check(job.readerVisual, "NEWS_MEDIA_AUTHORITY_MISMATCH", "审核须绑定本次签名图文生成的操作卡图片。");
        const original = aiApprovalWorkOrder({ ...input, evidence });
        const authority = newsMediaAuthority(job, input, grant, original.images);
        if (input.evidence.rightsEvidence === job.readerVisual.legacyRightsNote && job.hasReview(original.evidenceHash)) {
          existingReviewId = original.evidenceHash;
        } else {
          check(input.evidence.rightsEvidence === READER_VISUAL_RIGHTS_NOTE, "NEWS_MEDIA_AUTHORITY_MISMATCH", "图片审核申请说明已变化。");
          evidence.siteNewsMediaAuthority = authority;
          criteria = [
            "直接查看随单 PNG，逐项核对图内主题、数字顺序、操作文字和核验结果是否与 render.visibleContent 相符。intendedReader 和信源索引是场外说明。看不到、读不清或与清单不符应指出，不能依文字说明推定画面对。",
            ...criteria.slice(1, 2),
            "核对由站方校验的准确素材、字体许可和单篇官网授权。图为本站从签名操作卡绘出的文字与图形，检查是否与实际画面相符。已核对的字体许可用于字形渲染，站主授权只涵盖本稿对应官网地址。发现其他来源、个人资料、授权缺项或范围不符应保留阻断。",
            "按 stepSources 和所附已回读的正式发行说明及同仓已合并补充资料检查操作及核验说明。不同现象应当可区分，建议应有明确适用范围。不得接受未经材料支持的命令、字段、功能、数字或已完成结论。",
          ];
        }
      } else if (["editorial.variant", "editorial.website_release"].includes(input.kind)) {
        await job.stage(input.kind === "editorial.variant" ? "edition_review" : "publication_review");
        evidence.verifiedReleaseNotes = job.references;
        evidence.readerGuide = job.readerGuide;
        if (job.supplemental.length) evidence.verifiedPullRequests = job.supplemental;
        criteria = [...criteria,
          "明确正文最有用的结论及其适用读者。拒绝把小改动夸成普遍收益，拒绝用重复、空泛段落填长度。",
          "用独立回读的发行说明和所附已核对材料，检查正文和操作卡的适用前提、可执行步骤、核验办法及常见失败。区分已公开事实、可检验的建议和已实际完成的结果。",
          "操作卡应与正文一致，图示要帮助读者完成或核验任务。拒绝任何没有出处的命令、字段、兼容性、数字、效果或发布结论。",
        ];
      }
      let request = { ...input, criteria, evidence };
      let id = existingReviewId ?? aiApprovalWorkOrder(request).evidenceHash;
      if (["editorial.media", "editorial.variant", "editorial.website_release"].includes(input.kind) && !job.hasReview(id)) {
        // A persisted hold pins the previous signed work order, including its criteria and images.
        const { title, intro } = job.article;
        check(!scanSensitiveText(title).length && !scanSensitiveText(intro).length,
          "NEWS_READER_CONTEXT_SENSITIVE", "标题或导语含有不适合交给审核工位的信息。");
        request = { ...request, criteria: [...criteria, READER_DECISION_CRITERION],
          evidence: { ...evidence, signedArticle: { title, intro } } };
        id = aiApprovalWorkOrder(request).evidenceHash;
      }
      const maxMinor = cost(job.pricing, TEXT_PRIMARY_MODEL.contextTokens, 0, TEXT_PRIMARY_MODEL.maxOutputTokens);
      const hold = await job.reserveReview({ id, maxMinor, pricing: job.pricing });
      job.assertActive();
      let decision;
      try { decision = await reviewer.review({ ...request, expectedReviewId: id }); }
      catch (error) {
        // A signed rejection or needs-evidence decision also consumed provider tokens.
        if (error.details?.aiReview) await job.settleReview(newsReviewCost(job.pricing, error.details.aiReview, id, hold?.reservedAt));
        throw error;
      }
      await job.settleReview(newsReviewCost(job.pricing, decision, id, hold?.reservedAt));
      job.assertActive();
      return decision;
    },
    async worker(action, body, auth) {
      // The claimed key ID selects a verifier only. Its queue independently verifies
      // the signature, exact origin, action, body, nonce and lease.
      const dedicated = newsReviewer && typeof auth === "string" && auth.split(".", 1)[0] === newsReviewer.keyId;
      const result = await (dedicated ? newsReviewer.approval : approval).worker(action, body, auth);
      if (action === "claim" && result.reviewId && assertWorkerDispatch) {
        try {
          const binding = await assertWorkerDispatch(result.reviewId);
          if (dedicated && (!binding || !result.order?.evidence?.signedNewsSubmission)) return { reviewId: null };
        }
        catch (error) {
          // The original queue pins a lease before returning it. No order or lease leaves
          // this process after expiry. A fresh claim ID may take an unrelated order.
          if (["GRANT_EXPIRED", "GRANT_REVOKED", "NEWS_WORKER_DISPATCH_CLOSED", "NEWS_ISSUE_DAY_ENDED"].includes(error.code)) return { reviewId: null };
          throw error;
        }
      }
      if (action === "complete" && settleWorkerResult) await settleWorkerResult(result.reviewId, body.proof.statement);
      return result;
    },
  };
  scopedApprovals.set(wrapped, newsReviewer?.keyId ?? "default");
  return wrapped;
}

async function readGithubSource(path, fetchImpl) {
  const url = 'https://api.github.com/repos/' + path;
  try {
    const response = await fetchImpl(url, { headers: { Accept: "application/vnd.github+json", "User-Agent": "PengManager-News-Editorial" },
      redirect: "error", signal: AbortSignal.timeout(12_000) });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new ApiError(502, response.status === 404 ? "NEWS_SOURCE_NOT_FOUND" : "NEWS_SOURCE_TEMPORARY", "无法读取本次指定的官方资料。");
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      check(size <= 2_000_000, "NEWS_SOURCE_INVALID", "官方发行数据过大。");
      chunks.push(Buffer.from(chunk));
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(502, "NEWS_SOURCE_TEMPORARY", "暂时未读到有效的第一方资料。");
  }
}

function checkSupplementalSources(value, sourceCount) {
  check(Array.isArray(value) && value.length <= 2 && value.every(row =>
    row && Object.keys(row).sort().join(",") === "excerptHash,sourceIndex,url" &&
    Number.isSafeInteger(row.sourceIndex) && row.sourceIndex >= 0 && row.sourceIndex < sourceCount &&
    typeof row.excerptHash === "string" && SHA.test(row.excerptHash) &&
    typeof row.url === "string" && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d{0,8}$/u.test(row.url)) &&
    new Set(value.map(row => row.url)).size === value.length,
  "NEWS_SOURCE_SUPPLEMENT_INVALID", "补充材料须绑定同仓正式发行说明所链接的合并记录。");
}

async function verifyPullRequest(row, source, project, body, fetchImpl) {
  const prefix = "https://github.com/" + project + "/pull/";
  const number = row.url.slice(prefix.length);
  const links = body.match(/https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d{0,8}(?=[\s)>\],.;]|$)/gu) ?? [];
  const shortReference = body.split("\n").some(line => line.trimEnd().endsWith("(#" + number + ")"));
  check(row.url.startsWith(prefix) && (links.includes(row.url) || shortReference),
    "NEWS_SOURCE_SUPPLEMENT_INVALID", "补充材料没有对应本仓发行说明中的明确链接。");
  const pull = await readGithubSource(project + "/pulls/" + number, fetchImpl);
  const title = typeof pull?.title === "string" ? pull.title.replaceAll("\r\n", "\n").trim().slice(0, 200) : "";
  const detail = typeof pull?.body === "string" ? pull.body.replaceAll("\r\n", "\n").trim().slice(0, 3500) : "";
  const excerpt = title + "\n\n" + detail;
  check(pull?.html_url === row.url && pull.number === Number(number) && pull.base?.repo?.full_name === project &&
    pull.merged === true && Number.isFinite(Date.parse(pull.merged_at)) && Date.parse(pull.merged_at) <= Date.parse(source.publishedAt) &&
    title && detail && hashText(excerpt) === row.excerptHash && !scanSensitiveText(excerpt).length,
  "NEWS_SOURCE_SUPPLEMENT_INVALID", "补充材料的合并状态、内容或证据摘要已变化。");
  return { ...row, excerpt };
}

// v1 submissions originally contained only the sender's candidate digest. Recover
// the same historical three-line selection to verify those already signed bytes.
function originalCandidateText(header, body) {
  const statements = [];
  let fenced = false;
  for (const line of body.split("\n")) {
    if (/^\s*`{3}/u.test(line)) { fenced = !fenced; continue; }
    if (fenced || /^\s*(?:#|[>|<]|\[|https?:\/\/)/u.test(line)) continue;
    const text = line.trim().replace(/^[-*+]\s+/u, "")
      .replace(/\s*\(\[(?:#?\w+)\]\(https?:\/\/[^\s)]+\)\)/gu, "")
      .replace(/\[([^\]]+)\]\(https?:\/\/[^\s)]+\)/gu, "$1")
      .replace(/\s+by @\S+ in https?:\/\/\S+/gu, "").replaceAll("**", "").trim();
    if (text.length >= 24 && !/^(?:release(?:\b|\()|chore\b|(?:special )?thanks?\b|contributors?\b|changes since\b|full changelog|pip install\b)/iu.test(text)) {
      statements.push(text);
      if (statements.length === 3) break;
    }
  }
  return (header + "\n" + statements.join("\n")).slice(0, 1200);
}

async function verifyMarketSource(brief, source, section, entry, fetchImpl) {
  let result;
  try { result = await readMarketEditorialSource(source.url, Date.parse(brief.issuedAt), fetchImpl); }
  catch { throw new ApiError(502, "NEWS_SOURCE_TEMPORARY", "暂时未读到发行方的公开产品资讯。"); }
  const { candidate, releaseBody } = result ?? {};
  check(candidate && candidate.sourceUrl === source.url && candidate.publishedAt === source.publishedAt &&
    source.label === candidate.project + " · " + candidate.version &&
    (entry.label === candidate.project || entry.label === normalizeGenericProductNames(candidate.project).value) &&
    source.claimId === "C-" + source.sourceDigest.slice(0, 36),
  "NEWS_SOURCE_SCOPE", "市场选题须绑定允许的发行方来源、日期和事实编号。");
  const excerpt = candidate.sourceExcerpt;
  const [quote] = section.evidence;
  check(source.claimText === candidate.text && hashText(excerpt) === source.excerptHash && !scanSensitiveText(excerpt).length &&
    hashObject([source.url, candidate.text, excerpt]) === source.sourceDigest && source.reviewHash === marketEditorialSourceProof(source) &&
    section.evidence.length === 1 && releaseBody.split("\n").includes("- " + quote),
  "NEWS_SOURCE_EVIDENCE_CHANGED", "发行方原始公开资讯与签名稿引用不一致。");
  return { text:candidate.sourceLabel + " · " + source.publishedAt + "\n" + quote, excerpt };
}

async function verifySources(brief, fetchImpl, publicationMode) {
  const references = [], supplemental = [];
  const requested = brief.supplementalSources ?? [];
  checkSupplementalSources(requested, brief.sources.length);
  for (const [index, source] of brief.sources.entries()) {
    const section = brief.sections[index], entry = brief.figure.entries[index];
    if (publicationMode === OWNER_DIRECT_NEWS && isMarketEditorialSource(source.url)) {
      check(!requested.some(item => item.sourceIndex === index), "NEWS_SOURCE_SUPPLEMENT_INVALID", "市场资讯不接受发行记录补件。");
      const { text, excerpt } = await verifyMarketSource(brief, source, section, entry, fetchImpl);
      references.push({ id:newsClaimId(source.url, text, excerpt, publicationMode), url:source.url, label:source.label,
        text, excerpt, excerptHash:source.excerptHash, submittedSourceDigest:source.sourceDigest, submittedReviewHash:source.reviewHash });
      continue;
    }
    const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/releases\/tag\/([^/?#]+)$/u.exec(source.url);
    const project = match?.[1], tag = match && decodeURIComponent(match[2]);
    check(PUBLIC_FEEDS.has(project) && /^[A-Za-z0-9][A-Za-z0-9._+=-]{0,95}$/u.test(tag) &&
      match[2] === encodeURIComponent(tag) && source.label === project + " · " + tag &&
      (entry.label === project || entry.label === normalizeGenericProductNames(project).value) &&
      source.claimId === "C-" + source.sourceDigest.slice(0, 36), "NEWS_SOURCE_SCOPE", "信源、版本或图例超出正式发行源范围。");
    const release = await readGithubSource(project + '/releases/tags/' + encodeURIComponent(tag), fetchImpl);
    check(release?.draft === false && release.prerelease === false && release.tag_name === tag &&
      release.html_url === source.url && typeof release.body === "string" &&
      Number.isFinite(Date.parse(release.published_at)) && new Date(release.published_at).toISOString() === source.publishedAt,
    "NEWS_SOURCE_CHANGED", "第一方发布地址、版本或实际发布时间已变化。");
    const header = project + " · " + tag + " · " + source.publishedAt;
    const body = release.body.replaceAll("\r\n", "\n").slice(0, 4900).trim();
    const excerpt = header + "\n\n" + body;
    const points = section.evidence.map(normalize);
    check(body && hashText(excerpt) === source.excerptHash && !scanSensitiveText(excerpt).length &&
      points.every((point, i) => point.length >= 6 && normalize(body).includes(point) &&
        points.every((other, j) => j === i || !other.includes(point))) &&
      section.sourceUrl === source.url && entry.value === points.length && points.length > 0 &&
      hashObject([source.url, source.claimText ?? originalCandidateText(header, body), excerpt]) === source.sourceDigest,
    "NEWS_SOURCE_EVIDENCE_CHANGED", "官方发布正文与提交的证据摘录或图表数值不符。");
    // Bind the site claim to the re-read excerpt and the exact selected facts.
    const text = header + "\n" + points.join("\n");
    references.push({ id: newsClaimId(source.url, text, excerpt, publicationMode),
      url: source.url, label: source.label, text, excerpt, excerptHash: source.excerptHash,
      submittedSourceDigest: source.sourceDigest, submittedReviewHash: source.reviewHash });
    for (const row of requested.filter(item => item.sourceIndex === index)) {
      supplemental.push(await verifyPullRequest(row, source, project, body, fetchImpl));
    }
  }
  return { references, supplemental };
}

function fencedStore(store, assertActive) {
  // All editorial writes share the original single writer. Recheck inside the transaction
  // after asynchronous media validation and backup and immediately before committing.
  return { snapshot: fields => store.snapshot(fields),
    mutate: (event, action) => store.mutate(event, async state => {
      assertActive(state, event.type);
      const result = await action(state);
      assertActive(state, event.type);
      return result;
    }) };
}

async function approveSources(app, references, actor) {
  const ids = [];
  for (const source of references) {
    const candidate = { id: source.id, text: source.text, type: "project", state: "draft", publicLevel: "private",
      source: { url: source.url, label: source.label, visibility: "public" }, evidenceLevel: "B", sensitivity: "low", expiresAt: null };
    await app.store.mutate({ type: "news_inbox.source_documented", actor, payload: { claimId: source.id, excerptHash: source.excerptHash },
      includeState: false }, state => {
      const existing = state.claims.find(row => row.id === source.id);
      if (existing) {
        check(existing.text === source.text && existing.source?.url === source.url && existing.source?.visibility === "public",
          "NEWS_SOURCE_RECORD_CONFLICT", "本站已有同编号但内容不同的信源。");
        return JsonStore.noChange(source.id);
      }
      state.claims.push(candidate);
      return source.id;
    });
    const row = await app.service.approveClaim(source.id, { publicLevel: "approved_public", sourceExcerpt: source.excerpt },
      { actor, aiApproval: app.aiApproval });
    check(row.state === "approved" && row.publicLevel === "approved_public" && row.aiReview?.decision === "approve" &&
      row.aiReview.reviewerKeyId, "NEWS_SOURCE_REVIEW_MISSING", "官网信源尚未取得独立审批。");
    ids.push(row.id);
  }
  return ids;
}

async function authorizeDirectSources(store, references) {
  return store.mutate({ type:"news_inbox.owner_direct_sources", actor:OWNER_DIRECT_ACTOR,
    payload:{ claimIds:references.map(source => source.id), excerptHashes:references.map(source => source.excerptHash) }, includeState:false },
  state => {
    for (const source of references) {
      const existing = state.claims.find(row => row.id === source.id);
      if (existing) {
        check(existing.state === "approved" && existing.publicLevel === "approved_public" &&
          existing.sensitivity === "low" && existing.text === source.text && existing.source?.url === source.url &&
          existing.source?.label === source.label && existing.source?.visibility === "public" &&
          existing.authorizationMethod === "owner_signed_news",
        "NEWS_SOURCE_RECORD_CONFLICT", "此签名直发事实的原权限或内容已变化。");
        continue;
      }
      state.claims.push({ id:source.id, text:source.text, type:"project", state:"approved", publicLevel:"approved_public",
        source:{ url:source.url, label:source.label, visibility:"public" }, evidenceLevel:"B", sensitivity:"low",
        expiresAt:null, approvedBy:OWNER_DIRECT_ACTOR, approvedAt:new Date().toISOString(), authorizationMethod:"owner_signed_news" });
    }
    return references.map(source => source.id);
  }).then(({ result }) => result);
}

export function reconcilePublishedNewsBrief({ app, previous, briefHash, taskId, mandateId, publicationMode }) {
  const origin = configuredOrigin(app);
  if (!origin || !previous?.editionId || !previous.assetId || !SHA.test(briefHash)) return null;
  const path = "/zh/visuals/" + newsSlug(mandateId, taskId);
  const state = app.store.snapshot(["websiteRoutes", "websiteReleases", "editions"]);
  const route = state.websiteRoutes.find(row => row.canonicalPath === path);
  const release = state.websiteReleases.find(row => row.id === route?.activeReleaseId);
  const receipt = release?.receipt;
  const edition = state.editions.find(row => row.id === previous.editionId && row.snapshotHash === previous.editionHash);
  const image = edition?.assetRefs.find(ref => ref.role === "image" && ref.assetId === previous.assetId);
  const approval = release?.publicApproval;
  const authorized = publicationMode === OWNER_DIRECT_NEWS
    ? approval?.authorizationMethod === "owner_signed_news" && approval.approvedBy === OWNER_DIRECT_ACTOR && approval.snapshotHash === release.snapshotHash
    : approval?.aiApproval?.snapshotHash === release?.snapshotHash && Boolean(approval?.aiApproval?.reviewerKeyId);
  if (release?.status !== "published" || !image || release.editionId !== edition.id ||
    approval?.authorizationNote !== authorizationNote(briefHash, publicationMode) || !authorized ||
    receipt?.verificationMethod !== "server_readback" || receipt.dataMode !== "real" || receipt.releaseId !== release.id ||
    receipt.snapshotHash !== release.snapshotHash || receipt.canonicalUrl !== origin + path ||
    !receipt.assetHashes?.some(row => row.assetId === image.assetId && row.sha256 === image.sha256)) return null;
  return { url: receipt.canonicalUrl, releaseId: release.id, snapshotHash: release.snapshotHash };
}

export async function publishNewsBrief({ app, brief, mandateId, taskId, briefHash, expiresAt, publicationMode, assertActive, checkpoint, previous = {},
  reviewPricing, reserveReview, settleReview, hasReview = () => false, stage = async () => {}, fetchImpl = fetch }) {
  const direct = publicationMode === OWNER_DIRECT_NEWS;
  const origin = configuredOrigin(app);
  check(origin && (direct || scopedApprovals.has(app.aiApproval) && app.editorial.aiApproval === app.aiApproval) &&
    hashObject(brief) === briefHash, "NEWS_PUBLICATION_SCOPE", "请在绑定正式官网及独立审核工位的收稿队列执行。");
  if (!direct) validatePricing(reviewPricing);
  const actor = direct ? OWNER_DIRECT_ACTOR : "news-editorial-worker";
  const ctx = (step, entity) => ({ actor, method: "local", ifMatch: entity?.etag, idempotencyKey: hashObject([taskId, briefHash, step]) });
  const store = fencedStore(app.store, (state, event) => {
    assertActive(state);
    if (direct || event === "claim.approved") {
      check(isOfficialNewsDestination(newsDestination(state), app.publicOrigin), "NEWS_CLAIM_AUTHORITY_MISMATCH",
        "批准前本站正式目的地的授权已变化。");
    }
  });
  const service = new GeoOsService({ ...app.service, store });
  const editorial = new EditorialService({ ...app.editorial, geoService: service, store, ...(direct && { aiApproval:null }) });
  try {
    assertActive();
    if (!direct) await stage("reader_quality");
    const readerGuide = direct ? null : checkNewsReaderGuide(brief.readerGuide, brief.sources.length);
    const useNewPresentation = previous.readerPresentationVersion === NEWS_READER_PRESENTATION_V2;
    // Unversioned rows may already have an upload or a signed review even if
    // the following checkpoint was lost. Resolve them with the original bytes.
    check(previous.readerPresentationVersion === undefined || useNewPresentation,
      "NEWS_READER_PRESENTATION_INVALID", "无法回读已受理投稿的操作卡版式版本。");
    const copy = newsReaderCopy(brief, readerGuide, { singleSentenceSeparator: useNewPresentation });
    await stage("source_check");
    const { references, supplemental } = previous.references && previous.supplemental ? previous : await verifySources(brief, fetchImpl, publicationMode);
    const lane = previous.reviewLane ?? scopedApprovals.get(app.aiApproval);
    if (!previous.references || !previous.supplemental || !direct && !previous.reviewLane) {
      await checkpoint({ references, supplemental, ...(!direct && { reviewLane:lane }) });
    }
    const binding = { mandateId, taskId, briefHash, origin, ...(publicationMode && { publicationMode }) };
    const privacy = newsPrivacyReferences({ ...binding, references });
    const destination = () => newsDestination(app.store.snapshot(["destinations"]));
    const job = { binding, article: { title: brief.title, intro: brief.intro }, references, supplemental, privacy, lane,
      readerGuide, stage, assertActive, destination, expiresAt, hasReview, pricing: reviewPricing, reserveReview, settleReview };
    return await scope.run(job, async () => {
      await stage("visual_render");
      assertActive();
      let asset = previous.assetId ? app.mediaAssets.getAsset(previous.assetId) : null;
      let fontSha256 = previous.fontSha256;
      const visualHash = direct ? briefHash : hashObject(readerGuide);
      let visualSha256 = previous.visualSha256;
      let png;
      if (direct) {
        if (asset) {
          check(previous.visualHash === visualHash && previous.visualSha256 === asset.sha256 && previous.visualAlt && previous.visualCaption,
            "NEWS_VISUAL_RENDER_FAILED", "已登记封面与签名稿及准确图片摘要不一致。");
        } else {
          png = await renderNewsMarketIllustration(brief);
          visualSha256 = png.sha256;
        }
      } else if (asset) {
        check(previous.visualHash === visualHash && previous.visualSha256 === asset.sha256 && fontSha256 === RENDERER_PINS.fontSha256 &&
          (previous.visualEvidenceVersion === undefined || previous.visualEvidenceVersion === READER_VISUAL_EVIDENCE_VERSION),
          "NEWS_VISUAL_RENDER_FAILED", "已登记图片与签名操作卡的准确字节不一致。");
      } else {
        png = await renderNewsReaderVisual(readerGuide, { keepSlashCommandsTogether: useNewPresentation });
        fontSha256 = png.fontSha256;
        visualSha256 = png.sha256;
      }
      if (!asset) {
        assertActive();
        asset = await app.mediaAssets.upload(Readable.from([png.bytes]), { contentType: png.mime, contentLength: png.bytes.length,
          name: direct ? MARKET_VISUAL_NAME : READER_VISUAL_NAME, expectedSha256: png.sha256 }, ctx("reader-visual-upload"));
        await checkpoint({ assetId: asset.id, visualHash, visualSha256, ...(direct
          ? { visualAlt:png.alt, visualCaption:png.caption }
          : { fontSha256, visualEvidenceVersion: READER_VISUAL_EVIDENCE_VERSION }) });
      }
      if (!direct) await stage("source_review");
      const claimIds = direct ? await authorizeDirectSources(store, references)
        : await approveSources({ store, service, aiApproval: app.aiApproval }, references, actor);
      assertActive();
      if (!direct) await stage("media_review");
      if (asset.status !== "reviewed" && direct) {
        asset = await app.mediaAssets.authorizeSignedNewsCover(asset.id, {
          sha256:asset.sha256, rightsConfirmed:true, privacyConfirmed:true,
          rightsNote:"站方以本站生成且授权的示意素材为本期签名稿制作封面，图片仅作概念说明。",
        }, ctx("reader-visual-review", asset), state => {
          assertActive(state);
          check(isOfficialNewsDestination(newsDestination(state), app.publicOrigin), "NEWS_DIRECT_SCOPE_INVALID", "官网发布范围已变化。");
        });
      }
      if (asset.status !== "reviewed" && !direct) {
        const legacyRightsNote = "本站根据签名稿中的读者操作卡生成本图。图中文字使用已固定的开源字体，已检查字形覆盖、实际渲染与版面。"
          + "图中文字：" + copy.alt + "。步骤对应来源：" + readerGuide.steps.map(step => references[step.evidenceIndex].url).join("、") + "。";
        job.readerVisual = { assetId: asset.id, sha256: visualSha256, fontSha256, readerGuideHash: visualHash,
          bytes: asset.size, width: asset.width, height: asset.height, legacyRightsNote };
        let rightsNote = READER_VISUAL_RIGHTS_NOTE;
        if (previous.assetId && previous.visualEvidenceVersion === undefined) {
          // Select the previous review note before MediaAssets computes its idempotency fingerprint.
          const inspected = await inspectApprovalMedia(await app.mediaAssets.openVerifiedAsset(asset.id, { sha256: visualSha256, forceVerify: true }));
          const input = mediaApprovalInput(asset, inspected, { rightsNote: legacyRightsNote, actor });
          const original = aiApprovalWorkOrder({ ...input, evidence: { ...input.evidence, signedNewsSubmission: binding } });
          if (hasReview(original.evidenceHash)) rightsNote = legacyRightsNote;
          else await checkpoint({ visualEvidenceVersion: READER_VISUAL_EVIDENCE_VERSION });
        }
        asset = await app.mediaAssets.review(asset.id, { sha256: asset.sha256, rightsConfirmed: true, privacyConfirmed: true,
          rightsNote }, ctx("reader-visual-review", asset));
      }
      const assetAuthorized = direct ? asset.review?.authorizationMethod === "owner_signed_news" && asset.review.reviewedBy === OWNER_DIRECT_ACTOR
        : Boolean(asset.review?.aiApproval?.reviewerKeyId);
      check(asset.status === "reviewed" && asset.review?.sha256 === asset.sha256 && assetAuthorized,
        direct ? "NEWS_DIRECT_SCOPE_INVALID" : "NEWS_MEDIA_REVIEW_MISSING", "发布图须绑定准确图片字节和本次授权。");
      privacy.media = asset;
      const ref = { assetId: asset.id, sha256: asset.sha256, role: "image",
        alt:direct ? png?.alt ?? previous.visualAlt : copy.alt, caption:direct ? png?.caption ?? previous.visualCaption : copy.caption };
      const image = { type:"image", assetId:asset.id, alt:ref.alt, caption:ref.caption };
      const blocks = direct ? [image, ...copy.blocks] : [...copy.blocks, image];
      const { body } = copy;
      const story = await editorial.createStory({ workingTitle: brief.title, claimIds }, ctx("story"));
      const edition = await editorial.createEdition(story.id, { locale: "zh-CN", format: "image_text", title: brief.title,
        summary: brief.intro, body, blocks, claimIds, assetRefs: [ref] }, ctx("edition", story));
      check(edition.title === brief.title && edition.summary === brief.intro && edition.body === body &&
        hashObject(edition.blocks) === hashObject(blocks) && edition.assetRefs[0]?.alt === ref.alt &&
        edition.assetRefs[0]?.caption === ref.caption, "NEWS_COPY_CHANGED", "站内文字规范化改变了已签内容，需重新审阅投稿。");
      await checkpoint({ editionId: edition.id, editionHash: edition.snapshotHash });
      const slug = newsSlug(mandateId, taskId);
      const input = { destinationId: "official-site", slug, editionSnapshotHash: edition.snapshotHash,
        expectedPreviousReleaseId: null, publicationAuthorized: true,
        authorizationNote: authorizationNote(briefHash, publicationMode) };
      let result;
      try {
        result = direct ? await editorial.publishOwnerSignedNewsEdition(edition.id, input, ctx("publication", edition))
          : await editorial.publishEditionWithAi(edition.id, input, ctx("publication", edition));
      } catch (error) {
        if (/^(?:READBACK_|AI_PUBLICATION_READBACK_REQUIRED$)/u.test(error.code)) await stage("public_readback");
        throw error;
      }
      await stage("public_readback");
      const receipt = result?.receipt;
      check(result?.status === "published" && receipt?.dataMode === "real" && receipt.verificationMethod === "server_readback" &&
        receipt.releaseId === result.releaseId && SHA.test(receipt.snapshotHash) && receipt.canonicalUrl === origin + "/zh/visuals/" + slug &&
        receipt.assetHashes?.some(item => item.assetId === asset.id && item.sha256 === asset.sha256),
      "NEWS_READBACK_INCOMPLETE", "正式页面与实际图像尚未通过独立回读。");
      return { url: receipt.canonicalUrl, releaseId: result.releaseId, snapshotHash: receipt.snapshotHash };
    });
  } catch (error) {
    if (retryable.has(error.code)) error.retryable = true;
    throw error;
  }
}
