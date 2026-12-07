// Buckets every item into one of a fixed, small set of broad departments,
// since the actor's own `department` field is often blank (confirmed: 73 of
// 84 items in one real scan) and, when present, far too granular for a
// filter dropdown ("Path Lights", "Pressure Washer Accessories") to be
// consistent with the rest. Every row -- actor-supplied or not -- gets
// re-bucketed through the same classifier so the same product never shows
// a different department at different stores.
//
// Order matters: more specific buckets are checked first so e.g. an
// "outdoor LED spotlight" lands in Lighting, not the generic Outdoor
// catch-all. First match wins; nothing matching falls back to 'Other'.
const BUCKETS = [
  ['Holiday', /christmas|holiday|halloween|easter|thanksgiving|\bornament\b|\bwreath\b|\bgarland\b|airblown|nutcracker/i],
  ['Bath', /\bbath\b|bathroom|\bshower\b|towel bar|towel ring|\bvanity\b|\btoilet\b|\bbidet\b|bath mat|grab bar/i],
  ['Kitchen', /\bkitchen\b|countertop|range hood|dishwasher|refrigerator|\bcooktop\b|garbage disposal/i],
  ['Plumbing', /\bfaucet\b|\bpipe\b|\bvalve\b|\bdrain\b|sump pump|water heater|showerhead|\bplumbing\b|hose bib/i],
  ['Electrical', /\boutlet\b|\bswitch\b|\bbreaker\b|extension cord|power strip|surge protector|\bgenerator\b|conduit|junction box|\bgfci\b|\belectrical\b|\bwiring\b/i],
  ['Lighting', /\blight\b|\blights\b|\blamp\b|\bled\b|\bbulb\b|chandelier|\bsconce\b|\bfixture\b|flood ?light|spotlight|path light|\blantern\b|ceiling fan/i],
  ['Flooring', /\bflooring\b|hardwood|laminate|vinyl plank|\btile\b|\bcarpet\b|\brug\b|underlayment|\bgrout\b/i],
  ['Automotive', /\bcar\b|automotive|\btire\b|motor oil|jumper cable|wiper blade|jack stand|floor jack/i],
  ['Paint', /\bpaint\b|\bprimer\b|\bstain\b|\bvarnish\b|\broller\b|paint brush|spray paint|\bcaulk\b/i],
  ['Hardware', /\bhinge\b|\bscrew\b|\bbolt\b|\bnut\b|\bnail\b|\banchor\b|\bbracket\b|\block\b|deadbolt|door knob|cabinet hardware|drawer slide|\bfastener\b|\bhook\b|\bchain\b/i],
  ['Storage', /\bstorage\b|\bshelf\b|shelving|\bbin\b|\borganizer\b|\btote\b|\bcloset\b/i],
  [
    'Outdoor',
    /outdoor|\bpatio\b|\bgrill\b|\bgarden\b|\blawn\b|\bmower\b|\btrimmer\b|\bhose\b|sprinkler|\bplanter\b|\bdeck\b|\bfence\b|pressure washer|leaf blower|\bchainsaw\b|\bhammock\b|\bfirepit\b|\bpest\b|bug spray|\binsect\b/i,
  ],
  [
    'Tools',
    /\bdrill\b|\bdriver\b|screwdriver|\bwrench\b|\bsaw\b|\bsander\b|\bgrinder\b|\bpliers\b|\bhammer\b|tape measure|impact wrench|\bratchet\b|\bsocket\b|multi-?tool|rotary tool|\brouter\b|caulk gun|staple gun|nail gun|air compressor|\bwelder\b|bit set|hex key|\bchisel\b|\bvise\b|\bclamp\b/i,
  ],
];

export function classifyDepartment(text) {
  const haystack = String(text || '');
  for (const [bucket, pattern] of BUCKETS) {
    if (pattern.test(haystack)) return bucket;
  }
  return 'Other';
}

// Re-buckets every row into one of the fixed buckets above. Groups by
// itemId first so the same product gets the same bucket everywhere, using
// whatever department text the actor supplied for ANY store as extra
// classifier signal even for rows where it came back blank -- the actor
// sometimes fills it in for one store's row and leaves every other store's
// row for that same product null, so the richest hint usually lives on a
// sibling row, not the row itself.
export function backfillDepartments(rows) {
  const hintByItemId = new Map();
  for (const row of rows) {
    if (row.department && !hintByItemId.has(row.itemId)) {
      hintByItemId.set(row.itemId, row.department);
    }
  }
  return rows.map((row) => {
    const hint = hintByItemId.get(row.itemId) || '';
    const classifierInput = `${row.title || ''} ${row.url || ''} ${hint}`;
    return { ...row, department: classifyDepartment(classifierInput) };
  });
}
