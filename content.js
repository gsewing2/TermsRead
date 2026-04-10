// content.js — Content Script
// Injected into every page after load. Has full DOM access.
// Detects ToS / Privacy Policy signals, extracts linked legal document URLs,
// and reports findings to the background service worker.

(function () {
  "use strict";

  // ─── Whitelist ────────────────────────────────────────────────────────────

  const WHITELISTED_DOMAINS = ["termsread.com"];

  if (WHITELISTED_DOMAINS.some((d) => location.hostname === d || location.hostname.endsWith("." + d))) {
    return; // Do not analyse own site.
  }

  // ─── Detection patterns ───────────────────────────────────────────────────

  // Link text that strongly suggests a legal document link.
  const LINK_TEXT_PATTERNS = [
    /\bterms\b/i,
    /\bterms of service\b/i,
    /\bterms of use\b/i,
    /\bterms and conditions\b/i,
    /terms\s*&\s*policies/i,
    /\bprivacy policy\b/i,
    /\bprivacy notice\b/i,
    /\blegal\b/i,
    /\buser agreement\b/i,
    /\bcookie policy\b/i,
    /\bend user licen[sc]e\b/i,
  ];

  // Text in checkboxes / buttons / labels signalling an agree-to-terms flow.
  const CONSENT_TEXT_PATTERNS = [
    /\bi agree\b/i,
    /\bi accept\b/i,
    /\bby signing up\b/i,
    /\bby continuing\b/i,
    /\bby clicking\b/i,
    /\bagree to the\b/i,
    /\baccept the terms\b/i,
    /\baccept our\b/i,
    /\bi have read\b/i,
  ];

  // URL path segments that indicate a legal document.
  const LEGAL_PATH_PATTERNS = [
    /\/terms/i,
    /\/privacy/i,
    /\/legal/i,
    /\/tos\b/i,
    /\/eula\b/i,
    /\/conditions/i,
    /\/cookies/i,
  ];

  // ─── Signal finders ───────────────────────────────────────────────────────

  // 1. Links whose visible text matches legal keywords.
  //    Returns an array of { text, href } objects.
  function findLegalLinks() {
    const results = [];
    for (const anchor of document.querySelectorAll("a[href]")) {
      const text = (anchor.innerText || anchor.textContent || "").trim();
      const href = anchor.href; // fully-resolved by the browser

      const textMatches = LINK_TEXT_PATTERNS.some((re) => re.test(text));
      const urlMatches  = LEGAL_PATH_PATTERNS.some((re) => re.test(anchor.getAttribute("href") || ""));

      if (textMatches || urlMatches) {
        results.push({ text: text.slice(0, 120), href });
      }
    }
    // Deduplicate by href.
    const seen = new Set();
    return results.filter(({ href }) => {
      if (seen.has(href)) return false;
      seen.add(href);
      return true;
    });
  }

  // 2. Checkboxes, buttons, or labels whose text matches consent phrases.
  //    Returns an array of { element, text } objects.
  function findConsentElements() {
    const candidates = document.querySelectorAll(
      'input[type="checkbox"], button, [role="button"], label'
    );
    const results = [];
    for (const el of candidates) {
      const text = (el.innerText || el.textContent || el.value || "").trim();
      if (CONSENT_TEXT_PATTERNS.some((re) => re.test(text))) {
        results.push({ tag: el.tagName.toLowerCase(), text: text.slice(0, 200) });
      }
    }
    return results;
  }

  // 3. Any URL visible as plain text in the page body that matches legal paths.
  //    Returns an array of matched URL strings.
  function findPlainTextLegalUrls() {
    // Walk text nodes; bail out on script/style/noscript.
    const skip = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);
    const urlRe = /https?:\/\/[^\s"'<>]+/g;
    const found = [];

    const walker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_TEXT,
      {
        acceptNode(node) {
          return skip.has(node.parentElement?.tagName)
            ? NodeFilter.FILTER_REJECT
            : NodeFilter.FILTER_ACCEPT;
        },
      }
    );

    let node;
    while ((node = walker.nextNode())) {
      const matches = node.textContent.match(urlRe) || [];
      for (const url of matches) {
        if (LEGAL_PATH_PATTERNS.some((re) => re.test(url))) {
          found.push(url);
        }
      }
    }

    // Deduplicate.
    return [...new Set(found)];
  }

  // 4. Any <a> inside a footer element whose text contains "terms" or "privacy".
  //    Uses a broader, case-insensitive substring check rather than exact patterns
  //    so it catches labels like "Terms & Policies", "Privacy", "Terms of Use", etc.
  //    Footer elements are matched by tag name, ARIA role, or common id/class names.
  function findFooterLinks() {
    const footerRoots = [
      ...document.querySelectorAll(
        'footer, [role="contentinfo"], #footer, .footer, [id*="footer" i], [class*="footer" i]'
      ),
    ];

    if (footerRoots.length === 0) return [];

    const results = [];
    const seen = new Set();

    for (const root of footerRoots) {
      for (const anchor of root.querySelectorAll("a[href]")) {
        const href = anchor.href;
        if (seen.has(href)) continue;

        const text = (anchor.innerText || anchor.textContent || "").trim().toLowerCase();
        if (text.includes("terms") || text.includes("privacy")) {
          seen.add(href);
          results.push({ text: text.slice(0, 120), href });
        }
      }
    }

    return results;
  }

  // ─── Page-level gate ─────────────────────────────────────────────────────

  // Returns true only when the current page is itself a legal document,
  // not just a page that happens to link to one.
  const LEGAL_URL_SEGMENTS = /\/(terms|privacy|legal|tos|eula|conditions|cookies)/i;
  const LEGAL_TITLE_PHRASES = [/terms of service/i, /privacy policy/i];

  function isLegalPage() {
    if (LEGAL_URL_SEGMENTS.test(location.pathname)) return true;
    const title = document.title || "";
    return LEGAL_TITLE_PHRASES.some((re) => re.test(title));
  }

  // ─── Orchestration ────────────────────────────────────────────────────────

  function runDetection() {
    const legalLinks      = findLegalLinks();
    const consentElements = findConsentElements();
    const plainTextUrls   = findPlainTextLegalUrls();
    const footerLinks     = findFooterLinks();

    const detected =
      legalLinks.length > 0 ||
      consentElements.length > 0 ||
      plainTextUrls.length > 0 ||
      footerLinks.length > 0;

    // Collect all unique legal document URLs across all signal sources.
    const legalUrls = [
      ...new Set([
        ...legalLinks.map((l) => l.href),
        ...footerLinks.map((l) => l.href),
        ...plainTextUrls,
      ]),
    ];

    // ── Console report ───────────────────────────────────────────────────────
    if (detected) {
      console.groupCollapsed(
        `%c[TermsRead]%c Legal content detected on ${location.hostname}`,
        "color:#7b2fff;font-weight:bold",
        "color:inherit"
      );

      if (legalLinks.length) {
        console.groupCollapsed(`Legal links (${legalLinks.length})`);
        legalLinks.forEach(({ text, href }) =>
          console.log(`"${text}" → ${href}`)
        );
        console.groupEnd();
      }

      if (consentElements.length) {
        console.groupCollapsed(`Consent elements (${consentElements.length})`);
        consentElements.forEach(({ tag, text }) =>
          console.log(`<${tag}> "${text}"`)
        );
        console.groupEnd();
      }

      if (footerLinks.length) {
        console.groupCollapsed(`Footer links (${footerLinks.length})`);
        footerLinks.forEach(({ text, href }) =>
          console.log(`"${text}" → ${href}`)
        );
        console.groupEnd();
      }

      if (plainTextUrls.length) {
        console.groupCollapsed(`Plain-text legal URLs (${plainTextUrls.length})`);
        plainTextUrls.forEach((url) => console.log(url));
        console.groupEnd();
      }

      console.log("Extracted legal document URLs:", legalUrls);
      console.groupEnd();
    } else {
      console.log(
        "%c[TermsRead]%c No legal content signals found on this page.",
        "color:#7b2fff;font-weight:bold",
        "color:#888"
      );
    }

    return { detected, legalLinks, consentElements, plainTextUrls, footerLinks, legalUrls };
  }

  // ─── Messaging ────────────────────────────────────────────────────────────

  // Respond to explicit requests from the popup.
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.type === "EXTRACT_TEXT") {
      const detection = runDetection();
      sendResponse({
        detected: detection.detected || isLegalPage(),
        legalUrls: detection.legalUrls,
        text: document.body.innerText, // full text for AI analysis
      });
    }
  });

  // Auto-run on page load and notify the background if anything is found.
  // isLegalPage() alone is sufficient to trigger — URL path match overrides
  // all other signals so pages like /terms-of-use always fire.
  // Delay by 2 seconds on legal pages so SPAs (e.g. SoundCloud, Spotify) have
  // time to render their content before innerText is read.
  const detection = runDetection();
  if (isLegalPage() || detection.detected) {
    const sendDetection = () => {
      chrome.runtime.sendMessage({
        type: "TERMS_PAGE_DETECTED",
        url: location.href,
        legalUrls: detection.legalUrls,
        text: document.body.innerText,
        signals: {
          legalLinkCount:      detection.legalLinks.length,
          consentElementCount: detection.consentElements.length,
          plainTextUrlCount:   detection.plainTextUrls.length,
          footerLinkCount:     detection.footerLinks.length,
        },
      });
    };
    setTimeout(sendDetection, 2000);
  }
})();
