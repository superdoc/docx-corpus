"""
Load a saved set of labeled documents from the API's /team/sets, with the
train and test split it was saved with. Standard library only.

Needs DOCXCORPUS_KEY, the download key of an account on the team. CORPUS_API_URL
points a local run at another API.
"""

import json
import os
import urllib.parse
import urllib.request


def labeled_split(loaded: dict) -> list[dict]:
    """The set's labeled documents in the shape label.py writes, with "split"."""
    docs = []
    for document in loaded["documents"]:
        label = document.get("label")
        if not label:
            continue
        if document["split"] is None:
            raise ValueError(f"{loaded['name']} was saved without a train and test split")
        docs.append(
            {
                "id": document["id"],
                "language": document["language"],
                "document_type": label["type"],
                "document_topic": label["topic"],
                "confidence": label["confidence"],
                "split": document["split"],
            }
        )
    return docs


def load_set(name: str, labeler: str) -> list[dict]:
    key = os.environ["DOCXCORPUS_KEY"]
    base = os.getenv("CORPUS_API_URL") or "https://api.docxcorp.us"
    query = urllib.parse.urlencode({"labeler": labeler})
    request = urllib.request.Request(
        f"{base}/team/sets/{urllib.parse.quote(name, safe='')}?{query}",
        headers={"Authorization": f"Bearer {key}", "User-Agent": "docx-classifier/2.0"},
    )
    with urllib.request.urlopen(request, timeout=120) as response:
        loaded = json.load(response)
    docs = labeled_split(loaded)
    print(
        f"Set {name}: {len(loaded['documents'])} documents, {loaded['missing']} no longer"
        f" available, {len(docs)} labeled by {labeler}"
    )
    return docs
