import { createHash } from "node:crypto";
import sharp from "sharp";
import { ApiError } from "../domain/errors.mjs";
import { inspectRenderedVisual } from "./visual-renderer.mjs";

export const NEWS_MARKET_ILLUSTRATION_RENDERER = "pengmanager.news-market-illustration/orca-v1";

const width = 960;
const height = 480;
const scenes = {
  cost: {
    accent: "#147a68",
    shape: '<rect x="114" y="203" width="112" height="113" rx="12"/><rect x="263" y="150" width="112" height="166" rx="12"/><rect x="412" y="97" width="112" height="219" rx="12"/><path d="M620 299h208l-46-47m46 47-46 47" fill="none" stroke="#147a68" stroke-width="16"/>',
    alt: "三根逐级上升的柱形与一支向右的箭头，用来提示预算取舍。",
    keywords: /成本|预算|付费|价格|订阅|采购|投入产出|资源分配|定价|报价/u,
  },
  handoff: {
    accent: "#31599a",
    shape: '<circle cx="257" cy="240" r="82"/><circle cx="703" cy="240" r="82"/><path d="M370 240h196l-40-40m40 40-40 40" fill="none" stroke="#31599a" stroke-width="16"/>',
    alt: "两个节点由一支箭头连接，用来提示团队交接。",
    keywords: /交接|接手|接管|回退|升级处理|跨团队|协作|异常处置|负责人|问责|接力/u,
  },
  decision: {
    accent: "#95534a",
    shape: '<rect x="160" y="141" width="240" height="198" rx="28"/><rect x="560" y="141" width="240" height="198" rx="28" fill="#cbbbb0"/><path d="m211 244 51 47 84-100" fill="none" stroke="white" stroke-width="18"/>',
    alt: "并排的两个方案中有一个带勾选记号，用来提示讨论与决策。",
  },
};

function chooseScene(title, problem) {
  for (const text of [title, problem]) {
    for (const theme of ["cost", "handoff"]) {
      if (scenes[theme].keywords.test(text)) return theme;
    }
  }
  return "decision";
}

export async function renderNewsMarketIllustration(brief) {
  const title = typeof brief?.title === "string" ? brief.title.trim() : "";
  if (!title) {
    throw new ApiError(422, "NEWS_MARKET_ILLUSTRATION_CONTEXT_REQUIRED", "文章配图需要成稿标题。");
  }
  const readerProblem = brief.readerGuide?.problem;
  const firstHeading = brief.sections?.[0]?.heading;
  const problem = [readerProblem, firstHeading, title]
    .find(value => typeof value === "string" && value.trim()).trim();
  const theme = chooseScene(title, problem);
  const { accent, shape, alt } = scenes[theme];
  try {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 960 480">
      <rect width="960" height="480" fill="#f0e9df"/>
      <rect x="44" y="44" width="872" height="392" rx="32" fill="#faf7f2" stroke="#d9ccba" stroke-width="2"/>
      <g fill="${accent}" stroke-linecap="round" stroke-linejoin="round">${shape}</g>
    </svg>`;
    const bytes = await sharp(Buffer.from(svg)).removeAlpha().png({ compressionLevel: 9 }).toBuffer();
    const image = await inspectRenderedVisual(bytes);
    if (image.format !== "png" || image.width !== width || image.height !== height) throw new Error("Invalid editorial raster");
    const caption = `情境插图｜${Array.from(problem).slice(0, 140).join("")}`;
    return { bytes, width, height, mime: "image/png", sha256: createHash("sha256").update(bytes).digest("hex"),
      alt, caption, theme, renderer: NEWS_MARKET_ILLUSTRATION_RENDERER };
  } catch (error) {
    throw new ApiError(503, "NEWS_MARKET_ILLUSTRATION_FAILED", "当前未能生成完整的文章情境配图。", { cause: error.code ?? error.name });
  }
}
