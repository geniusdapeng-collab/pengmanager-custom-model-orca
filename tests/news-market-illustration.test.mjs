import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import sharp from "sharp";
import { renderNewsMarketIllustration } from "../src/services/news-market-illustration.mjs";

test("renders contextual editorial diagrams with distinct real image bytes and accessible descriptions", async () => {
  const samples = [
    ["订阅预算应该给谁", "自动化进入跨团队协作后如何定价？", "cost", /预算取舍/],
    ["AI 交接给同事之前要留下什么", "团队担心付费额度", "handoff", /交接/],
    ["产品团队先试点哪件事", "要选择一类重复发生的客户问题。", "decision", /讨论/],
  ];
  const digests = new Set();
  for (const [title, problem, theme, alt] of samples) {
    const brief = { title, readerGuide: { problem } };
    const image = await renderNewsMarketIllustration(brief);
    const metadata = await sharp(image.bytes).metadata();
    assert.deepEqual([metadata.width, metadata.height, metadata.format], [960, 480, "png"]);
    assert.equal(image.theme, theme);
    assert.match(image.alt, alt);
    assert.equal(image.caption, `情境插图｜${problem}`);
    assert.equal(image.sha256, createHash("sha256").update(image.bytes).digest("hex"));
    assert.equal((await renderNewsMarketIllustration(brief)).sha256, image.sha256);
    digests.add(image.sha256);
  }
  assert.equal(digests.size, samples.length);
});

test("uses the first heading of a complete older draft without a reader guide", async () => {
  const image = await renderNewsMarketIllustration({ title: "团队协作新变化", sections: [{ heading: "谁负责接手" }] });
  assert.equal(image.theme, "handoff");
  assert.equal(image.caption, "情境插图｜谁负责接手");
});

test("rejects missing article context", async () => {
  await assert.rejects(renderNewsMarketIllustration({ title: 1 }), { code: "NEWS_MARKET_ILLUSTRATION_CONTEXT_REQUIRED" });
  await assert.rejects(renderNewsMarketIllustration({ readerGuide: { problem: "文本" } }), { code: "NEWS_MARKET_ILLUSTRATION_CONTEXT_REQUIRED" });
});
