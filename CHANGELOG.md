# Changelog

## 2026-11-19 — Generic product naming hard gate

- Add the shared `generic-product-naming/v1` domain policy and role-based
  Chinese industry names for known products, repositories, code names and brands.
- Automatically rewrite concrete product names in Content Director outlines,
  section drafts, repaired sections, Content Ops worker text/native content and
  new editorial article editions/variants.
- Reject `XX`, `XXXX`, `TBD` and known residual product/brand names in
  deterministic article checks, independent final review, and website release
  creation and activation. Apply the same rule to image descriptions and captions.
- Bind the naming policy into native package/checker context, so older review
  receipts cannot approve a package generated under the previous naming rules.
- Document the hard rule for administrators, Content Director and bilingual
  publication workflows.
- Render headings, lists and quotations in legacy Markdown article bodies and
  paragraph blocks in both the website and the editor's reading preview.

## 2026-11-17 — Content Director unified content system

- Add one admin entry for seven content routes: article, article-plus-visual,
  pure visual, AI video, real-footage edit, talking-head edit and mixed video.
- Add a persistent ContentJob/Batch state machine with exact ETags, idempotency,
  two-Job scheduling, pause/resume/cancel, per-step checkpoints and failure
  isolation.
- Add real private source uploads with server-recomputed hashes, format
  validation, path confinement and Job-bound attachment receipts.
- Add long-form Brief, research, outline freeze, section research and drafting,
  deterministic completeness/fact/style gates, bounded section repair and a
  separately recorded final audit.
- Add editable visual packages with JSON, Mermaid source, SVG and decoded PNG,
  visual order/rerender revisions, rights/privacy review and immutable Edition
  materialization.
- Add native video handoff for the existing Studio/edit/talking-head engines,
  including per-shot mixed-source manifests and explicit non-production status
  when runtime, model or budget authorization is missing.
- Add downstream Content Ops planning and distinct Edition/public-site/external
  publication statuses without granting publication authority.
- Add schema 3→4 additive migration, one-key entry rollback, administrative
  documentation and operator metrics/error views.
- Verify 140 routing cases, 30 offline article themes, 562 root tests, 14 GEO
  engine tests, 76 Node video tests, 74 Vitest video tests and real Chrome
  desktop/mobile layouts with no horizontal overflow or console errors.

## 2026-11-05 — Codex and Qoder conversation workflow

- Add read-only, absolute-path MCP configuration export for Codex, Qoder and
  other local stdio clients without copying secrets or overwriting host settings.
- Add `pengmanager_agent_guide` and the CLI `guide` command to return the complete
  current checkout instructions, byte hashes and actual CLI/MCP support boundary.
- Add Qoder project Agent guidance and a shared setup guide. Full production
  continues through the existing owner CLI with original budgets and receipts;
  pure MCP clients without shell do not gain a new production executor.
- Keep client and owner runtimes on the same private directory, document safe
  handover and timeout recovery, and verify real CLI/MCP entry processes.
- Recognize an exact structured native artifact ID in receipt sensitivity
  checks, while retaining prose, credential and malformed-ID protection.

## 2026-10-25 — Bilingual editorial publishing and real media

- Add crawlable Chinese/English article, visual and video pages with full text,
  independent language revisions, real player/attachments and private previews.
- Add versioned Stories/Editions/destination-specific variants, explicit account
  and destination lifecycle, platform catalog and migration baselines while
  preserving original content, receipts and event hashes.
- Add exact snapshot approvals, optimistic concurrency and idempotent retries;
  owned-site activation requires an actual complete state/media backup and
  publication requires fixed-origin document/hydration/media-byte readback.
- Add actual bounded binary uploads, rights/privacy review, authenticated and
  current-release media access, Range/HEAD, revocation and isolated restore.
- Add administrator recovery of existing operation results against original
  snapshots without replaying outbound publishing or overwriting changed text.
- Add exclusive JSON writer ownership, bounded HTTP shutdown, read-only migration
  planning and complete editorial backup/verification/isolated-restore tooling.
- Preserve scoped Agent boundaries, local video generation and Mac final-content
  backup; catalog presence does not represent a connected platform account.

## 2026-10-24 — PengManager identity update

### Changed

- Rename the product to 鹏经理系统 / PengManager System while retaining the
  existing `geniusdapeng-collab/geniusdapeng-geo-os` repository URL.
- Standardize the main account as 李大鹏 / PengManager, with the Chinese display
  name 李大鹏｜用AI搞经营的产品经理 and English display name Dapeng Li · PengManager.
- Apply the supplied Chinese and English bios to the canonical identity,
  platform profiles, dashboard and relevant content-production defaults.
- Refresh personal GEO query and article defaults for the current identity,
  while retaining recognition aliases and stable case/query IDs.
- Migrate recognized legacy runtime defaults once and append an identity event;
  retain customized queries, approved facts, publication receipts and previous
  event hashes.
- Rewrite the README and current architecture, API, operations and seed guidance
  to describe the product, migration and local/private operating boundaries.

Historical live verification receipts below remain records of their original
dates; this identity update does not imply a new all-platform publication.

## 0.4.1 - 2026-10-19

### Fixed

- Revalidate approved Claim state, expiry, target platform and account policy
  before every external publication.
- Serialize live publication per content item so concurrent requests cannot
  create duplicate GitHub Issues.
- Reject cross-origin browser writes and non-allowlisted Host headers, and add
  a restrictive Content-Security-Policy to the local control plane.
- Keep fixture data out of aggregate GEO metrics and record the exact prompt
  sent to the model.
- Reject unsafe citation schemes, loopback/private citation targets, unsafe
  redirect chains and oversized fetched response bodies.
- Pass the requested cover title and hook through to real media delivery, and
  report the installed `tsx` runtime truthfully.
- Make the default video-edit live check use the vendored engine and record the
  pinned upstream commit.
- Return truthful draft, queued, local and connector-required receipts instead
  of labelling non-real operations as `real`.
- Restore the integrated video-engine TypeScript and rhythm-audio test paths.

### Verified

- 38 root tests, 11 GEO engine tests, 74 Node video-engine tests and 74
  Vitest video-engine tests
- 12/12 real DeepSeek Search queries
- Real model-to-content-to-FFmpeg delivery with two 640x360 MP4 variants
- Google Chrome desktop/mobile interaction and responsive-layout checks
- Model-driven GitHub Issue publication with official API readback

## 0.4.0 - 2026-10-18

### Integrated

- Vendored and personalized GeoEvidence SQLite, collection, metrics,
  incidents, article and publication engine
- Vendored WorkLoom-video-edit post-production, subtitles, color, BGM,
  transitions, cover, delivery package and feedback-triage engine
- Unified server, JSON event ledger and media-job history
- Unified dashboard tabs for GEO engine metrics and media production

### Verified

- 12/12 real personal DeepSeek queries
- 10 personal article drafts
- Two real 640x360 six-second video variants with covers, subtitles and
  technical quality receipts
- Model-driven GitHub Issue publication

## 0.3.0-alpha.1 - 2026-10-18

### Added

- DeepSeek model adapter using the local Responses-compatible gateway
- DeepSeek Search + Chat/Responses real collection with hash evidence
- GeoEvidence Studio production HTTP adapter
- WorkLoom-video-edit cover knowledge-base production CLI adapter
- GitHub official REST API publication adapter
- Model-generated content pipeline with claim, approval and schedule gates
- Live adapter health panel
- Sanitized live receipts under `docs/evidence/`

### Verified

- 12/12 DeepSeek queries completed
- GeoEvidence live run completed with `receipt.synced=true`
- video-edit cover bridge health and enrichment passed
- GitHub issue #1 created and read back through the official API

## 0.1.0 - 2026-10-18

- Initial private GEO control plane
- 16 platform profiles
- Claim, content, publication, interaction and GEO observation models
- Hash-chained append-only local ledger
- 120-topic content bank
