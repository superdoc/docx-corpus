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

## Get the data

```bash
export DOCXCORPUS_KEY=dxc_...   # Free at https://docxcorp.us/keys
curl -H "Authorization: Bearer $DOCXCORPUS_KEY" "https://api.docxcorp.us/manifest?type=legal&lang=en" -o manifest.txt
wget --content-disposition -i manifest.txt -P ./corpus/
```

Metadata, the API and the [Hugging Face dataset](https://huggingface.co/datasets/superdoc-dev/docx-corpus) are open. Without a key, file downloads are limited to 100 requests per UTC day per IPv4 address or IPv6 /64, and every `GET` counts, including failed and range requests.

## Quick start

Requires [Bun](https://bun.sh) and Docker. `bun run corpus --help` lists every command, and [CONTRIBUTING.md](CONTRIBUTING.md) covers development.

```bash
bun install
cp .env.example .env
docker compose up -d
bun run corpus status
```

## Takedown requests

To have a document removed, email [help@docxcorp.us](mailto:help@docxcorp.us) with its `id` or source URL. We delete the file and its extracted text, stop collecting it, and drop its row from the next version of the Hugging Face dataset.

## License

- Pipeline source code: [MIT](LICENSE).
- Dataset metadata: [ODC-BY 1.0](https://opendatacommons.org/licenses/by/1-0/). Credit it as "docx-corpus by SuperDoc (https://docxcorp.us)".
- Individual documents: copyright stays with their original authors.
