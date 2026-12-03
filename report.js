"use strict";

// ─── Severity config ──────────────────────────────────────────────────────────

const SEV_CONFIG = {
  Low:    { cls: "sev-low",    label: "Low",       barColor: "var(--c-low)" },
  Medium: { cls: "sev-medium", label: "Medium",    barColor: "var(--c-mid)" },
  High:   { cls: "sev-high",   label: "High",      barColor: "var(--c-high)" },
  Absent: { cls: "sev-absent", label: "Not Found", barColor: "var(--c-absent)" },
};

// ─── Risk helpers ─────────────────────────────────────────────────────────────

function riskTier(score) {
  if (score > 66) return "high";
  if (score > 33) return "mid";
  return "low";
}

const VERDICT_TEXT = { high: "High Risk", mid: "Moderate Risk", low: "Low Risk" };

// ─── Document type inference ──────────────────────────────────────────────────

const DOC_TYPE_RULES = [
  [/\/privacy/i,    "Privacy Policy"],
  [/\/tos\b/i,      "Terms of Service"],
  [/\/terms/i,      "Terms of Service"],
  [/\/eula\b/i,     "End User License Agreement"],
  [/\/cookie/i,     "Cookie Policy"],
  [/\/legal\b/i,    "Legal Notice"],
  [/\/conditions/i, "Terms & Conditions"],
];

function inferDocType(url, explicitType) {
  if (explicitType) return explicitType;
  for (const [re, label] of DOC_TYPE_RULES) {
    if (re.test(url)) return label;
  }
  return "Legal Document";
}

// ─── Service name from domain ─────────────────────────────────────────────────

function serviceNameFromDomain(domain) {
  // "www.example.co.uk" → "Example"
  const withoutWww = domain.replace(/^www\./i, "");
  const apex = withoutWww.split(".")[0];
  return apex.charAt(0).toUpperCase() + apex.slice(1);
}

// ─── Rendering ────────────────────────────────────────────────────────────────

function render(record) {
  // Pick the primary result: the one with the highest score.
  const okResults   = (record.results ?? []).filter((r) => r.status === "ok");
  const primary     = okResults.reduce(
    (best, r) => (r.data?.score ?? -1) > (best?.data?.score ?? -1) ? r : best,
    null
  );

  const score       = record.aggregateScore;
  const tier        = riskTier(score ?? 0);
  const primaryData = primary?.data ?? {};

  // ── Hero ──────────────────────────────────────────────────────────────────
  document.getElementById("service-name").textContent =
    primaryData.serviceName ?? serviceNameFromDomain(record.domain);

  document.getElementById("document-type").textContent =
    inferDocType(primary?.url ?? "", primaryData.documentType) +
    (okResults.length > 1 ? ` (+${okResults.length - 1} more)` : "");

  const sourceEl = document.getElementById("source-url");
  if (primary?.url) {
    sourceEl.textContent = primary.url;
    sourceEl.title = primary.url;
  } else {
    sourceEl.hidden = true;
  }

  document.getElementById("score-number").textContent =
    score != null ? score : "—";

  const scoreVerdictEl = document.getElementById("score-verdict");
  scoreVerdictEl.textContent = score != null ? VERDICT_TEXT[tier] : "No score";
  scoreVerdictEl.className   = `score-verdict risk-${tier}`;

  // ── Summary ────────────────────────────────────────────────────────────────
  const summaryList = document.getElementById("summary-list");
  const summaryRaw  = primaryData.summary ?? null;
  const summaryItems = Array.isArray(summaryRaw)
    ? summaryRaw
    : typeof summaryRaw === "string" && summaryRaw.trim()
      ? [summaryRaw]
      : null;

  if (summaryItems?.length) {
    summaryItems.forEach((text) => {
      const li = document.createElement("li");
      li.textContent = text;
      summaryList.appendChild(li);
    });
  } else {
    const li = document.createElement("li");
    li.textContent = "No summary available.";
    summaryList.appendChild(li);
  }

  // ── Category breakdown ─────────────────────────────────────────────────────
  renderCategories(primaryData.categories ?? []);

  // ── Footer date ────────────────────────────────────────────────────────────
  const dateEl = document.getElementById("footer-date");
  if (record.analyzedAt) {
    const d = new Date(record.analyzedAt);
    dateEl.textContent = `Analysed on ${d.toLocaleDateString(undefined, {
      year: "numeric", month: "long", day: "numeric",
    })} at ${d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}`;
  }

  document.title = `TermsRead — ${serviceNameFromDomain(record.domain)}`;
  document.getElementById("state-report").hidden = false;
}

// Renders 10 category rows sorted worst-first, each showing name, severity
// badge, 0–10 score, plain-English explanation, and a proportional bar.
function renderCategories(categories) {
  const wrap = document.getElementById("categories-wrap");
  wrap.innerHTML = "";

  if (!categories.length) {
    wrap.insertAdjacentHTML(
      "beforeend",
      `<p style="font-size:13px;color:var(--muted);">No category data available.</p>`
    );
    return;
  }

  // Sort descending by score so the highest-risk categories appear first.
  const sorted = [...categories].sort((a, b) => b.score - a.score);

  sorted.forEach((cat) => {
    const sev       = SEV_CONFIG[cat.severity] ?? SEV_CONFIG.Absent;
    const isAbsent  = cat.severity === "Absent";
    const pct       = isAbsent ? 0 : (cat.score / 10) * 100;
    const scoreText = isAbsent ? "—" : `${cat.score} / 10`;

    wrap.insertAdjacentHTML("beforeend", `
      <div class="category-row">
        <div class="category-header-row">
          <span class="category-name">${escHtml(cat.name ?? "")}</span>
          <div class="category-right">
            <span class="category-badge ${sev.cls}">${sev.label}</span>
            <span class="category-score-label">${scoreText}</span>
          </div>
        </div>
        ${cat.explanation
          ? `<p class="category-explanation">${escHtml(cat.explanation)}</p>`
          : ""}
        <div class="bar-track">
          <div class="bar-fill" style="width:${pct}%;background:${sev.barColor};"></div>
        </div>
      </div>
    `);
  });
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function escHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ─── Boot ─────────────────────────────────────────────────────────────────────

async function init() {
  const params = new URLSearchParams(location.search);
  const domain = params.get("domain");

  if (!domain) {
    document.getElementById("state-empty").hidden = false;
    return;
  }

  const stored = await chrome.storage.local.get(domain);
  const record = stored[domain];

  if (!record) {
    document.getElementById("state-empty").hidden = false;
    return;
  }

  if (record.status === "error") {
    document.getElementById("error-body").textContent =
      record.error ?? "An unknown error occurred during analysis.";
    document.getElementById("state-error").hidden = false;
    return;
  }

  render(record);
}

init();
