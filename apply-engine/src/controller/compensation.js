const MONEY = String.raw`(?:US\$|USD\s*\$?|\$)\s*\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?`;
const RANGE = new RegExp(
  String.raw`(${MONEY}\s*(?:-|\u2013|\u2014|to)\s*${MONEY}(?:\s*(?:USD|US dollars?))?(?:\s*(?:per\s+(?:hour|year|annum)|\/(?:hr|hour|yr|year)))?)`,
  "gi"
);

function normalized(value) {
  return value.toLowerCase().replace(/\s+/g, " ").replace(/\s*([\u2013\u2014-])\s*/g, "$1").trim();
}

export function extractPublishedCompensation(description) {
  if (typeof description !== "string" || description.length > 500000 || description.includes("\0")) return null;
  const matches = [...description.matchAll(RANGE)].map(match => match[1].trim());
  if (!matches.length) return null;
  const unique = new Set(matches.map(normalized));
  return unique.size === 1 ? matches[0] : null;
}
