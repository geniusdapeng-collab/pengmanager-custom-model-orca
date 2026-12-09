// Decode only the pinned font's default TrueType outlines. The font's SHA-256 is
// checked before this function is called. SVG receives paths, never text fallback.
export function createNewsGlyphOutlines({ data, metrics }) {
  const head = metrics.tables.get("head");
  const glyf = metrics.tables.get("glyf");
  const loca = metrics.tables.get("loca");
  const longOffsets = data.readInt16BE(head + 50) === 1;
  const count = data.readUInt16BE(metrics.tables.get("maxp") + 4);
  const location = index => longOffsets ? data.readUInt32BE(loca + index * 4) : data.readUInt16BE(loca + index * 2) * 2;
  const cache = new Map();

  function simpleContours(glyph, contourCount) {
    const ends = Array.from({ length: contourCount }, (_, index) => glyph.readUInt16BE(10 + index * 2));
    if (!ends.length) return [];
    let offset = 10 + contourCount * 2;
    offset += 2 + glyph.readUInt16BE(offset);
    const flags = [];
    const pointCount = ends.at(-1) + 1;
    while (flags.length < pointCount) {
      const flag = glyph.readUInt8(offset++);
      const occurrences = flag & 8 ? glyph.readUInt8(offset++) + 1 : 1;
      for (let repeat = 0; repeat < occurrences; repeat++) flags.push(flag);
    }
    if (flags.length !== pointCount) throw new Error("Invalid glyph flag count");
    function coordinates(shortBit, sameBit) {
      let coordinate = 0;
      return flags.map(flag => {
        if (flag & shortBit) coordinate += glyph.readUInt8(offset++) * (flag & sameBit ? 1 : -1);
        else if (!(flag & sameBit)) {
          coordinate += glyph.readInt16BE(offset);
          offset += 2;
        }
        return coordinate;
      });
    }
    const xs = coordinates(2, 16), ys = coordinates(4, 32);
    const points = flags.map((flag, index) => ({ x: xs[index], y: ys[index], on: Boolean(flag & 1) }));
    return ends.map((end, index) => points.slice(index ? ends[index - 1] + 1 : 0, end + 1));
  }

  function compoundContours(glyph, depth) {
    const contours = [];
    let offset = 10, more = true;
    function readF2Dot14() {
      const value = glyph.readInt16BE(offset) / 16384;
      offset += 2;
      return value;
    }
    while (more) {
      const flags = glyph.readUInt16BE(offset), index = glyph.readUInt16BE(offset + 2);
      offset += 4;
      const words = flags & 1, translated = flags & 2;
      const readArg = words ? (translated ? "readInt16BE" : "readUInt16BE") : (translated ? "readInt8" : "readUInt8");
      const a = glyph[readArg](offset), b = glyph[readArg](offset + (words ? 2 : 1));
      offset += words ? 4 : 2;
      let xx = 1, xy = 0, yx = 0, yy = 1;
      if (flags & 8) xx = yy = readF2Dot14();
      else if (flags & 64) { xx = readF2Dot14(); yy = readF2Dot14(); }
      else if (flags & 128) { xx = readF2Dot14(); xy = readF2Dot14(); yx = readF2Dot14(); yy = readF2Dot14(); }
      const component = contoursFor(index, depth + 1)
        .map(contour => contour.map(point => ({ x: xx * point.x + yx * point.y, y: xy * point.x + yy * point.y, on: point.on })));
      let dx = a, dy = b;
      if (!translated) {
        const parent = contours.flat()[a], child = component.flat()[b];
        if (!parent || !child) throw new Error("Invalid glyph component attachment");
        dx = parent.x - child.x;
        dy = parent.y - child.y;
      } else if (flags & 2048) {
        dx = xx * a + yx * b;
        dy = xy * a + yy * b;
      }
      contours.push(...component.map(contour => contour.map(point => ({ ...point, x: point.x + dx, y: point.y + dy }))));
      more = Boolean(flags & 32);
    }
    return contours;
  }

  function contoursFor(index, depth = 0) {
    if (index >= count || depth > 16) throw new Error("Invalid glyph reference");
    const start = location(index), end = location(index + 1);
    if (start === end) return [];
    const bytes = data.subarray(glyf + start, glyf + end);
    const contourCount = bytes.readInt16BE(0);
    return contourCount >= 0 ? simpleContours(bytes, contourCount) : compoundContours(bytes, depth);
  }

  const midpoint = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const xy = point => `${point.x} ${point.y}`;
  function contourPath(points) {
    const first = points[0], last = points.at(-1);
    const start = first.on ? first : last.on ? last : midpoint(last, first);
    const path = ["M" + xy(start)];
    let control;
    for (const point of points.slice(first.on ? 1 : 0, !first.on && last.on ? -1 : points.length)) {
      if (point.on) {
        path.push(control ? `Q${xy(control)} ${xy(point)}` : "L" + xy(point));
        control = undefined;
      } else {
        if (control) path.push(`Q${xy(control)} ${xy(midpoint(control, point))}`);
        control = point;
      }
    }
    if (control) path.push(`Q${xy(control)} ${xy(start)}`);
    path.push("Z");
    return path.join("");
  }

  return function outline(character) {
    const index = metrics.glyph(character.codePointAt(0));
    if (!index) return "";
    if (!cache.has(index)) {
      // Each issue has a bounded text budget. Keep only a bounded process cache.
      if (cache.size >= 2048) cache.clear();
      cache.set(index, contoursFor(index).filter(points => points.length).map(contourPath).join(""));
    }
    return cache.get(index);
  };
}
