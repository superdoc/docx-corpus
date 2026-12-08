"""
Label records: turn an LLM labeling response into a label, and tell labels
apart from failures in label files. Standard library only, so label.py,
train.py, and evaluate.py share it and its tests run without dependencies.
"""

import json
import math
import re

# Older label.py versions wrote this placeholder (general/general, confidence
# 0.0) in place of a label whenever a response could not be parsed.
LEGACY_PARSE_FAILURE_REASONING = "Failed to parse LLM response"


class LabelFailure(ValueError):
    """The response is not a usable label."""


def _confidence(value) -> float:
    confidence = float(value)
    if math.isnan(confidence) or not 0.0 <= confidence <= 1.0:
        raise LabelFailure(f"confidence out of range: {value!r}")
    return confidence


def parse_llm_response(text: str, taxonomy: dict) -> dict:
    """Return the label fields of a response, or raise LabelFailure."""
    json_match = re.search(r"\{[\s\S]*\}", text)
    if not json_match:
        raise LabelFailure("no JSON object in response")
    try:
        result = json.loads(json_match.group())
        doc_type = result["document_type"]["id"]
        topic = result["topic"]["id"]
        type_confidence = _confidence(result["document_type"]["confidence"])
        topic_confidence = _confidence(result["topic"]["confidence"])
        reasoning = result.get("reasoning", "")
    except LabelFailure:
        raise
    except (json.JSONDecodeError, KeyError, TypeError, ValueError, AttributeError) as e:
        raise LabelFailure(f"unparsable response: {type(e).__name__}: {e}") from e

    valid_types = {t["id"] for t in taxonomy["document_types"]}
    valid_topics = {t["id"] for t in taxonomy["topics"]}
    if not isinstance(doc_type, str) or doc_type not in valid_types:
        raise LabelFailure(f"invalid document_type: {doc_type!r}")
    if not isinstance(topic, str) or topic not in valid_topics:
        raise LabelFailure(f"invalid topic: {topic!r}")

    return {
        "document_type": doc_type,
        "document_topic": topic,
        "type_confidence": type_confidence,
        "topic_confidence": topic_confidence,
        "confidence": min(type_confidence, topic_confidence),
        "reasoning": reasoning,
    }


def is_failure(entry: dict) -> bool:
    """True for records that are not labels: failures written by label.py, or
    the placeholder older versions wrote for unparsable responses."""
    if "error" in entry:
        return True
    return (
        entry.get("reasoning") == LEGACY_PARSE_FAILURE_REASONING
        and entry.get("confidence") == 0.0
    )


def label_record(doc: dict, response_text: str, taxonomy: dict, model: str) -> dict:
    """Build the record for one labeled document. A response that is not a
    valid label yields a failure record with `error` and the raw `response`."""
    record = {
        "id": doc["id"],
        "language": doc.get("language"),
        "word_count": doc.get("word_count"),
        "original_filename": doc.get("original_filename"),
        "source_url": doc.get("source_url"),
    }
    try:
        classification = parse_llm_response(response_text, taxonomy)
    except LabelFailure as e:
        return {**record, "model": model, "error": str(e), "response": response_text}
    return {**record, **classification, "model": model}
