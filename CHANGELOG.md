# Changelog

## [0.20.0](https://github.com/superdoc/docx-corpus/compare/v0.19.0...v0.20.0) (2026-12-13)


### Features

* **ci:** mirror Hugging Face dataset discussions into GitHub issues ([#158](https://github.com/superdoc/docx-corpus/issues/158)) ([f3bc406](https://github.com/superdoc/docx-corpus/commit/f3bc406ed9e451fc1fd87ffa3d5337e0635ac05d))
* **cli:** run every Common Crawl crawl unattended with corpus backfill ([#190](https://github.com/superdoc/docx-corpus/issues/190)) ([b9e2f5f](https://github.com/superdoc/docx-corpus/commit/b9e2f5fb241a5ed7e82b89274fdde9536e7a8b4a))


### Bug Fixes

* **site:** allow samples without a confidence ([#192](https://github.com/superdoc/docx-corpus/issues/192)) ([e56342c](https://github.com/superdoc/docx-corpus/commit/e56342ca05d4f4d486d489337bf809539d609741))
* **site:** keep answer requests through email sign-in and mark the header signed in before it paints ([#188](https://github.com/superdoc/docx-corpus/issues/188)) ([db86106](https://github.com/superdoc/docx-corpus/commit/db86106516d33a4e3ad32f3c4cfc2783bf543cc6))
* **site:** show a signed-in loading view on /keys ([#189](https://github.com/superdoc/docx-corpus/issues/189)) ([f1bfd5a](https://github.com/superdoc/docx-corpus/commit/f1bfd5ac2c3b7903011c72ce174be27c314cf589))
* small contract leftovers ([#194](https://github.com/superdoc/docx-corpus/issues/194)) ([8ed8ece](https://github.com/superdoc/docx-corpus/commit/8ed8eceec866aa489de01fa65e38cc060aeb653a))

## [0.19.0](https://github.com/superdoc/docx-corpus/compare/v0.18.0...v0.19.0) (2026-12-13)


### Features

* **cdx-filter:** bound running Lambdas and retry failed shards ([#140](https://github.com/superdoc/docx-corpus/issues/140)) ([97b80e8](https://github.com/superdoc/docx-corpus/commit/97b80e82424715dc29871c5d338c27e88a1c7f21))
* **cdx-filter:** match docx by field, keep capture time, stream versioned output ([#139](https://github.com/superdoc/docx-corpus/issues/139)) ([b7ff7a2](https://github.com/superdoc/docx-corpus/commit/b7ff7a28b765cedb64c600e21b78d3db9c33b4b3))
* **db:** forbid a document that both extracted and failed extraction ([#168](https://github.com/superdoc/docx-corpus/issues/168)) ([6fa4c8e](https://github.com/superdoc/docx-corpus/commit/6fa4c8e884b48617fdc5905691b500a97796082a))
* **site:** add a page for projects built on the corpus ([#148](https://github.com/superdoc/docx-corpus/issues/148)) ([652dee9](https://github.com/superdoc/docx-corpus/commit/652dee996069b683d1221418ad2f9c9045ad111e))
* **site:** add a privacy page ([#155](https://github.com/superdoc/docx-corpus/issues/155)) ([2f819fd](https://github.com/superdoc/docx-corpus/commit/2f819fda4d43caa22164acdf49e5557b5731123a))
* **site:** add real-example pages for 42 document types ([#152](https://github.com/superdoc/docx-corpus/issues/152)) ([aa9557a](https://github.com/superdoc/docx-corpus/commit/aa9557adcce36cbc0e07695add2efa4c92ea67fb))
* **site:** show the account button as avatar and chevron ([#157](https://github.com/superdoc/docx-corpus/issues/157)) ([7b3a95e](https://github.com/superdoc/docx-corpus/commit/7b3a95eb3562177e126cd547cda1e51b211c18b0))
* **site:** show the signed-in account in the header ([#149](https://github.com/superdoc/docx-corpus/issues/149)) ([a7099f5](https://github.com/superdoc/docx-corpus/commit/a7099f5c3e3d23acd9f35fc668c9b36f2118afc8))
* **site:** sign in with GitHub or Google for a key ([#150](https://github.com/superdoc/docx-corpus/issues/150)) ([f8d38f4](https://github.com/superdoc/docx-corpus/commit/f8d38f48ff3e2babc4ba88c5db7c78f82deee138))
* **site:** sign out from an account menu in the header ([#156](https://github.com/superdoc/docx-corpus/issues/156)) ([98475c1](https://github.com/superdoc/docx-corpus/commit/98475c138ff4b21000592d6510a4b1173b7a6ef4))


### Bug Fixes

* **api:** count and filter unknown languages the same way ([#170](https://github.com/superdoc/docx-corpus/issues/170)) ([88e5687](https://github.com/superdoc/docx-corpus/commit/88e568721213182a0e2f3ac6f3efbcec539c85b8))
* **cc-fetch:** retry throttled WARC reads for the invocation's time budget ([#142](https://github.com/superdoc/docx-corpus/issues/142)) ([7a0b389](https://github.com/superdoc/docx-corpus/commit/7a0b389b93cb53c68dad6bb43a0c29cab459fc8e))
* **ci:** derive Worker deploy paths, Python checks and Docker workspaces from the repo ([#166](https://github.com/superdoc/docx-corpus/issues/166)) ([36e064a](https://github.com/superdoc/docx-corpus/commit/36e064a10f241f9438887ee639f424162649f934))
* **scraper:** back off cc-fetch invocations on throttling and fail only the broken batch ([#143](https://github.com/superdoc/docx-corpus/issues/143)) ([97036e0](https://github.com/superdoc/docx-corpus/commit/97036e0c5c0790c92436fdffac21ef26bf86f56d))
* **scraper:** keep cc-fetch Lambdas busy and default to 5 in flight ([#173](https://github.com/superdoc/docx-corpus/issues/173)) ([583bda5](https://github.com/superdoc/docx-corpus/commit/583bda59283d83be1beccffd89faad4c1ba43b6c))
* **scraper:** reject malformed numeric config ([#164](https://github.com/superdoc/docx-corpus/issues/164)) ([b0ca54e](https://github.com/superdoc/docx-corpus/commit/b0ca54efd331c5e2c6d355bdfd1006c59d1b45db))
* **site:** keep Browse facets in step with the active filters ([#160](https://github.com/superdoc/docx-corpus/issues/160)) ([2512983](https://github.com/superdoc/docx-corpus/commit/2512983640758d4ac6eb5d749669d89cfe8dfbd1))
* **site:** stop featuring eigenpal's docx-editor on the homepage ([#153](https://github.com/superdoc/docx-corpus/issues/153)) ([7e6814e](https://github.com/superdoc/docx-corpus/commit/7e6814ea77de9752d9e4d89b54ec471ef6bede7b))

## [0.18.0](https://github.com/superdoc/docx-corpus/compare/v0.17.0...v0.18.0) (2026-12-13)


### Features

* **api:** read the served SHA-256 from documents ([#107](https://github.com/superdoc/docx-corpus/issues/107)) ([2df787d](https://github.com/superdoc/docx-corpus/commit/2df787d265e04bfad02f8de1a9b96c1f5a2256a3))
* **cli:** clear stale extraction errors with corpus db repair-extraction ([#94](https://github.com/superdoc/docx-corpus/issues/94)) ([b9c4ada](https://github.com/superdoc/docx-corpus/commit/b9c4adad07639ee53be497338a5dd3101aedb3d6))
* **db:** add the extractions table, one row per document ([#114](https://github.com/superdoc/docx-corpus/issues/114)) ([4c43731](https://github.com/superdoc/docx-corpus/commit/4c437315ea50701286d2766ea61293add465611f))
* **db:** drop document_corrections ([#108](https://github.com/superdoc/docx-corpus/issues/108)) ([ca15256](https://github.com/superdoc/docx-corpus/commit/ca15256e02d03ce66ad88d9f4f5ad3734cf18ae3))
* **db:** keep every label in an append-only labels table ([#110](https://github.com/superdoc/docx-corpus/issues/110)) ([35f01e2](https://github.com/superdoc/docx-corpus/commit/35f01e29e475d196994a9c9a8813f11fd5976a3a))
* **db:** make status NOT NULL, tune autovacuum and index the listing order (migration 018) ([#95](https://github.com/superdoc/docx-corpus/issues/95)) ([5d0eab4](https://github.com/superdoc/docx-corpus/commit/5d0eab466c6d81b0a3b42926e01b8302c656d78f))
* **db:** retire the corrected-copy triggers and the serving lock ([#105](https://github.com/superdoc/docx-corpus/issues/105)) ([3a22278](https://github.com/superdoc/docx-corpus/commit/3a22278bb2d1b1b2c9b6942ebef5f4e949825ccf))
* **db:** store the served SHA-256 on documents and backfill it ([#103](https://github.com/superdoc/docx-corpus/issues/103)) ([9f724c6](https://github.com/superdoc/docx-corpus/commit/9f724c6d8771df9f33579c76c54014a0c13b4264))
* **extractor:** add docxir, an OOXML compiler with faithful text and markdown ([#87](https://github.com/superdoc/docx-corpus/issues/87)) ([da71c5d](https://github.com/superdoc/docx-corpus/commit/da71c5dfd4466b0bed0137862e62f850efa325f1))
* **extractor:** add the catalog-record view to docxir ([#88](https://github.com/superdoc/docx-corpus/issues/88)) ([bd83e06](https://github.com/superdoc/docx-corpus/commit/bd83e06e25a2cb3fed6a8f9ceaefd25e2193cf10))
* **extractor:** backfill extractions with corpus extract backfill ([#116](https://github.com/superdoc/docx-corpus/issues/116)) ([b882b00](https://github.com/superdoc/docx-corpus/commit/b882b00203d88febd7221a326a8a92ed37f84f9a))
* **extractor:** extract with docxir instead of Docling ([#89](https://github.com/superdoc/docx-corpus/issues/89)) ([c10bbc1](https://github.com/superdoc/docx-corpus/commit/c10bbc101053024dff5b84fdf70c7277353106b4))
* **extractor:** re-extract by extractor version with corpus extract --reextract ([#117](https://github.com/superdoc/docx-corpus/issues/117)) ([e491ba1](https://github.com/superdoc/docx-corpus/commit/e491ba128260286a4c0ac17ba386f1d8fd58d451))
* **extractor:** record each document's extraction with docxir's facets ([#115](https://github.com/superdoc/docx-corpus/issues/115)) ([80449f1](https://github.com/superdoc/docx-corpus/commit/80449f10b77a0f33f334008b01d23c044b97cabe))
* **ml:** archive document_corrections to Parquet ([#106](https://github.com/superdoc/docx-corpus/issues/106)) ([7e1d70a](https://github.com/superdoc/docx-corpus/commit/7e1d70aefbd5d95d9c842a36f0e80c7166f0c61b))
* **ml:** import documents' existing labels into labels ([#112](https://github.com/superdoc/docx-corpus/issues/112)) ([55a782f](https://github.com/superdoc/docx-corpus/commit/55a782fd5930c01ae740756f90e71fef65b71786))
* **ml:** record every label the classifier and LLM labelers produce ([#111](https://github.com/superdoc/docx-corpus/issues/111)) ([5116ef8](https://github.com/superdoc/docx-corpus/commit/5116ef82cc5f2e93dceaece1bb836def40dead9b))
* **scraper:** finish in-flight records on Ctrl-C and clean up incoming/ ([#85](https://github.com/superdoc/docx-corpus/issues/85)) ([c19b76c](https://github.com/superdoc/docx-corpus/commit/c19b76cc0f2a318b85a770e1de7404d14c971bad))
* **scripts:** add a finder for projects that use the corpus ([#138](https://github.com/superdoc/docx-corpus/issues/138)) ([4a34544](https://github.com/superdoc/docx-corpus/commit/4a345446b74f4ff45ea0e21cb7df3694fcee9fd7))
* **site:** bring the homepage to the full research-archive design ([#128](https://github.com/superdoc/docx-corpus/issues/128)) ([fb35c34](https://github.com/superdoc/docx-corpus/commit/fb35c34d6537118708ed6cfebe9246aa16a05710))
* **site:** move the document browser to /browse ([#125](https://github.com/superdoc/docx-corpus/issues/125)) ([0351042](https://github.com/superdoc/docx-corpus/commit/0351042a883ae915e4bd1dd04aca518aeb790e55))
* **site:** rebuild the classification page around the two labels ([#130](https://github.com/superdoc/docx-corpus/issues/130)) ([5e35b36](https://github.com/superdoc/docx-corpus/commit/5e35b367a7f1efc1d034cf85c27ef16b14610f05))
* **site:** rebuild the dataset page around the schema ([#129](https://github.com/superdoc/docx-corpus/issues/129)) ([c180bee](https://github.com/superdoc/docx-corpus/commit/c180beee95f2439b9f24942b7181718c5320ef03))
* **site:** rebuild the download page around three access paths ([#132](https://github.com/superdoc/docx-corpus/issues/132)) ([0da0a84](https://github.com/superdoc/docx-corpus/commit/0da0a849ce26ddd5ccdf2193098710b1443400fc))
* **site:** rebuild the homepage around the corpus ([#126](https://github.com/superdoc/docx-corpus/issues/126)) ([1435305](https://github.com/superdoc/docx-corpus/commit/143530555bf9913354507b20b81db6b3206a4594))
* **site:** rebuild the quality page around confidence thresholds ([#131](https://github.com/superdoc/docx-corpus/issues/131)) ([49af188](https://github.com/superdoc/docx-corpus/commit/49af1887f8c629d1511f3045b59d2aa5932f12a7))
* **site:** restyle the keys page in the research-archive brand ([#133](https://github.com/superdoc/docx-corpus/issues/133)) ([a62e51a](https://github.com/superdoc/docx-corpus/commit/a62e51af6916141982e8fc465c5ebde7c7964228))
* **site:** switch to the research-archive brand ([#124](https://github.com/superdoc/docx-corpus/issues/124)) ([5adb543](https://github.com/superdoc/docx-corpus/commit/5adb5439c3e142ba616c14e496419a45ed26b9e9))


### Bug Fixes

* **cdx-filter:** bundle the Lambda so its zip runs without node_modules ([#119](https://github.com/superdoc/docx-corpus/issues/119)) ([97cbf28](https://github.com/superdoc/docx-corpus/commit/97cbf28c86e89ca00ffcdd02e84b3cd815bd7717))
* **cli:** read the version from the root package.json everywhere ([#146](https://github.com/superdoc/docx-corpus/issues/146)) ([4106e86](https://github.com/superdoc/docx-corpus/commit/4106e869ba02f455f1854d4cf64c5c7508cd98b2))
* **cli:** show the CLI version in command headers ([#92](https://github.com/superdoc/docx-corpus/issues/92)) ([75eca7e](https://github.com/superdoc/docx-corpus/commit/75eca7e1b6dd9d19d8d085bac338530340fc5277))
* **db:** delete a document's labels when a takedown removes it ([#123](https://github.com/superdoc/docx-corpus/issues/123)) ([cf844cf](https://github.com/superdoc/docx-corpus/commit/cf844cf4de4c72f4f23b19192dcff72c7eec0068))
* **lint:** fail the gate on comments in .astro templates ([#99](https://github.com/superdoc/docx-corpus/issues/99)) ([505bd92](https://github.com/superdoc/docx-corpus/commit/505bd9230def5a770c91eb9d1059e7dd00c63594))
* **ml:** refuse non-test databases in the classify tests ([#100](https://github.com/superdoc/docx-corpus/issues/100)) ([ee60b40](https://github.com/superdoc/docx-corpus/commit/ee60b40ab53223933817003867333cbe7ce9dc7c))
* **ml:** sample and evaluate only published documents ([#93](https://github.com/superdoc/docx-corpus/issues/93)) ([b3a7ed7](https://github.com/superdoc/docx-corpus/commit/b3a7ed749031d6dc2ddf5c995a990eeacd7ccdd3))
* **scraper:** fetch Common Crawl's shard lists one at a time and cache them ([#136](https://github.com/superdoc/docx-corpus/issues/136)) ([f053c71](https://github.com/superdoc/docx-corpus/commit/f053c7135797c56802ea6adc13e5752d1a34d966))
* **scraper:** reject truncated and corrupt ZIPs before storing them ([#82](https://github.com/superdoc/docx-corpus/issues/82)) ([30ffc47](https://github.com/superdoc/docx-corpus/commit/30ffc470f87a7438811c12824aa61341d0ba0061))
* **scraper:** retry only retryable failures with --retry-failed ([#84](https://github.com/superdoc/docx-corpus/issues/84)) ([d1edc0a](https://github.com/superdoc/docx-corpus/commit/d1edc0aab08b67a269dc8a0efa55fde6e3028a35))
* **scraper:** slow down on Common Crawl 403/429/503 over HTTPS ([#135](https://github.com/superdoc/docx-corpus/issues/135)) ([4b3be4a](https://github.com/superdoc/docx-corpus/commit/4b3be4ae681a36c6771b2161a95f17845bd19154))
* **scraper:** stop the scrape on credentials AWS or R2 refuses ([#83](https://github.com/superdoc/docx-corpus/issues/83)) ([a382b6f](https://github.com/superdoc/docx-corpus/commit/a382b6fa82cc81dffe87320d73be89df2e29bc98))


### Performance Improvements

* **db:** drop idx_documents_doc_type, which idx_documents_type_topic covers ([#96](https://github.com/superdoc/docx-corpus/issues/96)) ([6aa8633](https://github.com/superdoc/docx-corpus/commit/6aa8633db61eb346094e857c9f70b79b40ccd212))
