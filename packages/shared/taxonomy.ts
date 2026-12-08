// IDs must match scripts/classification/taxonomy.json; __tests__/taxonomy.test.ts checks that they do.
export const DOCUMENT_TYPES = [
  "legal",
  "forms",
  "reports",
  "policies",
  "educational",
  "correspondence",
  "technical",
  "administrative",
  "creative",
  "reference",
] as const;

export const TOPICS = [
  "government",
  "education",
  "healthcare",
  "finance",
  "legal_judicial",
  "technology",
  "environment",
  "nonprofit",
  "general",
] as const;

export type DocumentType = (typeof DOCUMENT_TYPES)[number];
export type Topic = (typeof TOPICS)[number];

export const TYPE_LABELS: Record<DocumentType, string> = {
  legal: "Legal",
  forms: "Forms",
  reports: "Reports",
  policies: "Policies",
  educational: "Educational",
  correspondence: "Correspondence",
  technical: "Technical",
  administrative: "Administrative",
  creative: "Creative",
  reference: "Reference",
};

export const TOPIC_LABELS: Record<Topic, string> = {
  government: "Government",
  education: "Education",
  healthcare: "Healthcare",
  finance: "Finance",
  legal_judicial: "Legal / Judicial",
  technology: "Technology",
  environment: "Environment",
  nonprofit: "Nonprofit",
  general: "General",
};

export function isDocumentType(value: unknown): value is DocumentType {
  return (DOCUMENT_TYPES as readonly unknown[]).includes(value);
}

export function isTopic(value: unknown): value is Topic {
  return (TOPICS as readonly unknown[]).includes(value);
}
