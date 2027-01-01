# How docx-corpus is made

What happens to a file before it appears in the corpus, and what to be careful about when you use it.

The code that finds, checks and stores files and extracts their text is in this repository. [RUNNING.md](RUNNING.md) says how to run it yourself. The website, API and model training are maintained separately and are not public. If something here is unclear or doesn't match what you see in the data, [open an issue](https://github.com/superdoc/docx-corpus/issues).

## Sources

| Source | Which files are published |
| --- | --- |
| [Common Crawl](https://commoncrawl.org) | Word files found on the public web. Most have no recorded license |
| [End of Term Web Archive](https://eotarchive.org) | Files we identify as US Government works |
| [EU Publications Office](https://op.europa.eu) | Files covered by the EU reuse notice |
| [PubMed Central](https://pmc.ncbi.nlm.nih.gov), [Zenodo](https://zenodo.org), [Harvard Dataverse](https://dataverse.harvard.edu), [Internet Archive](https://archive.org) | Files whose record names a license on our list of open licenses |

For each file in `/documents`, the API gives the source and, when we have them, the license, attribution and page. It does not give the page for Common Crawl files. For the sources in the last row, the license comes from the file's record. For US Government works we go by the website the file came from, and for EU files by the institution that wrote it. We don't verify that whoever published the file had the right to. When we check Zenodo and PubMed Central for new files, we also list the files we hold that they have since deleted. A person reviews that list, so such a file can stay available for a while. We don't check the other sources for deletions this way.

## Checks

A file is kept when it is a complete ZIP archive, every part inside passes its integrity check, and it contains the parts that make it a Word document. Templates and macro-enabled files count. The name and the declared type are not trusted.

Some servers send a file with extra bytes after its end, or one or two bytes short. We repair those two cases, and only when the repaired file passes every check.

## Identity and duplicates

- `id` is the SHA-256 of the file as we first stored it. It never changes.
- `sha256` is the hash of the file you download today. The two differ when a file was repaired after it was stored. A file repaired before it was stored has the same value in both, which is not the hash of what the server sent.
- Files with the same bytes are stored once, wherever they were found. Copies with small changes, such as a filled-in template or a re-saved file, stay separate.

## Text and language

Text is read from the file's XML, not from a rendered page. It includes list labels, tables, headers, footers, footnotes and endnotes. Words inside images are not included.

The language is detected with [Lingua](https://github.com/pemistahl/lingua-py) from the first 2,000 characters. With fewer than 50 characters it is `unknown`. Files we haven't read yet are also `unknown`.

## Labels

Each labeled file has one type and one topic, defined in [taxonomy.json](taxonomy.json).

1. Claude Haiku 4.5 labeled about 6,500 files in English, Russian, Czech, Polish and Spanish.
2. Two XLM-RoBERTa models learned from those labels, one for type and one for topic.
3. The models read up to the first 2,000 characters of a file and give each label a confidence score. `confidence` is the lower of the two.

Very short files are not labeled. Most of the corpus has no labels yet: the API and the Hugging Face dataset list only labeled files.

## Limits

- **Labels are a model's guesses, learned from another model.** No set labeled by people has been published to measure them, and accuracy in other languages is unknown.
- **Confidence is not accuracy.** Use it to rank files. A score of 0.8 does not mean 80% are right.
- **It is not a sample of all Word documents.** It holds what people put online. Government and education are common, and private business documents are rare.
- **Files are untrusted.** They come from the public web and can contain macros, personal data or offensive content.
