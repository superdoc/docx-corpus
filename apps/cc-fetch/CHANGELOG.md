# Changelog

## [0.1.1](https://github.com/superdoc/docx-corpus/compare/cc-fetch-v0.1.0...cc-fetch-v0.1.1) (2026-12-13)


### Bug Fixes

* **scraper:** reject truncated and corrupt ZIPs before storing them ([#82](https://github.com/superdoc/docx-corpus/issues/82)) ([30ffc47](https://github.com/superdoc/docx-corpus/commit/30ffc470f87a7438811c12824aa61341d0ba0061))
* **scraper:** stop the scrape on credentials AWS or R2 refuses ([#83](https://github.com/superdoc/docx-corpus/issues/83)) ([a382b6f](https://github.com/superdoc/docx-corpus/commit/a382b6fa82cc81dffe87320d73be89df2e29bc98))

## 0.1.0 (2026-12-12)


### Features

* **cc-fetch:** download WARC records through a Lambda in us-east-1 ([#56](https://github.com/superdoc/docx-corpus/issues/56)) ([e7138a0](https://github.com/superdoc/docx-corpus/commit/e7138a0f79d5072e00dd89e23f1c3528815ed430))


### Bug Fixes

* **release:** release only the two Lambdas, starting cc-fetch at 0.1.0 ([#74](https://github.com/superdoc/docx-corpus/issues/74)) ([8dca23b](https://github.com/superdoc/docx-corpus/commit/8dca23b3f2da2e0ff7ebfe94eb90ace5148ada00))
* **scraper:** fail the scrape before publishing after storage errors ([#69](https://github.com/superdoc/docx-corpus/issues/69)) ([b5c9057](https://github.com/superdoc/docx-corpus/commit/b5c9057d3d5976fdedc95853b4849db903e8aaf6))
