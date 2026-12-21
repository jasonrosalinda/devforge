'use strict';

// Caches shared by every azure-metrics module: the per-app result cache and the ARM lookup cache.

// ─── Per-app result cache ─────────────────────────────────────────────────────

const _fetchCache = new Map();

const CACHE_TTL = 2 * 60 * 1000; // 2 minutes

function getCached(cacheKey) {
  const h = _fetchCache.get(cacheKey);
  return h && Date.now() < h.expiresAt ? h.data : null;
}

function setCached(cacheKey, data) {
  // Keys carry the exact range, so an entry is rarely read twice; without this sweep
  // every fetch left its full payload behind for as long as the app ran.
  const now = Date.now();
  for (const [k, h] of _fetchCache) if (now >= h.expiresAt) _fetchCache.delete(k);
  _fetchCache.set(cacheKey, { data, expiresAt: now + CACHE_TTL });
}

// The plan and the App Insights component don't change minute to minute, so the
// monitor looks them up once an hour instead of on every check. A null is kept only
// with `keepNull`: "this app has no App Insights" is an answer worth keeping, a plan
// lookup that failed is not.
const LOOKUP_TTL = 60 * 60 * 1000;
const _lookupCache = new Map();
const _lookupInFlight = new Map();

/** Concurrent callers for one key (FE + details + deps on first load) share one lookup. */
async function cachedLookup(key, fn, { keepNull = false } = {}) {
  const hit = _lookupCache.get(key);
  if (hit && Date.now() < hit.expiresAt) return hit.value;
  const running = _lookupInFlight.get(key);
  if (running) return running;
  const promise = (async () => {
    try {
      const value = await fn();
      if (value != null || keepNull) _lookupCache.set(key, { value, expiresAt: Date.now() + LOOKUP_TTL });
      return value;
    } finally {
      _lookupInFlight.delete(key);
    }
  })();
  _lookupInFlight.set(key, promise);
  return promise;
}

module.exports = {
  _fetchCache,
  _lookupCache,
  cachedLookup,
  getCached,
  setCached,
};
