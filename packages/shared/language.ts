export const UNKNOWN_LANGUAGE = "unknown";

const UNDETECTED_VALUES = `('', '${UNKNOWN_LANGUAGE}')`;

export const LANGUAGE_CODE_SQL = `COALESCE(NULLIF(language, ''), '${UNKNOWN_LANGUAGE}')`;

export const KNOWN_LANGUAGE_SQL = `(language IS NOT NULL AND language NOT IN ${UNDETECTED_VALUES})`;

const UNKNOWN_LANGUAGE_SQL = `(language IS NULL OR language IN ${UNDETECTED_VALUES})`;

export function languageCodeIsSql(code: string, bind: (value: string) => string): string {
  return code === UNKNOWN_LANGUAGE ? UNKNOWN_LANGUAGE_SQL : `language = ${bind(code)}`;
}
