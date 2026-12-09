import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { hashObject, hashText } from "../src/domain/hash.mjs";
import { marketEditorialSourceProof, readMarketEditorialSource } from "../src/domain/market-editorial-sources.mjs";
import { normalizeGenericProductNames } from "../src/domain/product-naming.mjs";
import { newsReviewScope } from "../src/domain/news-editorial-references.mjs";
import { TEXT_PRIMARY_MODEL } from "../src/model-routing/registry.mjs";
import { JsonStore } from "../src/storage/json-store.mjs";
import { loadSeedState, migrateEditorialState } from "../src/services/bootstrap.mjs";
import { createAiApproval, aiApprovalKeyId, aiApprovalWorkerAuthorization, aiApprovalWorkOrder, judgeAiApproval, signAiApproval } from "../src/services/ai-approval.mjs";
import { createEditorialBackup } from "../src/services/editorial-backup.mjs";
import { EditorialService } from "../src/services/editorial-service.mjs";
import { GeoOsService } from "../src/services/geo-os-service.mjs";
import { MediaAssets } from "../src/services/media-assets.mjs";
import { createGeoOsServer } from "../src/http/server.mjs";
import { createWebsiteReadback } from "../src/services/website-readback.mjs";
import { newsReviewCost, publishNewsBrief, reconcilePublishedNewsBrief, scopeNewsReviews } from "../src/services/news-inbox-publication.mjs";
import { NEWS_READER_PRESENTATION_V2 } from "../src/services/news-inbox.mjs";
import { newsReaderCopy } from "../src/services/news-reader-visual.mjs";

const origin = "https://pengmanager.com", project = "langchain-ai/langgraph", tag = "v1.2.3";
const url = "https://github.com/" + project + "/releases/tag/" + tag;
const diagnosticNote = "An isolated acceptance fixture verifies streaming diagnostics.";
const pullUrl = "https://github.com/" + project + "/pull/42";
const pullBody = "The diagnostic field appears when streaming is enabled.";
const pullTitle = "Document streaming diagnostics";
const readerGuide = { audience: "负责诊断的开发者", problem: "确认流式诊断能否帮助定位一次失败",
  steps: [{ instruction: "回读本次发行说明，确认诊断更新的适用版本。", evidenceIndex: 0 },
    { instruction: "在测试环境触发一次失败，查看流式诊断记录。", evidenceIndex: 0 }],
  verification: "保留实际看到的诊断结果，或者记下未出现的条件。" };
const pricing = { model: "deepseek-flash", currency: "CNY", inputPerMillion: 100, cacheHitPerMillion: 20,
  outputPerMillion: 200, reference: "test-tariff-in-fen" };
const mandateId = "mandate-" + "a".repeat(64), taskId = "task-" + "b".repeat(64);

async function fixture(t, options = {}) {
  const note = options.note ?? diagnosticNote;
  const directory = await mkdtemp(join(await realpath(tmpdir()), "pm-news-worker-test-"));
  const store = new JsonStore({ filePath: join(directory, "state.json"), writerLock: true });
  await store.open(() => loadSeedState(resolve("tests/fixtures/orca-legacy/seed")));
  await migrateEditorialState(store, { publicOrigin: origin });
  const key = generateKeyPairSync("ed25519"), publicKey = key.publicKey.export({format: "der", type: "spki"}).toString("base64url");
  await writeFile(join(directory, "reviewer-public-key.json"), JSON.stringify({ publicKey }), { mode: 0o600 });
  const approval = createAiApproval({ directory, origin, waitMs: 0 });
  const holds = new Map();
  const settleWorkerResult = (id, statement) => context.settleReview(newsReviewCost(pricing, statement, id));
  let aiApproval;
  const request = (privateKey, publicKey, action, body) => aiApproval.worker(action, body,
    aiApprovalWorkerAuthorization(privateKey, aiApprovalKeyId(publicKey), origin, action, body));
  let claimOtherLane;
  if (options.dedicated) {
    const directory2 = await mkdtemp(join(await realpath(tmpdir()), "pm-main-review-isolate-"));
    t.after(() => rm(directory2, {recursive:true,force:true}));
    const mainKey = generateKeyPairSync("ed25519");
    const mainPublic = mainKey.publicKey.export({format:"der",type:"spki"}).toString("base64url");
    await writeFile(join(directory2,"reviewer-public-key.json"), JSON.stringify({publicKey:mainPublic}),{mode:0o600});
    aiApproval = scopeNewsReviews(createAiApproval({directory:directory2,origin,waitMs:0}),{
      newsReviewer:{ keyId:aiApprovalKeyId(publicKey), approval },
      assertWorkerDispatch:id => holds.has(id), settleWorkerResult,
    });
    claimOtherLane = () => request(mainKey.privateKey,mainPublic,"claim",{claimId:randomUUID()});
  } else aiApproval = scopeNewsReviews(approval, { settleWorkerResult });
  if (options.captureReview) {
    const review = aiApproval.review;
    aiApproval.review = input => {
      options.captureReview(input, newsReviewScope.getStore());
      return review(input);
    };
  }
  const service = new GeoOsService({ store });
  let editorial;
  const mediaAssets = new MediaAssets({ store, aiApproval, publicAssetAuthorizer: (id, sha) => editorial.isAssetPublic(id, sha) });
  await mediaAssets.initialize();
  const backup = createEditorialBackup({ store, mediaAssets });
  let active = true;
  const grant = { mandateId, state: "active", expiresAt: Date.now() + 120_000 };
  const beforeActivation = options.revokeDuringBackup ? async (...args) => {
    const saved = await backup(...args);
    active = false;
    return saved;
  } : backup;
  editorial = new EditorialService({ store, geoService: service, mediaAssets, publicOrigin: origin, beforeActivation });
  const dest = editorial.getDestination("official-site");
  await editorial.updateDestination(dest.id, { visibility: "public", status: "active", identityConfirmed: true, policyStatus: "reviewed",
    policyCheckedAt: new Date().toISOString(), reviewNote: "Isolated HTTP acceptance fixture." },
    { actor: "isolated-admin", method: "local", ifMatch: dest.etag, idempotencyKey: randomUUID() });
  async function pauseDestination() {
    const destination = editorial.getDestination("official-site");
    await editorial.updateDestination(destination.id, { status: "paused", reason: "Isolated destination changed." },
      { actor: "isolated-admin", method: "local", ifMatch: destination.etag, idempotencyKey: randomUUID() });
  }
  if (options.pauseDestination) await pauseDestination();
  editorial.aiApproval = aiApproval;
  const server = createGeoOsServer({ service, editorial, mediaAssets, publicDir: resolve("public"), publicWebsite: true });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  const local = "http://127.0.0.1:" + server.address().port;
  const readPaths = [];
  editorial.verifyReadback = createWebsiteReadback({ origin, fetchImpl: async (target, init) => {
    assert.equal(new URL(target).origin, origin);
    const path = new URL(target).pathname;
    readPaths.push(path);
    const res = await fetch(local + path, init);
    return new Response(res.body, { status: res.status, headers: res.headers });
  } });
  t.after(async () => {
    await new Promise(done => server.close(done));
    await store.close();
    await rm(directory, { force: true, recursive: true });
  });
  const at = new Date(Date.now() - 60_000).toISOString();
  const releaseBody = note + (options.supplement ? "\n* Document streaming diagnostics (#42)" : "");
  const excerpt = project + " · " + tag + " · " + at + "\n\n" + releaseBody;
  const sourceDigest = hashObject([url,note,excerpt]);
  const brief = { title: options.title ?? "开发工具更新了诊断信息", intro: options.intro ?? "本期记录一项发行说明里提及的诊断更新。", sections: [
    { heading: "诊断信息", body: options.duplicate ? "本期记录一项发行说明里提及的诊断更新！" :
      "发行说明提到流式诊断。使用这一功能的开发者可以参考该版本的发行记录。", evidence:[note], sourceUrl:url }
  ], sources: [{ label: project + " · " + tag, url, publishedAt: at, sourceDigest, claimText: note,
    claimId: "C-" + sourceDigest.slice(0,36), excerptHash: hashText(excerpt), reviewHash: hashText("upstream review") }],
    figure: { caption: "本期各项目选录的更新要点数", alt: project + "，1 项", entries: [{label:project,value:1}] },
    ...(options.legacy ? {} : { readerGuide: options.guide ?? readerGuide }),
    ...(options.supplement ? { supplementalSources: [{ sourceIndex: 0, url: pullUrl,
      excerptHash: hashText(pullTitle + "\n\n" + pullBody) }] } : {}) };
  const previous = options.readerPresentationVersion === undefined ? {} : { readerPresentationVersion: options.readerPresentationVersion };
  const settlements = new Map(), orders = [], modelMessages = new Map();
  let lostVisualCheckpoint = false;
  const legacyMedia = {};
  const maxMinor = Math.ceil((TEXT_PRIMARY_MODEL.contextTokens * pricing.inputPerMillion +
    TEXT_PRIMARY_MODEL.maxOutputTokens * pricing.outputPerMillion) / 1_000_000);
  const context = { app: { store, service, aiApproval, editorial, mediaAssets, publicOrigin: origin }, brief, briefHash: hashObject(brief),
    mandateId, taskId, expiresAt: Date.now() + 60_000, previous, hasReview: id => holds.has(id),
    checkpoint: async patch => {
      if (options.interruptBeforeVisualCheckpoint && patch.assetId && !lostVisualCheckpoint) {
        lostVisualCheckpoint = true;
        throw new Error("fixture interruption after asset upload");
      }
      Object.assign(previous, patch);
      await store.mutate({ type:"news_inbox.fixture_checkpoint", actor:"isolated-fixture" }, state => {
        state.newsInboxEntries = [{ mandateId, taskId, briefHash:context.briefHash,
          ...(context.publicationMode && { publicationMode:context.publicationMode }), progress:structuredClone(previous) }];
      });
    }, assertActive: () => {
      if (!active) throw Object.assign(new Error("revoked"), {code:"GRANT_REVOKED"});
      return grant;
    }, reviewPricing: pricing, reserveReview: async hold => {
      if (options.noFunds) throw Object.assign(new Error("over budget"),{code:"NEWS_REVIEW_BUDGET_EXCEEDED"});
      if (holds.has(hold.id)) assert.deepEqual(holds.get(hold.id),hold);
      holds.set(hold.id,hold);
    }, settleReview: async cost => {
      assert.ok(holds.has(cost.id));
      if (settlements.has(cost.id)) assert.deepEqual(settlements.get(cost.id), cost);
      settlements.set(cost.id,cost);
    }, fetchImpl: async (address, settings) => {
      assert.equal(settings.redirect,"error");
      if (address === "https://api.github.com/repos/" + project + "/pulls/42") {
        assert.ok(options.supplement);
        return Response.json({ html_url: pullUrl, title: pullTitle, body: pullBody, merged: true, number: 42,
          merged_at: options.supplement === "late" ? new Date().toISOString() : at, base: { repo: { full_name: project } } });
      }
      assert.equal(address, "https://api.github.com/repos/" + project + "/releases/tags/" + tag);
      return Response.json({ html_url: url, tag_name: tag, published_at: at, draft:false, prerelease:false, body:options.changed ? note + " changed" : releaseBody });
    } };
  const claimText = project + " · " + tag + " · " + at + "\n" + note;
  const claimId = "C-news-" + hashObject([url, claimText, excerpt]).slice(0, 40);
  const oldEvidence = { claim: { id: claimId, type: "project", text: claimText, state: "draft", publicLevel: "private",
    sensitivity: "low", expiresAt: null, evidenceLevel: "B", source: { label: project + " · " + tag, visibility: "public", url } },
    requestedPublicLevel: "approved_public", sourceExcerpt: excerpt };
  const originalId = aiApprovalWorkOrder({ kind: "geo_claim", subjectId: claimId, snapshotHash: hashObject(oldEvidence), criteria: [
    "判断可用的来源证据是否支持这条事实原文的每项限定条件。仅有来源名称或地址须如实保留证据缺口。",
    "检查事实时效、语义准确性和请求的公开范围。不得扩大公开级别或把模型判断变成第三方披露许可。",
  ], evidence: { ...oldEvidence, signedNewsSubmission: { mandateId, taskId, briefHash: context.briefHash, origin } } }).evidenceHash;
  if (options.inFlight) {
    holds.set(originalId, { id: originalId, maxMinor, pricing });
  }
  async function reserveLegacyMedia() {
    delete previous.visualEvidenceVersion;
    const { asset, handle } = await mediaAssets.openVerifiedAsset(previous.assetId, { sha256: previous.visualSha256, forceVerify: true });
    let bytes;
    try { bytes = await handle.readFile(); }
    finally { await handle.close(); }
    const alt = ["操作与核验", "适用读者：" + readerGuide.audience, readerGuide.problem,
      ...readerGuide.steps.map((step, index) => `${index + 1}. ${step.instruction}`), "核验结果：" + readerGuide.verification].join("。");
    const rightsEvidence = "本站根据签名稿中的读者操作卡生成本图。图中文字使用已固定的开源字体，已检查字形覆盖、实际渲染与版面。"
      + "图中文字：" + alt + "。步骤对应来源：" + url + "、" + url + "。";
    const order = aiApprovalWorkOrder({ kind:"editorial.media", subjectId:asset.id, snapshotHash:asset.sha256,
      evidence:{ mime:asset.mime, name:asset.name, rightsEvidence, authorizedBy:"news-editorial-worker",
        signedNewsSubmission:{ mandateId, taskId, briefHash:context.briefHash, origin } },
      criteria:["核对实际素材和登记的准确摘要，来源与有效使用许可须能从证据判断。",
        "检查实际内容中的未获准个人、客户或其他敏感资料。只凭上传者说通过不能批准。",
        "授权、隐私或实际内容有缺项时给出具体补充项，不假设已经取得许可。"],
      images:[{ mime:asset.mime, bytes }] });
    legacyMedia.order = order;
    holds.set(order.evidenceHash, { id:order.evidenceHash, maxMinor, pricing });
  }
  async function run() {
    for (let i=0; i<8; i++) {
      try { return await publishNewsBrief(context); }
      catch (error) {
        if (error.code !== "AI_APPROVAL_PENDING") throw error;
        assert.equal(error.retryable,true);
      }
      if (options.dedicated) assert.deepEqual(await claimOtherLane(),{reviewId:null});
      const call = (action,body) => request(key.privateKey,publicKey,action,body);
      const job = await call("claim",{claimId:randomUUID()});
      assert.ok(holds.has(job.reviewId), "budget was reserved before dispatch");
      const order = job.order;
      orders.push(order);
      if (order.kind === "geo_claim") {
        const row = store.snapshot(["claims"]).claims.find(claim => claim.id === order.subjectId);
        assert.equal(row.publicLevel, "private", "the exact fact is private while independent approval is pending");
      }
      const status = options.reviewDecision?.(order) ?? (options.rejectKind === order.kind ? "fail" : options.unknownKind === order.kind ? "unknown" : "pass");
      // Generated model output and provider usage are isolated fixtures. The actual
      // worker checks, Ed25519 signature, site readback and media bytes are exercised.
      const receipt = await judgeAiApproval(order, { async completeTask({ messages }) {
        modelMessages.set(order.kind, messages);
        return { value: {
          decision: status === "fail" ? "reject" : status === "unknown" ? "needs_evidence" : "approve", rationale: "Isolated fixture",
          findings: Object.keys(order.criteria).map(criterion => ({ criterion, status, reason:"Isolated fixture" })) },
        receipt: { schemaVersion:"workloom.model-receipt/v1", policy:{scene:"approval.decision"}, requestedModel:pricing.model,
          returnedModel:pricing.model, finishReason:"stop", responseId:randomUUID(), requestHash:order.evidenceHash,
          responseHash:order.evidenceHash, wireSha256:order.evidenceHash, policyHash:order.evidenceHash,
          usage:{inputTokens:3000,promptCacheHitTokens:500,promptCacheMissTokens:2500,outputTokens:1200,totalTokens:4200} } };
      } });
      await call("complete",{ reviewId:job.reviewId, leaseId:job.leaseId, proof:signAiApproval(receipt,key.privateKey,publicKey) });
      if (options.pauseAfterClaim && order.kind === "geo_claim") await pauseDestination();
      if (options.mediaInFlight && order.kind === "geo_claim") await reserveLegacyMedia();
      if (options.swapVisualAfterClaim && order.kind === "geo_claim") previous.visualSha256 = hashText("changed staged visual");
    }
    assert.fail("Unexpected additional review order");
  }
  return { context, holds, settlements, run, orders, modelMessages, legacyMedia, readPaths, store, local, originalId, claimId };
}

test("signed review replays, real PNG, frozen claims and official HTML/media readback", async t => {
  const f = await fixture(t, { supplement: "valid" });
  const result = await f.run();
  assert.match(result.url,/^https:\/\/pengmanager\.com\/zh\/visuals\/ai-bot-news-/u);
  assert.deepEqual(f.orders.map(x => x.kind), ["geo_claim", "editorial.media", "editorial.variant", "editorial.website_release"]);
  const claim = f.orders[0], authority = claim.evidence.siteNewsClaimAuthority;
  assert.equal(authority.claimId, claim.subjectId);
  assert.equal(authority.snapshotHash, claim.snapshotHash);
  assert.equal(authority.destinationId, "official-site");
  assert.equal(authority.origin, origin);
  assert.equal(authority.canonicalPath, new URL(result.url).pathname);
  assert.equal(authority.excerptHash, hashText(claim.evidence.sourceExcerpt));
  assert.equal(authority.storedPublicLevel, "private");
  assert.equal(authority.publicationRequiresSeparateApproval, true);
  assert.match(claim.criteria["criterion-2"], /暂存级别/u);
  assert.notEqual(claim.evidenceHash, f.originalId);
  const media = f.orders[1], image = media.images[0], mediaAuthority = media.evidence.siteNewsMediaAuthority;
  assert.equal(image.mime, "image/png");
  assert.equal(mediaAuthority.asset.assetId, media.subjectId);
  assert.equal(mediaAuthority.asset.sha256, media.snapshotHash);
  assert.equal(mediaAuthority.asset.sha256, createHash("sha256").update(Buffer.from(image.data,"base64")).digest("hex"));
  assert.equal(mediaAuthority.asset.bytes, image.bytes);
  assert.equal(mediaAuthority.asset.width, 896);
  assert.equal(mediaAuthority.canonicalPath, new URL(result.url).pathname);
  assert.equal(mediaAuthority.destinationId, "official-site");
  assert.equal(mediaAuthority.publicationRequiresSeparateApproval, true);
  assert.equal(mediaAuthority.render.readerGuideHash, hashObject(readerGuide));
  assert.equal(mediaAuthority.render.font.name, "Noto Sans SC");
  assert.equal(mediaAuthority.render.font.license, "OFL-1.1");
  assert.equal(mediaAuthority.render.font.sha256, f.context.previous.fontSha256);
  assert.match(mediaAuthority.render.font.licenseUrl, /\/ofl\/notosanssc\/OFL\.txt$/u);
  assert.match(mediaAuthority.render.font.use, /另行分发字体软件.*保留版权声明/u);
  assert.equal(mediaAuthority.intendedReader, readerGuide.audience);
  assert.deepEqual(mediaAuthority.render.visibleContent, { title:"操作与核验", problem:readerGuide.problem,
    steps:readerGuide.steps.map((step, index) => ({ number:index+1, text:step.instruction })),
    verificationLabel:"核验结果", verification:readerGuide.verification });
  assert.ok(!JSON.stringify(mediaAuthority.render.visibleContent).includes(readerGuide.audience));
  assert.equal(mediaAuthority.sources[0].url, url);
  assert.equal(mediaAuthority.sources[0].excerptHash, hashText(mediaAuthority.sources[0].excerpt));
  assert.deepEqual(mediaAuthority.supplementalSources, [{ sourceIndex:0, url:pullUrl,
    excerpt:pullTitle + "\n\n" + pullBody, excerptHash:hashText(pullTitle + "\n\n" + pullBody) }]);
  assert.deepEqual(mediaAuthority.stepSources, [{ number:1, sourceIndex:0 }, { number:2, sourceIndex:0 }]);
  assert.equal(f.modelMessages.get("editorial.media")[1].content[1].image_url.url, "data:image/png;base64," + image.data);
  assert.equal(f.orders[2].evidence.verifiedReleaseNotes[0].url, url);
  assert.deepEqual(f.orders[2].evidence.readerGuide, readerGuide);
  for (const order of f.orders.slice(1)) {
    assert.deepEqual(order.evidence.signedArticle, { title: f.context.brief.title, intro: f.context.brief.intro });
    assert.equal(order.evidence.signedNewsSubmission.briefHash, f.context.briefHash);
    assert.match(Object.values(order.criteria).at(-1), /同一个问题.*权限、角色或适用条件/u);
  }
  assert.equal(f.orders[2].evidence.verifiedPullRequests[0].excerpt, pullTitle + "\n\n" + pullBody);
  assert.match(Object.values(f.orders[2].criteria).join(" "), /可执行步骤/);
  const page = await (await fetch(f.local + new URL(result.url).pathname)).text();
  const article = page.match(/<article class="reading-page"[\s\S]+?<\/article>/u)[0];
  assert.equal(article.split(f.context.brief.intro).length, 2);
  assert.match(article, /在测试环境触发一次失败/u);
  assert.doesNotMatch(article, /本期各项目选录的更新要点数/u);
  assert.ok(f.readPaths.some(path => path.startsWith("/public-media/")));
  assert.deepEqual([...f.settlements.values()].map(x => x.actualMinor), [1,1,1,1]);
  assert.deepEqual(reconcilePublishedNewsBrief(f.context), result);
  assert.equal(reconcilePublishedNewsBrief({ ...f.context, briefHash: hashText("changed") }), null);
  assert.deepEqual(await f.run(), result);
  assert.equal(f.store.snapshot(["websiteReleases"]).websiteReleases.length,1);
});

test("a previously reserved legacy fact order resumes exactly once with its original evidence hash", async t => {
  const f = await fixture(t, { inFlight: true });
  await f.run();
  assert.equal(f.orders[0].evidenceHash, f.originalId);
  assert.equal(f.orders[0].evidence.siteNewsClaimAuthority, undefined);
  assert.match(f.orders[0].criteria["criterion-2"], /不得扩大公开级别/u);
  assert.equal(f.holds.size, 4);
  assert.equal(f.settlements.size, 4);
});

test("a reserved legacy PNG review retains its exact original request and does not incur a second media charge", async t => {
  const f = await fixture(t, { mediaInFlight:true });
  await f.run();
  assert.deepEqual(f.orders[1], f.legacyMedia.order);
  assert.equal(f.orders[1].evidence.siteNewsMediaAuthority, undefined);
  const asset = f.context.app.mediaAssets.getAsset(f.orders[1].subjectId);
  assert.equal(asset.review.rightsNote, f.legacyMedia.order.evidence.rightsEvidence);
  assert.equal(asset.review.aiApproval.evidenceHash, f.legacyMedia.order.evidenceHash);
  assert.equal(f.holds.size, 4);
  assert.equal(f.settlements.size, 4);
});

test("the three pre-decision work orders replay byte-for-byte against their existing reservations", async t => {
  // Recorded independently by the b5d8a75 issuer before the reader-decision criterion existed.
  const historicalCriteria = {
    "editorial.media": "bc218f7cde2aa8375339cde3a4c82dc0f604e75118a6d38bfd25d1d67d43aacc",
    "editorial.variant": "c4ece02f17038dff3a947c465977d406be13f93ad618d9198eca1f661ebc3e9b",
    "editorial.website_release": "ecd50db80fa008331bc9792b743b8e72f18aaef89f18e60ca26f2f51e9159959",
  };
  const inputs = new Map();
  const f = await fixture(t, { captureReview: (input, job) => inputs.set(input.kind, { input, job }) });
  await f.run();
  for (const current of f.orders.slice(1)) {
    const { input, job } = inputs.get(current.kind);
    const { signedArticle, ...previousEvidence } = current.evidence;
    assert.equal(signedArticle.title, f.context.brief.title);
    const previousCriteria = Object.values(current.criteria).filter(text => !text.includes("同一个问题"));
    assert.equal(previousCriteria.length, Object.keys(current.criteria).length - 1);
    await newsReviewScope.run({ ...job, lane: "default" }, async () => {
      const previousOrder = aiApprovalWorkOrder({ ...input, criteria: previousCriteria, evidence: previousEvidence });
      assert.equal(hashObject(previousOrder.criteria), historicalCriteria[current.kind]);
      const reserved = [];
      const oldVerdict = new Error("Recorded order reached its original reviewer");
      const wrapped = scopeNewsReviews({ async review(request) {
        assert.equal(request.expectedReviewId, previousOrder.evidenceHash);
        assert.deepEqual(aiApprovalWorkOrder(request), previousOrder);
        throw oldVerdict;
      } });
      const oldJob = newsReviewScope.getStore();
      oldJob.hasReview = id => id === previousOrder.evidenceHash;
      oldJob.reserveReview = async ({ id }) => { reserved.push(id); };
      await assert.rejects(wrapped.review(input), error => error === oldVerdict);
      assert.deepEqual(reserved, [previousOrder.evidenceHash]);
    });
  }
});

test("an independent PNG order exposes an unrelated startup check and an omitted editor permission before publication", async t => {
  const cases = [
    { title: "批准外部服务会自动放行同名内置请求吗？", intro: "区分同名请求是否仍需单独批准。",
      note: "An approved external server does not approve a same-named built-in request.",
      verification: "观察扩展能否启动并显示帮助。", finding: "只能证明另一项功能可用" },
    { title: "共享工作区时谁可以写入文件？", intro: "团队需要判断同事能否保存修改。",
      note: "Write access in a shared folder requires an editor role.",
      verification: "确认工作区页面显示新的布局。", finding: "权限、角色或适用条件" },
  ];
  for (const example of cases) {
    const guide = { ...readerGuide, verification: example.verification };
    const f = await fixture(t, { ...example, guide, reviewDecision(order) {
      if (order.kind !== "editorial.media") return "pass";
      assert.deepEqual(order.evidence.signedArticle, { title: example.title, intro: example.intro });
      const authority = order.evidence.siteNewsMediaAuthority;
      assert.equal(authority.render.visibleContent.verification, example.verification);
      assert.ok(authority.sources[0].excerpt.includes(example.note));
      assert.ok(Object.values(order.criteria).some(text => text.includes(example.finding)));
      return "fail";
    } });
    await assert.rejects(f.run(), { code: "AI_APPROVAL_REJECTED" });
    assert.deepEqual(f.orders.map(order => order.kind), ["geo_claim", "editorial.media"]);
    assert.equal(f.holds.size, 2);
    assert.equal(f.settlements.size, 2);
    assert.equal(f.store.snapshot(["websiteReleases"]).websiteReleases.length, 0);
  }
});

test("private contact information in a signed lead never reaches the independent media order", async t => {
  const f = await fixture(t, { intro: "内部联络地址 reader@example.test 不应出现在审核资料中。" });
  await assert.rejects(f.run(), { code: "NEWS_READER_CONTEXT_SENSITIVE" });
  assert.deepEqual(f.orders.map(order => order.kind), ["geo_claim"]);
  assert.equal(f.holds.size, 1);
});

test("a modified staged visual is refused before incurring a media review charge", async t => {
  const f = await fixture(t, { swapVisualAfterClaim:true });
  await assert.rejects(f.run(), { code:"NEWS_VISUAL_RENDER_FAILED" });
  assert.deepEqual(f.orders.map(order => order.kind), ["geo_claim"]);
  assert.equal(f.holds.size, 1);
  assert.equal(f.settlements.size, 1);
});

test("a paused destination refuses a fresh fact review and a change after review keeps the fact private", async t => {
  for (const options of [{ pauseDestination: true }, { pauseAfterClaim: true }]) {
    const f = await fixture(t, options);
    await assert.rejects(f.run(), { code: "NEWS_CLAIM_AUTHORITY_MISMATCH" });
    assert.equal(f.holds.size, options.pauseAfterClaim ? 1 : 0);
    assert.equal(f.settlements.size, options.pauseAfterClaim ? 1 : 0);
    assert.equal(f.store.snapshot(["claims"]).claims.find(claim => claim.id === f.claimId).publicLevel, "private");
  }
});

test("the approval wrapper leaves a normal GEO fact request and its criteria untouched", async () => {
  const input = Object.freeze({ kind: "geo_claim", criteria: ["ordinary GEO review"] });
  const response = { decision: "approve" };
  const approval = scopeNewsReviews({ async review(actual) {
    assert.equal(actual, input);
    return response;
  } });
  assert.equal(await approval.review(input), response);
});

test("old signed briefs remain readable but a new publication requires a reader guide", async t => {
  const f = await fixture(t, { legacy: true });
  await assert.rejects(f.run(), { code: "NEWS_READER_GUIDE_REQUIRED" });
  assert.equal(f.holds.size, 0);
});

test("repeated lead, unsupported glyph and invalid source index block before billing", async t => {
  for (const [options, code] of [
    [{ duplicate: true }, "NEWS_READER_COPY_DUPLICATED"],
    [{ guide: { ...readerGuide, problem: readerGuide.problem + "🧪" } }, "NEWS_VISUAL_GLYPH_UNSUPPORTED"],
    [{ guide: { ...readerGuide, steps: [readerGuide.steps[0], { ...readerGuide.steps[1], evidenceIndex: 4 }] } }, "NEWS_READER_GUIDE_INVALID"],
  ]) {
    const f = await fixture(t, options);
    await assert.rejects(f.run(), { code });
    assert.equal(f.holds.size, 0);
    assert.equal(f.store.snapshot(["websiteReleases"]).websiteReleases.length, 0);
  }
});

test("an official PR merged after the release cannot support the story", async t => {
  const f = await fixture(t, { supplement: "late" });
  await assert.rejects(f.run(), { code: "NEWS_SOURCE_SUPPLEMENT_INVALID" });
  assert.equal(f.holds.size, 0);
});

test("changed first-party bytes block before billing", async t => {
  const f = await fixture(t,{changed:true});
  await assert.rejects(f.run(),{code:"NEWS_SOURCE_EVIDENCE_CHANGED"});
  assert.equal(f.holds.size,0);
});
test("budget denial prevents issuing a review", async t => {
  const f = await fixture(t,{noFunds:true});
  await assert.rejects(f.run(),{code:"NEWS_REVIEW_BUDGET_EXCEEDED"});
  assert.equal(f.orders.length,0);
  assert.equal(f.store.snapshot(["websiteReleases"]).websiteReleases.length,0);
});
test("signed negative decision is charged and blocks publication", async t => {
  for (const [decision, code] of [["rejectKind", "AI_APPROVAL_REJECTED"], ["unknownKind", "AI_APPROVAL_NEEDS_EVIDENCE"]]) {
    const f = await fixture(t,{ [decision]:"editorial.media" });
    await assert.rejects(f.run(),{ code });
    assert.ok(f.orders[1].evidence.siteNewsMediaAuthority);
    assert.equal(f.settlements.size,2);
    assert.equal(f.store.snapshot(["websiteReleases"]).websiteReleases.length,0);
  }
});
test("revocation while the release backup is running prevents activation", async t => {
  const f = await fixture(t,{revokeDuringBackup:true});
  await assert.rejects(f.run(),{code:"GRANT_REVOKED"});
  assert.ok(f.store.snapshot(["websiteRoutes"]).websiteRoutes.every(r=>!r.activeReleaseId));
});
test("unsigned claims cannot settle an approved hold", () => {
  assert.throws(() => newsReviewCost(pricing,{},hashText("fixture")),{code:"NEWS_REVIEW_USAGE_UNVERIFIED"});
});

test("tariff derives cache and token charge from one verified billing period", () => {
  const tariff = { ...pricing, inputPerMillion:200, cacheHitPerMillion:4, outputPerMillion:800, schedule:"deepseek-cn-peak-v1",
    offPeak:{ inputPerMillion:100, cacheHitPerMillion:2, outputPerMillion:400 }, calendar:{from:"2026-11-29", through:"2026-12-06", holidays:[]} };
  const id = hashText("tariff-fixture");
  const statement = { actor:"ai-reviewer", reviewerKeyId:"ai-pk-" + "0".repeat(32), evidenceHash:id, modelReceipt: {
    returnedModel:pricing.model, requestedModel:pricing.model, responseId:"fixture-billing", responseHash:id,
    policy:{scene:"approval.decision"}, usage:{inputTokens:100000,outputTokens:100000,totalTokens:200000,
      promptCacheHitTokens:50000,promptCacheMissTokens:50000} } };
  function get(start,end) {
    statement.modelReceipt.receivedAt = end;
    return newsReviewCost(tariff, statement, id, Date.parse(start)).actualMinor;
  }
  assert.equal(get("2026-11-29T01:00:00Z","2026-11-29T03:59:00Z"),46);
  assert.equal(get("2026-11-30T01:00:00Z","2026-11-30T01:00:12Z"),91);
  assert.throws(() => get("2026-11-30T03:59:00Z","2026-11-30T04:00:12Z"),{code:"NEWS_REVIEW_COST_RECONCILE"});
});

test("separate worker keys and queues isolate news approvals from normal administration", async t => {
  const f = await fixture(t,{dedicated:true});
  await f.run();
  assert.match(f.context.previous.reviewLane, /^ai-pk-[a-f0-9]{32}$/u);
  assert.equal(f.orders.length,4);
  assert.equal(f.settlements.size,4);
});


test("new operation-card alt uses original sentence endings including quoted endings", () => {
  const brief = { intro: "本期提供一项核验方法。", sections: [{ heading: "核验", body: "在准备环境完成一次方案检查。" }] };
  const guide = { audience: "负责现场验收的同事。", problem: "怎样知道交接已经清楚？",
    steps: [{ instruction: "先核对安装的版本", evidenceIndex: 0 },
      { instruction: "只在结果显示“本次通过！”时保存回执。", evidenceIndex: 0 },
      { instruction: "查阅提示“可以交接。”", evidenceIndex: 0 }], verification: "预期显示与实际回执对应。" };
  const old = newsReaderCopy(brief, guide);
  const updated = newsReaderCopy(brief, guide, { singleSentenceSeparator: true });
  assert.equal(updated.alt, "操作与核验。适用读者：负责现场验收的同事。怎样知道交接已经清楚？1. 先核对安装的版本。2. 只在结果显示“本次通过！”时保存回执。3. 查阅提示“可以交接。”核验结果：预期显示与实际回执对应。");
  assert.match(old.alt, /同事。。怎样知道交接已经清楚？。/u);
  assert.equal(updated.caption, old.caption);
  assert.deepEqual(updated.blocks, old.blocks);
});

test("an accepted presentation version survives lost image checkpoint and both versions keep their signed media and text", async t => {
  const guide = { ...readerGuide, steps: [readerGuide.steps[0], {
    instruction: "请接手的同事在已核对版本的测试库运行 /code-review，并把输出与默认分支的原始规则对照。", evidenceIndex: 0,
  }] };
  const media = [];
  for (const readerPresentationVersion of [undefined, NEWS_READER_PRESENTATION_V2]) {
    const f = await fixture(t, { guide, readerPresentationVersion, interruptBeforeVisualCheckpoint: true });
    await assert.rejects(f.run(), /fixture interruption after asset upload/u);
    assert.equal(f.context.previous.assetId, undefined);
    assert.equal(f.context.previous.readerPresentationVersion, readerPresentationVersion);
    assert.equal(f.store.snapshot(["mediaAssets"]).mediaAssets.length, 1);
    const result = await f.run();
    const rules = f.orders.find(order => order.kind === "editorial.media");
    assert.equal(rules.evidence.siteNewsMediaAuthority.render.visibleContent.steps[1].text, guide.steps[1].instruction);
    assert.equal(f.store.snapshot(["mediaAssets"]).mediaAssets.length, 1);
    assert.equal(f.holds.size, 4);
    assert.equal(f.settlements.size, 4);
    const page = await (await fetch(f.local + new URL(result.url).pathname)).text();
    const alt = page.match(/<img[^>]+alt="(操作与核验[^"]+)"/u)?.[1];
    assert.match(alt, /核验结果：保留实际看到的诊断结果/u);
    assert.equal(alt.includes("。。"), readerPresentationVersion === undefined);
    assert.deepEqual(await f.run(), result);
    assert.equal(f.holds.size, 4);
    media.push(rules.snapshotHash);
  }
  assert.notEqual(media[0], media[1]);
});

test("an unknown accepted reader presentation cannot fall through to a different rendition", async t => {
  const f = await fixture(t, { readerPresentationVersion: 99 });
  await assert.rejects(f.run(), { code: "NEWS_READER_PRESENTATION_INVALID" });
  assert.equal(f.context.previous.assetId, undefined);
  assert.equal(f.holds.size, 0);
  assert.equal(f.orders.length, 0);
});


test("an owner-signed zero-review publication saves a cover, immutable release, and separate page and image readbacks", async t => {
  const fixtureState = await fixture(t, { legacy:true, captureReview:assert.fail });
  const { context } = fixtureState;
  context.publicationMode = "owner_direct";
  context.reviewPricing = undefined;
  context.reserveReview = assert.fail;
  context.settleReview = assert.fail;
  const result = await publishNewsBrief(context);
  const state = context.app.store.snapshot();
  const release = state.websiteReleases.find(row => row.id === result.releaseId);
  const edition = state.editions.find(row => row.id === release.editionId);
  const asset = state.mediaAssets.find(row => row.id === edition.assetRefs[0].assetId);
  assert.equal(release.publicApproval.authorizationMethod,"owner_signed_news");
  assert.equal(release.publicApproval.aiApproval,undefined);
  assert.equal(release.receipt.verificationMethod,"server_readback");
  assert.equal(release.receipt.assetHashes[0].sha256,asset.sha256);
  assert.equal(edition.blocks[0].type,"image");
  assert.equal(asset.review.authorizationMethod,"owner_signed_news");
  assert.deepEqual(reconcilePublishedNewsBrief(context),result);
  assert.deepEqual(await publishNewsBrief(context),result);
  assert.equal(context.app.store.snapshot().websiteReleases.filter(row => row.canonicalPath === release.canonicalPath).length,1);
});


test("market coverage verifies the publisher's original complete quotation and refuses mutated signed evidence", async t => {
  const { context, store } = await fixture(t, { captureReview:assert.fail });
  context.publicationMode = "owner_direct";
  const publishedAt = new Date(Date.now() - 60_000).toISOString();
  const sourceUrl = "https://openai.com/index/ai-workflow-for-enterprise/";
  const quote = "Enterprise teams can test workflow approvals with a subset of their agents.";
  const rss = `<rss><channel><item><link>${sourceUrl}</link><title>AI workflow for enterprise teams</title>
    <pubDate>${new Date(publishedAt).toUTCString()}</pubDate><description>${quote}</description></item></channel></rss>`;
  context.fetchImpl = async (url, options) => {
    assert.equal(url,"https://openai.com/news/rss.xml");
    assert.equal(options.redirect,"error");
    return new Response(rss);
  };
  context.brief.issuedAt = new Date().toISOString();
  const verified = await readMarketEditorialSource(sourceUrl,Date.parse(context.brief.issuedAt),context.fetchImpl);
  const candidate = verified.candidate;
  const sourceDigest = hashObject([sourceUrl,candidate.text,candidate.sourceExcerpt]);
  const source = { url:sourceUrl, publishedAt:candidate.publishedAt, sourceDigest, excerptHash:hashText(candidate.sourceExcerpt),
    label:candidate.project + " · " + candidate.version, claimId:"C-" + sourceDigest.slice(0,36), claimText:candidate.text };
  source.reviewHash = marketEditorialSourceProof(source);
  context.brief.sources = [source];
  context.brief.figure.entries = [{ label:normalizeGenericProductNames(candidate.project).value, value:1 }];
  context.brief.sections[0] = { heading:"先确认谁有批准权", body:"安排企业小组试用时，先记录哪些请求需要额外确认，再安排两班负责人各过一遍。",
    sourceUrl, evidence:["test workflow approvals"] };
  context.briefHash = hashObject(context.brief);
  await assert.rejects(publishNewsBrief(context),{code:"NEWS_SOURCE_EVIDENCE_CHANGED"});
  context.brief.sections[0].evidence = [quote];
  context.briefHash = hashObject(context.brief);
  const result = await publishNewsBrief(context);
  assert.ok(result.releaseId);
  assert.ok(store.snapshot().claims.some(row => row.source?.url === sourceUrl && row.authorizationMethod === "owner_signed_news"));
});
