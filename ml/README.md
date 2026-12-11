# ML

The classification pipeline and the Hugging Face export, in one uv project pinned to Python 3.11.

## Classification

Labels each document with a type (10 classes) and a topic (9 classes). An LLM labels a small sample, a classifier is trained on it, and the classifier labels the whole corpus. See [`taxonomy.json`](taxonomy.json) for the classes.

### Setup

Requires [uv](https://docs.astral.sh/uv/). Run the scripts with `uv run` from this directory; uv installs the locked dependencies, including every dependency group, on first run. On Linux, torch comes from the CPU-only index.

```bash
uv run python sample.py --help
```

The scripts read `DATABASE_URL` from the project root `.env` unless it's already set, so `secretspec run --profile production -- uv run python classify.py --models-dir ./models --dry-run` reads production without writing to it. `label.py` also needs `ANTHROPIC_API_KEY` in your shell.

These scripts used to live in `scripts/classification/`. If a checkout still has trained models or JSONL files there, move them here from the repository root, because `corpus classify` now looks for `./models` in `ml/`. The first command only works while `ml/models` doesn't exist; otherwise `mv` nests the old checkpoints in `ml/models/models`. If both exist, keep the old ones where they are and pass their absolute path with `corpus classify --models-dir`. `mv -n` skips any JSONL file that already exists in `ml/`:

```bash
test ! -e ml/models && mv scripts/classification/models ml/models
mv -n scripts/classification/*.jsonl ml/
```

### Steps

```bash
# 1. Sample documents, stratified by language, length, and source domain (same --seed, same sample)
uv run python sample.py --total 3500 --output sampled_docs.jsonl

# 2. Label the sample with Claude (safe to stop and resume)
uv run python label.py --input sampled_docs.jsonl --output labeled_docs.jsonl

# 3. Train the type and topic classifiers (xlm-roberta-base)
uv run python train.py --input labeled_docs.jsonl --output-dir ./models

# 4. Classify the corpus and write labels to Postgres
uv run python classify.py --models-dir ./models

# 5. Check label quality or the corpus distribution
uv run python evaluate.py labels --input labeled_docs.jsonl
uv run python evaluate.py corpus
```

`label.py` writes responses that are not a valid label (unparsable, or a type or topic outside the taxonomy) to `labeled_docs.failures.jsonl` instead of the output, and labels those documents again on the next run. `train.py` and `evaluate.py` skip failure records, including the `general`/`general` placeholders with confidence 0.0 that older versions wrote to the output.

`classify.py` classifies extracted documents with at least `--min-words` words (default 10) or 5 characters per required word, so text written without spaces, such as Chinese, still counts. It exits 1 when any document's text can't be fetched, printing the count and a few examples. `corpus status` reports unclassified documents with no words as "no text" and those with fewer words and characters as "too short".

Tests for label response handling: `python3 -I test_label_records.py`.

`bun run corpus classify` from the repo root runs step 4.

### Modal (cloud GPUs)

`train.py` and `classify.py` accept `--modal`; `classify.py` also takes `--workers`. Set up Modal once:

```bash
uv run modal setup
modal secret create docx-db DATABASE_URL="postgres://..."
```

Models are stored in the Modal volume `classifier-models`.

## Hugging Face export

`export-hf.py` writes the classified documents' metadata to a Parquet file and, with `--push`, uploads it to the Hugging Face dataset. It needs only the project's base dependencies. Run it with `bun run corpus export` from the repo root, or with `uv run --no-default-groups export-hf.py` from this directory.

The dataset card it uploads takes its document and language counts, size category, and citation year from that export. Tests for the card: `uv run python -I test_export_hf.py`.
