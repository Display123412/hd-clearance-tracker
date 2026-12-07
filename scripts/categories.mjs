// Clearance-focused Home Depot category URLs. Each is that department's
// "In-Store Clearance" facet layered on top of "Special Values" -- confirmed
// live on homedepot.com for all 8 departments: the base category's N- facet
// code gets "Z7" (Special Values) then "Zbwo6v" (In-Store Clearance)
// appended, which is a single global facet value, not department-specific.
// This pre-filters every page the actor scans down to items that already
// have in-store clearance pricing, instead of the much larger "Special
// Values" catch-all (special buys, bundles, etc.) that the actor would
// otherwise have to crawl in full just to find the clearance-flagged ones
// (confirmed the difference is large: Tools alone went from needing deep
// pagination across the full Special Values set down to an 11-result page
// at a single store).
export const CLEARANCE_CATEGORIES = [
  { department: 'Tools', url: 'https://www.homedepot.com/b/Tools/In-Store-Clearance/Special-Values/N-5yc1vZc1xyZ7Zbwo6v?NCNI-5' },
  {
    department: 'Outdoor Power Equipment',
    url: 'https://www.homedepot.com/b/Outdoors-Outdoor-Power-Equipment/In-Store-Clearance/Special-Values/N-5yc1vZbx5cZ7Zbwo6v?NCNI-5',
  },
  { department: 'Hardware', url: 'https://www.homedepot.com/b/Hardware/In-Store-Clearance/Special-Values/N-5yc1vZc21mZ7Zbwo6v?NCNI-5' },
  { department: 'Plumbing', url: 'https://www.homedepot.com/b/Plumbing/In-Store-Clearance/Special-Values/N-5yc1vZbqewZ7Zbwo6v?NCNI-5' },
  { department: 'Electrical', url: 'https://www.homedepot.com/b/Electrical/In-Store-Clearance/Special-Values/N-5yc1vZarcdZ7Zbwo6v?NCNI-5' },
  { department: 'Automotive', url: 'https://www.homedepot.com/b/Garage-Automotive/In-Store-Clearance/Special-Values/N-5yc1vZc8o1Z7Zbwo6v?NCNI-5' },
  {
    department: 'Storage & Organization',
    url: 'https://www.homedepot.com/b/Storage-Organization/In-Store-Clearance/Special-Values/N-5yc1vZas7eZ7Zbwo6v?NCNI-5',
  },
  { department: 'Lighting & Ceiling Fans', url: 'https://www.homedepot.com/b/Lighting/In-Store-Clearance/Special-Values/N-5yc1vZbvn5Z7Zbwo6v?NCNI-5' },
];
