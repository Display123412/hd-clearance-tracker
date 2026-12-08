// The "In-Store Clearance" facet (code Zbwo6v) is global, not
// department-specific -- it applies the same way to the bare site root as
// to any one department. This single URL covers every department at once
// (confirmed live: 84 product results at the Greenfield, IN store, vs.
// needing 25+ separate department URLs), and is the scan's primary target.
export const SITEWIDE_CLEARANCE_URL = 'https://www.homedepot.com/b/In-Store-Clearance/Special-Values/N-5yc1vZ7Zbwo6v?NCNI-5';

// Per-department "In-Store Clearance" + "Special Values" URLs, same facet
// code layered onto each department's base N- code. Used only as an
// automatic fallback if a sitewide batch call ever comes back at/near the
// actor's 744-result cap (it hasn't: 84 total at one store vs. the 744
// cap is a lot of headroom). Not every Home Depot department is listed --
// just enough breadth that falling back here still covers most of the
// site -- since each additional one has to be hand-verified against the
// live site and subcategory URLs aren't available at all to go a level
// deeper automatically.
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
  { department: 'Bath & Faucets', url: 'https://www.homedepot.com/b/Bath-Faucets/In-Store-Clearance/Special-Values/N-5yc1vZbzb3Z7Zbwo6v?NCNI-5' },
  { department: 'Holiday Decorations', url: 'https://www.homedepot.com/b/Holiday-Decorations/In-Store-Clearance/Special-Values/N-5yc1vZbd6eZ7Zbwo6v?NCNI-5' },
  { department: 'Blinds & Window Treatments', url: 'https://www.homedepot.com/b/Blinds-Window-Treatments/In-Store-Clearance/Special-Values/N-5yc1vZar4wZ7Zbwo6v?NCNI-5' },
  { department: 'Cleaning', url: 'https://www.homedepot.com/b/Cleaning/In-Store-Clearance/Special-Values/N-5yc1vZbqsiZ7Zbwo6v?NCNI-5' },
  { department: 'Decor', url: 'https://www.homedepot.com/b/Home-Decor/In-Store-Clearance/Special-Values/N-5yc1vZas6pZ7Zbwo6v?NCNI-5' },
  { department: 'Furniture', url: 'https://www.homedepot.com/b/Furniture/In-Store-Clearance/Special-Values/N-5yc1vZc7pcZ7Zbwo6v?NCNI-5' },
];

// "Big Ticket" scan: a second, separate pass over just these departments,
// at a lower discount bar (30%, vs. the main sitewide scan's 60% -- see
// MIN_DISCOUNT_PERCENT_BIG_TICKET in scan-clearance.mjs) -- these are
// expensive-enough categories that 30%+ off is still worth driving for,
// even when it wouldn't clear the main scan's bar. Flooring and Tile are
// deliberately both included even though Tile nests under Flooring on
// Home Depot's own site (the two facet URLs overlap) -- the existing
// itemId+storeId dedup already collapses any item both URLs return.
// Verified live (Dec 2026) at the Greenfield, IN 46140 store context:
// Lawn Mowers 1 result, Water Heaters 0 (empty but valid), Flooring 3,
// Tile 1, Riding Lawn Mowers 0 (empty but valid). "Water Heaters" here is
// the general category (covers both tank and tankless -- confirmed via its
// own "Other Shoppers Explored" section).
//
// "Lawn Mowers" vs. "Riding Lawn Mowers": these are two separate top-level
// Home Depot categories, not parent/child -- confirmed via the site's own
// breadcrumbs and subcategory panels. "Lawn Mowers"
// (Outdoor-Power-Equipment-Lawn-Mowers, code c5ar) nests Self-Propelled,
// Push, Robotic and Reel mowers only. "Riding Lawn Mowers"
// (Outdoor-Power-Equipment-Riding-Lawn-Mowers, code c5ax) is its own
// category that nests Zero Turn Mowers, Lawn Tractors and Rear Engine
// Mowers -- so it was NOT covered by the original "Lawn Mowers" entry
// below and needed its own row.
export const BIG_TICKET_CATEGORIES = [
  { department: 'Lawn Mowers', url: 'https://www.homedepot.com/b/Outdoors-Outdoor-Power-Equipment-Lawn-Mowers/In-Store-Clearance/Special-Values/N-5yc1vZc5arZ7Zbwo6v?NCNI-5' },
  { department: 'Riding Lawn Mowers', url: 'https://www.homedepot.com/b/Outdoors-Outdoor-Power-Equipment-Riding-Lawn-Mowers/In-Store-Clearance/Special-Values/N-5yc1vZc5axZ7Zbwo6v?NCNI-5' },
  { department: 'Water Heaters', url: 'https://www.homedepot.com/b/Plumbing-Water-Heaters/In-Store-Clearance/Special-Values/N-5yc1vZbqlyZ7Zbwo6v?NCNI-5' },
  { department: 'Flooring', url: 'https://www.homedepot.com/b/Flooring/In-Store-Clearance/Special-Values/N-5yc1vZaq7rZ7Zbwo6v?NCNI-5' },
  { department: 'Tile', url: 'https://www.homedepot.com/b/Flooring-Tile/In-Store-Clearance/Special-Values/N-5yc1vZar0yZ7Zbwo6v?NCNI-5' },
];
