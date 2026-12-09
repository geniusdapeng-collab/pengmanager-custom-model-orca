import assert from "node:assert/strict";
import test from "node:test";
import { hashObject } from "../src/domain/hash.mjs";
import { editorialSensitiveFindings } from "../src/domain/editorial.mjs";
import { newsAuthorizationNote, newsPrivacyReferences, newsReviewScope, newsSlug, savedNewsPrivacyReferences } from "../src/domain/news-editorial-references.mjs";

const url = "https://github.com/langchain-ai/langgraph/releases/tag/v1";
const text = "A checked historical feature is available.", excerpt = text + " 1299";
const ref = { url, text, excerpt, id:"C-news-" + hashObject([url, text, excerpt]).slice(0,40) };
const mandateId = "mandate-" + "a".repeat(40), taskId = "task-" + hashObject(989);
const briefHash = "ab13000000000".padEnd(64,"a");
const issue = { mandateId, taskId, briefHash, origin:"https://pengmanager.com", references:[ref] };
const refFields = newsPrivacyReferences(issue);
const media = { id:"MED-" + "a".repeat(32), sha256:briefHash, review:{ aiApproval:{ evidenceHash:"bc15000000000".padEnd(64,"c") } } };
const mediaRow = { assetId:media.id, sha256:media.sha256, reviewedSha256:media.sha256, aiReview:media.review.aiApproval.evidenceHash };
const claimRow = { id:ref.id, text, sourceUrl:url };
const path = "/zh/visuals/" + newsSlug(mandateId, taskId);
const data = { claims:[claimRow], media:[mediaRow], claimIds:[ref.id], claimBindings:[{claimId:ref.id,hash:briefHash}],
  authorizationNote:newsAuthorizationNote(briefHash), canonicalPath:path, canonicalUrl:"https://pengmanager.com" + path };

test("verified newsroom metadata with phone-like digits keeps its actual signed values", () => {
  const plain = structuredClone(data);
  for (const raw of [ref.id, briefHash, mediaRow.aiReview, path]) assert.ok(editorialSensitiveFindings(raw).some(row => row.kind === "phone"));
  assert.ok(editorialSensitiveFindings(data).length);
  newsReviewScope.run({privacy:{...refFields,media}}, () => {
    assert.deepEqual(editorialSensitiveFindings(data), []);
    for (const field of ["body","text","alt","caption","summary","title"]) {
      assert.ok(editorialSensitiveFindings({[field]:briefHash}).some(row => row.kind === "phone"));
    }
    for (const suspect of [{...mediaRow,assetId:"MED-" + "b".repeat(32)}, {...mediaRow,reviewedSha256:mediaRow.aiReview},
      {...claimRow,sourceUrl:"https://example.org"}, {claimIds:[ref.id + "a"]},
      {authorizationNote:data.authorizationNote + " extra"}, {canonicalPath:path + "-extra"}]) {
      assert.ok(editorialSensitiveFindings(suspect).some(row => row.kind === "phone"));
    }
    assert.ok(editorialSensitiveFindings({...claimRow,text:"Call 15000000000"}).some(row => row.kind === "phone"));
  });
  assert.deepEqual(data, plain);
  assert.ok(editorialSensitiveFindings(data).length);
});

test("a later public read restores only the matching saved edition, source calculation and route", () => {
  const editionId="EDT-00001", editionHash=hashObject("edition");
  const row={mandateId,taskId,briefHash,progress:{editionId,editionHash,references:[ref]}};
  const state={editions:[{id:editionId,snapshotHash:editionHash}],newsInboxEntries:[row]};
  const release={editionId,canonicalPath:path};
  const newsReferences=savedNewsPrivacyReferences(state,release);
  assert.ok(newsReferences);
  const publicData={claims:[claimRow],claimIds:[ref.id],canonicalPath:path};
  assert.deepEqual(editorialSensitiveFindings(publicData,{newsReferences}),[]);
  assert.equal(savedNewsPrivacyReferences(state,{...release,canonicalPath:path + "-wrong"}),undefined);
  assert.equal(savedNewsPrivacyReferences({...state,editions:[{id:editionId,snapshotHash:"changed"}]},release),undefined);
  const altered=newsPrivacyReferences({...issue,references:[{...ref,excerpt:"altered"}]});
  assert.ok(editorialSensitiveFindings({claimIds:[ref.id]},{newsReferences:altered}).length);
});
