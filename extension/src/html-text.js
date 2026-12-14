/**
 * Plain text from an HTML body, for agents reading HTML-only mail such as newsletters (#53).
 *
 * The HTML goes through DOMParser into an inert document: no scripts run and nothing loads.
 * Elements hidden with inline styles or the `hidden` attribute are dropped, and so are invisible
 * characters, because hidden text is a common carrier for prompt injection (SECURITY.md,
 * Defense 2). Stylesheet rules are not evaluated, so text hidden only through a CSS class still
 * comes through.
 *
 * Classic background script: loaded before background.js (see manifest.json).
 */

// Content that is never shown as text.
const HTML_TEXT_SKIP = new Set(["HEAD", "TITLE", "META", "LINK", "BASE", "SCRIPT", "NOSCRIPT", "STYLE",
  "TEMPLATE", "IFRAME", "OBJECT", "EMBED", "SVG", "MATH", "CANVAS", "AUDIO", "VIDEO", "INPUT", "SELECT",
  "TEXTAREA", "BUTTON", "IMG", "AREA", "MAP"]);

// Elements that start on a new line, and those that also get a blank line around them.
const HTML_TEXT_BLOCK = new Set(["ADDRESS", "ARTICLE", "ASIDE", "CENTER", "DD", "DETAILS", "DIV", "DL", "DT",
  "FIELDSET", "FIGCAPTION", "FIGURE", "FOOTER", "FORM", "HEADER", "LI", "MAIN", "NAV", "OL", "SECTION",
  "SUMMARY", "TABLE", "TBODY", "TFOOT", "THEAD", "TR", "UL"]);
const HTML_TEXT_PARAGRAPH = new Set(["P", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE"]);

// Zero-width and direction-control characters, fillers that render as nothing, soft hyphens and
// Unicode tag characters ("ASCII smuggling"). U+200D stays: emoji sequences need it.
const HTML_TEXT_INVISIBLE =
  /[­͏؜ᅟᅠ឴឵᠋-᠏​‌‎‏‪-‮⁠-⁤⁦-⁩ㅤ﻿ﾠ]|[\u{E0000}-\u{E007F}]/gu;

/** A CSS length or number that is zero: "0", "0px", ".0em", "0%". */
function isZeroCss(value) {
  return value !== undefined && /^[+-]?(?:0+(?:\.0*)?|\.0+)(?:[a-z]+|%)?$/.test(value);
}

/** The number in a px or pt length ("-9999px", "1pt", "0"), else NaN. */
function cssPoints(value) {
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(?:px|pt)?$/.exec(value || "");
  return match ? Number(match[1]) : NaN;
}

/** True when the element hides itself: the `hidden` attribute or an inline style. */
function isHiddenElement(el) {
  if (el.hasAttribute?.("hidden")) return true;
  const style = (el.getAttribute?.("style") || "").toLowerCase();
  if (!style) return false;
  const css = {};
  for (const declaration of style.split(";")) {
    const colon = declaration.indexOf(":");
    if (colon < 0) continue;
    css[declaration.slice(0, colon).trim()] = declaration.slice(colon + 1).replace(/!\s*important/, "").trim();
  }
  const offScreen = (css.position === "absolute" || css.position === "fixed") &&
    (cssPoints(css.left) <= -100 || cssPoints(css.top) <= -100);
  return css.display === "none" || css.visibility === "hidden" || css.visibility === "collapse" ||
    css["mso-hide"] === "all" || isZeroCss(css.opacity) || isZeroCss(css["font-size"]) ||
    cssPoints(css["font-size"]) < 2 || cssPoints(css["text-indent"]) <= -100 || offScreen ||
    ((isZeroCss(css["max-height"]) || isZeroCss(css.height) ||
      isZeroCss(css["max-width"]) || isZeroCss(css.width)) && css.overflow === "hidden");
}

/** Readable plain text from an HTML string. Links keep their http(s) or mailto target in <…>. */
function htmlToText(html) {
  const doc = new DOMParser().parseFromString(String(html ?? ""), "text/html");
  const blocks = [];
  let text = "";
  // Keep preformatted blocks out of normal paragraph whitespace cleanup.
  const flush = (pre) => {
    let value = text.replace(HTML_TEXT_INVISIBLE, "");
    if (!pre) {
      value = value.split("\n").map(line => line.replace(/[ \t\u00A0]+/g, " ").trim()).join("\n")
        .replace(/\n{3,}/g, "\n\n").trim();
    }
    if (value) blocks.push(value);
    text = "";
  };
  // Ends the text with at least `count` line breaks.
  const breakLines = (count) => {
    let trailing = 0;
    for (let i = text.length - 1; i >= 0 && /[\n \t]/.test(text[i]); i--) if (text[i] === "\n") trailing++;
    if (trailing < count) text += "\n".repeat(count - trailing);
  };
  const walk = (node, pre) => {
    for (const child of node.childNodes || []) {
      if (child.nodeType === 3) {
        text += pre ? child.nodeValue : child.nodeValue.replace(/\s+/g, " ");
        continue;
      }
      if (child.nodeType !== 1) continue; // comments, processing instructions
      const tag = String(child.nodeName).toUpperCase();
      if (HTML_TEXT_SKIP.has(tag) || isHiddenElement(child)) continue;
      if (tag === "PRE" && !pre) {
        flush(false);
        walk(child, true);
        flush(true);
        continue;
      }
      if (tag === "BR") { text += "\n"; continue; }
      if (tag === "HR") { breakLines(2); continue; }
      const gap = HTML_TEXT_PARAGRAPH.has(tag) ? 2 : HTML_TEXT_BLOCK.has(tag) ? 1 : 0;
      if (gap) breakLines(gap);
      if (tag === "LI") text += "- ";
      const start = text.length;
      walk(child, pre);
      if (tag === "A") {
        const href = (child.getAttribute?.("href") || "").trim();
        const label = text.slice(start).replace(HTML_TEXT_INVISIBLE, "").trim();
        if (/^(?:https?:|mailto:)/i.test(href) && label !== href && label !== href.replace(/^mailto:/i, "")) {
          text += label ? ` <${href}>` : `<${href}>`;
        }
      }
      if (tag === "TD" || tag === "TH") text += " ";
      if (gap) breakLines(gap);
    }
  };
  walk(doc.body || doc.documentElement || doc, false);
  flush(false);
  return blocks.join("\n\n");
}
