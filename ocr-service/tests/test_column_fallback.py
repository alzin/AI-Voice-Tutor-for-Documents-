"""Run from ocr-service/:  python -m unittest discover tests"""

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from column_fallback import order_by_geometry  # noqa: E402
from ocr import OcrItem  # noqa: E402
from text_assembly import to_page_text  # noqa: E402

LINE = 24


def item(text: str, x: float, row: int, width: float) -> OcrItem:
    return OcrItem(text=text, x=x, y=40 + row * 28, width=width, height=LINE, confidence=0.98)


def text_of(items: list[OcrItem]) -> list[str]:
    return [" ".join(part.text for part in line) for line in order_by_geometry(items)]


class ColumnFallbackTest(unittest.TestCase):
    def test_two_columns_are_read_one_after_the_other(self):
        items = []
        for row in range(5):
            items.append(item(f"left {row}", 100, row, 270))
            items.append(item(f"right {row}", 420, row, 300))
        self.assertEqual(
            text_of(items),
            [f"left {r}" for r in range(5)] + [f"right {r}" for r in range(5)],
        )

    def test_full_width_heading_stays_above_both_columns(self):
        items = [item("A heading across the whole page", 100, 0, 620)]
        for row in range(1, 5):
            items.append(item(f"left {row}", 100, row, 270))
            items.append(item(f"right {row}", 420, row, 300))
        self.assertEqual(
            text_of(items),
            ["A heading across the whole page"]
            + [f"left {r}" for r in range(1, 5)]
            + [f"right {r}" for r in range(1, 5)],
        )

    def test_short_side_by_side_cells_stay_row_by_row(self):
        items = []
        for row, (word, reading) in enumerate([("knife", "naifu"), ("scissors", "hasami"), ("needle", "hari"), ("thread", "ito")]):
            items.append(item(word, 100, row, 80))
            items.append(item(reading, 260, row, 70))
        self.assertEqual(text_of(items), ["knife naifu", "scissors hasami", "needle hari", "thread ito"])

    def test_running_text_beside_a_list_with_other_line_spacing_is_split(self):
        items = [item(f"prose {row}", 100, row, 270) for row in range(6)]
        for row, word in enumerate(["1. bank", "2. seal", "3. coin", "4. cash"]):
            items.append(OcrItem(text=word, x=420, y=52 + row * 41, width=90, height=LINE, confidence=0.98))
        self.assertEqual(
            text_of(items),
            [f"prose {r}" for r in range(6)] + ["1. bank", "2. seal", "3. coin", "4. cash"],
        )

    def test_term_and_explanation_on_shared_rows_stay_together(self):
        items = []
        for row in range(5):
            items.append(item(f"term{row}", 100, row, 70))
            items.append(item(f"a long explanation of term {row}", 220, row, 420))
        self.assertEqual(
            text_of(items), [f"term{r} a long explanation of term {r}" for r in range(5)]
        )

    def test_single_column_is_unchanged(self):
        items = [item(f"line {row}", 100, row, 500) for row in range(6)]
        self.assertEqual(text_of(items), [f"line {r}" for r in range(6)])

    def test_page_text_uses_the_fallback_when_layout_finds_nothing(self):
        items = []
        for row in range(4):
            items.append(item(f"left {row}", 100, row, 270))
            items.append(item(f"right {row}", 420, row, 300))
        text = to_page_text([items], regions=[])
        self.assertEqual(text.split("\n")[:4], [f"left {r}" for r in range(4)])


if __name__ == "__main__":
    unittest.main()
