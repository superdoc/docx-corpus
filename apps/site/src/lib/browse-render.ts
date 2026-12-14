import { licenseText, sourceName } from "@docx-corpus/shared/document-source";
import {
  type BrowseDocument,
  type Filters,
  type LanguageFacet,
  PAGE_SIZE,
  type SourceFacet,
  type TaxonomyFacet,
} from "./browse-api";

const BLUE_SHADES = ["#173FC8", "#3B5FD6", "#6A88E3", "#8399E8", "#A7B6F0"];
const GRAY_SHADES = ["#4B5563", "#434b57", "#3b424c", "#333a41", "#2b3137"];
const OTHER_SHADE = "#d0d0d0";
const STRIP_LANGUAGES = 10;

export function fmt(n: number): string {
  return n.toLocaleString();
}

export function truncHash(id: string): string {
  return `${id.slice(0, 8)}...${id.slice(-4)}`;
}

export function confClass(confidence: number | null): string {
  if (confidence !== null && confidence >= 0.8) return "conf-g";
  if (confidence !== null && confidence >= 0.6) return "conf-y";
  return "conf-r";
}

export function confStr(confidence: number | null): string {
  return confidence === null ? "—" : confidence.toFixed(2);
}

export function escHtml(s: string | null): string {
  if (!s) return "";
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function documentName(doc: BrowseDocument): string {
  return doc.filename || "unknown.docx";
}

function licenseHtml(license: string | null): string {
  const text = escHtml(licenseText(license));
  return license ? text : `<span class="license-none">${text}</span>`;
}

function webUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

function newTabLink(href: string, html: string): string {
  return `<a href="${escHtml(href)}" target="_blank" rel="noopener">${html}</a>`;
}

function publisherName(doc: BrowseDocument): string {
  return sourceName(doc.publication_source ?? doc.source);
}

export function rowHtml(doc: BrowseDocument): string {
  const name = documentName(doc);
  const meta = [escHtml(publisherName(doc)), licenseHtml(doc.license), escHtml(truncHash(doc.id))];
  return `<tr>
      <td><a href="#" class="doc-link" data-doc-id="${escHtml(doc.id)}"><div class="fname">${escHtml(name)}</div><div class="fhash">${meta.join(" · ")}</div></a></td>
      <td><span class="label label-type">${escHtml(doc.type)}</span></td>
      <td><span class="label label-topic">${escHtml(doc.topic)}</span></td>
      <td class="mono">${escHtml(doc.language || "—")}</td>
      <td class="mono ${confClass(doc.confidence)}" style="text-align:right">${confStr(doc.confidence)}</td>
    </tr>`;
}

export function messageRowHtml(text: string): string {
  return `<tr class="loading-row"><td colspan="5">${text}</td></tr>`;
}

export function tableHtml(docs: BrowseDocument[]): string {
  return docs.length ? docs.map(rowHtml).join("") : messageRowHtml("No documents found");
}

export interface PageButton {
  label: string;
  page: number | null;
  disabled: boolean;
  active: boolean;
}

export interface Pagination {
  info: string;
  buttons: PageButton[];
}

export function pagination(total: number, page: number): Pagination | null {
  const pages = Math.ceil(total / PAGE_SIZE);
  if (pages <= 1) return null;
  const buttons: PageButton[] = [
    { label: "&laquo;", page: page - 1, disabled: page <= 1, active: false },
  ];
  const start = Math.max(1, page - 2);
  const end = Math.min(pages, start + 4);
  for (let i = start; i <= end; i++) {
    buttons.push({ label: String(i), page: i, disabled: false, active: i === page });
  }
  if (end < pages) {
    buttons.push({ label: "...", page: null, disabled: true, active: false });
    buttons.push({ label: fmt(pages), page: pages, disabled: false, active: false });
  }
  buttons.push({ label: "&raquo;", page: page + 1, disabled: page >= pages, active: false });
  return { info: `page ${page} of ${fmt(pages)}`, buttons };
}

function pageButtonHtml(button: PageButton): string {
  const classes = button.active ? "pg-btn active" : "pg-btn";
  const disabled = button.disabled ? " disabled" : "";
  const page = button.page === null ? "" : ` data-page="${button.page}"`;
  return `<button class="${classes}"${disabled}${page}>${button.label}</button>`;
}

export function paginationHtml(total: number, page: number): string {
  const result = pagination(total, page);
  if (!result) return "";
  const info = `<div class="pagination-info">${result.info}</div>`;
  return `${info}<div class="pagination-btns">${result.buttons.map(pageButtonHtml).join("")}</div>`;
}

export function activeFiltersHtml(filters: Filters): string {
  let html = "";
  if (filters.type) {
    html += `<span class="filter-pill">type: ${escHtml(filters.type)} <button data-clear="type">&times;</button></span>`;
  }
  if (filters.topic) {
    html += `<span class="filter-pill">topic: ${escHtml(filters.topic)} <button data-clear="topic">&times;</button></span>`;
  }
  if (filters.lang) {
    html += `<span class="filter-pill">lang: ${escHtml(filters.lang)} <button data-clear="lang">&times;</button></span>`;
  }
  if (filters.source) {
    html += `<span class="filter-pill">source: ${escHtml(sourceName(filters.source))} <button data-clear="source">&times;</button></span>`;
  }
  if (filters.minConf > 0) {
    html += `<span class="filter-pill">conf &ge; ${filters.minConf} <button data-clear="minConf">&times;</button></span>`;
  }
  return html;
}

export function sourceFilterHtml(sources: SourceFacet[], active: string): string {
  if (sources.length < 2) return "";
  const options = sources.map((facet) => {
    const selected = facet.id === active;
    return `<button type="button" class="source-option${selected ? " active" : ""}" aria-pressed="${selected}" data-source="${escHtml(facet.id)}">${escHtml(sourceName(facet.id))} <span class="source-count">${fmt(facet.count)}</span></button>`;
  });
  return `<span class="source-filter-label">Source:</span>${options.join("")}`;
}

export function previewMetaHtml(doc: BrowseDocument): string {
  const licenseUrl = doc.license ? webUrl(doc.license_url) : null;
  const license = licenseHtml(doc.license);
  const parts = [
    escHtml(publisherName(doc)),
    licenseUrl ? newTabLink(licenseUrl, license) : license,
  ];
  const record = webUrl(doc.provenance_url);
  if (record) parts.push(newTabLink(record, "Original record ↗"));
  if (doc.publication_source !== null && doc.publication_source !== doc.source) {
    parts.push(`First found in ${escHtml(sourceName(doc.source))}`);
  }
  return parts.join(" · ");
}

export function confidenceLabel(minConf: number): string {
  return minConf > 0 ? minConf.toFixed(2) : "any";
}

export function barWidth(count: number, maxCount: number): string {
  return `${((100 * count) / maxCount).toFixed(1)}%`;
}

export function taxonomyGridHtml(
  facets: TaxonomyFacet[],
  active: string,
  attribute: "data-type" | "data-topic",
): string {
  const maxCount = facets[0]?.count || 1;
  return facets
    .map(
      (facet) =>
        `<div class="tax-cell${active === facet.id ? " active" : ""}" ${attribute}="${escHtml(facet.id)}">
        <div class="tax-name">${escHtml(facet.label)}</div>
        <div class="tax-count">${fmt(facet.count)}</div>
        <div class="tax-bar"><div class="tax-bar-fill" style="width:${barWidth(facet.count, maxCount)}"></div></div>
      </div>`,
    )
    .join("");
}

export interface LanguageBar {
  code: string;
  name: string;
  percentage: number;
  color: string;
  text: string;
  active: boolean;
}

export interface LanguageStrip {
  bars: LanguageBar[];
  other: { flex: number; more: number } | null;
  legend: Omit<LanguageBar, "text">[];
}

function languageColor(index: number): string {
  return BLUE_SHADES[index] ?? GRAY_SHADES[index - BLUE_SHADES.length] ?? OTHER_SHADE;
}

export function languageStrip(languages: LanguageFacet[], active: string): LanguageStrip {
  const otherFlex = languages.slice(STRIP_LANGUAGES).reduce((sum, l) => sum + l.percentage, 0);
  return {
    bars: languages.slice(0, STRIP_LANGUAGES).map((l, i) => ({
      code: l.code,
      name: l.name,
      percentage: l.percentage,
      color: languageColor(i),
      text: i >= 2 && i < BLUE_SHADES.length ? "var(--ink)" : "#fff",
      active: active === l.code,
    })),
    other: otherFlex > 0 ? { flex: otherFlex, more: languages.length - STRIP_LANGUAGES } : null,
    legend: languages.map((l, i) => ({
      code: l.code,
      name: l.name,
      percentage: l.percentage,
      color: languageColor(i),
      active: active === l.code,
    })),
  };
}

export function languageStripHtml(
  languages: LanguageFacet[],
  active: string,
): { row: string; legend: string } {
  const strip = languageStrip(languages, active);
  let row = strip.bars
    .map(
      (bar) =>
        `<div class="lang-bar${bar.active ? " lang-active" : ""}" style="flex:${bar.percentage};background:${bar.color};color:${bar.text}" data-lang="${escHtml(bar.code)}" title="${escHtml(bar.name)} ${bar.percentage}%">${escHtml(bar.code.toUpperCase())}</div>`,
    )
    .join("");
  if (strip.other) {
    row += `<div class="lang-bar" style="flex:${strip.other.flex};background:${OTHER_SHADE};color:#4B5563;font-size:0.6rem">+${strip.other.more}</div>`;
  }
  const legend = strip.legend
    .map(
      (item) =>
        `<div class="lang-legend-item${item.active ? " lang-legend-active" : ""}" data-lang="${escHtml(item.code)}" style="cursor:pointer"><span class="lang-dot" style="background:${item.color}"></span>${escHtml(item.name)} ${item.percentage}%</div>`,
    )
    .join("");
  return { row, legend };
}

export const SKELETON_CELL = '<div class="skeleton skeleton-cell" style="width:100%"></div>';
export const SKELETON_BAR = '<div class="skeleton skeleton-bar"></div>';
