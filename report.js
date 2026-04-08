"use strict";

// ─── Category definitions ─────────────────────────────────────────────────────
// These five categories each carry a maximum of 20 points (total: 100).
// The backend is expected to return scores keyed by `key`. When a category's
// score is absent from the API response, the bar renders as "No data".
//
// TODO: align these keys with whatever the backend API uses.
// Keys are the normalised (lowercase, hyphens-stripped) versions of the exact
// category strings Claude returns, as defined in the system prompt in main.py.
const CATEGORIES = [
  { key: "data privacy",             name: "Data Privacy",             maxScore: 20 },
  { key: "third party data sharing", name: "Third-Party Data Sharing", maxScore: 20 },
  { key: "ip ownership",             name: "IP Ownership",             maxScore: 20 },
  { key: "unilateral term changes",  name: "Unilateral Term Changes",  maxScore: 20 },
  { key: "legal rights waiver",      name: "Legal Rights Waiver",      maxScore: 20 },
];

// Normalise a category string for comparison: lowercase, collapse whitespace,
// strip hyphens so "Third-Party" and "Third Party" both map to the same key.
function normalizeCategory(str) {
  return str.trim().toLowerCase().replace(/-/g, " ").replace(/\s+/g, " ");
}

// ─── Risk helpers ─────────────────────────────────────────────────────────────

// Higher score = more risk (consistent with background.js badge logic).
function riskTier(score) {
  if (score > 66) return "high";
  if (score > 33) return "mid";
  return "low";
}

const VERDICT_TEXT = { high: "High Risk", mid: "Moderate Risk", low: "Low Risk" };

// Bar colour tracks risk: red fill for high scores, amber for mid, green for low.
const BAR_COLOURS = { high: "#DC2626", mid: "#D97706", low: "#16A34A" };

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
  // Pick the primary result: the one with the highest individual score.
  const okResults = (record.results ?? []).filter((r) => r.status === "ok");
  const primary = okResults.reduce(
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

  const scoreNumberEl  = document.getElementById("score-number");
  const scoreVerdictEl = document.getElementById("score-verdict");
  scoreNumberEl.textContent = score != null ? score : "—";
  scoreVerdictEl.textContent = score != null ? VERDICT_TEXT[tier] : "No score";
  scoreVerdictEl.className = `score-verdict risk-${tier}`;

  // ── Summary — "What this means for you" ───────────────────────────────────
  const summaryList = document.getElementById("summary-list");
  const summaryRaw  = primaryData.summary ?? null;

  // Backend may return a string or an array of strings.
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
    li.textContent = "A plain-English summary will appear here once the backend provides analysis.";
    summaryList.appendChild(li);
  }

  // ── Category score bars ───────────────────────────────────────────────────
  // Merge category data across all results (use the highest score per key when
  // the same category appears in multiple documents).
  const categoryMap = buildCategoryMap(okResults);
  renderCategories(categoryMap);

  // ── Detailed findings ─────────────────────────────────────────────────────
  const allFindings = collectFindings(okResults);
  renderFindings(allFindings);

  // ── Footer date ───────────────────────────────────────────────────────────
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

// Build a map of { normalisedCategoryKey → totalPoints } by summing finding
// points across all results. Each finding already carries a category string
// and a points value — no separate category_scores field needed.
function buildCategoryMap(okResults) {
  const map = {};
  for (const result of okResults) {
    for (const f of result.data?.findings ?? []) {
      if (!f.category || typeof f.points !== "number") continue;
      const key = normalizeCategory(f.category);
      map[key] = (map[key] ?? 0) + f.points;
    }
  }
  return map;
}

function renderCategories(categoryMap) {
  const wrap = document.getElementById("categories-wrap");
  wrap.innerHTML = "";

  // If none of our known categories have data, show all five as "no data".
  CATEGORIES.forEach(({ key, name, maxScore }) => {
    const raw      = categoryMap[key];
    const hasScore = typeof raw === "number";
    const score    = hasScore ? Math.min(raw, maxScore) : null;

    const pct   = hasScore ? (score / maxScore) * 100 : 0;
    const tier  = hasScore ? riskTier((score / maxScore) * 100) : null;
    const label = hasScore ? `${score} / ${maxScore}` : "No data";
    const fill  = tier ? BAR_COLOURS[tier] : "#D1D5DB";

    wrap.insertAdjacentHTML("beforeend", `
      <div class="category-row">
        <span class="category-name">${escHtml(name)}</span>
        <span class="category-score-label">${label}</span>
        <div class="bar-track">
          <div class="bar-fill" style="width:${pct}%; background:${fill};"></div>
        </div>
      </div>
    `);
  });
}

// Flatten flags/findings from all results into a single array of normalised objects:
// { category, title, description, points, severity }
function collectFindings(okResults) {
  const out = [];

  for (const result of okResults) {
    const data = result.data ?? {};

    // Rich shape: data.findings = [{ category, title, description, points, severity }]
    if (Array.isArray(data.findings)) {
      data.findings.forEach((f) => {
        out.push({
          category:    f.category    ?? "General",
          title:       f.title       ?? f.text ?? "Finding",
          description: f.description ?? "",
          points:      typeof f.points === "number" ? f.points : null,
          severity:    f.severity    ?? "high",
        });
      });
      continue;
    }

    // Simple shape: data.flags = string[] | { text, severity }[]
    const flags = Array.isArray(data.flags) ? data.flags : [];
    flags.forEach((f) => {
      if (typeof f === "string") {
        out.push({ category: "General", title: f, description: "", points: null, severity: "high" });
      } else if (f && typeof f === "object") {
        out.push({
          category:    f.category    ?? "General",
          title:       f.text        ?? f.title ?? "Finding",
          description: f.description ?? "",
          points:      typeof f.points === "number" ? f.points : null,
          severity:    f.severity    ?? "high",
        });
      }
    });
  }

  // Sort: high severity first, then mid, then low.
  const order = { high: 0, mid: 1, low: 2 };
  return out.sort((a, b) => (order[a.severity] ?? 1) - (order[b.severity] ?? 1));
}

function renderFindings(findings) {
  const wrap = document.getElementById("findings-wrap");
  wrap.innerHTML = "";

  if (findings.length === 0) {
    wrap.insertAdjacentHTML("beforeend",
      `<p style="font-size:13px;color:#9CA3AF;margin-top:14px">
         No detailed findings available yet. They will appear here once the backend analysis runs.
       </p>`
    );
    return;
  }

  findings.forEach(({ category, title, description, points, severity }) => {
    const tier = ["high", "mid", "low"].includes(severity) ? severity : "high";

    let pointsHtml = "";
    if (points != null) {
      const cls   = points > 0 ? "positive" : points < 0 ? "negative" : "neutral";
      const sign  = points > 0 ? "+" : "";
      pointsHtml  = `<span class="finding-points ${cls}">${sign}${points} pts</span>`;
    }

    wrap.insertAdjacentHTML("beforeend", `
      <div class="finding">
        <div class="finding-header">
          <span class="finding-category">${escHtml(category)}</span>
          <span class="finding-dot risk-${tier}" aria-label="${VERDICT_TEXT[tier]}"></span>
          ${pointsHtml}
        </div>
        <p class="finding-title">${escHtml(title)}</p>
        ${description ? `<p class="finding-description">${escHtml(description)}</p>` : ""}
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

function slugify(str) {
  return str.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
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

  console.log(`[TermsRead] Stored record for "${domain}":`, JSON.parse(JSON.stringify(record ?? null)));

  const findingCategories = [
    ...new Set(
      (record?.results ?? [])
        .flatMap((r) => r.data?.findings ?? [])
        .map((f) => f.category)
        .filter(Boolean)
    ),
  ];
  console.log(`[TermsRead] Finding categories (raw strings from Claude):`, findingCategories);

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
