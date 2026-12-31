// Simple sliding-window rate limiter for auth endpoints (no external dependency required).
const buckets = new Map();

function createAuthRateLimiter(options = {}) {
  return (req, res, next) => {
    const max = Number(options.max ?? process.env.AUTH_RATE_LIMIT_MAX ?? 25);
    const windowMs = Number(options.windowMs ?? process.env.AUTH_RATE_LIMIT_WINDOW_MS ?? 15 * 60 * 1000);
    if (max <= 0) return next();

    const ip = req.ip || req.socket?.remoteAddress || "unknown";
    const key = `${ip}:${req.baseUrl || ""}${req.path}`;
    const now = Date.now();
    const cutoff = now - windowMs;

    const timestamps = (buckets.get(key) || []).filter((t) => t > cutoff);
    if (timestamps.length >= max) {
      const retryAfterSec = Math.max(1, Math.ceil((timestamps[0] + windowMs - now) / 1000));
      res.setHeader("Retry-After", String(retryAfterSec));
      return res.status(429).json({
        error: "Too many authentication attempts. Please try again shortly.",
        retryAfterSeconds: retryAfterSec,
      });
    }

    timestamps.push(now);
    buckets.set(key, timestamps);
    next();
  };
}

function clearRateLimits() {
  buckets.clear();
}

module.exports = { createAuthRateLimiter, clearRateLimits };
