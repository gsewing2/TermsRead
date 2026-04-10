// background.js — Service Worker
// Runs in the background (no DOM access). Handles messaging between the
// popup and content script, manages extension lifecycle events, and owns
// all API calls and storage writes.

const API_BASE  = "https://document-analyzer-production-dc6a.up.railway.app";

// Domains that should never be analysed.
const WHITELISTED_DOMAINS = ["termsread.com"];

function isWhitelisted(hostname) {
  return WHITELISTED_DOMAINS.some(
    (d) => hostname === d || hostname.endsWith("." + d)
  );
}

// Domains currently being analysed. Prevents duplicate concurrent requests
// when the content script fires TERMS_PAGE_DETECTED more than once per page.
const inFlight = new Set();

// ─── Lifecycle ────────────────────────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(() => {
  console.log("[TermsRead] Installed.");
});

// ─── Message router ───────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "TERMS_PAGE_DETECTED") {
    handleTermsDetected(message, sender);
    // Fire-and-forget — no sendResponse needed.
    return false;
  }

});

// ─── Detection handler ────────────────────────────────────────────────────────

async function handleTermsDetected(message, sender) {
  const tabId  = sender.tab?.id;
  const tabUrl = message.url;

  console.log(
    `[TermsRead] Legal content detected on tab ${tabId} — ${tabUrl}\n` +
    `  Signals: ${message.signals.legalLinkCount} legal links, ` +
    `${message.signals.consentElementCount} consent elements, ` +
    `${message.signals.plainTextUrlCount} plain-text URLs`
  );

  if (!message.text?.trim()) {
    console.log("[TermsRead] No page text received — skipping analysis.");
    return;
  }

  console.log("[TermsRead] Legal document URLs:", message.legalUrls);

  const domain = domainFromUrl(tabUrl);
  if (!domain) {
    console.warn("[TermsRead] Could not derive domain from URL:", tabUrl);
    return;
  }

  if (isWhitelisted(domain)) {
    console.log(`[TermsRead] "${domain}" is whitelisted — skipping analysis.`);
    return;
  }

  // Return early if a successful result is already cached for this domain.
  const cached = await chrome.storage.local.get(domain);
  if (cached[domain]?.status === "ok") {
    console.log(`[TermsRead] Cache hit for "${domain}" — skipping analysis.`);
    await applyBadge(tabId, cached[domain]);
    return;
  }

  // Guard against concurrent analysis for the same domain (e.g. multiple
  // TERMS_PAGE_DETECTED messages arriving before the first one finishes).
  if (inFlight.has(domain)) {
    console.log(`[TermsRead] Analysis already in progress for "${domain}" — skipping.`);
    return;
  }
  inFlight.add(domain);

  // Show a neutral "pending" badge while work is in flight.
  await setBadge(tabId, "…", "#888888");

  try {
    const pageText = prioritizeText(message.text, MAX_TEXT_CHARS);
    console.log(`[TermsRead] Sending ${pageText.length}/${message.text.length} chars to backend (prioritized)…`);
    const data   = await callAnalyzeEndpoint(pageText);
    const record = buildStorageRecord(domain, tabUrl, [{ url: tabUrl, status: "ok", data }]);

    await storeResult(domain, record);
    console.log(`[TermsRead] Stored result for "${domain}":`, record);

    await applyBadge(tabId, record);
  } catch (err) {
    const errorRecord = buildErrorRecord(domain, tabUrl, [tabUrl], err);
    await storeResult(domain, errorRecord);
    console.error("[TermsRead] Analysis failed:", err.message);

    await setBadge(tabId, "!", "#FF6B6B");
  } finally {
    inFlight.delete(domain);
  }
}

// ─── API calls ────────────────────────────────────────────────────────────────

const POLL_INTERVAL_MS  = 4_000;
const POLL_MAX_ATTEMPTS = 30; // 30 × 4 s = 2 minutes
const MAX_TEXT_CHARS    = 15_000; // hard cap on characters sent to the backend

// Legal keywords used to prioritise paragraphs before truncation.
const PRIORITY_TERMS = [
  "arbitration", "data", "share", "sell", "third party", "terminate",
  "liability", "waive", "consent", "collect",
];

// Splits text into paragraphs, floats those containing legal keywords to the
// top (preserving relative order within each group), then joins up to `limit`
// characters. This ensures the most legally relevant content is sent to Claude
// even when the full page exceeds the character cap.
function prioritizeText(text, limit) {
  const paragraphs = text.split("\n").map((p) => p.trim()).filter((p) => p.length > 0);

  const priority = [];
  const rest     = [];

  for (const p of paragraphs) {
    const lower = p.toLowerCase();
    if (PRIORITY_TERMS.some((term) => lower.includes(term))) {
      priority.push(p);
    } else {
      rest.push(p);
    }
  }

  let result = "";
  for (const p of [...priority, ...rest]) {
    const chunk = (result ? "\n" : "") + p;
    if (result.length + chunk.length > limit) break;
    result += chunk;
  }

  return result;
}

// Submits page text to the backend, then polls until the job is complete.
// Returns the final AnalysisResult object, or throws on error/timeout.
async function callAnalyzeEndpoint(text) {
  // Step 1 — submit job.
  let submitResponse;
  try {
    submitResponse = await fetch(`${API_BASE}/analyze`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
  } catch (networkErr) {
    throw new Error(`Network error — is the backend running? (${networkErr.message})`);
  }

  if (!submitResponse.ok) {
    const body = await submitResponse.text().catch(() => "");
    throw new Error(`HTTP ${submitResponse.status}: ${body.slice(0, 200) || submitResponse.statusText}`);
  }

  const { job_id } = await submitResponse.json().catch(() => {
    throw new Error("Backend returned non-JSON response.");
  });

  if (!job_id) {
    throw new Error("Backend did not return a job_id.");
  }

  console.log(`[TermsRead] Job created: ${job_id} — polling for result…`);

  // Step 2 — poll GET /result/{job_id} until complete or timed out.
  for (let attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));

    let pollResponse;
    try {
      pollResponse = await fetch(`${API_BASE}/result/${job_id}`);
    } catch (networkErr) {
      throw new Error(`Network error while polling: (${networkErr.message})`);
    }

    if (!pollResponse.ok) {
      throw new Error(`Poll failed with HTTP ${pollResponse.status}`);
    }

    const job = await pollResponse.json();

    if (job.status === "complete") {
      if (typeof job.result?.score !== "number") {
        throw new Error("Backend result missing required field: score");
      }
      return job.result;
    }

    if (job.status === "error") {
      throw new Error(job.error || "Analysis failed on the server.");
    }

    // status === "processing" — keep polling.
    console.log(`[TermsRead] Still processing… (attempt ${attempt + 1}/${POLL_MAX_ATTEMPTS})`);
  }

  throw new Error("Analysis timed out after 2 minutes.");
}

// ─── Storage ──────────────────────────────────────────────────────────────────

function buildStorageRecord(domain, pageUrl, results) {
  // Derive an aggregate risk score: worst-case (highest) score across all URLs.
  // Falls back to null if every individual call errored.
  const scores = results
    .filter((r) => r.status === "ok" && typeof r.data.score === "number")
    .map((r) => r.data.score);

  const aggregateScore = scores.length > 0 ? Math.max(...scores) : null;

  return {
    domain,
    pageUrl,
    analyzedAt: new Date().toISOString(),
    status: "ok",
    aggregateScore,
    results,
  };
}

function buildErrorRecord(domain, pageUrl, urls, err) {
  return {
    domain,
    pageUrl,
    analyzedAt: new Date().toISOString(),
    status: "error",
    aggregateScore: null,
    error: err.message,
    results: urls.map((url) => ({ url, status: "error", error: err.message })),
  };
}

async function storeResult(domain, record) {
  await chrome.storage.local.set({ [domain]: record });
}

// ─── Badge ────────────────────────────────────────────────────────────────────

async function applyBadge(tabId, record) {
  if (record.status === "error" || record.aggregateScore === null) {
    await setBadge(tabId, "!", "#FF6B6B");
    return;
  }

  const score = record.aggregateScore;
  if (score > 50) {
    await setBadge(tabId, String(score), "#E63946");
  } else {
    await setBadge(tabId, String(score), "#2DC653");
  }
}

// Checks whether a tab still exists before touching it, then wraps both
// chrome.action calls in a try/catch so a closed or navigated-away tab
// never produces an unhandled rejection.
async function setBadge(tabId, text, color) {
  if (!tabId) return;

  try {
    await chrome.tabs.get(tabId);
  } catch {
    // Tab no longer exists — silently drop the badge update.
    return;
  }

  const safeText = String(text).slice(0, 4);
  try {
    await chrome.action.setBadgeText({ text: safeText, tabId });
    await chrome.action.setBadgeBackgroundColor({ color, tabId });
  } catch (err) {
    // Tab was closed between the existence check and the badge write — ignore.
    console.log(`[TermsRead] Badge update skipped (tab ${tabId} closed): ${err.message}`);
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function domainFromUrl(rawUrl) {
  try {
    return new URL(rawUrl).hostname; // e.g. "example.com"
  } catch {
    return null;
  }
}

