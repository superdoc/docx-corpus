import type { License } from "../types";
import { FEDERAL_GOV_DOMAINS } from "./federal-domains";

export const US_GOV_PUBLIC_DOMAIN = "LicenseRef-US-Gov-PD";
export const US_GOV_PUBLIC_DOMAIN_URL = "https://www.copyright.gov/title17/92chap1.html#105";
export const DATASET_URL = "https://registry.opendata.aws/eot-web-archive";

const FEDERAL_GOV = new Set(FEDERAL_GOV_DOMAINS);

export interface ThirdPartyArea {
  host: string;
  subdomains?: boolean;
  hostPrefix?: string;
  path?: string;
  holds: string;
}

export const THIRD_PARTY_AREAS: readonly ThirdPartyArea[] = [
  {
    host: "ncbi.nlm.nih.gov",
    subdomains: true,
    path: "/books/",
    holds: "NCBI Bookshelf: books and reports whose rights stay with each copyright holder",
  },
  {
    host: "ftp.ncbi.nlm.nih.gov",
    path: "/pub/litarch/",
    holds: "NCBI Literature Archive: the publisher files behind Bookshelf",
  },
  {
    host: "collections.nlm.nih.gov",
    holds: "NLM Digital Collections: digitized books, journals and manuscripts by other authors",
  },
  {
    host: "stacks.cdc.gov",
    holds: "CDC Stacks: journal articles and manuscripts deposited under their publishers' rights",
  },
  {
    host: "regulations.gov",
    subdomains: true,
    holds: "Regulations.gov dockets: public comments and supporting material from the public",
  },
  {
    host: "fcc.gov",
    subdomains: true,
    path: "/ecfs",
    holds: "FCC Electronic Comment Filing System: filings and comments from the public",
  },
  {
    host: "ecfsapi.fcc.gov",
    holds: "FCC Electronic Comment Filing System downloads: filings and comments from the public",
  },
  {
    host: "elibrary.ferc.gov",
    holds: "FERC eLibrary: filings from regulated companies and the public",
  },
  {
    host: "sec.gov",
    subdomains: true,
    path: "/archives/edgar/",
    holds: "SEC EDGAR: filings from companies and individuals",
  },
  {
    host: "uscourts.gov",
    hostPrefix: "ecf.",
    holds: "Federal courts' CM/ECF: filings from the parties to each case",
  },
  {
    host: "www.vendorportal.ecms.va.gov",
    holds: "VA eCMS Vendor Portal: documents vendors submit for solicitations",
  },
  {
    host: "oncprojectracking.healthit.gov",
    holds: "ONC Project Tracking: attachments the public uploads to issues",
  },
  {
    host: "interact.gsa.gov",
    holds: "GSA Interact: posts and files from community members",
  },
];

export const citation = (accessed: string): string =>
  `End of Term Web Archive Dataset was accessed on ${accessed} from ${DATASET_URL}`;

const normalHost = (host: string) => host.toLowerCase().replace(/\.$/, "");

export function isFederalHost(host: string): boolean {
  const labels = normalHost(host).split(".");
  if (labels.length < 2 || labels.some((label) => label === "")) return false;
  const top = labels.at(-1);
  if (top === "mil") return true;
  if (top === "us") return labels.at(-2) === "fed" && labels.length > 2;
  return top === "gov" && FEDERAL_GOV.has(labels.slice(-2).join("."));
}

export function hostOf(url: string): string {
  return normalHost(URL.parse(url)?.hostname ?? "");
}

function inArea(area: ThirdPartyArea, host: string, path: string): boolean {
  const under = host.endsWith(`.${area.host}`);
  const hostMatches =
    area.hostPrefix !== undefined
      ? under && host.startsWith(area.hostPrefix)
      : host === area.host || (area.subdomains === true && under);
  return hostMatches && (area.path === undefined || path.startsWith(area.path));
}

export function thirdPartyArea(url: string): ThirdPartyArea | undefined {
  const parsed = URL.parse(url);
  if (parsed === null) return undefined;
  const host = normalHost(parsed.hostname);
  const path = parsed.pathname.toLowerCase();
  return THIRD_PARTY_AREAS.find((area) => inArea(area, host, path));
}

export const isFederalWork = (url: string): boolean =>
  isFederalHost(hostOf(url)) && thirdPartyArea(url) === undefined;

export function licenseFor(url: string, accessed: string, copies: readonly string[] = []): License {
  const attribution = citation(accessed);
  const thirdParty = copies.some((copy) => thirdPartyArea(copy) !== undefined);
  return isFederalWork(url) && !thirdParty
    ? { id: US_GOV_PUBLIC_DOMAIN, url: US_GOV_PUBLIC_DOMAIN_URL, attribution }
    : { id: null, attribution };
}
