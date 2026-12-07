// Best-effort price-per-sq-ft / price-per-case for Flooring items (Tile
// included -- it collapses into the 'Flooring' bucket via
// classify-department.mjs). Home Depot's own product titles for these
// case/carton goods embed the coverage directly, e.g. "...24 in. x 24
// in., Floor and Wall (16 sq. ft. /Case)" or "...Solid Hardwood Flooring
// (22 sq.ft./Ctn)".
//
// The scraped price field is the PER-CASE total, not per-sq-ft -- Home
// Depot's own product card shows a per-sq-ft figure as the bold primary
// price, which looks at first glance like what gets scraped, but it
// isn't: confirmed live (Dec 2026) by cross-checking one real scanned
// row (Bruce Plano Marsh Oak, model C1134) against Home Depot's own
// page -- the scraped regularPrice ($107.58) matched the live page's
// "($107.58/case)" figure exactly, not its "$4.89/sq. ft." figure. So
// price-per-sq-ft is computed HERE by dividing the scraped price by the
// title's case coverage, not the other way around. "If available":
// returns null when the title doesn't carry a parseable coverage figure,
// rather than guessing.
const CASE_COVERAGE_RE = /\(\s*([\d.]+)\s*sq\.?\s*ft\.?\s*\/\s*(?:case|ctn|carton)\s*\)/i;

export function parseCaseCoverageSqFt(title) {
  if (!title) return null;
  const m = CASE_COVERAGE_RE.exec(title);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function unitPricingFor(row) {
  if (row.department !== 'Flooring') return null;
  const caseCoverageSqFt = parseCaseCoverageSqFt(row.title);
  if (caseCoverageSqFt == null) return null;
  const pricePerCase = row.clearancePrice ?? row.price;
  if (pricePerCase == null) return null;
  return {
    caseCoverageSqFt,
    pricePerCase,
    pricePerSqFt: Math.round((pricePerCase / caseCoverageSqFt) * 100) / 100,
    casesInStock: row.storeQuantity ?? null,
  };
}
