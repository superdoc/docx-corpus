export const STORED = "status = 'uploaded'";

export const UPLOADED = `(${STORED} AND visibility = 'public')`;

export const CATALOG = `(${UPLOADED} AND document_type IS NOT NULL)`;
