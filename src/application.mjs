import { ORCA_INSTANCE_SYSTEM } from "./domain/identity.mjs";
import { dirname, join, resolve } from "node:path";
import { JsonStore } from "./storage/json-store.mjs";
import { createEmptyState, loadSeedState, migratePengManagerIdentity, migrateEditorialState } from "./services/bootstrap.mjs";
import { GeoOsService } from "./services/geo-os-service.mjs";
import { LivePipelineService } from "./services/live-pipeline.mjs";
import { createNewsInbox } from "./services/news-inbox.mjs";
import { publishNewsBrief, reconcilePublishedNewsBrief, scopeNewsReviews, newsReviewCost } from "./services/news-inbox-publication.mjs";
import { createGeoOsServer } from "./http/server.mjs";
import { createPublicArticleOverlay } from "./http/article-overlay.mjs";
import { DeepSeekAdapter } from "./adapters/deepseek.mjs";
import { resolveDeepSeekApiKey } from "./adapters/auth.mjs";
import { GitHubAdapter } from "./adapters/github.mjs";
import { VideoEditAdapter } from "./adapters/video-edit.mjs";
import { PersonalGeoEngine } from "./engines/geo-evidence.mjs";
import { VideoMediaEngine } from "./engines/video-media.mjs";
import { createVideoRuntime } from "./video-runtime/index.mjs";
import { createAdminAuth } from "./security/admin-auth.mjs";
import { createWorkloomLaunch } from "./security/workloom-launch.mjs";
import { AccountOperationsService } from "./services/account-operations.mjs";
import { createMacFinalContentBackup } from "./services/final-content-backup.mjs";
import { readIllustrationCohort } from "./services/editorial-illustration-cohort.mjs";
import { EditorialService } from "./services/editorial-service.mjs";
import { EditorialRevisionBatchService } from "./services/editorial-revision-batches.mjs";
import { MediaAssets } from "./services/media-assets.mjs";
import { createWebsiteReadback } from "./services/website-readback.mjs";
import { createEditorialBackup } from "./services/editorial-backup.mjs";
import { ProductionArtifacts } from "./services/production-artifacts.mjs";
import { migrateContentOpsState } from "./services/content-ops-migration.mjs";
import { ContentOpsService } from "./services/content-ops-service.mjs";
import { migrateContentDirectorState } from "./services/content-director-migration.mjs";
import { ContentDirectorModel } from "./services/content-director-model.mjs";
import { ContentDirectorService } from "./services/content-director-service.mjs";
import { createAiApproval } from "./services/ai-approval.mjs";
import { DEEPSEEK_OFFICIAL_BASE_URL } from "./model-routing/registry.mjs";
import { contentOpsAdapterBindings } from "./content-ops-worker/adapters.mjs";
import { randomUUID } from "node:crypto";

const defaultRoot = resolve(import.meta.dirname, "..");

// Construction does not listen or start services. CLI and tests share the same
// lifecycle, including a failed video startup and a concurrent shutdown.
export async function createPengManagerApplication({
  rootDir = defaultRoot, env = process.env, videoRuntime, runtimeFactory = createVideoRuntime,
  logger = console, geoEngine: suppliedGeoEngine, mediaEngine: suppliedMediaEngine,
  livePipeline: suppliedLivePipeline,
  finalContentBackup = env.ENABLE_FINAL_CONTENT_BACKUP === "1" ? createMacFinalContentBackup() : null,
  aiApproval: suppliedAiApproval,
  httpDrainTimeoutMs = 10_000,
  seedDirectory,
} = {}) {
  const host = env.HOST || "127.0.0.1";
  const port = Number(env.PORT || 4346);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("PORT must be an integer between 1 and 65535.");
  if (!Number.isSafeInteger(httpDrainTimeoutMs) || httpDrainTimeoutMs < 1 || httpDrainTimeoutMs > 30_000) throw new Error("HTTP drain timeout must be between 1 and 30000 ms.");
  const dataFile = resolve(rootDir, env.DATA_FILE || "var/custom-model-orca/state.json");
  const dataDir = seedDirectory === undefined ? null : resolve(rootDir, seedDirectory);
  const configuredHosts = env.ALLOWED_HOSTS?.split(",").map(value => value.trim().toLowerCase()).filter(Boolean);
  const allowedHosts = configuredHosts?.length ? configuredHosts : ["127.0.0.1", "localhost", "::1", "[::1]"];
  const auth = createAdminAuth({ env, host, allowedHosts });
  const workloomLaunch = createWorkloomLaunch({ env });
  const store = new JsonStore({ filePath: dataFile, writerLock: true });
  await store.open(() => dataDir ? loadSeedState(dataDir) : createEmptyState(env.PENGMANAGER_ORCA_PROFILE_FILE));
  let constructedGeo = null;
  let constructedRuntime = null;
  let constructedRevisionBatches = null;
  try {
  if (dataDir) await migratePengManagerIdentity(store, dataDir);
  const publicOrigin = env.PUBLIC_ORIGIN || `http://${host === "::1" ? "[::1]" : host}:${port}`;
  await migrateEditorialState(store, { publicOrigin, initializeWebsiteDestination: Boolean(env.PUBLIC_ORIGIN || dataDir) });
  let reviewPricing;
  if (env.PENG_NEWS_REVIEW_PRICING) {
    try { reviewPricing = JSON.parse(env.PENG_NEWS_REVIEW_PRICING); }
    catch { logger.error?.("官网收稿审核单价配置无效，请修正后再运行付费审核。"); }
  }
  const newsSiteOrigin = env.PENG_NEWS_SITE_ORIGIN || null;
  const publicationApp = () => ({ store, service, editorial, mediaAssets, aiApproval, publicOrigin, newsSiteOrigin });
  const newsInbox = createNewsInbox({ store, publicOrigin, siteOrigin: newsSiteOrigin, log: logger, calculateReviewCost: newsReviewCost,
    reviewPricing, directMandateIds:env.PENG_NEWS_DIRECT_MANDATE_IDS,
    recover: args => reconcilePublishedNewsBrief({ ...args, app: publicationApp() }),
    publish: args => publishNewsBrief({ ...args, app: publicationApp() }) });
  let localApprovalModel;
  const aiApproval = scopeNewsReviews(suppliedAiApproval ?? createAiApproval({
    directory: join(dirname(dataFile), "ai-approval"),
    origin: new URL(publicOrigin).origin,
    model: env.NODE_ENV === "production" ? undefined : {
      completeTask(request) {
        localApprovalModel ??= new DeepSeekAdapter({
          apiKey: resolveDeepSeekApiKey(env),
          baseUrl: env.LLM_BASE_URL || env.DEEPSEEK_BASE_URL || DEEPSEEK_OFFICIAL_BASE_URL,
          maxRetries: 0,
        });
        return localApprovalModel.completeTask(request);
      },
    },
  }), {
    assertWorkerDispatch: newsInbox.assertWorkerDispatch, settleWorkerResult: newsInbox.settleWorkerResult,
    newsReviewer: env.PENG_NEWS_REVIEW_WORKER_KEY_ID ? {
      keyId: env.PENG_NEWS_REVIEW_WORKER_KEY_ID,
      approval: createAiApproval({ directory: join(dirname(dataFile), "news-ai-approval"), origin: new URL(publicOrigin).origin }),
    } : undefined,
  });
  const service = new GeoOsService({ store, finalContentBackup, aiApproval });
  let editorial, articleOverlay;
  const mediaAssets = new MediaAssets({ store, aiApproval, publicAssetAuthorizer: (id, hash) => editorial?.isAssetPublic(id, hash) === true });
  await mediaAssets.initialize();
  const productionArtifacts = new ProductionArtifacts({ store, aiApproval }); await productionArtifacts.initialize();
  const editorialBackup = createEditorialBackup({ store, mediaAssets, productionArtifacts });
  await migrateContentOpsState(store, { beforeMigration: () => editorialBackup.captureCurrent() });
  await migrateContentDirectorState(store, { beforeMigration: () => editorialBackup.captureCurrent() });
  const contentOps = new ContentOpsService({ store, artifactStore: productionArtifacts, aiApproval,
    adapterBindings: await contentOpsAdapterBindings({ rootDir }) });
  await contentOps.recover({ actor: "system", method: "local", idempotencyKey: randomUUID() });
  editorial = new EditorialService({ store, geoService: service, mediaAssets, productionArtifacts, publicOrigin, aiApproval,
    illustrationCohort: await readIllustrationCohort(env.PENGMANAGER_ORCA_ILLUSTRATION_COHORT),
    verifyReadback: createWebsiteReadback({ origin: publicOrigin, publicPageDetail: newsInbox.publicPageDetail, allowLoopback: env.NODE_ENV !== "production" && !env.PUBLIC_ORIGIN }),
    beforeActivation: editorialBackup, validateRevisionBatchExecution: EditorialRevisionBatchService.validateExecution,
    projectPublicArticle: detail => articleOverlay?.project(detail) ?? detail,
    verifyRollbackProjection: detail => articleOverlay?.verifyProjection(detail) });
  const publicDir = join(rootDir, "public");
  const overlayDirectory = env.ARTICLE_OVERLAY_DIRECTORY ? resolve(rootDir, env.ARTICLE_OVERLAY_DIRECTORY) : undefined;
  articleOverlay = createPublicArticleOverlay({ publicDir, editorial, mediaAssets, articleOverlayDirectory: overlayDirectory });
  const revisionBatches = new EditorialRevisionBatchService({ store, editorial, mediaAssets,
    publicEditorial: articleOverlay?.editorial ?? editorial });
  constructedRevisionBatches = revisionBatches;
  let runtime = videoRuntime;
  const contentDirector = new ContentDirectorService({
    store,
    model: new ContentDirectorModel({ deepSeek: new DeepSeekAdapter() }),
    editorial,
    mediaAssets,
    contentOps,
    aiApproval,
    videoRuntime: { capabilities: () => runtime?.capabilities ? runtime.capabilities() : null },
    artifactRoot: join(dirname(dataFile), "content-director"),
    autoStart: true,
    mode: env.ENABLE_CONTENT_DIRECTOR === "false" ? "disabled" : env.CONTENT_DIRECTOR_MODE || "enabled",
  });
  if (contentDirector.enabled) await contentDirector.recover();
  if (finalContentBackup) {
    await finalContentBackup.prepare();
    for (const content of store.snapshot().content) await service.backupFinalContent(content);
  }
  const accountOperations = new AccountOperationsService({ service, productionArtifacts, mediaAssets, aiApproval });
  const geoEngine = suppliedGeoEngine ?? new PersonalGeoEngine({
    rootDir, databasePath: resolve(rootDir, env.GEO_ENGINE_DB || join(dirname(dataFile), "geo-engine", "geo.sqlite")),
    controlQueries: store.snapshot().queries,
    includePersonalFixtures: Boolean(dataDir),
    profile: store.snapshot().entity,
    env,
    aiApproval,
  });
  constructedGeo = geoEngine;
  const mediaEngine = suppliedMediaEngine ?? new VideoMediaEngine({ rootDir });
  if (!runtime) {
    try { runtime = runtimeFactory({ rootDir, env, logger: () => undefined }); }
    catch {
      // Installation/configuration failure stays visible without exposing raw
      // provider errors or taking the existing JSON/GEO workflows offline.
      runtime = {
        async status() { return { ready: false, state: "error" }; },
        async capabilities() { throw new Error("VIDEO_RUNTIME_CONFIGURATION_INVALID"); },
        async start() { throw new Error("VIDEO_RUNTIME_CONFIGURATION_INVALID"); },
        async stop() { return { ready: false, state: "stopped" }; },
      };
    }
  }
  constructedRuntime = runtime;
  const livePipeline = suppliedLivePipeline ?? new LivePipelineService({
    service, deepSeek: new DeepSeekAdapter(), github: new GitHubAdapter(), geoEngine,
    videoEdit: new VideoEditAdapter({ upstreamRoot: join(rootDir, "engines", "video-edit") }), mediaEngine,
  });
  const server = createGeoOsServer({ service, systemIdentity: ORCA_INSTANCE_SYSTEM, livePipeline, geoEngine, videoRuntime: runtime,
    publicDir, allowedHosts, auth, accountOperations, editorial, mediaAssets, contentOps, productionArtifacts,
    revisionBatches, articleOverlay, newsInbox,
    contentDirector,
    workloomLaunch,
    aiApproval,
    publicWebsite: env.PUBLIC_WEBSITE === "1", mediaRenderEnabled: env.ENABLE_MEDIA_RENDER !== "false" });
  let stopPromise = null;
  let videoStart = null;
  let listenPromise = null;
  let listening = false;
  let stopping = false;
  return {
    server, service, store, geoEngine, mediaEngine, auth, accountOperations, editorial, mediaAssets, editorialBackup, contentOps, contentDirector, productionArtifacts, revisionBatches,
    videoRuntime: runtime, finalContentBackup, workloomLaunch,
    get videoStart() { return videoStart; },
    async listen(options = {}) {
      if (stopping) throw new Error("APPLICATION_STOPPED");
      if (listening) return server.address();
      if (listenPromise) return listenPromise;
      listenPromise = (async () => {
        await new Promise((done, reject) => {
          server.once("error", reject);
          server.listen(options.port ?? port, options.host ?? host, () => { server.removeListener("error", reject); done(); });
        });
        listening = true;
        if (!stopping) {
          await revisionBatches.recover();
          newsInbox.start();
          contentDirector.startApprovalContinuation(logger);
          contentOps.startApprovalContinuation(logger);
        }
        logger.log?.(`鹏经理定制模型 ORCA: http://${options.host ?? host}:${server.address().port}`);
        const autoStartNative = env.ENABLE_MEDIA_RENDER !== "false"
          && (env.PENGMANAGER_START_NATIVE_VIDEO === "1" || videoRuntime != null || runtimeFactory !== createVideoRuntime);
        videoStart = Promise.resolve().then(() => stopping || !autoStartNative ? false : runtime.start()).then(
          result => result,
          () => { logger.error?.("视频工作台启动未完成；现有控制台继续运行，请查看视频工作台状态并运行本地诊断。"); return false; },
        );
        return server.address();
      })().finally(() => { listenPromise = null; });
      return listenPromise;
    },
    async stop() {
      if (stopPromise) return stopPromise;
      stopping = true;
      server.beginShutdown();
      stopPromise = (async () => {
        // A signal arriving while listen() is pending must not leave a late
        // HTTP listener behind after shutdown has already completed.
        if (listenPromise) await Promise.allSettled([listenPromise]);
        const closeHttp = new Promise((done, reject) => {
          if (!server.listening) return done();
          const deadline = setTimeout(() => server.closeAllConnections(), httpDrainTimeoutMs);
          deadline.unref();
          server.close(error => { clearTimeout(deadline); error ? reject(error) : done(); });
          server.closeIdleConnections?.();
        });
        const results = await Promise.allSettled([
          closeHttp,
          Promise.resolve().then(() => runtime.stop()),
          contentDirector.stopApprovalContinuation(),
          contentOps.stopApprovalContinuation(),
          revisionBatches.close(), newsInbox.close(),
        ]);
        await videoStart;
        try { await geoEngine.close(); } catch (error) { results.push({ status: "rejected", reason: error }); }
        try { await store.close(); } catch (error) { results.push({ status: "rejected", reason: error }); }
        listening = false;
        if (results.some(result => result.status === "rejected")) throw new Error("APPLICATION_SHUTDOWN_FAILED");
      })();
      return stopPromise;
    },
  };
  } catch (error) {
    const cleanup = await Promise.allSettled([
      Promise.resolve().then(() => constructedRuntime?.stop()),
      Promise.resolve().then(() => constructedGeo?.close()),
      Promise.resolve().then(() => constructedRevisionBatches?.close()).finally(() => store.close()),
    ]);
    if (cleanup.some(result => result.status === "rejected")) logger.error?.("应用初始化失败，部分资源关闭未完成，请检查进程和状态锁。");
    throw error;
  }
}
