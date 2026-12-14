"""
The two document sets readers query, as SQL predicates on documents: every
public stored file (UPLOADED), and the classified ones the API, the site and
the Hugging Face export publish (CATALOG). A private document (migration 026)
is in neither. packages/shared/src/document-sets.ts defines the same;
packages/shared/src/document-sets.test.ts keeps them equal.
"""

UPLOADED = "(status = 'uploaded' AND visibility = 'public')"
CATALOG = "((status = 'uploaded' AND visibility = 'public') AND document_type IS NOT NULL)"
