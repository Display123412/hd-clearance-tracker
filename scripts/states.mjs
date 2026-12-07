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
  // OH: { label: 'Ohio', seedZips: [] },
  // IL: { label: 'Illinois', seedZips: [] },
  // KY: { label: 'Kentucky', seedZips: [] },
  // MI: { label: 'Michigan', seedZips: [] },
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
