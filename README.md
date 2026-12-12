<p align="center">
  <img src="https://docxcorp.us/apple-touch-icon.png" width="80" height="80" alt="docx-corpus">
</p>

<h1 align="center">docx-corpus</h1>

<p align="center">
  736K+ real Word documents from the public web, classified and open.
  <br>
  Built by <a href="https://superdoc.dev">SuperDoc</a> · <a href="https://docxcorp.us">docxcorp.us</a> · <a href="https://huggingface.co/datasets/superdoc-dev/docx-corpus">Hugging Face</a> · <a href="https://api.docxcorp.us/stats">API</a>
</p>

<p align="center">
  <a href="https://github.com/superdoc/docx-corpus/releases"><img src="https://img.shields.io/github/v/release/superdoc/docx-corpus?filter=cdx-filter-v*&label=cdx-filter" alt="CDX Filter"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/code-MIT-yellow.svg" alt="Code license: MIT"></a>
  <a href="https://opendatacommons.org/licenses/by/1-0/"><img src="https://img.shields.io/badge/data-ODC--BY_1.0-blue.svg" alt="Data license: ODC-BY 1.0"></a>
</p>

> [!IMPORTANT]
> Copies downloaded before 2026-06-12 can end with 4 extra bytes that make Word for Mac report unreadable content ([#8](https://github.com/superdoc/docx-corpus/issues/8)). Check or repair them with `python3 scripts/fix_trailing_warc_bytes.py <file-or-directory>` (add `--in-place` to repair). A repaired file's SHA-256 no longer matches its `id`, so compare it with the `sha256` field in the API or the Hugging Face dataset.

## Get the data

```bash
curl https://api.docxcorp.us/stats
curl "https://api.docxcorp.us/documents?type=legal&lang=en&min_confidence=0.8"

export DOCXCORPUS_KEY=dxc_...   # Free at https://docxcorp.us/keys
curl -H "Authorization: Bearer $DOCXCORPUS_KEY" "https://api.docxcorp.us/manifest?type=legal&lang=en" -o manifest.txt
wget --content-disposition -i manifest.txt -P ./corpus/
```

Metadata, the API and the [Hugging Face dataset](https://huggingface.co/datasets/superdoc-dev/docx-corpus) are open. Without a key, file downloads are limited to 100 requests per UTC day per IPv4 address or IPv6 /64, and every `GET` counts, including failed and range requests.

## Pipeline

```
Common Crawl → cdx-filter → scrape → extract → classify → export
```

| Step | What it does |
|---|---|
| cdx-filter | A Lambda finds `.docx` URLs in Common Crawl's indexes |
| scrape | Downloads, validates, deduplicates and stores each file in R2 |
| extract | Extracts text with Docling and detects the language |
| classify | Labels type and topic with fine-tuned XLM-RoBERTa models |
| export | Publishes the metadata to Hugging Face as Parquet |

## Quick start

Requires [Bun](https://bun.sh) and Docker.

```bash
bun install
cp .env.example .env
docker compose up -d
bun run corpus status
```

## Commands

```bash
bun run corpus cdx-filter --latest 1   # Filter the newest incomplete crawl
bun run corpus scrape --crawl 3        # Scrape the latest 3 crawls
bun run corpus extract                 # Extract text from pending documents
bun run corpus classify                # Classify pending documents
bun run corpus export --push           # Push to Hugging Face
bun run corpus status                  # Pipeline stats
```

Run `bun run corpus --help` for every command. [CONTRIBUTING.md](CONTRIBUTING.md) covers development, and [docs/operations.md](docs/operations.md) covers production.

## Takedown requests

If you own a document and want it removed, email [help@docxcorp.us](mailto:help@docxcorp.us) with its hash or URL and proof of ownership. Requests are processed within 7 days.

## License

- Pipeline source code: [MIT](LICENSE).
- Dataset metadata: [ODC-BY 1.0](https://opendatacommons.org/licenses/by/1-0/). Credit it as "docx-corpus by SuperDoc (https://docxcorp.us)".
- Individual documents: copyright stays with their original authors.
