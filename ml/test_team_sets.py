"""Run with: uv run python -I ml/test_team_sets.py"""

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from team_sets import labeled_split

LABEL = {"type": "legal", "topic": "finance", "confidence": 0.9}


def loaded(*documents: dict) -> dict:
    return {"name": "a-set", "missing": 0, "documents": list(documents)}


class LabeledSplit(unittest.TestCase):
    def test_keeps_the_saved_split_and_skips_unlabeled_documents(self):
        docs = labeled_split(
            loaded(
                {"id": "a", "language": "en", "split": "test", "label": LABEL},
                {"id": "b", "language": "en", "split": "train", "label": None},
            )
        )
        self.assertEqual(
            [(d["id"], d["split"], d["document_type"]) for d in docs], [("a", "test", "legal")]
        )

    def test_refuses_a_set_without_a_split(self):
        with self.assertRaisesRegex(ValueError, "a-set was saved without"):
            labeled_split(loaded({"id": "a", "language": "en", "split": None, "label": LABEL}))


if __name__ == "__main__":
    unittest.main()
