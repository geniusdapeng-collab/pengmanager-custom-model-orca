import { createHash } from "node:crypto";
import sharp from "sharp";
import { loadPinnedChineseFont } from "../content-ops-worker/renderers.mjs";
import { ApiError } from "../domain/errors.mjs";
import { genericProductNamingFindings } from "../domain/product-naming.mjs";
import { scanSensitiveText } from "../domain/policy.mjs";
import { wrapNewsReaderText } from "./news-reader-wrap.mjs";
import { createNewsGlyphOutlines } from "./news-glyph-outlines.mjs";
import { inspectRenderedVisual } from "./visual-renderer.mjs";

const WIDTH = 896;
const PAD = 48;
const TITLE = "操作与核验";
const VERIFICATION_LABEL = "核验结果";
const sentenceEnd = /[。！？.!?][」』”’）】)"']*$/u;
const sameText = value => value.normalize("NFKC").replace(/[\p{White_Space}\p{P}]+/gu, "").toLowerCase();
const plainText = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max &&
  value === value.trim() && sameText(value) && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value) &&
  !scanSensitiveText(value).length && !genericProductNamingFindings(value).length;
const hasKeys = (value, keys) => value && Object.getPrototypeOf(value) === Object.prototype &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const invalidGuide = () => new ApiError(422, "NEWS_READER_GUIDE_INVALID", "操作卡须包含适用读者、实际问题、互异步骤、信源索引和可核验的结果。");

export function checkNewsReaderGuide(guide, sourceCount) {
  if (!guide) throw new ApiError(422, "NEWS_READER_GUIDE_REQUIRED", "公开稿须随签名稿提交面向读者的操作与核验卡。");
  if (!hasKeys(guide, ["audience", "problem", "steps", "verification"]) ||
      !plainText(guide.audience, 120) || !plainText(guide.problem, 240) || !plainText(guide.verification, 160) ||
      !Array.isArray(guide.steps) || guide.steps.length < 2 || guide.steps.length > 4 ||
      guide.steps.some(step => !hasKeys(step, ["instruction", "evidenceIndex"]) || !plainText(step.instruction, 90) ||
        !Number.isSafeInteger(step.evidenceIndex) || step.evidenceIndex < 0 || step.evidenceIndex >= sourceCount)) throw invalidGuide();
  const text = [guide.problem, guide.verification, ...guide.steps.map(step => step.instruction)].map(sameText);
  if (new Set(text).size !== text.length) throw invalidGuide();
  return guide;
}

export function newsReaderCopy(brief, guide, { singleSentenceSeparator = false } = {}) {
  const paragraphs = brief.sections.map(section => section.body.split(/\n\s*\n/u).filter(text => text.trim()));
  const intro = sameText(brief.intro), seen = new Set([intro]);
  for (const text of paragraphs.flat()) {
    const normalized = sameText(text);
    if (!normalized || seen.has(normalized)) {
      throw new ApiError(422, "NEWS_READER_COPY_DUPLICATED", "请清理正文中重复出现的导语、段落或占位文字。");
    }
    seen.add(normalized);
  }
  const blocks = brief.sections.flatMap((section, index) => [
    { type: "heading", level: 2, text: section.heading },
    ...paragraphs[index].map(text => ({ type: "paragraph", text })),
  ]);
  const body = brief.sections.flatMap((section, index) => [section.heading, ...paragraphs[index]]).join("\n\n");
  if (!guide) return { blocks, body };
  const altFields = [TITLE, "适用读者：" + guide.audience, guide.problem,
    ...guide.steps.map((step, index) => `${index + 1}. ${step.instruction}`),
    VERIFICATION_LABEL + "：" + guide.verification];
  const alt = singleSentenceSeparator
    ? altFields.reduce((text, field) => text + (text && !sentenceEnd.test(text) ? "。" : "") + field, "")
    : altFields.join("。");
  return { blocks, body, alt, caption: "适用读者：" + guide.audience };
}

export function newsReaderVisualContent(guide) {
  return { title: TITLE, problem: guide.problem,
    steps: guide.steps.map((step, index) => ({ number: index + 1, text: step.instruction })),
    verificationLabel: VERIFICATION_LABEL, verification: guide.verification };
}

const fontUnavailable = () => new ApiError(503, "NEWS_VISUAL_FONT_UNAVAILABLE", "网站缺少经过核对且能实际渲染中文的固定字体。");
const renderFailure = () => new ApiError(503, "NEWS_VISUAL_RENDER_FAILED", "未能生成完整可读的操作卡 PNG。");
const glyphUnsupported = () => new ApiError(422, "NEWS_VISUAL_GLYPH_UNSUPPORTED", "本图所用字体缺少某个字符，请改写操作卡文字。");
let pinnedFont;

function drawText(lines, font) {
  const groups = [];
  for (const { text, x, y, size, color } of lines) {
    const baseline = y + size * 0.88, scale = size / font.metrics.units;
    const paths = [];
    let cursor = x;
    for (const character of text) {
      const path = font.outline(character);
      if (path) paths.push(`<path d="${path}" transform="translate(${cursor} ${baseline}) scale(${scale} ${-scale})"/>`);
      else if (!/\p{White_Space}/u.test(character)) throw glyphUnsupported();
      cursor += font.metrics.advance(character, size);
    }
    groups.push(`<g fill="${color}" stroke="${color}" stroke-width="26" stroke-linejoin="round">${paths.join("")}</g>`);
  }
  return groups.join("");
}

async function verifyInk(bytes, lines, height) {
  const { data, info } = await sharp(bytes).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  if (info.width !== WIDTH || info.height !== height || info.channels !== 3) throw renderFailure();
  for (const { x, y, size, width } of lines) {
    let ink = 0;
    for (let row = y; row < y + Math.ceil(size * 1.25); row++) {
      for (let column = x; column < x + width; column++) {
        const index = (row * WIDTH + column) * 3;
        if (data[index] < 140 && data[index + 1] < 160 && data[index + 2] < 140) ink++;
      }
    }
    if (ink < Math.ceil(size / 2)) {
      throw new ApiError(503, "NEWS_VISUAL_RENDER_FAILED", "操作卡中有文字行未产生可读像素。", { x, y, size, width, ink });
    }
  }
}

export async function renderNewsReaderVisual(guide, { keepSlashCommandsTogether = false } = {}) {
  pinnedFont ??= loadPinnedChineseFont().then(font => ({ ...font, outline: createNewsGlyphOutlines(font) }))
    .catch(() => { pinnedFont = undefined; throw fontUnavailable(); });
  const font = await pinnedFont;
  const content = newsReaderVisualContent(guide);
  const lines = [], shapes = [];
  let top = 42;
  function write(value, { x = PAD, width = WIDTH - 2 * PAD, size, maxLines, color = "#202820", field }) {
    let coverage;
    try {
      coverage = wrapNewsReaderText(value, size, width, maxLines, font.metrics, field, { keepSlashCommandsTogether });
    } catch (error) {
      if (error.code === "TEXT_GLYPH_UNSUPPORTED") throw glyphUnsupported();
      if (error.code === "TEXT_OVERFLOW") {
        throw new ApiError(422, "NEWS_VISUAL_LAYOUT_INVALID", "操作卡文字超过可读版面，请缩短相应字段。");
      }
      throw error;
    }
    for (const line of coverage.lines) {
      const text = line.text.trim();
      if (!text) continue;
      lines.push({ text, x, y: top, size, width, color });
      top += Math.ceil(size * 1.38);
    }
  }
  const rect = (x, y, w, h, fill, radius = 0) =>
    shapes.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${radius}" fill="${fill}"/>`);

  try {
    rect(PAD, top, 56, 5, "#24694c", 2);
    top += 24;
    write(content.title, { size: 50, maxLines: 1, field: "title" });
    write(content.problem, { size: 34, maxLines: 12, field: "problem" });
    top += 16;
    for (const step of content.steps) {
      const rowY = top;
      top += 17;
      write(String(step.number), { x: PAD + 20, width: 56, size: 32, maxLines: 1, color: "#24694c", field: "ordinal" });
      top = rowY + 17;
      write(step.text, { x: PAD + 72, width: WIDTH - 2 * PAD - 96, size: 32, maxLines: 6, field: "instruction" });
      top += 10;
      rect(PAD, rowY, WIDTH - 2 * PAD, top - rowY, "#ffffff", 12);
      top += 12;
    }
    const verificationY = top + 5;
    top = verificationY + 21;
    write(content.verificationLabel, { x: PAD + 22, size: 30, maxLines: 1, color: "#24694c", field: "verificationLabel" });
    write(content.verification, { x: PAD + 22, width: WIDTH - 2 * PAD - 44, size: 32, maxLines: 8, field: "verification" });
    top += 15;
    rect(PAD, verificationY, WIDTH - 2 * PAD, top - verificationY, "#e2eee5", 12);
    const height = top + 40;
    const drawing = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}">
      <rect width="100%" height="100%" fill="#f3f5ef"/>${shapes.join("")}${drawText(lines, font)}</svg>`);
    const bytes = await sharp(drawing).removeAlpha().png({ compressionLevel: 9 }).toBuffer();
    const image = await inspectRenderedVisual(bytes);
    if (image.width !== WIDTH || image.height !== height || image.format !== "png") throw renderFailure();
    await verifyInk(bytes, lines, height);
    return { width: image.width, height, bytes, mime: "image/png", sha256: createHash("sha256").update(bytes).digest("hex"),
      fontSha256: font.sha256 };
  } catch (error) {
    if (error instanceof ApiError && error.code.startsWith("NEWS_VISUAL_")) throw error;
    throw renderFailure();
  }
}
