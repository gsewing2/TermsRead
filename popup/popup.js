"use strict";

// ─── Constants ────────────────────────────────────────────────────────────────

const POLL_INTERVAL_MS  = 1500;
const POLL_MAX_ATTEMPTS = 80; // ~120 s — enough for large docs + Claude processing time

// Stroke colors for each severity level on the donut chart.
// CSS variables so the arcs follow the light/dark tokens in popup.css.
const SEV_COLORS = {
  Low:    "var(--c-low)",
  Medium: "var(--c-mid)",
  High:   "var(--c-high)",
  Absent: "var(--c-absent)",
};

// ─── Element refs ─────────────────────────────────────────────────────────────

const headerDomain   = document.getElementById("header-domain");
const stateSpinner   = document.getElementById("state-spinner");
const stateNone      = document.getElementById("state-none");
const stateResults   = document.getElementById("state-results");
const stateError     = document.getElementById("state-error");
const donutChart     = document.getElementById("donut-chart");
const scoreNumber    = document.getElementById("score-number");
const verdictLabel   = document.getElementById("verdict-label");
const categoriesList = document.getElementById("categories-list");
const errorBody      = document.getElementById("error-body");
const btnReport      = document.getElementById("btn-report");
const btnAdvice      = document.getElementById("btn-advice");
const tipsModal      = document.getElementById("tips-modal");
const tipsBody       = document.getElementById("tips-body");
const modalClose     = document.getElementById("modal-close");

// ─── State switcher ───────────────────────────────────────────────────────────

const ALL_STATES = [stateSpinner, stateNone, stateResults, stateError];

function showState(el) {
  ALL_STATES.forEach((s) => { s.hidden = s !== el; });
}

// ─── Score helpers ────────────────────────────────────────────────────────────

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

// ─── Donut chart ──────────────────────────────────────────────────────────────

function polarToCartesian(cx, cy, r, angleDeg) {
  const rad = angleDeg * Math.PI / 180;
  return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)];
}

// Renders 10 equal arc segments around the donut, one per category.
// Categories are used in API weight order so each position is consistent.
// Each arc is colored by its severity; a 2° gap separates adjacent arcs.
function renderDonut(categories) {
  donutChart.querySelectorAll(".donut-arc").forEach((el) => el.remove());
  if (!categories.length) return;

  const cx   = 50, cy = 50, r = 38;
  const GAP  = 2;                        // degrees of blank space on each side of a boundary
  const SLOT = 360 / categories.length;  // 36° per category for 10 categories
  const SPAN = SLOT - GAP * 2;          // 32° of colored arc per segment

  categories.forEach((cat, i) => {
    const startAngle = -90 + i * SLOT + GAP;
    const endAngle   = startAngle + SPAN;

    const [x1, y1] = polarToCartesian(cx, cy, r, startAngle);
    const [x2, y2] = polarToCartesian(cx, cy, r, endAngle);
    const largeArc  = SPAN > 180 ? 1 : 0;

    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.classList.add("donut-arc");
    path.setAttribute("d",
      `M ${x1.toFixed(3)} ${y1.toFixed(3)} ` +
      `A ${r} ${r} 0 ${largeArc} 1 ${x2.toFixed(3)} ${y2.toFixed(3)}`
    );
    path.setAttribute("fill",             "none");
    path.style.stroke = SEV_COLORS[cat.severity] ?? SEV_COLORS.Absent;
    path.setAttribute("stroke-width",     "7");
    path.setAttribute("stroke-linecap",   "round");
    donutChart.appendChild(path);
  });
}

// ─── Rendering ────────────────────────────────────────────────────────────────

function renderResults(record) {
  const score      = record.aggregateScore;
  const categories = record.results?.[0]?.data?.categories ?? [];

  // ── Donut chart ──
  renderDonut(categories);

  // ── Score number ──
  scoreNumber.textContent = score != null ? score : "—";

  // ── Verdict ──
  const tier = riskTier(score ?? 0);
  verdictLabel.textContent = score != null ? VERDICT_LABELS[tier] : "No score";
  verdictLabel.className   = `verdict risk-${tier}`;

  // ── Category rows ──
  renderCategories(categories);

  // ── Action buttons ──
  btnReport.addEventListener("click", () => {
    const url = chrome.runtime.getURL("report.html") +
                `?domain=${encodeURIComponent(record.domain)}`;
    chrome.tabs.create({ url });
  });

  btnAdvice.addEventListener("click", () => showTipsModal(categories));

  showState(stateResults);
}

// ─── Category rendering ───────────────────────────────────────────────────────

const SEV_CONFIG = {
  Low:    { cls: "sev-low",    label: "Low" },
  Medium: { cls: "sev-medium", label: "Medium" },
  High:   { cls: "sev-high",   label: "High" },
  Absent: { cls: "sev-absent", label: "Not Found" },
};

function renderCategories(categories) {
  categoriesList.innerHTML = "";
  if (!categories.length) return;

  // Sort descending by score so the worst categories appear first.
  const sorted = [...categories].sort((a, b) => b.score - a.score);
  for (const cat of sorted) {
    categoriesList.appendChild(buildCategoryRow(cat));
  }
}

function buildCategoryRow(cat) {
  const row = document.createElement("div");
  row.className = "category-row";

  const sev       = SEV_CONFIG[cat.severity] ?? SEV_CONFIG.Absent;
  const isAbsent  = cat.severity === "Absent";
  const scoreHtml = isAbsent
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
    const expanded = row.classList.toggle("expanded");
    row.querySelector(".category-explanation").hidden = !expanded;
  });

  return row;
}

// ─── Tips modal ───────────────────────────────────────────────────────────────

// Per-category actionable advice keyed by severity tier.
// "absent" fires when the provision is missing from the document.
const CATEGORY_TIPS = {
  "Data Collection Scope": {
    absent: "This site's policy is silent on what data they collect — assume they're collecting everything your browser exposes, including IP address, device info, and browsing behaviour.",
    high:   "This site collects an expansive amount of data. Consider using a VPN and a tracker-blocking extension like uBlock Origin to limit what they can see.",
    medium: "Data collection scope is vague. Check their settings page for any collection opt-outs.",
    low:    "Data collection appears clearly scoped — still worth reviewing their settings page for opt-outs.",
  },
  "Third-Party Sharing": {
    absent: "No third-party sharing policy — your data may be sold or shared without restriction. Use a throwaway email when signing up.",
    high:   "Your data is likely shared with or sold to advertisers and data brokers. Use a throwaway email address and avoid linking social accounts.",
    medium: "Data sharing practices are unclear. Look for a 'Do Not Sell My Data' link in the site footer or account settings.",
    low:    "Data sharing appears limited. Double-check account settings to ensure no sharing toggles are pre-enabled.",
  },
  "User Consent": {
    absent: "There's no clear consent mechanism — this site may process your data without ever asking you.",
    high:   "Consent is pre-checked or buried in the fine print. Go to account settings now and uncheck any data-sharing permissions.",
    medium: "Consent language is vague. Look for an opt-out link in their privacy settings or cookie preferences.",
    low:    "Consent appears opt-in and clear — confirm you haven't accidentally agreed to extras during signup.",
  },
  "AI Training Use": {
    absent: "No mention of AI training — your content or data could be used to train AI models without your knowledge. Avoid uploading sensitive material.",
    high:   "Your content may be used to train AI models. Check account settings for an opt-out, and avoid uploading anything sensitive or personal.",
    medium: "AI training use is ambiguous. Look for a 'Data for AI improvement' or 'Model training' toggle in privacy settings.",
    low:    "AI training use appears excluded or clearly limited — check that any opt-out is enabled by default.",
  },
  "Arbitration & Class Action": {
    absent: "No arbitration clause found — you retain your full right to sue in court or join a class action if something goes wrong.",
    high:   "You've waived your right to sue in court or join a class action. Some agreements allow a 30-day opt-out window after signup — check the clause now before that window closes.",
    medium: "Mandatory arbitration applies, but class action rights may still be intact. Review the dispute resolution clause for an opt-out provision.",
    low:    "Arbitration terms appear user-friendly or optional — read the dispute clause before you need it.",
  },
  "Unilateral Term Changes": {
    absent: "No notification policy for term changes — this site can rewrite the rules at any time without telling you.",
    high:   "Terms can change without notice. Bookmark this policy and set a calendar reminder to check back in 3 months.",
    medium: "Term change notifications are vague. Consider tracking changes via Terms of Service; Didn't Read (tosdr.org).",
    low:    "Term change notification appears fair. Still worth bookmarking the policy URL to spot future edits.",
  },
  "Data Breach Notification": {
    absent: "This site has no obligation to tell you if your data is leaked. Use a unique password here and sign up for breach alerts at haveibeenpwned.com.",
    high:   "Breach notification is delayed or vague. Enable breach alerts at haveibeenpwned.com and use a password manager with built-in breach detection.",
    medium: "Breach notification obligations are unclear. Enable alerts at haveibeenpwned.com for this email address.",
    low:    "Breach notification appears prompt and clear — still enable alerts at haveibeenpwned.com as a backup.",
  },
  "Data Retention & Deletion": {
    absent: "No deletion policy — your data may be kept indefinitely. Submit a written deletion request through their privacy contact page and keep a copy.",
    high:   "Data is retained indefinitely or deletion rights are severely limited. Submit a formal deletion request via their privacy contact and follow up in writing.",
    medium: "Retention limits are unclear. Look for a 'Delete Account' or 'Data Deletion Request' option in your account settings.",
    low:    "Retention and deletion policy appears reasonable — confirm a deletion option is available in account settings before you might need it.",
  },
  "Cross-Border Transfers": {
    absent: "No policy on where your data is stored — it may be transferred to countries with weaker privacy laws without any safeguards.",
    high:   "Your data is transferred internationally without adequate protections. Avoid sharing sensitive personal information with this service.",
    medium: "Cross-border transfer protections are vague. EU users can invoke GDPR rights to request details about where data is sent.",
    low:    "Cross-border transfers appear adequately safeguarded — standard practice for global services.",
  },
  "Children's Privacy": {
    absent: "No explicit prohibition on collecting data from minors — do not let children use this service.",
    high:   "Children's privacy protections are weak or absent. Keep minors away from this platform entirely.",
    medium: "Children's privacy policy is vague. Supervise any minor's use of this service closely.",
    low:    "Children's privacy appears adequately protected — standard age-gating and parental consent provisions.",
  },
};

function buildTips(categories) {
  // Top 3 worst-scoring categories drive the tips.
  const worst = [...categories]
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);

  return worst.map((cat) => {
    const tipMap = CATEGORY_TIPS[cat.name] ?? {};
    const key    = cat.severity === "Absent" ? "absent" : cat.severity.toLowerCase();
    const tip    = tipMap[key]
      ?? `Review the "${cat.name}" section carefully before agreeing to these terms.`;
    return { category: cat.name, severity: cat.severity, tip };
  });
}

function showTipsModal(categories) {
  const tips = buildTips(categories);
  tipsBody.innerHTML = "";

  tips.forEach(({ category, severity, tip }) => {
    const sev  = SEV_CONFIG[severity] ?? SEV_CONFIG.Absent;
    const item = document.createElement("div");
    item.className = "tip-item";
    item.innerHTML = `
      <div class="tip-category-label">
        <span class="tip-name">${escapeHtml(category)}</span>
        <span class="category-badge ${sev.cls}">${sev.label}</span>
      </div>
      <p class="tip-text">${escapeHtml(tip)}</p>
    `;
    tipsBody.appendChild(item);
  });

  tipsModal.hidden = false;
}

// Close on ✕ button or clicking the darkened backdrop.
modalClose.addEventListener("click", () => { tipsModal.hidden = true; });
tipsModal.addEventListener("click", (e) => {
  if (e.target === tipsModal) tipsModal.hidden = true;
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ─── Storage polling ──────────────────────────────────────────────────────────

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
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url) { showState(stateNone); return; }

  let domain;
  try {
    domain = new URL(tab.url).hostname;
  } catch {
    showState(stateNone);
    return;
  }

  headerDomain.textContent = domain;

  const stored   = await chrome.storage.local.get(domain);
  const existing = stored[domain];

  if (existing) {
    if (existing.status === "ok")    { renderResults(existing); return; }
    if (existing.status === "error") {
      errorBody.textContent = existing.error ?? "Unknown error.";
      showState(stateError);
      return;
    }
  }

  let termsDetected = false;
  try {
    const resp = await chrome.tabs.sendMessage(tab.id, { type: "EXTRACT_TEXT" });
    termsDetected = resp?.detected ?? false;
  } catch {
    // Content script unavailable (chrome://, PDFs, etc.) — treat as no terms.
  }

  if (!termsDetected) { showState(stateNone); return; }

  showState(stateSpinner);

  const record = await pollForResult(domain);

  if (!record) {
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
