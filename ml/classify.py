#!/usr/bin/env python3
"""
Apply trained classifiers to the full corpus.

Loads the trained models and classifies all unclassified documents, public
and private. Fetches a public document's text from its public URL and a
private document's from the R2 bucket (ml/stored_text.py), runs inference,
records every label in labels and makes it the document's current label in
documents (ml/label_store.py). A private document's label is never published:
the published sets (ml/document_sets.py) hold only public documents.
Supports resume — already-classified documents are skipped.

Reading private text needs CLOUDFLARE_ACCOUNT_ID, R2_ACCESS_KEY_ID and
R2_SECRET_ACCESS_KEY, read-only on the bucket; --modal runs take them from the
docx-r2-read Modal secret.

Usage:
    # Local classification
    python classify.py --models-dir ./models
    python classify.py --models-dir ./models --batch-size 256 --languages en,ru

    # Cloud classification on Modal (parallel GPU workers)
    python classify.py --models-dir ./models --modal
    python classify.py --models-dir ./models --modal --workers 20 --gpu a10g
"""

import argparse
import json
import math
import os
import sys
import time

import torch
from tqdm import tqdm
from transformers import AutoModelForSequenceClassification, AutoTokenizer

from common import (
    fetch_texts,
    get_db_connection,
    save_labels_to_db,
)
from label_store import COMPAT_TAXONOMY_VERSION, Labeler, sha256_json
from stored_text import PrivateTextStore, fetch_by_visibility

DEFAULT_BATCH_SIZE = 128
DEFAULT_MAX_LENGTH = 512
DEFAULT_MAX_CHARS = 2000
# Shorter documents, such as image-only files, stay unclassified.
DEFAULT_MIN_WORDS = 10
# word_count splits on whitespace, so text written without spaces (Chinese,
# Japanese, Thai) has few words. A document with CHARS_PER_WORD characters
# for each required word is long enough too.
CHARS_PER_WORD = 5
ERROR_EXAMPLES = 5

# Documents still waiting for a classifier label, with {min_words} and
# {min_chars} filled in by pending_where. `corpus status` and `corpus classify`
# count pending documents with classificationPendingWhere in
# packages/shared/src/db.ts; apps/cli/src/classification.test.ts keeps them,
# DEFAULT_MIN_WORDS and CHARS_PER_WORD equal. Private documents are pending
# too: their labels are recorded but never published.
PENDING_WHERE = """
    status = 'uploaded'
    AND extracted_at IS NOT NULL
    AND extraction_error IS NULL
    AND word_count > 0
    AND (word_count >= {min_words} OR COALESCE(char_count, 0) >= {min_chars})
    AND classification_model IS NULL
"""


# ---------------------------------------------------------------------------
# Shared helpers
# ---------------------------------------------------------------------------


def _classification_model_name(base_model: str | None, taxonomy_version: str | None) -> str:
    """Derive the `classification_model` column value from training metadata.

    `base_model` is the HuggingFace model id used for fine-tuning (e.g.
    "xlm-roberta-base"). `taxonomy_version` is the taxonomy revision the
    classifier was trained against (e.g. "v2"). The HF org/name slash is
    flattened so the value is safe for a single-token text column.
    """
    base = (base_model or "unknown").replace("/", "-")
    version = taxonomy_version or "v0"
    return f"{base}-{version}"


def classifier_labeler(train_config: dict, max_length: int, max_chars: int) -> Labeler:
    """The labeler of the classifiers trained with train_config. A retrained
    model keeps its name; its training_config_sha256 tells it apart."""
    if not train_config:
        return Labeler("unknown", COMPAT_TAXONOMY_VERSION, f"first_{max_chars}_chars")
    return Labeler(
        name=_classification_model_name(
            train_config.get("base_model"), train_config.get("taxonomy_version")
        ),
        taxonomy_version=train_config.get("taxonomy_version") or COMPAT_TAXONOMY_VERSION,
        input_view=f"first_{max_chars}_chars",
        config={
            "max_length": max_length,
            "max_chars": max_chars,
            "training_config_sha256": sha256_json(train_config),
        },
    )


def check_taxonomy(labeler: Labeler) -> None:
    """Exit unless labeler's labels fit documents' label columns."""
    if labeler.taxonomy_version != COMPAT_TAXONOMY_VERSION:
        print(
            f"ERROR: the models were trained on taxonomy {labeler.taxonomy_version}, but"
            f" documents' label columns hold taxonomy {COMPAT_TAXONOMY_VERSION}"
        )
        sys.exit(1)


def load_classifier(model_dir: str, device: torch.device):
    """Load a trained classifier and tokenizer."""
    tokenizer = AutoTokenizer.from_pretrained(model_dir)
    model = AutoModelForSequenceClassification.from_pretrained(model_dir)
    model.to(device)
    model.eval()
    return tokenizer, model


def positive_int(value: str) -> int:
    n = int(value)
    if n < 1:
        raise argparse.ArgumentTypeError(f"must be a positive integer, got {value}")
    return n


def pending_where(min_words: int) -> str:
    """PENDING_WHERE for documents with at least `min_words` words or
    `min_words` * CHARS_PER_WORD characters."""
    if not isinstance(min_words, int) or min_words < 1:
        raise ValueError(f"min_words must be a positive integer, got {min_words!r}")
    return PENDING_WHERE.format(min_words=min_words, min_chars=min_words * CHARS_PER_WORD)


def too_short_where(min_words: int) -> str:
    """Documents PENDING_WHERE leaves out only for having too few words and characters."""
    return pending_where(min_words).replace("AND (word_count >=", "AND NOT (word_count >=")


def unclassified_query(
    columns: str,
    languages: list[str] | None,
    limit: int | None,
    min_words: int = DEFAULT_MIN_WORDS,
) -> tuple[str, list]:
    """Build the query selecting pending documents."""
    query = f"SELECT {columns} FROM documents WHERE {pending_where(min_words)}"
    params: list = []
    if languages:
        placeholders = ",".join(["%s"] * len(languages))
        query += f" AND language IN ({placeholders})"
        params.extend(languages)
    query += " ORDER BY random()"
    if limit:
        query += " LIMIT %s"
        params.append(limit)
    return query, params


def get_unclassified_documents(
    languages: list[str] | None = None,
    limit: int | None = None,
    min_words: int = DEFAULT_MIN_WORDS,
) -> list[dict]:
    """Fetch documents that haven't been classified yet."""
    conn = get_db_connection()
    try:
        with conn.cursor() as cur:
            cur.execute(
                *unclassified_query(
                    "id, source_url, original_filename, word_count, language, visibility,"
                    " extracted_text_sha256",
                    languages,
                    limit,
                    min_words,
                )
            )
            return [
                {
                    "id": r[0],
                    "source_url": r[1],
                    "original_filename": r[2],
                    "word_count": r[3],
                    "language": r[4],
                    "visibility": r[5],
                    "text_sha256": r[6],
                }
                for r in cur.fetchall()
            ]
    finally:
        conn.close()


# Every stored document, public and private, as classification covers both.
STORED = "status = 'uploaded'"


def get_classification_stats(min_words: int = DEFAULT_MIN_WORDS) -> dict:
    """Get current classification progress."""
    conn = get_db_connection()
    try:
        with conn.cursor() as cur:
            cur.execute(f"""
                SELECT
                    COUNT(*) FILTER (WHERE {STORED})::int as total,
                    COUNT(*) FILTER (
                        WHERE {STORED} AND classification_model IS NOT NULL
                    )::int as classified,
                    COUNT(*) FILTER (WHERE {pending_where(min_words)})::int as remaining,
                    COUNT(*) FILTER (WHERE {too_short_where(min_words)})::int as too_short
                FROM documents
            """)
            row = cur.fetchone()
            assert row is not None
            return {
                "total": row[0],
                "classified": row[1],
                "remaining": row[2],
                "too_short": row[3],
            }
    finally:
        conn.close()


def exit_on_errors(total_errors: int, examples: list[str]) -> None:
    """Print how many documents failed, with a few examples, and exit 1 if any did."""
    if not total_errors:
        return
    print(f"\nERROR: {total_errors:,} documents could not be classified. Examples:")
    for example in examples[:ERROR_EXAMPLES]:
        print(f"  {example}")
    sys.exit(1)


@torch.no_grad()
def classify_batch(
    texts: list[str],
    tokenizer,
    model,
    max_length: int,
    device: torch.device,
) -> list[tuple[str, float]]:
    """Classify a batch of texts. Returns list of (label, confidence)."""
    inputs = tokenizer(
        texts,
        truncation=True,
        max_length=max_length,
        padding=True,
        return_tensors="pt",
    ).to(device)
    outputs = model(**inputs)
    probs = torch.softmax(outputs.logits, dim=-1)
    confidences, pred_ids = torch.max(probs, dim=-1)
    return [
        (model.config.id2label[int(pid)], float(conf))
        for pid, conf in zip(pred_ids.cpu().numpy(), confidences.cpu().numpy(), strict=True)
    ]


def fetch_batch_texts(
    docs: list[dict], max_chars: int, private_store: PrivateTextStore | None
) -> tuple[dict[str, str], dict[str, str]]:
    """Texts by document id and errors by document id: public documents' from
    their public URL, private documents' from private_store."""
    return fetch_by_visibility(
        [(d["id"], d["visibility"], d.get("text_sha256")) for d in docs],
        max_chars,
        lambda ids, mc: fetch_texts(ids, max_chars=mc),
        private_store,
    )


def process_batch(
    docs,
    private_store: PrivateTextStore | None,
    type_tokenizer,
    type_model,
    topic_tokenizer,
    topic_model,
    max_length,
    max_chars,
    device,
) -> tuple[list[dict], dict[str, str]]:
    """Process a batch: fetch texts and classify; returns labels and errors by document id."""
    texts, errors = fetch_batch_texts(docs, max_chars, private_store)
    valid_docs = []
    valid_texts = []
    for doc in docs:
        text = texts.get(doc["id"])
        if text:
            valid_docs.append(doc)
            valid_texts.append(text)
        elif text is not None:
            errors[doc["id"]] = "extracted text is empty"
    if not valid_texts:
        return [], errors
    type_results = classify_batch(valid_texts, type_tokenizer, type_model, max_length, device)
    topic_results = classify_batch(valid_texts, topic_tokenizer, topic_model, max_length, device)
    labels = [
        {
            "id": doc["id"],
            "document_type": dt,
            "document_topic": tp,
            "type_confidence": tc,
            "topic_confidence": tpc,
            "confidence": min(tc, tpc),
        }
        for doc, (dt, tc), (tp, tpc) in zip(valid_docs, type_results, topic_results, strict=True)
    ]
    return labels, errors


# ---------------------------------------------------------------------------
# Local classification
# ---------------------------------------------------------------------------


def run_local(args):
    """Classify documents locally using available device."""
    type_model_dir = os.path.join(args.models_dir, "document_type", "best")
    topic_model_dir = os.path.join(args.models_dir, "topic", "best")
    for d in [type_model_dir, topic_model_dir]:
        if not os.path.exists(d):
            print(f"ERROR: Model directory not found: {d}")
            sys.exit(1)

    config_path = os.path.join(args.models_dir, "training_config.json")
    train_config = {}
    if os.path.exists(config_path):
        with open(config_path) as f:
            train_config = json.load(f)
    labeler = classifier_labeler(train_config, args.max_length, args.max_chars)
    check_taxonomy(labeler)

    if torch.cuda.is_available():
        device = torch.device("cuda")
    elif hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
        device = torch.device("mps")
    else:
        device = torch.device("cpu")
    print(f"Device: {device}")

    print(f"\nLoading document_type model from {type_model_dir}...")
    type_tokenizer, type_model = load_classifier(type_model_dir, device)
    print(f"Loading topic model from {topic_model_dir}...")
    topic_tokenizer, topic_model = load_classifier(topic_model_dir, device)

    stats = get_classification_stats(args.min_words)
    print(
        f"\nCorpus: {stats['total']:,} total, "
        f"{stats['classified']:,} classified, {stats['remaining']:,} remaining, "
        f"{stats['too_short']:,} skipped with under {args.min_words} words "
        f"and {args.min_words * CHARS_PER_WORD} characters"
    )

    languages = [code.strip() for code in args.languages.split(",")] if args.languages else None
    docs = get_unclassified_documents(
        languages=languages, limit=args.limit, min_words=args.min_words
    )
    print(f"Found {len(docs):,} documents to classify")
    if not docs:
        print("Nothing to classify!")
        return
    private_count = sum(1 for d in docs if d["visibility"] == "private")
    private_store = None
    if private_count:
        print(f"  {private_count:,} of them private, read from R2")
        try:
            private_store = PrivateTextStore.from_env()
        except ValueError as e:
            print(f"ERROR: {e}")
            sys.exit(1)
    if args.dry_run:
        print("  (DRY RUN — will not write to database)")

    total_classified = 0
    total_errors = 0
    error_examples: list[str] = []
    start_time = time.time()
    fetch_batch_size = min(args.batch_size, 100)
    pbar = tqdm(total=len(docs), desc="Classifying", unit="doc")

    for i in range(0, len(docs), fetch_batch_size):
        batch_docs = docs[i : i + fetch_batch_size]
        labels, errors = process_batch(
            batch_docs,
            private_store,
            type_tokenizer,
            type_model,
            topic_tokenizer,
            topic_model,
            args.max_length,
            args.max_chars,
            device,
        )
        if labels and not args.dry_run:
            total_classified += save_labels_to_db(labels, labeler, batch_size=args.db_batch_size)
        else:
            total_classified += len(labels)
        total_errors += len(errors)
        error_examples.extend(f"{doc_id}: {error}" for doc_id, error in errors.items())
        del error_examples[ERROR_EXAMPLES:]
        pbar.update(len(batch_docs))
        elapsed = time.time() - start_time
        rate = total_classified / elapsed if elapsed > 0 else 0
        pbar.set_postfix_str(f"{rate:.0f} docs/s, {total_errors} errors")
    pbar.close()

    elapsed = time.time() - start_time
    rate = total_classified / elapsed if elapsed > 0 else 0
    print(f"\n{'=' * 60}")
    print("Classification Complete")
    print(f"{'=' * 60}")
    print(f"  Classified: {total_classified:,}, Errors: {total_errors:,}")
    print(f"  Time: {elapsed:.1f}s ({rate:.0f} docs/s)")
    if not args.dry_run:
        final = get_classification_stats(args.min_words)
        print(f"  DB classified: {final['classified']:,}, remaining: {final['remaining']:,}")
    if args.dry_run:
        print("  (DRY RUN — no changes written)")
    exit_on_errors(total_errors, error_examples)


# ---------------------------------------------------------------------------
# Modal cloud classification (parallel workers)
# ---------------------------------------------------------------------------


def run_modal(args):
    """Classify on Modal with parallel GPU workers."""
    import modal

    app = modal.App("docx-classifier-inference")
    inference_image = (
        modal.Image.debian_slim(python_version="3.11")
        .pip_install("torch", "transformers", "numpy", "psycopg2-binary", "boto3")
        .add_local_python_source("label_store", "stored_text")
    )
    model_volume = modal.Volume.from_name("classifier-models")
    db_secret = modal.Secret.from_name("docx-db")
    # Read-only on the bucket, for private documents' text.
    r2_secret = modal.Secret.from_name("docx-r2-read")

    gpu_map = {"t4": "T4", "a10g": "a10g", "l4": "l4", "a100": "a100"}
    gpu = gpu_map.get(args.gpu.lower(), args.gpu)

    @app.function(
        image=inference_image, timeout=300, secrets=[db_secret, r2_secret], serialized=True
    )
    def fetch_unclassified_ids(query: str, params: list) -> list[tuple[str, str, str | None]]:
        import os

        import psycopg2

        import stored_text

        conn = psycopg2.connect(os.environ["DATABASE_URL"])
        try:
            with conn.cursor() as cur:
                cur.execute(query, params)
                docs = [(r[0], r[1], r[2]) for r in cur.fetchall()]
        finally:
            conn.close()
        if any(visibility == "private" for _, visibility, _ in docs):
            # Fail before any worker writes a label if the secret is incomplete.
            stored_text.PrivateTextStore.from_env()
        return docs

    @app.function(
        image=inference_image,
        gpu=gpu,
        timeout=7200,
        volumes={"/models": model_volume},
        secrets=[db_secret, r2_secret],
        serialized=True,
    )
    def classify_chunk(
        docs: list[tuple[str, str, str | None]],
        worker_id: int,
        total_workers: int,
        max_length: int,
        max_chars: int,
        dry_run: bool,
    ) -> dict:
        import os
        import time
        import urllib.request
        from concurrent.futures import ThreadPoolExecutor

        import psycopg2
        import torch
        from transformers import AutoModelForSequenceClassification, AutoTokenizer

        import label_store
        import stored_text

        doc_of = {doc[0]: doc for doc in docs}
        doc_ids = [did for did, _, _ in docs]
        private_store = (
            stored_text.PrivateTextStore.from_env(max_connections=50)
            if any(visibility == "private" for _, visibility, _ in docs)
            else None
        )

        TEXT_BASE_URL = "https://docxcorp.us/extracted"

        def fetch_text(did, mc=2000):
            url = f"{TEXT_BASE_URL}/{did}.txt"
            try:
                req = urllib.request.Request(url, headers={"User-Agent": "docx-classifier/2.0"})
                with urllib.request.urlopen(req, timeout=15) as r:
                    text = r.read().decode("utf-8")[:mc]
                return text, None if text else "extracted text is empty"
            except Exception as e:
                return "", f"{url}: {type(e).__name__}: {e}"

        def fetch_parallel(ids, mc):
            res, errs = {}, {}
            with ThreadPoolExecutor(max_workers=50) as ex:
                for did, (txt, err) in ex.map(lambda d: (d, fetch_text(d, mc)), ids):
                    if err:
                        errs[did] = err
                    else:
                        res[did] = txt
            return res, errs

        def save_batch(labels, labeler):
            conn = psycopg2.connect(os.environ["DATABASE_URL"])
            try:
                with conn.cursor() as cur:
                    written = label_store.write_labels(cur, labeler, labels, current=True)
                conn.commit()
                return written
            finally:
                conn.close()

        model_volume.reload()
        device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
        gpu_name = torch.cuda.get_device_name(0) if torch.cuda.is_available() else "cpu"
        print(f"[Worker {worker_id}/{total_workers}] {len(doc_ids):,} docs, device={gpu_name}")

        cfg_path = "/models/training_config.json"
        cfg = {}
        if os.path.exists(cfg_path):
            with open(cfg_path) as f:
                cfg = json.load(f)
        labeler = classifier_labeler(cfg, max_length, max_chars)
        if labeler.taxonomy_version != label_store.COMPAT_TAXONOMY_VERSION:
            raise ValueError(f"the models were trained on taxonomy {labeler.taxonomy_version}")

        type_tok = AutoTokenizer.from_pretrained("/models/document_type/best")
        type_mdl = (
            AutoModelForSequenceClassification.from_pretrained("/models/document_type/best")
            .to(device)
            .eval()
        )
        topic_tok = AutoTokenizer.from_pretrained("/models/topic/best")
        topic_mdl = (
            AutoModelForSequenceClassification.from_pretrained("/models/topic/best")
            .to(device)
            .eval()
        )

        @torch.no_grad()
        def infer(texts, tok, mdl):
            inp = tok(
                texts, truncation=True, max_length=max_length, padding=True, return_tensors="pt"
            ).to(device)
            probs = torch.softmax(mdl(**inp).logits, dim=-1)
            confs, preds = torch.max(probs, dim=-1)
            return [
                (mdl.config.id2label[int(p)], float(c))
                for p, c in zip(preds.cpu().numpy(), confs.cpu().numpy(), strict=True)
            ]

        total_classified = 0
        total_errors = 0
        error_examples: list[str] = []
        start = time.time()

        for i in range(0, len(doc_ids), 100):
            batch = doc_ids[i : i + 100]
            texts, errs = stored_text.fetch_by_visibility(
                [doc_of[did] for did in batch],
                max_chars,
                fetch_parallel,
                private_store,
                max_workers=50,
            )
            total_errors += len(errs)
            error_examples.extend(f"{did}: {err}" for did, err in errs.items())
            del error_examples[ERROR_EXAMPLES:]
            valid = [(did, texts[did]) for did in batch if did in texts]
            if not valid:
                continue
            vids, vtxts = zip(*valid, strict=True)
            vtxts = list(vtxts)
            tr = infer(vtxts, type_tok, type_mdl)
            tpr = infer(vtxts, topic_tok, topic_mdl)
            labels = [
                {
                    "id": did,
                    "document_type": dt,
                    "document_topic": tp,
                    "type_confidence": tc,
                    "topic_confidence": tpc,
                    "confidence": min(tc, tpc),
                }
                for did, (dt, tc), (tp, tpc) in zip(vids, tr, tpr, strict=True)
            ]
            if labels and not dry_run:
                total_classified += save_batch(labels, labeler)
            else:
                total_classified += len(labels)
            if (i // 100) % 10 == 0:
                elapsed = time.time() - start
                rate = total_classified / elapsed if elapsed > 0 else 0
                pct = (i + len(batch)) / len(doc_ids) * 100
                print(
                    f"  [Worker {worker_id}] [{pct:5.1f}%] {total_classified:,} done,"
                    f" {rate:.0f} docs/s"
                )

        elapsed = time.time() - start
        rate = total_classified / elapsed if elapsed > 0 else 0
        print(
            f"  [Worker {worker_id}] DONE — {total_classified:,} in {elapsed:.0f}s"
            f" ({rate:.0f} docs/s)"
        )
        return {
            "worker_id": worker_id,
            "classified": total_classified,
            "errors": total_errors,
            "error_examples": error_examples,
            "elapsed_seconds": round(elapsed, 1),
            "docs_per_second": round(rate, 1),
        }

    languages = [code.strip() for code in args.languages.split(",")] if args.languages else None
    n_workers = args.workers

    print(f"Modal parallel classification ({gpu} GPU, {n_workers} workers)")
    if args.dry_run:
        print("  DRY RUN mode")
    print()

    with app.run():
        print("Fetching unclassified document IDs...")
        query, params = unclassified_query(
            "id, visibility, extracted_text_sha256", languages, args.limit, args.min_words
        )
        all_ids = fetch_unclassified_ids.remote(query=query, params=params)
        print(f"  Found {len(all_ids):,} documents to classify")
        private_count = sum(1 for _, visibility, _ in all_ids if visibility == "private")
        if private_count:
            print(f"  {private_count:,} of them private, read from R2")
        if not all_ids:
            print("Nothing to classify!")
            return

        n_workers = min(n_workers, len(all_ids))
        chunk_size = math.ceil(len(all_ids) / n_workers)
        chunks = [all_ids[i : i + chunk_size] for i in range(0, len(all_ids), chunk_size)]
        print(f"  Split into {len(chunks)} chunks of ~{chunk_size:,} docs")
        print(f"  Estimated: ~{len(all_ids) / (n_workers * 8) / 60:.0f} minutes\n")

        results = list(
            classify_chunk.map(
                chunks,
                [i for i in range(len(chunks))],
                [len(chunks)] * len(chunks),
                [args.max_length] * len(chunks),
                [args.max_chars] * len(chunks),
                [args.dry_run] * len(chunks),
            )
        )

        total_classified = sum(r["classified"] for r in results)
        total_errors = sum(r["errors"] for r in results)
        max_elapsed = max(r["elapsed_seconds"] for r in results)
        agg_rate = total_classified / max_elapsed if max_elapsed > 0 else 0

        print(f"\n{'=' * 60}")
        print("Classification Complete")
        print(f"{'=' * 60}")
        print(f"  Workers: {len(results)}")
        print(f"  Classified: {total_classified:,}, Errors: {total_errors:,}")
        print(f"  Wall time: {max_elapsed:.0f}s ({max_elapsed / 60:.1f} min)")
        print(f"  Aggregate: {agg_rate:.0f} docs/s")
        if args.dry_run:
            print("  (DRY RUN — no changes written)")
        exit_on_errors(total_errors, [e for r in results for e in r["error_examples"]])


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def main():
    parser = argparse.ArgumentParser(description="Classify corpus with trained models")
    parser.add_argument("--models-dir", type=str, required=True)
    parser.add_argument("--batch-size", type=int, default=DEFAULT_BATCH_SIZE)
    parser.add_argument("--max-length", type=int, default=DEFAULT_MAX_LENGTH)
    parser.add_argument("--max-chars", type=int, default=DEFAULT_MAX_CHARS)
    parser.add_argument("--languages", type=str, default=None)
    parser.add_argument("--limit", type=positive_int, default=None)
    parser.add_argument(
        "--min-words",
        type=positive_int,
        default=DEFAULT_MIN_WORDS,
        help=(
            f"Leave documents with fewer words and fewer than {CHARS_PER_WORD} characters "
            f"per word unclassified (default: {DEFAULT_MIN_WORDS})"
        ),
    )
    parser.add_argument("--db-batch-size", type=int, default=500)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--modal", action="store_true", help="Run on Modal cloud GPUs")
    parser.add_argument(
        "--workers", type=int, default=20, help="Modal parallel workers (default: 20)"
    )
    parser.add_argument("--gpu", type=str, default="T4", help="Modal GPU type: T4, a10g, l4, a100")
    args = parser.parse_args()

    if args.modal:
        run_modal(args)
    else:
        run_local(args)


if __name__ == "__main__":
    main()
