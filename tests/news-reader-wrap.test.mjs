import assert from "node:assert/strict";
import test from "node:test";
import { wrapPinnedFontText } from "../src/content-ops-worker/renderers.mjs";
import { wrapNewsReaderText } from "../src/services/news-reader-wrap.mjs";

const metrics = { advance: () => 1 };
function lines(value, capacity, maxLines = 20, options) {
  const result = wrapNewsReaderText(value, 1, 1 + capacity * 1.03, maxLines, metrics, "problem", options);
  assert.equal(result.lines.map(line => line.text).join(""), value);
  for (const line of result.lines) {
    assert.equal(value.slice(line.start, line.end), line.text);
    assert.ok([...line.text].length <= capacity);
  }
  assert.ok(result.lines.length <= maxLines);
  return result.lines.map(line => line.text);
}

test("news cards keep product names, dotted versions and closing punctuation together", () => {
  assert.deepEqual(lines("需要先在后台核对Langfuse版本。", 10), ["需要先在后台核对", "Langfuse版", "本。"]);
  assert.deepEqual(lines("先检查软件的版本v0.40.19。", 10), ["先检查软件的版本","v0.40.19。"]);
  assert.deepEqual(lines("已经完成此次核验。", 8), ["已经完成此次核","验。"]);
  assert.deepEqual(lines("请先核对（试用版）", 5), ["请先核对","（试用版）"]);
});

test("news cards preserve the shared glyph bounds, graphemes and hard line cap", () => {
  assert.deepEqual(lines("超长abcdefghijk。", 5, 3), ["超长abc","defgh","ijk。"]);
  assert.deepEqual(lines("12e\u0301甲。", 4), ["12e\u0301","甲。"]);
  assert.throws(() => lines("甲乙丙丁", 2, 1), { code: "TEXT_OVERFLOW" });
  const shared = wrapPinnedFontText("已在后端核对Langfuse",1,1+9*1.03,3,metrics,"generic");
  assert.equal(shared.lines[0].text, "已在后端核对Lan");
});


test("new reader cards keep a slash command together when it fits and preserve legacy line bytes", () => {
  const prefix = "请维护者先在测试仓库里";
  const command = "/code-review";
  const value = prefix + command + "然后核对。";
  assert.equal(lines(value, 12, 6)[0], prefix + "/");
  assert.deepEqual(lines(value, 12, 6, { keepSlashCommandsTogether: true }), [prefix, command, "然后核对。"]);
  assert.deepEqual(lines("甲" + command + "。", 7, 2, { keepSlashCommandsTogether: true }), ["甲/code-", "review。"]);
});
