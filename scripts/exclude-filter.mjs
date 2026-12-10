// Shared exclude list (data/exclude.json) -- items matching never show on
// the dashboard, never enter the watchlist, and never get a per-item
// sku-check call. Add more keywords to the JSON file; no code change
// needed.
//
// "fasteners" entries match as a whole word (optional trailing "s") against
// title + department, e.g. "nail" matches "nail" and "nails".
//
// "fastenerPhrases" entries match as a short, qualified phrase instead of a
// bare word. This exists because of "washer": a plain \bwashers?\b would
// also hide "Pressure Washer" (power tools) and the Big Ticket "Washers"
// category (laundry washing machines) -- see categories.mjs. Home Depot's
// own fastener-washer titles always pair "washer" with a type word right
// before it ("Flat Washer", "Lock Washer", "Fender Washer", ...), so
// matching that qualified phrase instead of the bare word excludes real
// fastener washers without touching pressure washers or laundry washers.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const EXCLUDE_FILE = path.join(import.meta.dirname, '..', 'data', 'exclude.json');

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function wordPattern(word) {
  return new RegExp(`\\b${escapeRegex(word)}s?\\b`, 'i');
}

function phrasePattern(phrase) {
  const parts = phrase.trim().split(/\s+/).map(escapeRegex);
  return new RegExp(`\\b${parts.join('\\s+')}s?\\b`, 'i');
}

export async function loadExcludeMatcher() {
  let data;
  try {
    data = JSON.parse(await readFile(EXCLUDE_FILE, 'utf8'));
  } catch {
    data = {};
  }
  const words = Array.isArray(data.fasteners) ? data.fasteners : [];
  const phrases = Array.isArray(data.fastenerPhrases) ? data.fastenerPhrases : [];
  const patterns = [...words.map(wordPattern), ...phrases.map(phrasePattern)];

  return function isExcludedRow(row) {
    if (!row) return false;
    const text = `${row.title || ''} ${row.department || ''}`;
    return patterns.some((re) => re.test(text));
  };
}
