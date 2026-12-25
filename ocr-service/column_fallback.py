"""Column-aware ordering from geometry alone.

Used when the layout model is unusable for a page (no regions, or most text
falls outside them — common on small or low-resolution scans). Without it such
pages are read straight across, gluing each left-column line to the line beside
it in the right column.

The page is cut at a vertical gutter when both sides look like running text;
each side is then ordered the same way. A stretch of lines under a full-width
heading is cut on its own, so a title above two columns stays on top. Short
side-by-side cells (word lists, tables) fail the "running text" test and are
kept row by row.
"""

from __future__ import annotations

from statistics import median

from assembly import group_into_lines
from ocr import OcrItem

# A gutter must be at least this many median line heights wide.
_MIN_GUTTER_HEIGHTS = 0.7
_MIN_GUTTER_PX = 10.0
# Both sides of a gutter need lines at least this many line heights long...
_MIN_PROSE_RATIO = 5.0
# ...and at least this many items, so a stray label does not make a column.
_MIN_SIDE_ITEMS = 3
_MIN_BAND_LINES = 3
# Two sides "share rows" when this share of the shorter side's lines sit within
# this many line heights of a line on the other side.
_ROW_ALIGN_TOLERANCE = 0.2
_ROW_ALIGN_SHARE = 0.7
_MAX_DEPTH = 4


def order_by_geometry(items: list[OcrItem]) -> list[list[OcrItem]]:
    return _order(list(items), 0)


def _order(items: list[OcrItem], depth: int) -> list[list[OcrItem]]:
    if not items:
        return []
    if depth < _MAX_DEPTH:
        sides = _split_at_gutter(items)
        if sides:
            return [line for side in sides for line in _order(side, depth + 1)]

    lines = group_into_lines(items)
    if depth >= _MAX_DEPTH or len(lines) < _MIN_BAND_LINES:
        return lines

    # No gutter runs the whole height: look for one under a spanning line.
    out: list[list[OcrItem]] = []
    start = 0
    while start < len(lines):
        end = _longest_columned_band(lines, start)
        if end is None:
            out.append(lines[start])
            start += 1
            continue
        band = [item for line in lines[start:end] for item in line]
        out.extend(_order(band, depth + 1))
        start = end
    return out


def _longest_columned_band(lines: list[list[OcrItem]], start: int) -> int | None:
    for end in range(len(lines), start + _MIN_BAND_LINES - 1, -1):
        if end - start == len(lines):
            continue  # the whole block was already tried
        band = [item for line in lines[start:end] for item in line]
        if _split_at_gutter(band):
            return end
    return None


def _split_at_gutter(items: list[OcrItem]) -> list[list[OcrItem]] | None:
    """Splits at the widest valid vertical gutter, or returns None."""
    if len(items) < _MIN_SIDE_ITEMS * 2:
        return None
    line_height = median(item.height for item in items)
    min_gap = max(_MIN_GUTTER_PX, line_height * _MIN_GUTTER_HEIGHTS)

    spans = sorted((item.x, item.x + item.width) for item in items)
    gaps: list[tuple[float, float]] = []  # (width, cut position)
    reach = spans[0][1]
    for left, right in spans[1:]:
        if left - reach >= min_gap:
            gaps.append((left - reach, (left + reach) / 2))
        reach = max(reach, right)

    for _, cut in sorted(gaps, reverse=True):
        left_side = [item for item in items if item.x + item.width / 2 < cut]
        right_side = [item for item in items if item.x + item.width / 2 >= cut]
        if len(left_side) < _MIN_SIDE_ITEMS or len(right_side) < _MIN_SIDE_ITEMS:
            continue
        left_prose = _is_running_text(left_side, line_height)
        right_prose = _is_running_text(right_side, line_height)
        if left_prose and right_prose:
            return [left_side, right_side]
        # Running text beside a list: separate columns unless the two sides
        # share their rows, which is what a table or definition list does.
        if (left_prose or right_prose) and not _rows_align(left_side, right_side, line_height):
            return [left_side, right_side]
    return None


def _rows_align(left: list[OcrItem], right: list[OcrItem], line_height: float) -> bool:
    fewer, more = sorted(
        ([line[0] for line in group_into_lines(side)] for side in (left, right)), key=len
    )
    centers = [item.y + item.height / 2 for item in more]
    tolerance = line_height * _ROW_ALIGN_TOLERANCE
    matched = sum(
        1
        for item in fewer
        if any(abs(item.y + item.height / 2 - center) <= tolerance for center in centers)
    )
    return matched >= len(fewer) * _ROW_ALIGN_SHARE


def _is_running_text(items: list[OcrItem], line_height: float) -> bool:
    if len(items) < _MIN_SIDE_ITEMS:
        return False
    return median(item.width for item in items) >= line_height * _MIN_PROSE_RATIO
