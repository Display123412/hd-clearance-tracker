// Minimal client for eBay's Browse API (Buy APIs), client-credentials OAuth
// flow -- what a free eBay developer account gets access to out of the box.
//
// Important limitation: this searches ACTIVE listings (what's currently for
// sale), not actual sold prices. True sold-comps history lives behind the
// Marketplace Insights API, which needs a separate application Anthropic/
// Claude can't get approved on your behalf and a free account doesn't
// include by default. "Resale estimate" here means "the median price of
// similar items currently listed on eBay" -- a reasonable, if imperfect,
// stand-in. See docs/ebay-setup.md for how to get EBAY_CLIENT_ID/SECRET.
const TOKEN_URL = 'https://api.ebay.com/identity/v1/oauth2/token';
const SEARCH_URL = 'https://api.ebay.com/buy/browse/v1/item_summary/search';

let cachedToken = null; // { value, expiresAt } -- process-lifetime only, not persisted

async function getAccessToken({ clientId, clientSecret }) {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials&scope=https%3A%2F%2Fapi.ebay.com%2Foauth%2Fapi_scope',
  });
  if (!res.ok) {
    throw new Error(`eBay OAuth token request failed: HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 300)}`);
  }
  const data = await res.json();
  cachedToken = { value: data.access_token, expiresAt: Date.now() + (data.expires_in || 7200) * 1000 };
  return cachedToken.value;
}

// Searches active listings by UPC/GTIN (preferred -- exact product match)
// or a keyword query (looser fallback when there's no UPC, or the UPC
// search comes back empty). Returns the raw listing prices found; the
// caller decides how to summarize them (median, etc.).
export async function searchActiveListingPrices({ gtin, query, clientId, clientSecret, limit = 20 }) {
  if (!clientId || !clientSecret) throw new Error('searchActiveListingPrices needs clientId and clientSecret.');
  if (!gtin && !query) throw new Error('searchActiveListingPrices needs gtin or query.');

  const token = await getAccessToken({ clientId, clientSecret });
  const params = new URLSearchParams();
  if (gtin) params.set('gtin', gtin);
  else params.set('q', query);
  params.set('limit', String(limit));
  params.set('filter', 'buyingOptions:{FIXED_PRICE}');

  const res = await fetch(`${SEARCH_URL}?${params.toString()}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US',
    },
  });
  if (!res.ok) {
    throw new Error(`eBay Browse search failed: HTTP ${res.status} ${(await res.text().catch(() => '')).slice(0, 300)}`);
  }
  const data = await res.json();
  const summaries = Array.isArray(data.itemSummaries) ? data.itemSummaries : [];
  return summaries.map((s) => Number(s.price?.value)).filter((n) => Number.isFinite(n) && n > 0);
}
