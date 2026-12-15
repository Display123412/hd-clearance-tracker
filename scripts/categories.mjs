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

// UTC calendar date the expansion below turns on automatically. Added
// 2026-12-10 per owner's note: ~$4.75 left in the current Apify billing
// period (resets BILLING_RENEWAL_DAY of the month -- see cost-log.mjs),
// so these 19 categories are built now but stay off until the next
// period starts -- no manual flip needed, see getBigTicketCategories().
const BIG_TICKET_EXPANSION_DATE = '2027-01-06';

// 19 new Big Ticket categories (same 30%+ off bar, same weekly Sunday
// 8-store scan as the 5 above), added 2026-12-10 per owner's request to
// cover Appliances, Kitchen, Bath and Doors & Windows. Each URL uses the
// same In-Store-Clearance + Special-Values facet template as every
// category above, with the department's own N- code resolved by hand via
// the site's search box (a guessed /b/ URL returns 403 unreliably even
// for a correct code -- see CLEARANCE_CATEGORIES' header comment).
// Verified live (Dec 2026) at the Greenfield, IN 46140 store context
// except Shower Doors: its code came from the site's own search redirect
// (not guessed), but a persistent transient block kept its clearance
// page itself from loading during verification -- same URL template as
// every verified entry, so treat it as equally reliable.
const BIG_TICKET_CATEGORIES_NEW = [
  // Appliances
  { department: 'Refrigerators', url: 'https://www.homedepot.com/b/Appliances-Refrigerators/In-Store-Clearance/Special-Values/N-5yc1vZc3piZ7Zbwo6v?NCNI-5' },
  { department: 'Washers', url: 'https://www.homedepot.com/b/Appliances-Washers/In-Store-Clearance/Special-Values/N-5yc1vZc3ovZ7Zbwo6v?NCNI-5' },
  { department: 'Dryers', url: 'https://www.homedepot.com/b/Appliances-Dryers/In-Store-Clearance/Special-Values/N-5yc1vZc3p3Z7Zbwo6v?NCNI-5' },
  { department: 'Ranges', url: 'https://www.homedepot.com/b/Appliances-Ranges/In-Store-Clearance/Special-Values/N-5yc1vZc3o9Z7Zbwo6v?NCNI-5' },
  { department: 'Dishwashers', url: 'https://www.homedepot.com/b/Appliances-Dishwashers/In-Store-Clearance/Special-Values/N-5yc1vZc3poZ7Zbwo6v?NCNI-5' },
  { department: 'Microwaves', url: 'https://www.homedepot.com/b/Appliances-Microwaves/In-Store-Clearance/Special-Values/N-5yc1vZc3okZ7Zbwo6v?NCNI-5' },
  { department: 'Range Hoods', url: 'https://www.homedepot.com/b/Appliances-Range-Hoods/In-Store-Clearance/Special-Values/N-5yc1vZc3nkZ7Zbwo6v?NCNI-5' },
  // Kitchen
  { department: 'Kitchen Cabinets', url: 'https://www.homedepot.com/b/Kitchen-Kitchen-Cabinets/In-Store-Clearance/Special-Values/N-5yc1vZas87Z7Zbwo6v?NCNI-5' },
  { department: 'Countertops', url: 'https://www.homedepot.com/b/Kitchen-Countertops/In-Store-Clearance/Special-Values/N-5yc1vZbmf2Z7Zbwo6v?NCNI-5' },
  { department: 'Kitchen Sinks', url: 'https://www.homedepot.com/b/Kitchen-Kitchen-Sinks/In-Store-Clearance/Special-Values/N-5yc1vZarsaZ7Zbwo6v?NCNI-5' },
  // Bath
  { department: 'Shower Pans & Bases', url: 'https://www.homedepot.com/b/Bath-Showers-Shower-Pans/In-Store-Clearance/Special-Values/N-5yc1vZbza4Z7Zbwo6v?NCNI-5' },
  { department: 'Vanities', url: 'https://www.homedepot.com/b/Bath-Bathroom-Vanities/In-Store-Clearance/Special-Values/N-5yc1vZcfv3Z7Zbwo6v?NCNI-5' },
  { department: 'Toilets', url: 'https://www.homedepot.com/b/Bath-Toilets/In-Store-Clearance/Special-Values/N-5yc1vZbzbdZ7Zbwo6v?NCNI-5' },
  { department: 'Bathtubs', url: 'https://www.homedepot.com/b/Bath-Bathtubs/In-Store-Clearance/Special-Values/N-5yc1vZbzb7Z7Zbwo6v?NCNI-5' },
  { department: 'Shower Doors', url: 'https://www.homedepot.com/b/Bath-Showers-Shower-Doors/In-Store-Clearance/Special-Values/N-5yc1vZbzcgZ7Zbwo6v?NCNI-5' },
  // Doors & Windows
  { department: 'Interior Doors', url: 'https://www.homedepot.com/b/Doors-Windows-Interior-Doors/In-Store-Clearance/Special-Values/N-5yc1vZc5ioZ7Zbwo6v?NCNI-5' },
  { department: 'Exterior Doors', url: 'https://www.homedepot.com/b/Doors-Windows-Exterior-Doors/In-Store-Clearance/Special-Values/N-5yc1vZas82Z7Zbwo6v?NCNI-5' },
  { department: 'Windows', url: 'https://www.homedepot.com/b/Doors-Windows-Windows/In-Store-Clearance/Special-Values/N-5yc1vZaq1wZ7Zbwo6v?NCNI-5' },
  { department: 'Garage Doors', url: 'https://www.homedepot.com/b/Doors-Windows-Garage-Doors-and-Parts-Garage-Doors/In-Store-Clearance/Special-Values/N-5yc1vZ2fkpfukZ7Zbwo6v?NCNI-5' },
];

// Per the owner's explicit request (2026-12-14): always split the full
// pull by this exact 16-department list (their wording also named
// "Special Values", but that's a hub/landing page, not a product facet --
// confirmed live: /b/Special-Values/N-5yc1vZ7 returns a "Deals by
// Department" directory page, no product results of its own, and its
// code "7" is already the second half of SITEWIDE_CLEARANCE_URL's own
// compound code (Z7Zbwo6v) -- so it's already baked into every sitewide
// call and isn't a separate thing to query). This runs on EVERY store,
// every pull, unlike DEPARTMENT_CATEGORIES above (which only runs as a
// 744-cap fallback) -- the owner wants this specific set's new-row yield
// measured and logged every time, not just as a safety net. 8 of the 16
// overlap with department facets already hand-verified elsewhere in this
// file (reused as-is, not re-verified); the other 8 (Outdoors, Garage,
// Doors & Windows, Building Materials, Smart Home, Paint, Kitchen,
// Appliances) were newly verified live (Dec 2026, Castleton store
// context) at their own top-level /b/{Department}/ URL, same
// In-Store-Clearance + Special-Values facet template as everywhere else
// in this file: Outdoors 15 results, Paint 2, Garage 1, Doors & Windows
// 0 (empty but valid, confirmed not a 403/error page), Building Materials
// 4, Smart Home 4, Kitchen 3, Appliances 6.
export const FULL_PULL_SPLIT_DEPARTMENTS = [
  { department: 'Outdoors', url: 'https://www.homedepot.com/b/Outdoors/In-Store-Clearance/Special-Values/N-5yc1vZbx82Z7Zbwo6v?NCNI-5' },
  { department: 'Flooring', url: 'https://www.homedepot.com/b/Flooring/In-Store-Clearance/Special-Values/N-5yc1vZaq7rZ7Zbwo6v?NCNI-5' },
  { department: 'Bath', url: 'https://www.homedepot.com/b/Bath-Faucets/In-Store-Clearance/Special-Values/N-5yc1vZbzb3Z7Zbwo6v?NCNI-5' },
  { department: 'Lighting', url: 'https://www.homedepot.com/b/Lighting/In-Store-Clearance/Special-Values/N-5yc1vZbvn5Z7Zbwo6v?NCNI-5' },
  { department: 'Tools', url: 'https://www.homedepot.com/b/Tools/In-Store-Clearance/Special-Values/N-5yc1vZc1xyZ7Zbwo6v?NCNI-5' },
  { department: 'Garage', url: 'https://www.homedepot.com/b/Garage/In-Store-Clearance/Special-Values/N-5yc1vZ2fkpg2oZ7Zbwo6v?NCNI-5' },
  { department: 'Doors & Windows', url: 'https://www.homedepot.com/b/Doors-Windows/In-Store-Clearance/Special-Values/N-5yc1vZaqihZ7Zbwo6v?NCNI-5' },
  { department: 'Building Materials', url: 'https://www.homedepot.com/b/Building-Materials/In-Store-Clearance/Special-Values/N-5yc1vZaqnsZ7Zbwo6v?NCNI-5' },
  { department: 'Smart Home', url: 'https://www.homedepot.com/b/Smart-Home/In-Store-Clearance/Special-Values/N-5yc1vZc1jwZ7Zbwo6v?NCNI-5' },
  { department: 'Cleaning', url: 'https://www.homedepot.com/b/Cleaning/In-Store-Clearance/Special-Values/N-5yc1vZbqsiZ7Zbwo6v?NCNI-5' },
  { department: 'Electrical', url: 'https://www.homedepot.com/b/Electrical/In-Store-Clearance/Special-Values/N-5yc1vZarcdZ7Zbwo6v?NCNI-5' },
  { department: 'Plumbing', url: 'https://www.homedepot.com/b/Plumbing/In-Store-Clearance/Special-Values/N-5yc1vZbqewZ7Zbwo6v?NCNI-5' },
  { department: 'Hardware', url: 'https://www.homedepot.com/b/Hardware/In-Store-Clearance/Special-Values/N-5yc1vZc21mZ7Zbwo6v?NCNI-5' },
  { department: 'Paint', url: 'https://www.homedepot.com/b/Paint/In-Store-Clearance/Special-Values/N-5yc1vZar2dZ7Zbwo6v?NCNI-5' },
  { department: 'Kitchen', url: 'https://www.homedepot.com/b/Kitchen/In-Store-Clearance/Special-Values/N-5yc1vZar4iZ7Zbwo6v?NCNI-5' },
  { department: 'Appliances', url: 'https://www.homedepot.com/b/Appliances/In-Store-Clearance/Special-Values/N-5yc1vZbv1wZ7Zbwo6v?NCNI-5' },
];

// Per the owner's explicit 24-IN-store full-scan request (2026-12-14):
// the cap-triggered department fallback (scan-clearance.mjs, used when a
// single sitewide call stops at/near the actor's 744-result cap) now
// draws from this exact 18-named-department list instead of the older,
// narrower CLEARANCE_CATEGORIES above. "Special Values" is excluded --
// same reasoning as FULL_PULL_SPLIT_DEPARTMENTS above: it's a hub/
// directory page with no product results of its own, already folded
// into every sitewide call's own compound facet code. "Lawn & Garden/
// Outdoors" is covered by the single "Outdoors" facet (Home Depot's own
// clearance taxonomy doesn't split them for this purpose). Most of these
// 17 real facet calls reuse URLs already hand-verified elsewhere in this
// file; "Heating & Cooling" and "Lumber" were newly verified live
// (Dec 2026, Southport store context) via the site's own Departments
// mega-menu (not guessed -- see this file's header comment on why):
// Heating, Venting & Cooling (0 results, empty but valid) and Lumber &
// Composites (0 results, empty but valid).
export const TOP_DEPARTMENTS = [
  { department: 'Appliances', url: 'https://www.homedepot.com/b/Appliances/In-Store-Clearance/Special-Values/N-5yc1vZbv1wZ7Zbwo6v?NCNI-5' },
  { department: 'Bath', url: 'https://www.homedepot.com/b/Bath-Faucets/In-Store-Clearance/Special-Values/N-5yc1vZbzb3Z7Zbwo6v?NCNI-5' },
  { department: 'Building Materials', url: 'https://www.homedepot.com/b/Building-Materials/In-Store-Clearance/Special-Values/N-5yc1vZaqnsZ7Zbwo6v?NCNI-5' },
  // Added 2026-12-14 (owner's explicit request, "close the gap vs.
  // Zebra"): missing from the original 18-named list. URL reused as-is
  // from CLEARANCE_CATEGORIES/FULL_PULL_SPLIT_DEPARTMENTS above (already
  // hand-verified live, not re-verified here).
  { department: 'Cleaning', url: 'https://www.homedepot.com/b/Cleaning/In-Store-Clearance/Special-Values/N-5yc1vZbqsiZ7Zbwo6v?NCNI-5' },
  { department: 'Doors & Windows', url: 'https://www.homedepot.com/b/Doors-Windows/In-Store-Clearance/Special-Values/N-5yc1vZaqihZ7Zbwo6v?NCNI-5' },
  { department: 'Electrical', url: 'https://www.homedepot.com/b/Electrical/In-Store-Clearance/Special-Values/N-5yc1vZarcdZ7Zbwo6v?NCNI-5' },
  { department: 'Flooring', url: 'https://www.homedepot.com/b/Flooring/In-Store-Clearance/Special-Values/N-5yc1vZaq7rZ7Zbwo6v?NCNI-5' },
  { department: 'Hardware', url: 'https://www.homedepot.com/b/Hardware/In-Store-Clearance/Special-Values/N-5yc1vZc21mZ7Zbwo6v?NCNI-5' },
  { department: 'Heating & Cooling', url: 'https://www.homedepot.com/b/Heating-Venting-Cooling/In-Store-Clearance/Special-Values/N-5yc1vZc4k8Z7Zbwo6v?NCNI-5' },
  { department: 'Kitchen', url: 'https://www.homedepot.com/b/Kitchen/In-Store-Clearance/Special-Values/N-5yc1vZar4iZ7Zbwo6v?NCNI-5' },
  { department: 'Outdoors', url: 'https://www.homedepot.com/b/Outdoors/In-Store-Clearance/Special-Values/N-5yc1vZbx82Z7Zbwo6v?NCNI-5' },
  { department: 'Lighting', url: 'https://www.homedepot.com/b/Lighting/In-Store-Clearance/Special-Values/N-5yc1vZbvn5Z7Zbwo6v?NCNI-5' },
  { department: 'Lumber', url: 'https://www.homedepot.com/b/Lumber-Composites/In-Store-Clearance/Special-Values/N-5yc1vZbqpgZ7Zbwo6v?NCNI-5' },
  { department: 'Paint', url: 'https://www.homedepot.com/b/Paint/In-Store-Clearance/Special-Values/N-5yc1vZar2dZ7Zbwo6v?NCNI-5' },
  { department: 'Plumbing', url: 'https://www.homedepot.com/b/Plumbing/In-Store-Clearance/Special-Values/N-5yc1vZbqewZ7Zbwo6v?NCNI-5' },
  { department: 'Storage', url: 'https://www.homedepot.com/b/Storage-Organization/In-Store-Clearance/Special-Values/N-5yc1vZas7eZ7Zbwo6v?NCNI-5' },
  { department: 'Tools', url: 'https://www.homedepot.com/b/Tools/In-Store-Clearance/Special-Values/N-5yc1vZc1xyZ7Zbwo6v?NCNI-5' },
  { department: 'Holiday', url: 'https://www.homedepot.com/b/Holiday-Decorations/In-Store-Clearance/Special-Values/N-5yc1vZbd6eZ7Zbwo6v?NCNI-5' },
];

// Returns the active Big Ticket category list for "right now" -- the
// original 5 always, plus the 19 new ones automatically once the UTC
// calendar date reaches BIG_TICKET_EXPANSION_DATE. A function (not a
// precomputed constant) so each workflow run (a fresh node process)
// re-evaluates "today" instead of baking in whatever date the code was
// last edited on.
export function getBigTicketCategories() {
  const todayUtc = new Date().toISOString().slice(0, 10);
  if (todayUtc >= BIG_TICKET_EXPANSION_DATE) {
    return [...BIG_TICKET_CATEGORIES, ...BIG_TICKET_CATEGORIES_NEW];
  }
  return BIG_TICKET_CATEGORIES;
}
