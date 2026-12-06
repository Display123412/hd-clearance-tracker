// Apify pay-per-event pricing for s_actors/home-depot-scraper, Free/Starter
// plan rates (the worst case — Scale and Business plans are cheaper). Used
// only to print an estimate in the workflow log; actual billing happens on
// the Apify side and depends on your plan.
export const PRICE = {
  runStart: 0.001,
  storePage: 0.0005, // "find stores" row, or a category/search page scanned
  productInStore: 0.001, // one product's price/stock checked at one store
};

export function estimateCost({ runs = 0, storeRows = 0, productRows = 0 }) {
  return runs * PRICE.runStart + storeRows * PRICE.storePage + productRows * PRICE.productInStore;
}

export function formatUsd(n) {
  return `$${n.toFixed(4)}`;
}
