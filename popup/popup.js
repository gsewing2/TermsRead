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

const ringFill      = document.getElementById("ring-fill");
const scoreNumber   = document.getElementById("score-number");
const verdictLabel  = document.getElementById("verdict-label");
const findingsList  = document.getElementById("findings-list");
const errorBody     = document.getElementById("error-body");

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

  // ── Findings ──
  findingsList.innerHTML = "";
  const findings = collectFindings(record);

  if (findings.length === 0) {
    appendFinding("No specific findings recorded.", "low");
  } else {
    findings.forEach(({ text, severity }) => appendFinding(text, severity));
  }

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

// Walks all per-URL results and collects flags into a flat list with severity.
// Handles two shapes from the backend:
//   • string[]                   → each string is a "high"-severity finding
//   • { text, severity }[]       → passed through directly
function collectFindings(record) {
  const out = [];
  for (const result of record.results ?? []) {
    if (result.status !== "ok") continue;
    // Backend returns "findings"; "flags" kept as a fallback for older records.
    const items = result.data?.findings ?? result.data?.flags ?? [];
    for (const f of items) {
      if (typeof f === "string") {
        out.push({ text: f, severity: "high" });
      } else if (f && typeof f === "object") {
        out.push({
          text:     f.title ?? f.text ?? f.description ?? String(f),
          severity: f.severity ?? "high",
        });
      }
    }
  }
  return out;
}

function appendFinding(text, severity) {
  const tier = ["high", "mid", "low"].includes(severity) ? severity : "high";
  const li   = document.createElement("li");
  li.className = "finding";
  li.innerHTML = `<span class="finding-dot risk-${tier}" aria-label="${VERDICT_LABELS[tier]}"></span>
                  <span>${escapeHtml(text)}</span>`;
  findingsList.appendChild(li);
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
