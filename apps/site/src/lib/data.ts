import { KNOWN_LANGUAGE_SQL, LANGUAGE_CODE_SQL } from "@docx-corpus/shared/language";
import { routeLocalNeon } from "@docx-corpus/shared/neon";
import {
  type DocumentType,
  isDocumentType,
  isTopic,
  TOPIC_LABELS,
  type Topic,
  TYPE_LABELS,
} from "@docx-corpus/shared/taxonomy";
import { neon, neonConfig } from "@neondatabase/serverless";
import {
  EXAMPLES_QUERY,
  type ExampleSlice,
  exampleQueryParams,
  parseExampleRows,
  publishedSlices,
} from "./examples";

const DATABASE_URL = import.meta.env.DATABASE_URL;
if (!DATABASE_URL) {
  throw new Error("DATABASE_URL is required at build time");
}

routeLocalNeon(neonConfig);
const sql = neon(DATABASE_URL);
const languageCode = sql.unsafe(LANGUAGE_CODE_SQL);
const knownLanguage = sql.unsafe(KNOWN_LANGUAGE_SQL);

export { isDocumentType, isTopic, TOPIC_LABELS, TYPE_LABELS };

export interface TypeFacet {
  id: DocumentType;
  label: string;
  count: number;
}
export interface TopicFacet {
  id: Topic;
  label: string;
  count: number;
}

export interface FacetCopy {
  description: string;
  useCases: string;
}

export const TYPE_COPY: Record<DocumentType, FacetCopy> = {
  legal: {
    description:
      "Documents classified as legal in nature. Examples include statutes and regulations, court filings, terms of service, privacy policies, employment agreements, NDAs, licensing terms, regulatory filings, and standard contracts.",
    useCases:
      "Useful for: contract classification benchmarks, named-entity recognition on legal text, multilingual legal NLP, retrieval-augmented generation over legal corpora, OOXML parsing of complex tabular and styled legal documents.",
  },
  forms: {
    description:
      "Documents classified as forms or other structured data-collection artifacts. Examples include fillable forms, applications, registrations, surveys, ballots, and questionnaires.",
    useCases:
      "Useful for: form-field extraction, structured-document parsing, intake automation training data, multilingual form understanding, accessibility audits of public forms.",
  },
  reports: {
    description:
      "Documents classified as long-form reports presenting findings or analysis. Examples include annual reports, research papers, case studies, white papers, assessments, and evaluations.",
    useCases:
      "Useful for: long-document summarization, citation extraction, financial-statement parsing, tabular-data benchmarks, retrieval-augmented Q&A over reports.",
  },
  policies: {
    description:
      "Documents classified as establishing rules, procedures, or codes of conduct. Examples include privacy policies, employee handbooks, standard operating procedures, codes of conduct, and regulatory guidelines.",
    useCases:
      "Useful for: policy classification, compliance NLP, change-detection between policy versions, multilingual policy retrieval, terms-of-service analysis.",
  },
  educational: {
    description:
      "Documents classified as teaching or learning materials. Examples include syllabi, lesson plans, course outlines, study guides, worksheets, theses, and dissertations.",
    useCases:
      "Useful for: education-domain NLP, curriculum classification, learning-objective extraction, multilingual academic text analysis.",
  },
  correspondence: {
    description:
      "Documents classified as correspondence or announcements. Examples include letters, memos, press releases, notices, and newsletters.",
    useCases:
      "Useful for: stylometric analysis, correspondence classification, named-entity recognition on organizational text, automated reply generation training.",
  },
  technical: {
    description:
      "Documents classified as technical reference material. Examples include specifications, manuals, API documentation, standards, user guides, and datasheets.",
    useCases:
      "Useful for: technical-documentation summarization, glossary extraction, specification parsing, retrieval over engineering corpora.",
  },
  administrative: {
    description:
      "Documents classified as administrative or coordination artifacts. Examples include meeting minutes, agendas, attendance records, and other internal organizational documents.",
    useCases:
      "Useful for: meeting-minutes summarization, attendance and decision tracking, civic-tech applications, audit-trail analysis.",
  },
  creative: {
    description:
      "Brochures, marketing materials, proposals, presentation scripts, pitch decks, and other creative or persuasive documents.",
    useCases:
      "Useful for: marketing-content analysis, brochure classification, style-transfer experiments, sentiment in promotional text.",
  },
  reference: {
    description:
      "Product catalogs, directories, glossaries, FAQs, indexes, and other reference or lookup material.",
    useCases:
      "Useful for: catalog-data extraction, glossary-building, FAQ retrieval, structured-lookup benchmarks.",
  },
};

export const TOPIC_COPY: Record<Topic, FacetCopy> = {
  government: {
    description:
      "Documents classified as government in topic. Examples include public administration records, regulatory filings, agency policies and procedures, RFPs and tenders, meeting minutes and agendas, official forms and applications, public reports, civic notices, and judicial documents.",
    useCases:
      "Useful for: civic-tech and govtech applications, public policy NLP, multilingual government text classification, retrieval over public records, document structure benchmarking on real-world forms and policy templates.",
  },
  education: {
    description:
      "Documents classified as education in topic. Examples include course materials, syllabi, academic policies, research papers, and academic administrative documents.",
    useCases:
      "Useful for: education-domain NLP, academic text analysis, multilingual curriculum data, retrieval over teaching materials.",
  },
  healthcare: {
    description:
      "Documents classified as healthcare in topic. Examples include patient-information materials, clinical protocols, public health bulletins, and healthcare administrative documents.",
    useCases:
      "Useful for: clinical-document NLP, patient-information accessibility, public-health text classification, multilingual healthcare communication analysis.",
  },
  finance: {
    description:
      "Documents classified as finance in topic. Examples include annual reports, financial regulations, investor disclosures, insurance terms, and finance administrative documents.",
    useCases:
      "Useful for: financial-document NLP, regulation classification, table-heavy parsing, multilingual financial communication analysis.",
  },
  legal_judicial: {
    description:
      "Documents classified as legal or judicial in topic. Examples include court filings, judgments, legal opinions, judicial administrative documents, and law-firm publications.",
    useCases:
      "Useful for: judicial NLP, case-law retrieval, court-filing classification, multilingual legal analysis.",
  },
  technology: {
    description:
      "Documents classified as technology in topic. Examples include product documentation, API references, technology white papers, and technology administrative documents.",
    useCases:
      "Useful for: technology-domain NLP, product-documentation analysis, technical-text classification.",
  },
  environment: {
    description:
      "Documents classified as environment in topic. Examples include environmental impact assessments, sustainability reports, conservation policies, and environmental administrative documents.",
    useCases:
      "Useful for: environmental-domain NLP, sustainability-report analysis, multilingual environmental policy retrieval.",
  },
  nonprofit: {
    description:
      "Documents classified as nonprofit in topic. Examples include mission statements, annual reports, grant applications, board minutes, and nonprofit administrative documents.",
    useCases:
      "Useful for: nonprofit-sector NLP, mission and impact analysis, grant-application classification.",
  },
  general: {
    description:
      "Documents that did not fit cleanly into one of the other eight topics. Includes general-interest publications, multi-domain content, and organizational documents without a single dominant subject.",
    useCases:
      "Useful for: general-purpose text classification, cross-sector retrieval, fall-back analysis when domain is unknown.",
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function checkRows<T>(rows: unknown[], is: (value: unknown) => value is T, what: string): T[] {
  return rows.map((row) => {
    if (!is(row)) throw new Error(`Unexpected ${what} row: ${JSON.stringify(row)}`);
    return row;
  });
}

function firstNumber(rows: unknown[], column: string): number {
  const [row] = rows;
  const value = isRecord(row) ? row[column] : undefined;
  if (typeof value !== "number") throw new Error(`Expected a numeric "${column}" in the first row`);
  return value;
}

export async function getTotalDocuments(): Promise<number> {
  const rows = await sql`SELECT COUNT(*)::int AS total FROM documents WHERE status = 'uploaded'`;
  return firstNumber(rows, "total");
}

export async function getLanguageCount(): Promise<number> {
  const rows =
    await sql`SELECT COUNT(DISTINCT language)::int AS langs FROM documents WHERE status = 'uploaded' AND ${knownLanguage}`;
  return firstNumber(rows, "langs");
}

export async function getMeanConfidence(): Promise<number> {
  const rows =
    await sql`SELECT COALESCE(AVG(classification_confidence), 0)::float8 AS mean FROM documents WHERE status = 'uploaded' AND document_type IS NOT NULL AND classification_confidence IS NOT NULL`;
  return firstNumber(rows, "mean");
}

export async function getLabeledLanguageShare(code: string): Promise<number> {
  const rows = await sql`
    SELECT COALESCE((COUNT(*) FILTER (WHERE ${languageCode} = ${code}))::float8 / NULLIF(COUNT(*), 0), 0) AS share
    FROM documents
    WHERE status = 'uploaded' AND document_type IS NOT NULL
  `;
  return firstNumber(rows, "share");
}

export async function getCorpusStats() {
  const totals =
    await sql`SELECT COUNT(*)::int AS total FROM documents WHERE status = 'uploaded' AND document_type IS NOT NULL`;
  const languages =
    await sql`SELECT COUNT(DISTINCT language)::int AS langs FROM documents WHERE status = 'uploaded' AND document_type IS NOT NULL AND ${knownLanguage}`;
  return {
    totalClassified: firstNumber(totals, "total"),
    languageCount: firstNumber(languages, "langs"),
  };
}

interface FacetIds {
  document_type: DocumentType;
  document_topic: Topic;
}
type FacetColumn = keyof FacetIds;
const LABELS: { [C in FacetColumn]: Record<FacetIds[C], string> } = {
  document_type: TYPE_LABELS,
  document_topic: TOPIC_LABELS,
};
const IS_ID: { [C in FacetColumn]: (value: unknown) => value is FacetIds[C] } = {
  document_type: isDocumentType,
  document_topic: isTopic,
};
const other = (column: FacetColumn): FacetColumn =>
  column === "document_type" ? "document_topic" : "document_type";
const col = (column: FacetColumn) => sql.unsafe(column);

function isIdCount(value: unknown): value is { id: string; count: number } {
  return isRecord(value) && typeof value.id === "string" && typeof value.count === "number";
}

async function countBy<C extends FacetColumn>(
  column: C,
  where?: { column: FacetColumn; value: string },
) {
  const rows = checkRows(
    where
      ? await sql`
        SELECT ${col(column)} AS id, COUNT(*)::int AS count
        FROM documents
        WHERE status = 'uploaded' AND ${col(where.column)} = ${where.value} AND ${col(column)} IS NOT NULL
        GROUP BY ${col(column)}
        ORDER BY count DESC
      `
      : await sql`
        SELECT ${col(column)} AS id, COUNT(*)::int AS count
        FROM documents
        WHERE status = 'uploaded' AND ${col(column)} IS NOT NULL
        GROUP BY ${col(column)}
        ORDER BY count DESC
      `,
    isIdCount,
    "facet count",
  );
  const isId = IS_ID[column];
  return rows.flatMap((r) =>
    isId(r.id) ? [{ id: r.id, label: LABELS[column][r.id], count: r.count }] : [],
  );
}

export const getTypeFacets = (): Promise<TypeFacet[]> => countBy("document_type");
export const getTopicFacets = (): Promise<TopicFacet[]> => countBy("document_topic");

export const getTopicsForType = (typeId: DocumentType): Promise<TopicFacet[]> =>
  countBy("document_topic", { column: "document_type", value: typeId });
export const getTypesForTopic = (topicId: Topic): Promise<TypeFacet[]> =>
  countBy("document_type", { column: "document_topic", value: topicId });

export interface SampleDocument {
  id: string;
  filename: string | null;
  type: string;
  topic: string;
  language: string;
  confidence: number;
}

function isSampleDocument(value: unknown): value is SampleDocument {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    isStringOrNull(value.filename) &&
    typeof value.type === "string" &&
    typeof value.topic === "string" &&
    typeof value.language === "string" &&
    typeof value.confidence === "number"
  );
}

async function getSamples(column: FacetColumn, value: string, limit: number) {
  const rows = await sql`
    SELECT id, original_filename AS filename, document_type AS type,
           document_topic AS topic, ${languageCode} AS language,
           classification_confidence AS confidence
    FROM documents
    WHERE status = 'uploaded' AND ${col(column)} = ${value} AND ${col(other(column))} IS NOT NULL
    ORDER BY classification_confidence DESC NULLS LAST
    LIMIT ${limit}
  `;
  return checkRows(rows, isSampleDocument, "sample document");
}

export const getSamplesByType = (typeId: DocumentType, limit = 5) =>
  getSamples("document_type", typeId, limit);
export const getSamplesByTopic = (topicId: Topic, limit = 5) =>
  getSamples("document_topic", topicId, limit);

export interface FacetLanguage {
  code: string;
  count: number;
  percentage: number;
}
export interface FacetLanguageResult {
  languages: FacetLanguage[];
  denominator: number;
  distinct: number;
  codes: number;
}

function isLanguageCount(value: unknown): value is { code: string; count: number } {
  return isRecord(value) && typeof value.code === "string" && typeof value.count === "number";
}

async function getLanguagesForFacet(
  column: FacetColumn,
  value: string,
  limit = 20,
): Promise<FacetLanguageResult> {
  const [rows, distinctRows] = await Promise.all([
    sql`
      SELECT ${languageCode} AS code, COUNT(*)::int AS count
      FROM documents
      WHERE status = 'uploaded' AND ${col(column)} = ${value}
      GROUP BY 1
      ORDER BY count DESC
      LIMIT ${limit}
    `,
    sql`
      SELECT COUNT(DISTINCT language) FILTER (WHERE ${knownLanguage})::int AS known,
             COUNT(DISTINCT ${languageCode})::int AS codes
      FROM documents
      WHERE status = 'uploaded' AND ${col(column)} = ${value}
    `,
  ]);
  const top = checkRows(rows, isLanguageCount, "language count");
  const denominator = top.reduce((s, r) => s + r.count, 0);
  const languages = top.map((r) => ({
    code: r.code,
    count: r.count,
    percentage: Math.round((1000 * r.count) / denominator) / 10,
  }));
  return {
    languages,
    denominator,
    distinct: firstNumber(distinctRows, "known"),
    codes: firstNumber(distinctRows, "codes"),
  };
}

export const getLanguagesForType = (typeId: DocumentType, limit = 20) =>
  getLanguagesForFacet("document_type", typeId, limit);
export const getLanguagesForTopic = (topicId: Topic, limit = 20) =>
  getLanguagesForFacet("document_topic", topicId, limit);

export interface HistogramBin {
  range: string;
  count: number;
}

function isBucketCount(value: unknown): value is { bucket: string; count: number } {
  return isRecord(value) && typeof value.bucket === "string" && typeof value.count === "number";
}

export async function getConfidenceHistogram(): Promise<HistogramBin[]> {
  const result = await sql`
    SELECT
      CASE
        WHEN classification_confidence >= 0.9 THEN '0.9-1.0'
        WHEN classification_confidence >= 0.8 THEN '0.8-0.9'
        WHEN classification_confidence >= 0.7 THEN '0.7-0.8'
        WHEN classification_confidence >= 0.6 THEN '0.6-0.7'
        WHEN classification_confidence >= 0.5 THEN '0.5-0.6'
        WHEN classification_confidence >= 0.4 THEN '0.4-0.5'
        WHEN classification_confidence >= 0.3 THEN '0.3-0.4'
        ELSE 'below 0.3'
      END AS bucket,
      COUNT(*)::int AS count
    FROM documents
    WHERE status = 'uploaded' AND document_type IS NOT NULL AND classification_confidence IS NOT NULL
    GROUP BY bucket
  `;
  const rows = checkRows(result, isBucketCount, "confidence bucket");

  const order = [
    "0.9-1.0",
    "0.8-0.9",
    "0.7-0.8",
    "0.6-0.7",
    "0.5-0.6",
    "0.4-0.5",
    "0.3-0.4",
    "below 0.3",
  ];
  const byBucket = new Map(rows.map((r) => [r.bucket, r.count]));
  return order.flatMap((b) => {
    const count = byBucket.get(b);
    return count === undefined ? [] : [{ range: b, count }];
  });
}

let exampleSlices: Promise<ExampleSlice[]> | undefined;

export function getExampleSlices(): Promise<ExampleSlice[]> {
  exampleSlices ??= sql.query(EXAMPLES_QUERY, exampleQueryParams()).then(parseExampleRows);
  return exampleSlices;
}

export const getPublishedExampleSlices = async (): Promise<ExampleSlice[]> =>
  publishedSlices(await getExampleSlices());
