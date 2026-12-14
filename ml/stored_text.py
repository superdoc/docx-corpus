"""
Read the extracted text of private documents from the corpus bucket through
the S3 API.

A document with documents.visibility = 'private' (migration 026) is kept only
under the bucket's private/ prefix, which is listed and served nowhere, so its
text is at private/extracted/{id}.txt (documentKeys in
packages/shared/src/storage/keys.ts) and has no public URL.

Only GetObject is called, so a read-only token is enough.
"""

import os
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

DEFAULT_BUCKET = "docx-corpus"
PRIVATE_PREFIX = "private/"
MISSING_CODES = {"NoSuchKey", "404"}


def private_text_key(doc_id: str) -> str:
    return f"{PRIVATE_PREFIX}extracted/{doc_id}.txt"


class TextNotFound(Exception):
    pass


class PrivateTextStore:
    def __init__(self, client: Any, bucket: str):
        self.client = client
        self.bucket = bucket

    @classmethod
    def from_env(cls, max_connections: int = 50) -> "PrivateTextStore":
        """A store for R2_BUCKET_NAME at the account's R2 endpoint, or at R2_ENDPOINT
        (an S3-compatible store such as local MinIO) when it is set."""
        account = os.getenv("CLOUDFLARE_ACCOUNT_ID")
        endpoint = os.getenv("R2_ENDPOINT") or (
            f"https://{account}.r2.cloudflarestorage.com" if account else None
        )
        access_key = os.getenv("R2_ACCESS_KEY_ID")
        secret_key = os.getenv("R2_SECRET_ACCESS_KEY")
        missing = [
            name
            for name, value in [
                ("CLOUDFLARE_ACCOUNT_ID or R2_ENDPOINT", endpoint),
                ("R2_ACCESS_KEY_ID", access_key),
                ("R2_SECRET_ACCESS_KEY", secret_key),
            ]
            if not value
        ]
        if missing:
            raise ValueError(f"reading private documents' text needs {', '.join(missing)}")
        client = boto3.client(
            "s3",
            endpoint_url=endpoint,
            aws_access_key_id=access_key,
            aws_secret_access_key=secret_key,
            region_name="auto",
            config=Config(
                s3={"addressing_style": "path"},
                max_pool_connections=max_connections,
                connect_timeout=15,
                read_timeout=15,
                retries={"max_attempts": 3, "mode": "standard"},
            ),
        )
        return cls(client, os.getenv("R2_BUCKET_NAME") or DEFAULT_BUCKET)

    def read_text(self, doc_id: str, max_chars: int) -> str:
        """The first max_chars characters of a private document's text. Raises
        TextNotFound when there is none, and any other failure as it is."""
        key = private_text_key(doc_id)
        try:
            response = self.client.get_object(Bucket=self.bucket, Key=key)
        except ClientError as e:
            if e.response.get("Error", {}).get("Code") in MISSING_CODES:
                raise TextNotFound(f"no text at {key}") from None
            raise
        return response["Body"].read().decode("utf-8")[:max_chars]

    def fetch_texts(
        self, doc_ids: list[str], max_chars: int = 2000, max_workers: int = 20
    ) -> tuple[dict[str, str], dict[str, str]]:
        """Read text for private documents in parallel: texts by id, and why each
        other id failed. Empty text is a failure."""
        texts: dict[str, str] = {}
        errors: dict[str, str] = {}

        def read_one(doc_id: str) -> tuple[str, str | None, str]:
            try:
                text = self.read_text(doc_id, max_chars)
            except Exception as e:
                return doc_id, None, f"{type(e).__name__}: {e}"
            return doc_id, text or None, "extracted text is empty"

        with ThreadPoolExecutor(max_workers=max_workers) as executor:
            for doc_id, text, error in executor.map(read_one, doc_ids):
                if text:
                    texts[doc_id] = text
                else:
                    errors[doc_id] = error
        return texts, errors


Texts = tuple[dict[str, str], dict[str, str]]


def fetch_by_visibility(
    docs: list[tuple[str, str]],
    max_chars: int,
    fetch_public: Callable[[list[str], int], Texts],
    private_store: PrivateTextStore | None,
    max_workers: int = 20,
) -> Texts:
    """Texts and errors by document id for (id, visibility) pairs: a private
    document's from private_store, any other's with fetch_public."""
    public_ids = [doc_id for doc_id, visibility in docs if visibility != "private"]
    private_ids = [doc_id for doc_id, visibility in docs if visibility == "private"]
    texts, errors = fetch_public(public_ids, max_chars) if public_ids else ({}, {})
    if private_ids:
        if private_store is None:
            raise ValueError("private documents need a PrivateTextStore")
        private_texts, private_errors = private_store.fetch_texts(
            private_ids, max_chars, max_workers
        )
        texts.update(private_texts)
        errors.update(private_errors)
    return texts, errors
