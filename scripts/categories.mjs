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
