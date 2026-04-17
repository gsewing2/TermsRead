"use strict";

// ─── Constants ────────────────────────────────────────────────────────────────

const RING_CIRCUMFERENCE = 2 * Math.PI * 38; // matches r=38 in SVG  ≈ 238.76
const POLL_INTERVAL_MS   = 1500;
const POLL_MAX_ATTEMPTS  = 80; // ~120 s — enough for large docs + Claude processing time

// ─── Element refs ─────────────────────────────────────────────────────────────

const headerDomain  = document.getElementById("header-domain");

const stateSpinner  = document.getElementById("state-spinner");
const stateNone     = document.getElementById("state-none");
const stateResults  = document.getElementById("state-results");
const stateError    = document.getElementById("state-error");

const ringFill       = document.getElementById("ring-fill");
const scoreNumber    = document.getElementById("score-number");
const verdictLabel   = document.getElementById("verdict-label");
const categoriesList = document.getElementById("categories-list");
const errorBody      = document.getElementById("error-body");

const btnReport     = document.getElementById("btn-report");
const btnAdvice     = document.getElementById("btn-advice");

// ─── State switcher ───────────────────────────────────────────────────────────

const ALL_STATES = [stateSpinner, stateNone, stateResults, stateError];

function showState(el) {
  ALL_STATES.forEach((s) => { s.hidden = s !== el; });
}

// ─── Score helpers ────────────────────────────────────────────────────────────

// Returns "high" | "mid" | "low" based on the 0–100 risk scale.
// Higher score = more risk (matches badge logic in background.js).
function riskTier(score) {
  if (score > 66) return "high";
  if (score > 33) return "mid";
  return "low";
}

const VERDICT_LABELS = {
  high: "High Risk",
  mid:  "Moderate Risk",
  low:  "Low Risk",
};

// ─── Rendering ────────────────────────────────────────────────────────────────

function renderResults(record) {
  const score = record.aggregateScore;

  // ── Score ring ──
  const tier   = riskTier(score ?? 0);
  const offset = score != null
    ? RING_CIRCUMFERENCE * (1 - score / 100)
    : RING_CIRCUMFERENCE;

  ringFill.style.strokeDashoffset = offset;
  ringFill.classList.remove("risk-high", "risk-mid", "risk-low");
  ringFill.classList.add(`risk-${tier}`);

  scoreNumber.textContent = score != null ? score : "—";

  // ── Verdict ──
  verdictLabel.textContent = score != null ? VERDICT_LABELS[tier] : "No score";
  verdictLabel.className = `verdict risk-${tier}`;

  // ── Category breakdown ──
  renderCategories(record);

  // ── Action buttons ──
  // "See full report" → open the internal report page with the domain as a query param.
  btnReport.addEventListener("click", () => {
    const url = chrome.runtime.getURL("report.html") + `?domain=${encodeURIComponent(record.domain)}`;
    chrome.tabs.create({ url });
  });

  // "What can I do?" — placeholder until an advice page is built.
  btnAdvice.addEventListener("click", () => {
    // TODO: open internal advice page or show an inline panel.
    alert(
      "Tips:\n" +
      "• Opt out of data sharing in your account settings.\n" +
      "• Use a privacy-focused email alias when signing up.\n" +
      "• Check back here after the site updates its terms."
    );
  });

  showState(stateResults);
}

// ─── Category rendering ───────────────────────────────────────────────────────

const SEV_CONFIG = {
  Low:    { cls: "sev-low",    label: "Low" },
  Medium: { cls: "sev-medium", label: "Medium" },
  High:   { cls: "sev-high",   label: "High" },
  Absent: { cls: "sev-absent", label: "Not Found" },
};

function renderCategories(record) {
  categoriesList.innerHTML = "";

  const categories = record.results?.[0]?.data?.categories ?? [];
  if (categories.length === 0) return;

  // Sort descending by score so the worst categories appear first.
  const sorted = [...categories].sort((a, b) => b.score - a.score);

  for (const cat of sorted) {
    categoriesList.appendChild(buildCategoryRow(cat));
  }
}

function buildCategoryRow(cat) {
  const row    = document.createElement("div");
  row.className = "category-row";

  const sev        = SEV_CONFIG[cat.severity] ?? SEV_CONFIG.Absent;
  const isAbsent   = cat.severity === "Absent";
  const scoreHtml  = isAbsent
    ? ""
    : `<span class="category-score">${cat.score}<span class="category-score-denom">/10</span></span>`;

  row.innerHTML = `
    <div class="category-header">
      <span class="category-chevron" aria-hidden="true">▸</span>
      <span class="category-name">${escapeHtml(cat.name ?? "")}</span>
      <div class="category-right">
        <span class="category-badge ${sev.cls}">${sev.label}</span>
        ${scoreHtml}
      </div>
    </div>
    <div class="category-explanation" hidden>${escapeHtml(cat.explanation ?? "")}</div>
  `;

  row.querySelector(".category-header").addEventListener("click", () => {
    const expanded     = row.classList.toggle("expanded");
    row.querySelector(".category-explanation").hidden = !expanded;
  });

  return row;
}


function escapeHtml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ─── Storage polling ──────────────────────────────────────────────────────────

// Polls chrome.storage.local for `domain` until a completed record appears
// or the attempt limit is hit. Returns the record, or null on timeout.
function pollForResult(domain) {
  return new Promise((resolve) => {
    let attempts = 0;

    const check = async () => {
      const stored = await chrome.storage.local.get(domain);
      const record = stored[domain];

      if (record && (record.status === "ok" || record.status === "error")) {
        resolve(record);
        return;
      }

      attempts++;
      if (attempts >= POLL_MAX_ATTEMPTS) {
        resolve(null); // timed out
        return;
      }

      setTimeout(check, POLL_INTERVAL_MS);
    };

    check();
  });
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function init() {
  // 1. Get the active tab and derive its domain.
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url) {
    showState(stateNone);
    return;
  }

  let domain;
  try {
    domain = new URL(tab.url).hostname;
  } catch {
    showState(stateNone);
    return;
  }

  headerDomain.textContent = domain;

  // 2. Check storage immediately — the background may have already finished.
  const stored  = await chrome.storage.local.get(domain);
  const existing = stored[domain];

  if (existing) {
    if (existing.status === "ok") {
      renderResults(existing);
      return;
    }
    if (existing.status === "error") {
      errorBody.textContent = existing.error ?? "Unknown error.";
      showState(stateError);
      return;
    }
  }

  // 3. Nothing in storage yet. Ask the content script whether terms were found.
  let termsDetected = false;
  try {
    const resp = await chrome.tabs.sendMessage(tab.id, { type: "EXTRACT_TEXT" });
    termsDetected = resp?.detected ?? false;
  } catch {
    // Content script unavailable (chrome://, PDFs, etc.) — treat as no terms.
  }

  if (!termsDetected) {
    showState(stateNone);
    return;
  }

  // 4. Terms were detected but analysis hasn't landed in storage yet.
  //    Show the spinner and poll until the background writes the result.
  showState(stateSpinner);

  const record = await pollForResult(domain);

  if (!record) {
    // Timed out — background may be slow or the API is unreachable.
    errorBody.textContent =
      "Analysis timed out after 2 minutes. " +
      "Check the service worker console for fetch errors, and confirm the backend is running at localhost:8000.";
    showState(stateError);
    return;
  }

  if (record.status === "error") {
    errorBody.textContent = record.error ?? "Unknown error.";
    showState(stateError);
    return;
  }

  renderResults(record);
}

init();
