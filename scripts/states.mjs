// Seed ZIPs used to discover every Home Depot in a state (find-stores mode
// caps at 25 results and a limited radius per call, so one state needs
// several seed points spread across it). To add a new state later, add an
// entry here with a handful of ZIPs spread across that state — no other
// code changes needed.
export const STATE_SEEDS = {
  IN: {
    label: 'Indiana',
    seedZips: [
      '46204', // Indianapolis
      '46802', // Fort Wayne
      '47708', // Evansville
      '46601', // South Bend
      '47901', // Lafayette
      '47401', // Bloomington
      '47305', // Muncie
      '46410', // Merrillville
      '47129', // Clarksville / New Albany (Louisville-adjacent corner -- missed by every other seed)
    ],
  },
  OH: {
    label: 'Ohio',
    seedZips: [
      '43215', // Columbus
      '44114', // Cleveland
      '45202', // Cincinnati
      '43604', // Toledo
      '44308', // Akron
      '45402', // Dayton
      '44503', // Youngstown
      '44702', // Canton
      '45801', // Lima
      '45701', // Athens (southeast corner)
    ],
  },
  IL: {
    label: 'Illinois',
    seedZips: [
      '60601', // Chicago
      '60540', // Naperville (west Chicago suburbs)
      '60085', // Waukegan (north Chicago suburbs)
      '62701', // Springfield
      '61602', // Peoria
      '61101', // Rockford
      '61820', // Champaign
      '62901', // Carbondale (southern IL)
      '62301', // Quincy (west)
    ],
  },
  KY: {
    label: 'Kentucky',
    seedZips: [
      '40202', // Louisville
      '40507', // Lexington
      '42101', // Bowling Green
      '42301', // Owensboro
      '42001', // Paducah
      '41501', // Pikeville (eastern KY)
      '41101', // Ashland (NE corner)
    ],
  },
  MI: {
    label: 'Michigan',
    seedZips: [
      '48226', // Detroit
      '49503', // Grand Rapids
      '48910', // Lansing
      '48502', // Flint
      '48104', // Ann Arbor
      '49001', // Kalamazoo
      '48607', // Saginaw
      '49684', // Traverse City (north)
      '49855', // Marquette (Upper Peninsula)
    ],
  },
};

export function parseStatesArg(raw) {
  const requested = (raw || 'IN')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  const known = requested.filter((s) => STATE_SEEDS[s]);
  const unknown = requested.filter((s) => !STATE_SEEDS[s]);
  return { known, unknown };
}
