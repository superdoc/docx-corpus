"""
The two document sets readers query, as SQL predicates on documents: every
stored file (UPLOADED), and the classified ones the API, the site and the
Hugging Face export publish (CATALOG). packages/shared/document-sets.ts defines
the same; packages/shared/__tests__/document-sets.test.ts keeps them equal.
"""

UPLOADED = "status = 'uploaded'"
CATALOG = "(status = 'uploaded' AND document_type IS NOT NULL)"
