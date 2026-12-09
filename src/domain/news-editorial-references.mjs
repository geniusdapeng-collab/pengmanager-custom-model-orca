import { AsyncLocalStorage } from "node:async_hooks";
import { hashObject } from "./hash.mjs";

export const newsReviewScope = new AsyncLocalStorage();
const SHA = /^[a-f0-9]{64}$/u;

export function newsSlug(mandateId, taskId) {
  return "ai-bot-news-" + hashObject([mandateId, taskId]).slice(0, 24);
}
export function newsClaimId(url, text, excerpt, publicationMode) {
  const identity = [url, text, excerpt];
  if (publicationMode === "owner_direct") identity.unshift(publicationMode);
  return "C-news-" + hashObject(identity).slice(0, 40);
}

export function newsAuthorizationNote(briefHash, publicationMode) {
  if (publicationMode === "owner_direct") {
    return "站主签名直发，本站已核对授权、图文摘要、公开来源及图片字节。投稿摘要 " + briefHash;
  }
  return "本站已核验限期官网收稿授权与本次图文签名；准许独立审核通过后在本条新地址发布一次。投稿摘要 " + briefHash;
}

// Only identifiers independently reproduced from the frozen source and signed
// issue are eligible. The original fields remain in the approval work order.
export function newsPrivacyReferences({ mandateId, taskId, briefHash, references, publicationMode, origin }) {
  const claims = new Map();
  for (const ref of references ?? []) {
    if (typeof ref.url === "string" && typeof ref.text === "string" && typeof ref.excerpt === "string" &&
        ref.id === newsClaimId(ref.url, ref.text, ref.excerpt, publicationMode)) claims.set(ref.id, ref);
  }
  const slug = newsSlug(mandateId, taskId);
  const path = "/zh/visuals/" + slug;
  const note = SHA.test(briefHash) ? newsAuthorizationNote(briefHash, publicationMode) : null;
  return { claims, slug, path, url: origin ? origin + path : null, note, media:null };
}

// An anonymous reader has no active worker context. Match its release to the
// station's persisted edition and original signed task before restoring metadata.
export function savedNewsPrivacyReferences(state, release) {
  if (!state.newsInboxEntries?.length) return;
  const edition = state.editions.find(row => row.id === release.editionId);
  const job = edition && state.newsInboxEntries.find(row => row.progress?.editionId === edition.id &&
    row.progress?.editionHash === edition.snapshotHash);
  if (!job) return;
  const origin = job.origin || URL.parse(job.result?.url ?? release.receipt?.canonicalUrl)?.origin;
  const refs = newsPrivacyReferences({ ...job, origin, references:job.progress.references });
  return refs.path === release.canonicalPath ? refs : undefined;
}

export function newsPrivacyValue(refs, parent, key, value) {
  if (key === "claimIds" && Array.isArray(value)) return value.map(id => refs.claims.has(id) ? "[verified-news-claim]" : id);
  if (typeof value !== "string") return value;
  const claim = refs.claims.get(value);
  if (claim && ((key === "id" && parent.text === claim.text && (parent.sourceUrl ?? parent.source?.url) === claim.url) ||
      (key === "claimId" && SHA.test(parent.hash)))) return "[verified-news-claim]";
  const media = refs.media;
  if (media && parent.assetId === media.id && parent.sha256 === media.sha256 && SHA.test(value) &&
      ((key === "reviewedSha256" && value === media.sha256) ||
       (key === "aiReview" && value === media.review?.aiApproval?.evidenceHash))) return "[verified-media-digest]";
  if ((key === "slug" && value === refs.slug) || (key === "canonicalPath" && value === refs.path) ||
      (key === "canonicalUrl" && value === refs.url) || (key === "authorizationNote" && value === refs.note)) return "[verified-news-reference]";
  return value;
}
