import { wrapPinnedFontText } from "../content-ops-worker/renderers.mjs";

const graphemes = new Intl.Segmenter("zh-CN", { granularity: "grapheme" });
const latinToken = /[\p{Script=Latin}\d_][\p{Script=Latin}\d_\p{M}]*(?:[./+\-][\p{Script=Latin}\d_][\p{Script=Latin}\d_\p{M}]*)*/gu;
const latinOrSlashToken = new RegExp("/?" + latinToken.source, latinToken.flags);

// News cards use single-paragraph fields. The shared wrapper measures the actual
// glyphs, including its overhang allowance, and supplies safe grapheme boundaries.
export function wrapNewsReaderText(value, size, width, maxLines, metrics, field, { keepSlashCommandsTogether = false } = {}) {
  const physical = text => wrapPinnedFontText(text, size, width, Infinity, metrics, field).lines;
  const baseline = wrapPinnedFontText(value, size, width, maxLines, metrics, field);
  if (baseline.lines.length < 2 || value.includes("\n")) return baseline;

  const tokens = [...value.matchAll(keepSlashCommandsTogether ? latinOrSlashToken : latinToken)];
  const boundaries = [...graphemes.segment(value)].map(({ index }) => index);
  function penalty(end) {
    if (end === value.length) return 0;
    const before = value.slice(0, end).trimEnd(), after = value.slice(end).trimStart();
    if (/[\p{Ps}\p{Pi}]$/u.test(before) || /^[\p{Pe}\p{Pf}，。、：；！？…,.!?:;%％]/u.test(after)) return 2;
    return tokens.some(token => token.index < end && end < token.index + token[0].length) ? 1 : 0;
  }
  if (baseline.lines.every(line => penalty(line.end) === 0)) return baseline;

  const lines = [];
  for (let start = 0; start < value.length;) {
    const limit = start + physical(value.slice(start))[0].end;
    let end = limit, best = penalty(limit);
    // Prefer the latest clean break. Keep enough capacity for the remaining
    // text: a long token can still wrap at a grapheme when the field is tight.
    for (let i = boundaries.length - 1; best && i >= 0; i--) {
      const point = boundaries[i];
      if (point <= start) break;
      if (point >= limit || !value.slice(start, point).trim()) continue;
      const score = penalty(point);
      if (score < best && physical(value.slice(point)).length <= maxLines - lines.length - 1) {
        end = point;
        best = score;
      }
    }
    lines.push({ text: value.slice(start, end), start, end });
    start = end;
  }
  return { ...baseline, lines };
}
