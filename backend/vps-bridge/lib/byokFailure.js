/**
 * Worded failures for model calls that ran on the caller's OWN OpenRouter key (BYOK).
 *
 * Direct OpenRouter handlers see the HTTP status and use messageForStatus() as is.
 * The Zeroclaw daemons (assistant, workflows, Cerveau) swallow it: whatever OpenRouter
 * said, they answer a bare "LLM request failed". For those, explainUserKeyFailure()
 * asks OpenRouter about the key itself (/auth/key, /credits: metadata only, no tokens
 * spent) and words what it finds. If the key looks healthy the failure was something
 * else, and the caller's original message stands.
 */
const OR_API = 'https://openrouter.ai/api/v1';
const GENERIC = 'AI engine returned an error. Please try again.';

/** One actionable sentence for an OpenRouter status on the user's own key; generic otherwise. */
function messageForStatus(status, detail = '') {
  switch (status) {
    case 401:
      return 'Your OpenRouter API key was rejected (invalid or expired). Please update it in Settings → API Keys.';
    case 402:
      return 'Your OpenRouter account is out of credits. Add credits at openrouter.ai, or change your key in Settings → API Keys.';
    case 403:
      return /limit|credit|spend|budget/i.test(detail)
        ? 'Your OpenRouter key has reached its spending limit. Raise the limit at openrouter.ai or change your key in Settings → API Keys.'
        : 'OpenRouter refused this request with your key. Check the key and its permissions in Settings → API Keys.';
    case 429:
      return 'OpenRouter is rate-limiting your key. Please wait a moment and try again.';
    default:
      return GENERIC;
  }
}

async function getJson(path, apiKey, fetchImpl) {
  const res = await fetchImpl(`${OR_API}${path}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(4000),
  });
  let body = null;
  try { body = await res.json(); } catch (_) { /* not JSON */ }
  return { status: res.status, body };
}

/**
 * What is wrong with this key, as { status, detail } in OpenRouter's own terms, or
 * null when it looks usable (or can't be told). Never throws.
 */
async function diagnoseUserKey(apiKey, fetchImpl = fetch) {
  try {
    const auth = await getJson('/auth/key', apiKey, fetchImpl);
    if (auth.status === 401) return { status: 401, detail: '' };
    if (auth.status !== 200) return null;
    const d = (auth.body && auth.body.data) || {};
    if (typeof d.limit_remaining === 'number' && d.limit_remaining <= 0) {
      return { status: 403, detail: 'key spending limit reached' };
    }
    const credits = await getJson('/credits', apiKey, fetchImpl);
    const c = credits.status === 200 && credits.body && credits.body.data;
    if (c && typeof c.total_credits === 'number' && typeof c.total_usage === 'number'
        && c.total_credits - c.total_usage <= 0) {
      return { status: 402, detail: 'out of credits' };
    }
  } catch (_) { /* probe failed: say nothing specific */ }
  return null;
}

/**
 * `fallback` unless the user's key is demonstrably the problem. Logs the finding as
 * `[openrouter] <label> -> <status> (byok, probe)`; the key is never logged.
 */
async function explainUserKeyFailure(apiKey, fallback, label, fetchImpl = fetch) {
  if (!apiKey) return fallback;
  const found = await diagnoseUserKey(apiKey, fetchImpl);
  if (!found) {
    console.error(`[openrouter] ${label} -> daemon failure, key looks fine (byok, probe)`);
    return fallback;
  }
  console.error(`[openrouter] ${label} -> ${found.status} (byok, probe) ${found.detail}`);
  return messageForStatus(found.status, found.detail);
}

module.exports = { messageForStatus, diagnoseUserKey, explainUserKeyFailure, GENERIC };
