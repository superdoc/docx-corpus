"""
Export docx-corpus metadata to HuggingFace as a Parquet dataset.

Usage, from the repo root (wraps this script):
    bun run corpus export                    # dry-run: export parquet locally
    bun run corpus export --push             # export and push to HuggingFace
    bun run corpus export --push --private   # push as private dataset

Or from ml/:
    uv run --no-default-groups export-hf.py --push
"""

import argparse
import json
import os
import tempfile
from datetime import date
from pathlib import Path
from string import Template

import psycopg2
import pyarrow as pa
import pyarrow.parquet as pq
from dotenv import load_dotenv
from tqdm import tqdm

# Load .env from project root
load_dotenv(Path(__file__).parent.parent / ".env")

REPO_ID = "superdoc-dev/docx-corpus"
R2_BASE = "https://docxcorp.us/documents"

TAXONOMY = json.loads((Path(__file__).parent / "taxonomy.json").read_text())
DOCUMENT_TYPES = [t["id"] for t in TAXONOMY["document_types"]]
TOPICS = [t["id"] for t in TAXONOMY["topics"]]

DATASET_CARD_TEMPLATE = Template("""\
---
license: odc-by
task_categories:
  - text-classification
language:
  - en
  - ru
  - cs
  - pl
  - es
  - zh
  - lt
  - sk
  - fr
  - pt
  - de
  - it
  - sv
  - nl
  - bg
  - uk
  - tr
  - ja
  - hu
  - ko
size_categories:
  - $size_category
tags:
  - docx
  - word-documents
  - document-classification
  - ooxml
pretty_name: docx-corpus
---

# docx-corpus

Built by [SuperDoc](https://superdoc.dev) — DOCX Editor and Agent SDK.

The largest classified corpus of Word documents. $document_count `.docx` files from the public web, classified into $type_count document types and $topic_count topics across $language_count languages.

## Dataset Description

This dataset contains metadata for publicly available `.docx` files collected from the web. Each document has been classified by document type and topic using a two-stage pipeline: LLM labeling (Claude) of a stratified sample, followed by fine-tuned XLM-RoBERTa classifiers applied at scale.

### Schema

| Column | Type | Description |
|--------|------|-------------|
| `id` | string | Stable document identifier, used in `url`. It is the SHA-256 of the file as first scraped, which for some files is no longer the file served (see below) |
| `sha256` | string | SHA-256 of the file `url` serves today; check downloads against it |
| `filename` | string | Original filename from the source URL |
| `type` | string | Document type ($type_count classes) |
| `topic` | string | Document topic ($topic_count classes) |
| `language` | string | Detected language (ISO 639-1 code) |
| `word_count` | int | Number of words in the document |
| `confidence` | float | Classification confidence (min of type and topic) |
| `url` | string | Direct download URL for the `.docx` file |

### Document Types

$types

### Topics

$topics

### Identifiers and hashes

Most files scraped before 2026-05-14 ended with 4 stray bytes after the ZIP data, which made Word for Mac report unreadable content. On 2026-06-12 every one of them that could be trimmed safely was replaced, at the same URL, by the same file without those bytes. Their `id` did not change, so `id` and `sha256` differ for them. For every other file they are equal.

## Download Files

Each row includes a `url` column pointing to the `.docx` file on our CDN. Without a key, file downloads are limited to 100 GET requests per client per UTC day, where a client is an IPv4 address or an IPv6 /64. Failed and partial (range) requests count too, and further requests return 429 until 00:00 UTC. For more, get a free key at https://docxcorp.us/keys and send it as `Authorization: Bearer $$DOCXCORPUS_KEY`:

```python
import hashlib
import os

from datasets import load_dataset
import requests

ds = load_dataset("superdoc-dev/docx-corpus", split="train")
headers = {"Authorization": f"Bearer {os.environ['DOCXCORPUS_KEY']}"}

# Filter and download
legal_en = ds.filter(lambda x: x["type"] == "legal" and x["language"] == "en")
for row in legal_en:
    resp = requests.get(row["url"], headers=headers)
    resp.raise_for_status()
    assert hashlib.sha256(resp.content).hexdigest() == row["sha256"]
    with open(f"corpus/{row['id']}.docx", "wb") as f:
        f.write(resp.content)
```

Or use the manifest API for bulk downloads. A manifest fetched with your key lists signed URLs that download without the header for 7 days:

```bash
curl -H "Authorization: Bearer $$DOCXCORPUS_KEY" "https://api.docxcorp.us/manifest?type=legal&lang=en" -o manifest.txt
wget --content-disposition -i manifest.txt -P ./corpus/
```

## Removal requests

To have a document removed, email [help@docxcorp.us](mailto:help@docxcorp.us) with its `id` or source URL. We delete the file and its extracted text, stop collecting it, and drop its row from the next version of this dataset. Earlier versions in this repository's history still list it.

## Citation and attribution

The metadata in this dataset is licensed under [ODC-BY 1.0](https://opendatacommons.org/licenses/by/1-0/), which requires attribution. In public uses, such as papers, models, benchmarks, and products, credit it as:

> docx-corpus by SuperDoc (https://docxcorp.us)

```bibtex
@misc{docx_corpus,
  title  = {docx-corpus: classified Word documents from the public web},
  author = {{SuperDoc}},
  year   = {$year},
  url    = {https://docxcorp.us}
}
```

The pipeline's source code is MIT. Copyright in each `.docx` file stays with its original author.

## Links

- **Website**: [docxcorp.us](https://docxcorp.us)
- **GitHub**: [superdoc/docx-corpus](https://github.com/superdoc/docx-corpus)
- **Built by**: 🦋 [SuperDoc](https://superdoc.dev)
""")  # noqa: E501 -- Markdown paragraphs; wrapping them changes the published card


SIZE_CATEGORIES = [
    (1_000, "n<1K"),
    (10_000, "1K<n<10K"),
    (100_000, "10K<n<100K"),
    (1_000_000, "100K<n<1M"),
    (10_000_000, "1M<n<10M"),
    (100_000_000, "10M<n<100M"),
]


def size_category(count: int) -> str:
    return next((label for limit, label in SIZE_CATEGORIES if count < limit), "100M<n<1B")


def dataset_card(document_count: int, language_count: int, year: int) -> str:
    return DATASET_CARD_TEMPLATE.substitute(
        year=year,
        size_category=size_category(document_count),
        document_count=f"{document_count:,}",
        language_count=language_count,
        type_count=len(DOCUMENT_TYPES),
        topic_count=len(TOPICS),
        types=", ".join(DOCUMENT_TYPES),
        topics=", ".join(TOPICS),
    )


def export_parquet(output_path: str) -> tuple[int, int]:
    """Query Neon and write metadata to a Parquet file. Returns the row and language counts."""
    database_url = os.getenv("DATABASE_URL")
    if not database_url:
        raise ValueError("DATABASE_URL not set — check .env file")

    conn = psycopg2.connect(database_url)
    try:
        with conn.cursor("export_cursor") as cur:
            cur.itersize = 10_000
            cur.execute("""
                SELECT d.id, d.original_filename, d.document_type, d.document_topic,
                       d.language, d.word_count, d.classification_confidence,
                       COALESCE(c.corrected_id, d.id)
                FROM documents d
                LEFT JOIN document_corrections c
                  ON c.raw_id = d.id AND c.status = 'corrected' AND c.served_at IS NOT NULL
                WHERE d.status = 'uploaded' AND d.document_type IS NOT NULL
                ORDER BY d.id
            """)

            ids, filenames, types, topics = [], [], [], []
            languages, word_counts, confidences, urls, hashes = [], [], [], [], []

            for row in tqdm(cur, desc="Reading rows", unit="rows"):
                ids.append(row[0])
                filenames.append(row[1] or "unknown.docx")
                types.append(row[2])
                topics.append(row[3])
                languages.append(row[4])
                word_counts.append(row[5])
                confidences.append(row[6])
                hashes.append(row[7])
                urls.append(f"{R2_BASE}/{row[0]}.docx")

        table = pa.table(
            {
                "id": pa.array(ids, type=pa.string()),
                "sha256": pa.array(hashes, type=pa.string()),
                "filename": pa.array(filenames, type=pa.string()),
                "type": pa.array(types, type=pa.string()),
                "topic": pa.array(topics, type=pa.string()),
                "language": pa.array(languages, type=pa.string()),
                "word_count": pa.array(word_counts, type=pa.int32()),
                "confidence": pa.array(confidences, type=pa.float32()),
                "url": pa.array(urls, type=pa.string()),
            }
        )

        pq.write_table(table, output_path, compression="zstd")
        return len(ids), len(set(languages) - {None, "unknown"})
    finally:
        conn.close()


def push_to_hub(parquet_path: str, card: str, private: bool = False):
    """Push the parquet file and dataset card to HuggingFace."""
    from huggingface_hub import HfApi

    api = HfApi()

    # Create or get repo
    api.create_repo(REPO_ID, repo_type="dataset", private=private, exist_ok=True)

    # Upload parquet
    print(f"Uploading {parquet_path} to {REPO_ID}...")
    api.upload_file(
        path_or_fileobj=parquet_path,
        path_in_repo="data/train-00000-of-00001.parquet",
        repo_id=REPO_ID,
        repo_type="dataset",
    )

    # Upload dataset card
    with tempfile.NamedTemporaryFile(mode="w", suffix=".md", delete=False) as f:
        f.write(card)
        card_path = f.name

    api.upload_file(
        path_or_fileobj=card_path,
        path_in_repo="README.md",
        repo_id=REPO_ID,
        repo_type="dataset",
    )
    os.unlink(card_path)

    print(f"Done! Dataset available at: https://huggingface.co/datasets/{REPO_ID}")


def main():
    parser = argparse.ArgumentParser(description="Export docx-corpus to HuggingFace")
    parser.add_argument(
        "--push", action="store_true", help="Push to HuggingFace (default: local export only)"
    )
    parser.add_argument("--private", action="store_true", help="Create as private dataset")
    parser.add_argument("--output", default="docx-corpus.parquet", help="Local parquet output path")
    args = parser.parse_args()

    print(f"Exporting metadata to {args.output}...")
    count, language_count = export_parquet(args.output)
    size_mb = os.path.getsize(args.output) / (1024 * 1024)
    print(f"Exported {count:,} rows ({size_mb:.1f} MB)")

    if args.push:
        push_to_hub(
            args.output,
            dataset_card(count, language_count, date.today().year),
            private=args.private,
        )
    else:
        print("Dry run — use --push to upload to HuggingFace")
        print("  bun run corpus export --push")


if __name__ == "__main__":
    main()
