"""
Read documents' extracted text from the corpus bucket through the S3 API.

A published document's text is at extracted/{id}.txt. A document whose license
only lets the corpus keep it privately (documents.visibility = 'private',
migration 026) has its text at private/extracted/{id}.txt, a key that is never
served, and private keys need a SHA-256 id.

A read tries the public key first and the private key only for SHA-256 ids,
whatever documents.visibility says: text can still be under the public key
when a document turns private, and both copies exist while one is promoted.

Only GetObject is called, so a read-only token is enough.
"""

import os
import re
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

DEFAULT_BUCKET = "docx-corpus"
SHA256 = re.compile(r"[0-9a-f]{64}")
MISSING_CODES = {"NoSuchKey", "404"}


def is_sha256(doc_id: str) -> bool:
    return SHA256.fullmatch(doc_id) is not None


def extracted_text_key(doc_id: str) -> str:
    return f"extracted/{doc_id}.txt"


def private_extracted_text_key(doc_id: str) -> str:
    if not is_sha256(doc_id):
        raise ValueError(f"a private key needs a SHA-256 id, not {doc_id}")
    return f"private/extracted/{doc_id}.txt"


def text_keys(doc_id: str) -> list[str]:
    """The keys a document's text may be at, in the order to try them."""
    keys = [extracted_text_key(doc_id)]
    if is_sha256(doc_id):
        keys.append(private_extracted_text_key(doc_id))
    return keys


class TextNotFound(Exception):
    pass


class TextStore:
    def __init__(self, client: Any, bucket: str):
        self.client = client
        self.bucket = bucket

    @classmethod
    def from_env(cls, max_connections: int = 50) -> "TextStore":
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
            raise ValueError(f"reading extracted text from R2 needs {', '.join(missing)}")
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
        """The first max_chars characters of a document's text. Raises TextNotFound
        when it is at none of text_keys, and any other failure as it is."""
        keys = text_keys(doc_id)
        for key in keys:
            try:
                response = self.client.get_object(Bucket=self.bucket, Key=key)
            except ClientError as e:
                if e.response.get("Error", {}).get("Code") in MISSING_CODES:
                    continue
                raise
            return response["Body"].read().decode("utf-8")[:max_chars]
        raise TextNotFound(f"no text at {' or '.join(keys)}")

    def fetch_texts(
        self, doc_ids: list[str], max_chars: int = 2000, max_workers: int = 20
    ) -> tuple[dict[str, str], dict[str, str]]:
        """Read text for documents in parallel: texts by id, and why each other id
        failed. Empty text is a failure."""
        texts: dict[str, str] = {}
        errors: dict[str, str] = {}

        def read_one(doc_id: str) -> tuple[str, str | None, str | None]:
            try:
                text = self.read_text(doc_id, max_chars)
            except Exception as e:
                return doc_id, None, f"{type(e).__name__}: {e}"
            return (doc_id, text, None) if text else (doc_id, None, "extracted text is empty")

        with ThreadPoolExecutor(max_workers=max_workers) as executor:
            for doc_id, text, error in executor.map(read_one, doc_ids):
                if text:
                    texts[doc_id] = text
                else:
                    errors[doc_id] = error or "no text"
        return texts, errors
