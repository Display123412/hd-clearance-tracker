// Straight-line distance from Greenfield, IN, computed from free ZIP-centroid
// lookups (api.zippopotam.us — no key required). The actor's own "stores" mode
// only returns distance relative to whatever ZIP you searched from, and its
// radiusMiles caps at 100, which can't reach across a whole state from one
// origin. Geocoding each store's ZIP independently sidesteps both limits and
// works the same way for any future state.
export const GREENFIELD_ZIP = '46140';

const cache = new Map();

export async function geocodeZip(zip) {
  const clean = String(zip).trim().slice(0, 5);
  if (cache.has(clean)) return cache.get(clean);

  try {
    const res = await fetch(`https://api.zippopotam.us/us/${clean}`);
    if (!res.ok) {
      cache.set(clean, null);
      return null;
    }
    const data = await res.json();
    const place = data.places?.[0];
    const coords = place
      ? { lat: parseFloat(place.latitude), lon: parseFloat(place.longitude) }
      : null;
    cache.set(clean, coords);
    return coords;
  } catch {
    cache.set(clean, null);
    return null;
  }
}

export function haversineMiles(a, b) {
  const R = 3958.8; // mean Earth radius in miles
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.asin(Math.sqrt(h));
}

// Returns miles (rounded to 1 decimal) or null if either ZIP couldn't be geocoded.
export async function distanceFromGreenfieldMiles(zip) {
  const [origin, dest] = await Promise.all([geocodeZip(GREENFIELD_ZIP), geocodeZip(zip)]);
  if (!origin || !dest) return null;
  return Math.round(haversineMiles(origin, dest) * 10) / 10;
}
