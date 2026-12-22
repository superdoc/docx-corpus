export interface Source {
  name: string;
  url: string;
  publisher: string;
  publisher_url: string;
  license: string;
  license_url: string;
  attribution: string;
}

export interface TaxonomyFacet {
  id: string;
  label: string;
  count: number;
}

export interface TaxonomyShare extends TaxonomyFacet {
  percentage: number;
}

export interface LanguageFacet {
  code: string;
  name: string;
  count: number;
  percentage: number;
}

export interface StatsResponse {
  source: Source;
  hero: {
    total_documents: number;
    languages: number;
    types: number;
    topics: number;
    avg_confidence: number | null;
  };
  types: TaxonomyShare[];
  topics: TaxonomyShare[];
  languages: LanguageFacet[];
}

export interface DocumentSummary {
  id: string;
  sha256: string;
  filename: string | null;
  type: string;
  topic: string | null;
  language: string;
  word_count: number | null;
  confidence: number | null;
  source: string;
  publication_source: string | null;
  publication_collection: string | null;
  provenance_url: string | null;
  license: string | null;
  license_url: string | null;
  attribution: string | null;
}

export interface SourceFacet {
  id: string;
  count: number;
}

export interface DocumentFacets {
  types: TaxonomyFacet[];
  topics: TaxonomyFacet[];
  languages: LanguageFacet[];
  sources: SourceFacet[];
}

export interface DocumentsResponse {
  source: Source;
  documents: DocumentSummary[];
  total: number;
  page: number;
  pages: number;
  facets: DocumentFacets;
}

export interface ErrorResponse {
  error: string;
  parameter?: string;
}

export const TERMS_VERSION = "2026-12-22";

export interface AccountDetails {
  email: string;
  name: string | null;
  company: string | null;
  building: string;
  building_note: string | null;
  contact_opt_in: boolean;
  terms_accepted: boolean;
  created_at: string;
}

export interface KeyDetails {
  prefix: string;
  created_at: string;
  last_used_on: string | null;
  revoked_at: string | null;
}

export interface AccountResponse {
  account: AccountDetails | null;
  keys: KeyDetails[];
  max_active_keys: number;
}

export interface SavedAccountResponse {
  account: AccountDetails;
}

export interface CreatedKeyResponse extends KeyDetails {
  key: string;
}

export interface RevokedKeyResponse {
  revoked: string;
}

export interface PreviewUrlResponse {
  url: string;
}
