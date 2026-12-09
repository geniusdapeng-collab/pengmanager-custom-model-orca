import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGeoOsServer } from "../src/http/server.mjs";
import { createAdminAuth, hashAdminPassword, hashAgentToken } from "../src/security/admin-auth.mjs";
import { JsonStore } from "../src/storage/json-store.mjs";
import { hashObject } from "../src/domain/hash.mjs";
import { createNewsInbox, NEWS_READER_PRESENTATION_V2 } from "../src/services/news-inbox.mjs";

const origin = "https://pengmanager.com", mandateId = "mandate-" + "1".repeat(40), taskId = "task-" + "2".repeat(40);
const clock = Date.parse("2026-11-29T02:00Z"), expiry = clock + 60_000;
const destination = { id:"official-site", kind:"owned_origin",platformId:"official-site",visibility:"public",status:"active",
  identityReview:{status:"verified"},policyStatus:"reviewed",locator:{origin}};
function brief() {
  const url="https://github.com/openai/codex/releases/tag/v1", sha="a".repeat(64);
  const b = {schema:"pengmanager.news-brief/v1",title:"本期测试稿件",intro:"一个用于本站隔离测试的订阅摘要。",issuedAt:new Date(clock).toISOString(),
    sections:[{heading:"变更概要",body:"固定测试数据。",sourceUrl:url,evidence:["修订部署指南"]}],
    sources:[{label:"测试项目",url,claimId:"C-1",sourceDigest:sha,excerptHash:sha,reviewHash:sha,publishedAt:new Date(clock-100).toISOString()}],
    figure:{caption:"选录要点",alt:"本期一项",entries:[{label:"项目",value:1}]}};
  return {...b,digest:hashObject(b)};
}
async function setup(t, publish, calculateReviewCost, recover, directMandateIds) {
  const dir=await mkdtemp(join(tmpdir(),"pm-news-"));
  let at=clock;const store=new JsonStore({filePath:join(dir,"store.json")});
  await store.open(()=>({destinations:[destination]}));
  const inbox=createNewsInbox({store,publicOrigin:origin,publish,calculateReviewCost,recover,directMandateIds,now:()=>at,log:console});
  const {privateKey, publicKey}=generateKeyPairSync("ed25519");
  const scope={mandateId,publicKey:publicKey.export({format:"pem",type:"spki"}),confirm:true,maxIssues:2,reviewBudgetMinor:25,expiresAt:expiry};
  const signature=(data={})=>{
    const payload={schema:"pengmanager.news-submission/v1",audience:origin,mandateId,taskId,expiresAt:expiry,brief:brief(),budget:{currency:"CNY",limitMinor:25},...data};
    return {...payload,signature:sign(null,Buffer.from(hashObject(payload)),privateKey).toString("base64url")};
  };
  t.after(async()=>{await inbox.close();await store.close();await rm(dir,{recursive:true,force:true});});
  return {inbox,scope,signature,store,setTime(value){at=value;}};
}
test("owner grant, signed inputs, daily limit, replay, expiry and revocation",async t=>{
  const {inbox,scope,signature,setTime}=await setup(t,()=>{throw Error("not expected");});
  const req=signature();
  await assert.rejects(inbox.submit(req),{code:"AUTH_REQUIRED"});
  await inbox.grant(scope,"owner"); await inbox.grant(scope,"owner");
  await assert.rejects(inbox.submit({...req,brief:{...req.brief,title:"篡改"}}),{code:"AUTH_REQUIRED"});
  await assert.rejects(inbox.submit(signature({audience:"https://other.example"})),{code:"AUTH_REQUIRED"});
  await assert.rejects(inbox.submit(signature({brief:{...req.brief,digest:"a".repeat(64)}})),{code:"NEWS_BRIEF_INVALID"});
  const [a,b]=await Promise.all([inbox.submit(req),inbox.submit(req)]);assert.deepEqual(a,b);assert.equal(a.state,"accepted");assert.equal(a.cost.state,"pending");
  await assert.rejects(inbox.submit(signature({budget:{currency:"CNY",limitMinor:20}})),{code:"TASK_CONTENT_CONFLICT"});
  const changed={...brief(),title:"另行改变后的稿件"}; delete changed.digest; changed.digest=hashObject(changed);
  await assert.rejects(inbox.submit(signature({brief:changed})),{code:"TASK_CONTENT_CONFLICT"});
  await assert.rejects(inbox.submit(signature({taskId:"task-"+"3".repeat(40)})),{code:"DAILY_LIMIT"});
  setTime(expiry+2);assert.deepEqual(await inbox.submit(req),a);
  await assert.rejects(inbox.submit(signature({taskId:"task-"+"4".repeat(40)})),{code:"GRANT_EXPIRED"});
  await inbox.revoke(mandateId,"owner");await inbox.revoke(mandateId,"owner");
  await assert.rejects(inbox.submit(signature({taskId:"task-"+"5".repeat(40)})),{code:"GRANT_REVOKED"});
});
test("a signed submission or prior grant cannot be moved to another site", async t => {
  const { inbox, scope, signature, store } = await setup(t, () => { throw Error("worker not started"); });
  await inbox.grant(scope, "owner");
  await inbox.submit(signature());
  const newSite = "https://new.example";
  const relocated = createNewsInbox({ store, publicOrigin: newSite, publish: () => { throw Error("worker not started"); }, now: () => clock });
  await assert.rejects(relocated.grant(scope, "owner"), { code: "NEWS_GRANT_CONFLICT" });
  await assert.rejects(relocated.submit(signature({ audience: newSite })), { code: "NEWS_SITE_SCOPE" });
  await assert.rejects(relocated.submit(signature({ audience: newSite, taskId: "task-" + "4".repeat(40) })), { code: "NEWS_SITE_SCOPE" });
  assert.equal(relocated.overview().entries.length, 1);
});

test("only matching site release and snapshot get the original digest; reserve/reconcile are bounded",async t=>{
  const result={url:origin+"/zh/visuals/test",releaseId:"REL-123",snapshotHash:"c".repeat(64)};
  const {inbox,scope,signature}=await setup(t,async({reserveReview,settleReview,assertActive,checkpoint,stage,hasReview,expiresAt})=>{
    assertActive(); await checkpoint({step:"independent_review"});
    assert.equal(expiresAt, expiry);
    await stage("source_review");
    await stage("publication_review");
    await stage("reader_quality");
    assert.equal(hasReview("review-1"), false);
    const hold=await reserveReview({id:"review-1",maxMinor:25});assert.equal(hold.state,"reserved");
    assert.equal(hasReview("review-1"), true);
    await assert.rejects(reserveReview({id:"review-2",maxMinor:1}),{code:"NEWS_REVIEW_BUDGET_EXCEEDED"});
    const cost={id:"review-1",actualMinor:2,providerRef:"actual-1",receiptRef:"proof-1"};
    assert.equal((await settleReview(cost)).state,"settled");await settleReview(cost);
    await assert.rejects(settleReview({...cost,actualMinor:1}),{code:"NEWS_REVIEW_COST_CONFLICT"});
    return result;
  });
  await inbox.grant(scope,"owner");const req=signature();await inbox.submit(req);
  inbox.start();await inbox.tick();
  const verified=await inbox.submit(req);assert.equal(verified.state,"public_verified");
  assert.equal(verified.siteStage,"publication_review");
  assert.equal(verified.cost.state,"settled");assert.equal(verified.cost.actualMinor,2);assert.match(verified.cost.receiptRef,/^[a-f0-9]{64}$/u);
  assert.equal(inbox.publicHash({releaseId:"REL-123",snapshotHash:result.snapshotHash,canonicalPath:"/zh/visuals/test"}),hashObject(req.brief));
  assert.equal(inbox.publicHash({releaseId:"REL-123",snapshotHash:"d".repeat(64),canonicalPath:"/zh/visuals/test"}),undefined);
  assert.equal(inbox.publicHash({releaseId:"REL-987",snapshotHash:result.snapshotHash,canonicalPath:"/zh/visuals/test"}),undefined);
});
test("revocation after receipt prevents new paid work and activation",async t=>{
  let calls=0;
  const {inbox,scope,signature}=await setup(t,async({assertActive})=>{
    await inbox.revoke(mandateId,"owner");assertActive();calls++;
  });
  await inbox.grant(scope,"owner");const req=signature();await inbox.submit(req);inbox.start();await inbox.tick();
  assert.equal(calls,0);const blocked=await inbox.submit(req);
  assert.equal(blocked.state,"blocked");assert.equal(blocked.code,"GRANT_REVOKED");
});

test("signed submission cap bounds unsettled work, which survives a failed publication",async t=>{
  const {inbox,scope,signature}=await setup(t,async({reserveReview})=>{
    await reserveReview({id:"first",maxMinor:5});
    await reserveReview({id:"second",maxMinor:1});
  });
  const req=signature({budget:{currency:"CNY",limitMinor:5}});
  await inbox.grant(scope,"owner");await inbox.submit(req);inbox.start();await inbox.tick();
  const stopped=await inbox.submit(req);
  assert.equal(stopped.code,"NEWS_REVIEW_BUDGET_EXCEEDED");
  assert.deepEqual(stopped.cost,{currency:"CNY",state:"unknown"});
});

test("worker checks current grant before dispatch and settles its signed result after revocation",async t=>{
  const price={input:1};
  const {inbox,scope,signature}=await setup(t,async({reserveReview})=>{
    await reserveReview({id:"order",maxMinor:10,pricing:price});inbox.assertWorkerDispatch("order");
    await inbox.revoke(mandateId,"owner");
    assert.throws(()=>inbox.assertWorkerDispatch("order"),{code:"GRANT_REVOKED"});
    throw Object.assign(Error("closed"),{code:"GRANT_REVOKED"});
  },(saved,statement,id)=>{
    assert.deepEqual(saved,price);return {id,...statement};
  });
  await inbox.grant(scope,"owner");const req=signature();await inbox.submit(req);inbox.start();await inbox.tick();
  assert.equal((await inbox.submit(req)).cost.state,"unknown");inbox.assertWorkerDispatch("unrelated-order");
  const proof={actualMinor:3,providerRef:"model-response",receiptRef:"signed-result"};
  await inbox.settleWorkerResult("order",proof);await inbox.settleWorkerResult("order",proof);
  const result=await inbox.submit(req);assert.equal(result.cost.actualMinor,3);assert.equal(result.state,"blocked");
});

test("HTTP separates authenticated site grants from signed, idempotent submissions and hides the admin page", async t => {
  const { inbox, scope, signature } = await setup(t, () => { throw Error("worker not started"); });
  const password = randomBytes(32).toString("hex");
  const token = randomBytes(32).toString("base64url");
  const auth = createAdminAuth({ env: { ADMIN_PASSWORD_HASH: await hashAdminPassword(password), ADMIN_AGENT_TOKEN_HASH: hashAgentToken(token) } });
  const server = createGeoOsServer({ auth, newsInbox: inbox, publicDir: join(import.meta.dirname, "../public") });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  const post = (path, data, headers = {}) => fetch(base + path, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(data),
  });
  const grants = "/api/editorial/inbox/grants", briefs = "/api/editorial/inbox/briefs";
  assert.equal((await fetch(base + "/news-inbox.html")).status, 401);
  assert.equal((await post(grants, scope)).status, 401);
  assert.equal((await post(grants, scope, { authorization: "Bearer " + token })).status, 403);
  assert.equal((await post(briefs, signature())).status, 401);
  const login = await post("/api/auth/login", { password });
  const cookie = login.headers.get("set-cookie").split(";")[0];
  assert.equal((await post(grants, scope, { cookie, origin: "https://unrelated.example" })).status, 403);
  assert.equal((await post(grants, scope, { cookie })).status, 201);
  assert.equal((await fetch(base + "/news-inbox.html", { headers: { cookie } })).status, 200);
  assert.equal((await post(briefs, signature(), { "content-type": "text/plain" })).status, 400);
  assert.equal((await post(briefs + "?extra=true", signature())).status, 400);
  assert.equal((await post(briefs, { large: "a".repeat(100000) })).status, 413);
  const req = signature();
  const result = await post(briefs, req);
  assert.equal(result.status, 202);
  assert.equal((await result.json()).state, "accepted");
  const list = await (await fetch(base + grants, { headers: { cookie } })).json();
  assert.equal(list.entries.length, 1);
  assert.equal(list.grants[0].publicKey, undefined);
  const revoke = grants + "/" + mandateId + "/revoke";
  assert.equal((await post(revoke, {}, {cookie})).status, 400);
  assert.equal((await post(revoke, {confirm:true}, {cookie})).status, 200);
  assert.equal((await post(briefs, req)).status, 202);
});

test("a completed native receipt remains recoverable if the last inbox write is interrupted and the grant expires", async t => {
  let calls = 0, finished = false;
  const result = { url: origin + "/zh/visuals/brief", releaseId: "REL-1", snapshotHash: "f".repeat(64) };
  const { inbox, scope, signature, setTime } = await setup(t, async ({checkpoint}) => {
    calls++;
    await checkpoint({editionId:"ED-1"});
    finished = true;
    setTime(expiry + 1);
    throw Object.assign(Error("stopping"),{code:"APPLICATION_STOPPING"});
  }, undefined, ({previous}) => finished && previous.editionId === "ED-1" ? result : null);
  await inbox.grant(scope, "owner");
  const req = signature();
  await inbox.submit(req);
  inbox.start();
  await inbox.tick();
  assert.equal((await inbox.submit(req)).state, "processing");
  await inbox.tick();
  assert.equal((await inbox.submit(req)).state, "public_verified");
  assert.equal(calls, 1);
});


for (const legacy of [false, true]) {
  test(`the ${legacy ? "original" : "new"} reader presentation survives acceptance replay and worker interruption`, async t => {
    const attempts = [];
    const result = { url: origin + "/zh/visuals/presentation", releaseId: "REL-2", snapshotHash: "f".repeat(64) };
    const { inbox, scope, signature, store } = await setup(t, async ({ previous, checkpoint }) => {
      attempts.push(structuredClone(previous));
      if (attempts.length === 1) {
        await checkpoint({ assetId: "MED-2" });
        throw Object.assign(Error("stopping"), { code: "APPLICATION_STOPPING" });
      }
      return result;
    });
    await inbox.grant(scope, "owner");
    const req = signature();
    const accepted = await inbox.submit(req);
    assert.equal(store.snapshot(["newsInboxEntries"]).newsInboxEntries[0].progress.readerPresentationVersion, NEWS_READER_PRESENTATION_V2);
    if (legacy) await store.mutate({ type: "news_inbox.fixture_old_entry", actor: "test" }, state => {
      delete state.newsInboxEntries[0].progress.readerPresentationVersion;
    });
    const expected = legacy ? {} : { readerPresentationVersion: NEWS_READER_PRESENTATION_V2 };
    assert.deepEqual(await inbox.submit(req), accepted);
    assert.deepEqual(JSON.parse(await readFile(store.filePath, "utf8")).newsInboxEntries[0].progress, expected);
    inbox.start();
    await inbox.tick();
    assert.equal((await inbox.submit(req)).state, "processing");
    await inbox.tick();
    assert.equal((await inbox.submit(req)).state, "public_verified");
    assert.deepEqual(attempts, [expected, { ...expected, assetId: "MED-2" }]);
    const stored = JSON.parse(await readFile(store.filePath, "utf8")).newsInboxEntries[0];
    assert.deepEqual(stored.brief, req.brief);
    assert.equal(stored.progress.readerPresentationVersion, expected.readerPresentationVersion);
  });
}


test("owner direct mode requires its own signed zero-cost envelope and allowed mandate",async t=>{
  const direct = { publicationMode:"owner_direct", budget:{currency:"CNY",limitMinor:0} };
  const disabled = await setup(t, assert.fail);
  await disabled.inbox.grant(disabled.scope,"owner");
  await assert.rejects(disabled.inbox.submit(disabled.signature(direct)),{code:"NEWS_DIRECT_AUTHORIZATION_DISABLED"});

  let calls = 0;
  const url = origin + "/zh/visuals/owner-direct-fixture";
  const result = { url, releaseId:"REL-direct", snapshotHash:"f".repeat(64) };
  const enabled = await setup(t, async({publicationMode,assertActive})=>{
    assert.equal(publicationMode,"owner_direct");
    assertActive();
    calls++;
    return result;
  },undefined,undefined,mandateId);
  const { inbox, scope, signature } = enabled;
  await inbox.grant(scope,"owner");
  const unsignedFlag = {...signature({budget:direct.budget}),publicationMode:direct.publicationMode};
  await assert.rejects(inbox.submit(unsignedFlag),{code:"AUTH_REQUIRED"});
  await assert.rejects(inbox.submit(signature({publicationMode:direct.publicationMode})),{code:"AUTH_REQUIRED"});
  const order = signature(direct);
  const accepted = await inbox.submit(order);
  assert.equal(accepted.publicationMode,"owner_direct");
  await assert.rejects(inbox.submit(signature({budget:direct.budget})),{code:"TASK_CONTENT_CONFLICT"});
  inbox.start();
  await inbox.tick();
  const publication = await inbox.submit(order);
  assert.equal(publication.state,"public_verified");
  assert.equal(publication.cost.actualMinor,0);
  assert.equal(publication.url,url);
  assert.deepEqual(await inbox.submit(order),publication);
  assert.equal(calls,1);
});
