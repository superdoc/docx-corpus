import { commonCrawl } from "./commoncrawl";
import { endOfTerm } from "./eot";
import { pmc } from "./pmc";
import { cellar } from "./cellar";
import { zenodo } from "./zenodo";
import { archiveOrg } from "./archive-org";
import { dataverse } from "./dataverse";
import { figshare } from "./figshare";
import { isSourceId, type RegisteredSource, type SourceId } from "./types";

export const SOURCES: Readonly<Record<SourceId, RegisteredSource>> = {
  commoncrawl: commonCrawl,
  eot: endOfTerm,
  pmc: pmc,
  cellar: cellar,
  zenodo: zenodo,
  "archive-org": archiveOrg,
  dataverse: dataverse,
  figshare: figshare,
};

export function findSource(id: string): RegisteredSource | undefined {
  return isSourceId(id) ? SOURCES[id] : undefined;
}

export const listSources = (): RegisteredSource[] => Object.values(SOURCES);
