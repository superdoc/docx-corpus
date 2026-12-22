import type { APIRoute } from "astro";
import { ACCOUNT_30_DAY_LIMIT } from "@docx-corpus/shared/download-keys";
import { documentUrl, extractedTextUrl } from "@docx-corpus/shared/storage/keys";
import { absoluteUrl, routes } from "../lib/routes";
import {
  getTypeFacets,
  getTopicFacets,
  getCorpusStats,
  getPublishedExampleSlices,
} from "../lib/data";
import { builtOnProjects } from "../lib/corpus-users";

export const GET: APIRoute = async () => {
  const [types, topics, stats, examples] = await Promise.all([
    getTypeFacets(),
    getTopicFacets(),
    getCorpusStats(),
    getPublishedExampleSlices(),
  ]);

  const body = `# docx-corpus

> Every Word document on the public web. Classified and open.

The largest open corpus of classified Word documents. ${stats.totalClassified.toLocaleString()} real .docx files from the public web, classified into ${types.length} document types and ${topics.length} topics across ${stats.languageCount} languages. Built for document processing research, NLP benchmarking, and training models that work with real-world Word documents.

Documents are classified using fine-tuned XLM-RoBERTa text classifiers. See ${absoluteUrl(routes.classification())} for full methodology and ${absoluteUrl(routes.quality())} for confidence thresholds and known limitations.

Built by [SuperDoc](https://superdoc.dev), the open source DOCX Editor and Agent SDK for reviewing, filling, and editing documents.

License: dataset metadata is ODC-BY 1.0 (https://opendatacommons.org/licenses/by/1-0/); credit it as "docx-corpus by SuperDoc (https://docxcorp.us)". Pipeline source: MIT. Each document keeps its original copyright status and any license it was published under.

## Downloading files

Metadata, the API (https://api.docxcorp.us) and the Hugging Face dataset are open. Downloading .docx files from ${documentUrl("{id}")} and their extracted text from ${extractedTextUrl("{id}")} without a key is limited to 100 GET requests per client per UTC day, both together, where a client is an IPv4 address or an IPv6 /64. Failed and partial (range) requests count too; over the limit, requests return 429 with a Retry-After header. For more, the user can get a free key at ${absoluteUrl(routes.keys())} after signing in and agreeing to the download terms at ${absoluteUrl(routes.terms())}. A key allows ${ACCOUNT_30_DAY_LIMIT.toLocaleString("en-US")} files per account over 30 days, counted across all the account's keys; over that, requests return 429 until older days drop out of the window. For more, the user can email help@docxcorp.us and say what they are building. Read the key from the DOCXCORPUS_KEY environment variable rather than writing it into code:

- One file: \`curl -H "Authorization: Bearer $DOCXCORPUS_KEY" -fO ${documentUrl("{id}")}\`
- Its extracted text: \`curl -H "Authorization: Bearer $DOCXCORPUS_KEY" -fO ${extractedTextUrl("{id}")}\`
- Bulk: \`curl -H "Authorization: Bearer $DOCXCORPUS_KEY" "https://api.docxcorp.us/manifest?type=legal&lang=en" -o manifest.txt\`, then \`wget --content-disposition -i manifest.txt\`. Each URL in a manifest fetched with a key is signed, needs no header, and stops working after 7 days.

If DOCXCORPUS_KEY isn't set and the task needs more than 100 files, ask the user to create a key at ${absoluteUrl(routes.keys())}.

## Reference pages

- [Dataset](${absoluteUrl(routes.dataset())}): schema, coverage, access methods, license
- [Classification](${absoluteUrl(routes.classification())}): taxonomy, model, training procedure
- [Quality](${absoluteUrl(routes.quality())}): validation, dedup, confidence thresholds, known limitations
- [Download](${absoluteUrl(routes.download())}): Hugging Face, REST API, manifest, code examples
- [Keys](${absoluteUrl(routes.keys())}): free download keys for bulk .docx downloads
- [Built on the corpus](${absoluteUrl(routes.builtOn())}): ${builtOnProjects.length} editors, converters, benchmarks, papers and companies that use docx-corpus, each with a link to public evidence
- [The story behind the corpus](${absoluteUrl(routes.story())}): why SuperDoc built docx-corpus, how it was collected and labeled, and what comes next
- [Privacy](${absoluteUrl(routes.privacy())}): what the site, downloads and download keys collect, the services that process it, retention and removal requests
- [Download terms](${absoluteUrl(routes.terms())}): what people agree to when they get a key, including crediting the corpus in what they publish

## Document types

${types.map((t) => `- [${t.label}](${absoluteUrl(routes.type(t.id))}): ${t.count.toLocaleString()} documents`).join("\n")}

## Topics

${topics.map((t) => `- [${t.label}](${absoluteUrl(routes.topic(t.id))}): ${t.count.toLocaleString()} documents`).join("\n")}

## Document examples

Real examples of specific kinds of documents, matched by words in their filenames, with measured length, language and topic mix and a CSV of the matches. Index: ${absoluteUrl(routes.examplesIndex())}

${examples.map((e) => `- [${e.type.name} examples](${absoluteUrl(routes.example(e.type.slug))}): ${e.total.toLocaleString()} documents${e.quartiles ? `, median ${e.quartiles[1].toLocaleString()} words` : ""}`).join("\n")}

## Links

- Homepage: ${absoluteUrl(routes.home())}
- Browse documents: ${absoluteUrl(routes.browse())}
- GitHub: https://github.com/superdoc/docx-corpus
- HuggingFace: https://huggingface.co/datasets/superdoc-dev/docx-corpus
- API: https://api.docxcorp.us
- Takedown requests: help@docxcorp.us
`;

  return new Response(body, {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
};
