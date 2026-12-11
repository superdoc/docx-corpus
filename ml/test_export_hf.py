"""
stdlib unittest tests for the Hugging Face dataset card that export-hf.py writes.

Run with:
  uv run --project ml python -I ml/test_export_hf.py
"""

import importlib.util
import unittest
from pathlib import Path

import yaml

spec = importlib.util.spec_from_file_location(
    "export_hf", Path(__file__).resolve().parent / "export-hf.py"
)
assert spec and spec.loader
export_hf = importlib.util.module_from_spec(spec)
spec.loader.exec_module(export_hf)


class SizeCategoryTest(unittest.TestCase):
    def test_counts_fall_in_hugging_face_buckets(self):
        cases = [
            (0, "n<1K"),
            (999, "n<1K"),
            (1_000, "1K<n<10K"),
            (99_999, "10K<n<100K"),
            (738_242, "100K<n<1M"),
            (1_000_000, "1M<n<10M"),
            (99_999_999, "10M<n<100M"),
            (100_000_000, "100M<n<1B"),
        ]
        for count, expected in cases:
            with self.subTest(count=count):
                self.assertEqual(export_hf.size_category(count), expected)


class DatasetCardTest(unittest.TestCase):
    card = export_hf.dataset_card(738_242, 76, 2027)

    def test_front_matter_is_valid_yaml(self):
        _, front_matter, _ = self.card.split("---\n", 2)
        metadata = yaml.safe_load(front_matter)
        self.assertEqual(metadata["license"], "odc-by")
        self.assertEqual(metadata["size_categories"], ["100K<n<1M"])

    def test_opens_by_crediting_superdoc(self):
        body = self.card.split("---\n", 2)[2]
        lines = [line for line in body.splitlines() if line]
        self.assertEqual(lines[0], "# docx-corpus")
        self.assertIn("SuperDoc", lines[1])

    def test_counts_come_from_the_export(self):
        self.assertIn("738,242 `.docx` files", self.card)
        self.assertIn("across 76 languages", self.card)

    def test_cites_the_export_year_and_credit_line(self):
        self.assertIn("year   = {2027},", self.card)
        self.assertIn("> docx-corpus by SuperDoc (https://docxcorp.us)", self.card)


if __name__ == "__main__":
    unittest.main()
