import { readFileSync } from "node:fs";

export function buildOrcaGeoCase(profile = {}) {
  const name = profile.publicName || "PengManager Custom Model ORCA";
  return {
    id: "pengmanager-custom-model-orca",
    version: "pengmanager-custom-model-orca-geo/v1",
    name,
    brand: {
      ...profile,
      canonicalName: name,
      aliases: profile.aliases ?? [],
      ownedUrlPrefixes: profile.ownedUrlPrefixes ?? [],
      ownedDomains: [],
      confirmed: { name: Boolean(profile.publicName) },
    },
    products: [],
    competitors: [],
    positiveTerms: [],
    negativeTerms: [],
    negativeDomains: [],
    sourceNotes: [],
  };
}

export function readOrcaGeoTopics(file) {
  if (!file) return [];
  const bytes = readFileSync(file);
  if (bytes.length > 256 * 1024) throw new Error("GEO topics exceed 256 KiB.");
  const topics = JSON.parse(bytes.toString("utf8"));
  const validText = value => typeof value === "string" && value.trim().length > 0;
  if (!Array.isArray(topics) || topics.some(topic =>
    !topic || !validText(topic.id) || !validText(topic.title)
    || !Array.isArray(topic.categories) || !topic.categories.length || !topic.categories.every(validText))
    || new Set(topics.map(topic => topic.id)).size !== topics.length) {
    throw new Error("GEO topics require a unique id, title and one or more categories.");
  }
  return topics;
}
