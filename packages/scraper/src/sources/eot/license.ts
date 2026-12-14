import type { License } from "../types";
import { FEDERAL_GOV_DOMAINS } from "./federal-domains";

export const US_GOV_PUBLIC_DOMAIN = "LicenseRef-US-Gov-PD";
export const US_GOV_PUBLIC_DOMAIN_URL = "https://www.copyright.gov/title17/92chap1.html#105";
export const DATASET_URL = "https://registry.opendata.aws/eot-web-archive";

const FEDERAL_GOV = new Set(FEDERAL_GOV_DOMAINS);

export const citation = (accessed: string): string =>
  `End of Term Web Archive Dataset was accessed on ${accessed} from ${DATASET_URL}`;

export function isFederalHost(host: string): boolean {
  const labels = host.toLowerCase().replace(/\.$/, "").split(".");
  if (labels.length < 2 || labels.some((label) => label === "")) return false;
  const top = labels.at(-1);
  if (top === "mil") return true;
  if (top === "us") return labels.at(-2) === "fed" && labels.length > 2;
  return top === "gov" && FEDERAL_GOV.has(labels.slice(-2).join("."));
}

export function hostOf(url: string): string {
  return URL.parse(url)?.hostname.toLowerCase() ?? "";
}

export function licenseFor(url: string, accessed: string): License {
  const attribution = citation(accessed);
  return isFederalHost(hostOf(url))
    ? { id: US_GOV_PUBLIC_DOMAIN, url: US_GOV_PUBLIC_DOMAIN_URL, attribution }
    : { id: null, attribution };
}
