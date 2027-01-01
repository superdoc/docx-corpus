<p align="center">
  <img src="https://docxcorp.us/apple-touch-icon.png" width="80" height="80" alt="docx-corpus">
</p>

<h1 align="center">docx-corpus</h1>

<p align="center">
  5M+ real Word documents from the public web, free to download.
  <br>
  Built by <a href="https://superdoc.dev">SuperDoc</a> · <a href="https://docxcorp.us">docxcorp.us</a> · <a href="https://huggingface.co/datasets/superdoc-dev/docx-corpus">Hugging Face</a> · <a href="https://api.docxcorp.us/stats">API</a>
</p>

<p align="center">
  <a href="https://github.com/superdoc/docx-corpus/releases"><img src="https://img.shields.io/github/v/release/superdoc/docx-corpus?label=release" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/code-MIT-yellow.svg" alt="Code license: MIT"></a>
  <a href="https://opendatacommons.org/licenses/by/1-0/"><img src="https://img.shields.io/badge/data-ODC--BY_1.0-blue.svg" alt="Data license: ODC-BY 1.0"></a>
</p>

## Get the data

```bash
export DOCXCORPUS_KEY=dxc_...   # Free at https://docxcorp.us/keys
curl -H "Authorization: Bearer $DOCXCORPUS_KEY" "https://api.docxcorp.us/manifest?type=legal&lang=en" -o manifest.txt
wget --content-disposition -i manifest.txt -P ./corpus/
```

Metadata, the API and the [Hugging Face dataset](https://huggingface.co/datasets/superdoc-dev/docx-corpus) are open. The API's lists and the dataset cover only the files labeled so far, which is a small part of the corpus. Without a key, downloads of Word files and extracted text are limited to 100 requests per UTC day per IPv4 address or IPv6 /64, and every `GET` counts, including failed and range requests. A free key allows 100,000 files per account over 30 days; for more, email [help@docxcorp.us](mailto:help@docxcorp.us) and say what you are building.

## Used by

<!-- used-by:start -->
- [Apryse](https://apryse.com): compared its DOCX-to-PDF conversion with LibreOffice on corpus files.
- [Cowork-Gym (arXiv 2610.17670)](https://arxiv.org/abs/2610.17670): lists the corpus among the data sources for its synthesized work environments.
- [docx4j (Plutext)](https://github.com/plutext/docx4j): scored its PDF output against Word on 400 neurotic_docx_bench documents.
- [Marin](https://github.com/marin-community/marin): adds English text from the corpus to its open foundation-model data pipeline.
- [OfficeIMO](https://github.com/EvotecIT/OfficeIMO): scores its Word output against Microsoft Word on neurotic_docx_bench fixtures.
- [OS-Helix (arXiv 2610.22234)](https://arxiv.org/abs/2610.22234): lists the corpus among the data sources for its computer-use agent tasks.
- [Univer](https://github.com/dream-num/univer): checked its Word pagination on multi-page documents from the corpus.
- [Wordcraft](https://github.com/storytold/wordcraft): measured its document compare against Word on 100 neurotic_docx_bench pairs.

[See all 48 projects built on the corpus](https://docxcorp.us/built-on).
<!-- used-by:end -->

## How it is made

[METHODOLOGY.md](METHODOLOGY.md) says where the files come from, how they are checked, how text is extracted, how categories are assigned, and what to be careful about. [taxonomy.json](taxonomy.json) defines the categories.

The pipeline that finds and checks the files and extracts their text is here too. [RUNNING.md](RUNNING.md) gets it collecting files on your machine in a few commands, with no cloud account.

## Questions and corrections

[Open an issue](https://github.com/superdoc/docx-corpus/issues) if a label is wrong, a file is broken, or we are missing a source. When a person opens a new discussion on Hugging Face, an issue here links to it within about an hour, without its text.

If you found this page through a request from `docx-corpus` in your server logs, that is our downloader. To have it stop, or to have files removed, write to the address below.

## Takedown requests

Email [help@docxcorp.us](mailto:help@docxcorp.us) with the document's `id` or source URL. We delete the file and its extracted text, stop collecting it, and drop its row from the next version of the Hugging Face dataset. Please don't put personal details in a public issue.

## License

- Files in this repository: [MIT](LICENSE).
- Dataset metadata: [ODC-BY 1.0](https://opendatacommons.org/licenses/by/1-0/). Credit it as "docx-corpus by SuperDoc (https://docxcorp.us)".
- Individual documents: each keeps its original copyright status and any license it was published under.
