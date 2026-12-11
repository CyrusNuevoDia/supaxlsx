"""Generate supacsv-style speed-vs-RAM SVG charts from py/benchmarks/cpython.csv."""

from __future__ import annotations

import argparse
import csv
import math
import sys
from pathlib import Path
from typing import TypedDict
from xml.sax.saxutils import escape

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cases  # noqa: E402


class Point(TypedDict):
    key: str
    label: str
    speed: float
    rss: float
    kind: str


class PanelSpec(TypedDict):
    title: str
    subtitle: str
    points: list[Point]


DATASET_META: dict[str, tuple[str, str]] = {
    "small-mixed.xlsx": ("small-mixed.xlsx", "117 KB · 1,000 × 12 · mixed + formulas"),
    "messy-i18n-styles.xlsx": (
        "messy-i18n-styles.xlsx",
        "2.6 MB · 20,000 × 15 · i18n + styles",
    ),
    "wide-120cols.xlsx": ("wide-120cols.xlsx", "9.7 MB · 10,000 × 120 · wide"),
    "numeric-dense-100k.xlsx": (
        "numeric-dense-100k.xlsx",
        "11 MB · 100,000 × 10 · numeric",
    ),
    "multisheet-10x50k.xlsx": (
        "multisheet-10x50k.xlsx",
        "35 MB · 10 sheets × 50k rows",
    ),
    "massive-1m.xlsx": ("massive-1m.xlsx", "113 MB · 1,000,000 × 12 · streaming"),
}

OFFSETS: list[tuple[float, float, str]] = [
    (12, 3.5, "start"),
    (12, -7, "start"),
    (-12, 3.5, "end"),
    (-12, -7, "end"),
    (0, -14, "middle"),
    (0, 15, "middle"),
    (8, 14, "start"),
    (-8, 14, "end"),
    (18, -10, "start"),
    (18, 4, "start"),
    (18, 16, "start"),
    (26, -18, "start"),
    (26, -4, "start"),
    (26, 10, "start"),
    (26, 22, "start"),
    (38, -26, "start"),
    (38, -12, "start"),
    (38, 2, "start"),
    (38, 16, "start"),
    (38, 30, "start"),
    (54, -32, "start"),
    (54, -18, "start"),
    (54, -4, "start"),
    (54, 12, "start"),
    (54, 26, "start"),
    (-18, -14, "end"),
    (-18, 16, "end"),
    (-28, -22, "end"),
    (-28, 22, "end"),
    (0, -22, "middle"),
    (0, 26, "middle"),
]


def _nice_ticks(max_val: float, target_count: int) -> list[float]:
    safe_max = max_val if max_val > 0 else 1.0
    step_raw = safe_max / target_count
    mag = 10.0 ** math.floor(math.log10(step_raw))
    norm = step_raw / mag
    step = (
        1.0
        if norm <= 1
        else 2.0
        if norm <= 2
        else 2.5
        if norm <= 2.5
        else 5.0
        if norm <= 5
        else 10.0
    ) * mag
    ticks: list[float] = []
    v = 0.0
    limit = safe_max * 1.06 + step * 0.01
    while v <= limit:
        ticks.append(round(v, 4))
        v += step
    if len(ticks) < 2:
        ticks.append(round(step, 4))
    return ticks


def _format_tick(v: float) -> str:
    if v == 0:
        return "0"
    if v >= 1000:
        return str(round(v))
    if v == int(v):
        return str(int(v))
    return f"{v:.2f}" if v < 1 else f"{v:.1f}".rstrip("0").rstrip(".")


def _boxes_overlap(
    a: tuple[float, float, float, float], b: tuple[float, float, float, float]
) -> bool:
    return not (a[2] < b[0] or a[0] > b[2] or a[3] < b[1] or a[1] > b[3])


def _render_panel(panel: PanelSpec, ox: float, oy: float, pw: float, ph: float) -> str:
    pad_l, pad_r, pad_t, pad_b = 48.0, 16.0, 38.0, 36.0
    plot_x = ox + pad_l
    plot_y = oy + pad_t
    plot_w = pw - pad_l - pad_r
    plot_h = ph - pad_t - pad_b

    pts = panel["points"]
    max_speed = max((p["speed"] for p in pts), default=1.0)
    max_rss = max((p["rss"] for p in pts), default=0.1)

    x_ticks = _nice_ticks(max_speed * 1.12, 4)
    y_ticks = _nice_ticks(max_rss * 1.16, 4)
    dom_x = max(max_speed * 1.1, x_ticks[-1])
    dom_y = max(max_rss * 1.12, y_ticks[-1])

    def sx(v: float) -> float:
        return plot_x + (v / dom_x) * plot_w

    def sy(v: float) -> float:
        return plot_y + (v / dom_y) * plot_h

    mono = "ui-monospace, SFMono-Regular, Menlo, monospace"
    out: list[str] = [
        f'<text x="{plot_x:.0f}" y="{oy + 16:.0f}" font-size="13" font-weight="650" '
        f'fill="#0F172A">{escape(panel["title"])}</text>',
        f'<text x="{plot_x:.0f}" y="{oy + 30:.0f}" font-size="10.5" '
        f'fill="#64748B">{escape(panel["subtitle"])}</text>',
    ]

    for tx in x_ticks:
        px = sx(tx)
        if px > plot_x + plot_w + 1:
            continue
        if tx > 0:
            out.append(
                f'<line x1="{px:.1f}" y1="{plot_y:.0f}" x2="{px:.1f}" '
                f'y2="{plot_y + plot_h:.0f}" stroke="#E2E8F0" stroke-width="0.75" '
                f'stroke-dasharray="2,3" />'
            )
        out.append(
            f'<text x="{px:.1f}" y="{plot_y + plot_h + 14:.0f}" text-anchor="middle" '
            f'font-size="10" font-family="{mono}" fill="#64748B">'
            f"{_format_tick(tx)}</text>"
        )

    for ty in y_ticks:
        py = sy(ty)
        if py > plot_y + plot_h + 1:
            continue
        if py < plot_y + plot_h - 1:
            out.append(
                f'<line x1="{plot_x:.0f}" y1="{py:.1f}" x2="{plot_x + plot_w:.0f}" '
                f'y2="{py:.1f}" stroke="#E2E8F0" stroke-width="0.75" '
                f'stroke-dasharray="2,3" />'
            )
        out.append(
            f'<text x="{plot_x - 7:.0f}" y="{py + 3.5:.1f}" text-anchor="end" '
            f'font-size="10" font-family="{mono}" fill="#64748B">'
            f"{_format_tick(ty)}</text>"
        )

    out.extend(
        [
            f'<line x1="{plot_x:.0f}" y1="{plot_y:.0f}" x2="{plot_x:.0f}" '
            f'y2="{plot_y + plot_h:.0f}" stroke="#CBD5E1" stroke-width="1" />',
            f'<line x1="{plot_x:.0f}" y1="{plot_y + plot_h:.0f}" '
            f'x2="{plot_x + plot_w:.0f}" y2="{plot_y + plot_h:.0f}" '
            f'stroke="#CBD5E1" stroke-width="1" />',
            f'<text x="{plot_x + plot_w / 2:.1f}" y="{oy + ph - 5:.0f}" '
            f'text-anchor="middle" font-size="10" fill="#64748B">'
            f"Speed (MB/s · faster →)</text>",
            f'<text x="{ox + 13:.0f}" y="{plot_y + plot_h / 2:.1f}" '
            f'text-anchor="middle" transform="rotate(-90 {ox + 13:.0f} '
            f'{plot_y + plot_h / 2:.1f})" font-size="10" fill="#64748B">'
            f"Peak RSS Δ (MB) · leaner →</text>",
        ]
    )

    mapped = [(p, sx(p["speed"]), sy(p["rss"])) for p in pts]
    obstacles: list[tuple[float, float, float, float]] = [
        (
            px - (6.0 if p["kind"] == "other" else 10.5),
            py - (6.0 if p["kind"] == "other" else 10.5),
            px + (6.0 if p["kind"] == "other" else 10.5),
            py + (6.0 if p["kind"] == "other" else 10.5),
        )
        for p, px, py in mapped
    ]

    placement_order = sorted(
        mapped,
        key=lambda item: (0 if item[0]["kind"] == "supaxlsx" else 1, -item[0]["speed"]),
    )
    placements: dict[str, tuple[float, float, str, float]] = {}

    for p, px, py in placement_order:
        is_ours = p["kind"] == "supaxlsx"
        char_w = 6.4 if is_ours else 5.9
        text_w = len(p["label"]) * char_w + 4.0
        text_h = 12.0
        best: (
            tuple[float, float, str, tuple[float, float, float, float], float, float]
            | None
        ) = None

        for dx, dy, anc in OFFSETS:
            lx, ly = px + dx, py + dy
            bx1 = (
                lx - text_w
                if anc == "end"
                else lx - text_w / 2
                if anc == "middle"
                else lx
            )
            box = (bx1 - 2.0, ly - text_h + 1.0, bx1 + text_w + 2.0, ly + 3.0)
            if (
                box[0] < plot_x + 2
                or box[2] > plot_x + plot_w - 1
                or box[1] < plot_y + 1
                or box[3] > plot_y + plot_h - 1
            ):
                continue
            if any(_boxes_overlap(box, o) for o in obstacles):
                continue
            dist = math.hypot(dx, dy)
            cost = dist + (
                0.0 if anc == "start" and px < plot_x + plot_w * 0.45 else 1.5
            )
            if best is None or cost < best[5]:
                best = (lx, ly, anc, box, dist, cost)

        if best is None:
            for dx in range(14, 121, 14):
                for dy in range(-60, 61, 13):
                    lx, ly = px + dx, py + dy
                    box = (lx - 2.0, ly - text_h + 1.0, lx + text_w + 2.0, ly + 3.0)
                    if (
                        box[0] < plot_x + 2
                        or box[2] > plot_x + plot_w - 1
                        or box[1] < plot_y + 1
                        or box[3] > plot_y + plot_h - 1
                    ):
                        continue
                    if not any(_boxes_overlap(box, o) for o in obstacles):
                        dist = math.hypot(dx, dy)
                        best = (lx, ly, "start", box, dist, dist)
                        break
                if best is not None:
                    break

        if best is None:
            lx = min(plot_x + plot_w - text_w - 2, max(plot_x + 4, px + 8))
            ly = min(plot_y + plot_h - 4, max(plot_y + 12, py - 6))
            box = (lx - 2.0, ly - text_h + 1.0, lx + text_w + 2.0, ly + 3.0)
            best = (lx, ly, "start", box, math.hypot(lx - px, ly - py), 999.0)

        obstacles.append(best[3])
        placements[p["key"]] = (best[0], best[1], best[2], best[4])

    for p, px, py in mapped:
        pl = placements.get(p["key"])
        if pl is None or pl[3] <= 14.0:
            continue
        lx, ly, anc, _ = pl
        tx = lx - 3 if anc == "start" else lx + 3 if anc == "end" else lx
        ty = ly - 3.5
        stroke = "#CBD5E1" if p["kind"] == "other" else "#93C5FD"
        out.append(
            f'<line x1="{px:.1f}" y1="{py:.1f}" x2="{tx:.1f}" y2="{ty:.1f}" '
            f'stroke="{stroke}" stroke-width="0.9" />'
        )

    for p, px, py in mapped:
        if p["kind"] != "other":
            continue
        out.append(
            f'<circle cx="{px:.1f}" cy="{py:.1f}" r="3.8" fill="#9CA3AF" '
            f'stroke="#FFFFFF" stroke-width="1" />'
        )

    for p, px, py in mapped:
        if p["kind"] != "supaxlsx":
            continue
        pts_str = (
            f"{px:.1f},{py - 5.8:.1f} {px + 5.8:.1f},{py:.1f} "
            f"{px:.1f},{py + 5.8:.1f} {px - 5.8:.1f},{py:.1f}"
        )
        out.append(
            f'<circle cx="{px:.1f}" cy="{py:.1f}" r="9.5" fill="#2563EB" opacity="0.14" />'
        )
        out.append(
            f'<polygon points="{pts_str}" fill="#2563EB" stroke="#FFFFFF" stroke-width="1.2" />'
        )

    for p, _px, _py in mapped:
        pl = placements.get(p["key"])
        if pl is None:
            continue
        lx, ly, anc, _ = pl
        is_ours = p["kind"] == "supaxlsx"
        fill = "#1D4ED8" if is_ours else "#6B7280"
        weight = "650" if is_ours else "450"
        size = "10.5" if is_ours else "9.8"
        out.append(
            f'<text x="{lx:.1f}" y="{ly:.1f}" text-anchor="{anc}" font-size="{size}" '
            f'font-weight="{weight}" fill="{fill}">{escape(p["label"])}</text>'
        )

    return "\n".join(out)


def _render_grid_svg(
    title: str, subtitle: str, panels: list[PanelSpec], cols: int
) -> str:
    num_rows = math.ceil(len(panels) / cols)
    margin_x, header_h, gap_x, gap_y = 20, 56, 24, 22
    panel_w, panel_h = 448, 238
    width = margin_x * 2 + cols * panel_w + (cols - 1) * gap_x
    height = header_h + num_rows * panel_h + (num_rows - 1) * gap_y + 16
    font = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif"

    body = [
        f'<text x="{margin_x}" y="26" font-size="16" font-weight="700" '
        f'fill="#0F172A">{escape(title)}</text>',
        f'<text x="{margin_x}" y="43" font-size="11" fill="#64748B">{escape(subtitle)}</text>',
        f'<text x="{width - margin_x}" y="43" text-anchor="end" font-size="10.5" '
        f'fill="#64748B">↗ Top-right = faster &amp; leaner</text>',
        f'<line x1="{margin_x}" y1="{header_h - 4}" x2="{width - margin_x}" '
        f'y2="{header_h - 4}" stroke="#E2E8F0" stroke-width="1" />',
    ]

    for i, panel in enumerate(panels):
        col, row = i % cols, i // cols
        ox = margin_x + col * (panel_w + gap_x)
        oy = header_h + 6 + row * (panel_h + gap_y)
        body.append(_render_panel(panel, ox, oy, panel_w, panel_h))

    return "\n".join(
        [
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" '
            f'width="{width}" height="{height}" font-family="{font}">',
            f'<rect x="0.5" y="0.5" width="{width - 1}" height="{height - 1}" rx="10" '
            f'fill="#FFFFFF" stroke="#E2E8F0" />',
            *body,
            "</svg>",
            "",
        ]
    )


def _render_runtime(rt: str) -> None:
    csv_path = cases.BENCH_DIR / f"{rt}.csv"
    if not csv_path.exists():
        return
    read_groups: dict[tuple[str, str], list[Point]] = {}
    write_groups: dict[tuple[str, str], list[Point]] = {}
    with open(csv_path, encoding="utf-8") as fh:
        for row in csv.DictReader(fh):
            lib = row["lib"]
            pt: Point = {
                "key": lib,
                "label": lib,
                "speed": float(row["mb_s"]),
                "rss": float(row["peak_rss_delta_mb"]),
                "kind": "supaxlsx" if lib.startswith("supaxlsx") else "other",
            }
            key = (row["op"], row["file"])
            target = write_groups if "dump" in row["op"] else read_groups
            target.setdefault(key, []).append(pt)

    def to_panels(groups: dict[tuple[str, str], list[Point]]) -> list[PanelSpec]:
        panels: list[PanelSpec] = []
        for (op, fname), raw_pts in groups.items():
            title, shape = DATASET_META.get(fname, (fname, ""))
            subtitle = f"{shape} · {op}" if shape else op
            has_canonical_ours = any(p["key"] == "supaxlsx" for p in raw_pts)
            seen: set[str] = set()
            pts: list[Point] = []
            for p in raw_pts:
                is_ours = (
                    p["key"] == "supaxlsx"
                    or p["key"].startswith("supaxlsx_")
                    or p["key"].startswith("supaxlsx/")
                )
                if is_ours and has_canonical_ours and p["key"] != "supaxlsx":
                    continue
                label = "supaxlsx" if is_ours else p["label"]
                if label in seen:
                    continue
                seen.add(label)
                pts.append(
                    {
                        "key": label,
                        "label": label,
                        "speed": p["speed"],
                        "rss": p["rss"],
                        "kind": "supaxlsx" if is_ours else "other",
                    }
                )
            panels.append({"title": title, "subtitle": subtitle, "points": pts})
        return panels

    cases.ASSETS_DIR.mkdir(parents=True, exist_ok=True)
    read_panels = to_panels(read_groups)
    write_panels = to_panels(write_groups)

    if rt == "cpython":
        rt_title = "CPython 3.15.2"
        subtitle = (
            "pyperf throughput (MB/s) vs. isolated-process Peak RSS Δ (MB) · "
            "Apple M3 Max"
        )
    else:
        rt_title = "Pyodide WASM (SIMD128)"
        subtitle = (
            "Pyodide WebAssembly throughput (MB/s) vs. isolated-process Peak RSS Δ (MB)"
            " · Apple M3 Max"
        )

    if read_panels:
        (cases.ASSETS_DIR / f"speed-vs-ram-{rt}.svg").write_text(
            _render_grid_svg(
                f"XLSX parse speed vs. memory — {rt_title}",
                subtitle,
                read_panels,
                min(2, len(read_panels)),
            ),
            encoding="utf-8",
        )
    if write_panels:
        (cases.ASSETS_DIR / f"encode-speed-vs-ram-{rt}.svg").write_text(
            _render_grid_svg(
                f"XLSX encode speed vs. memory — {rt_title}",
                subtitle,
                write_panels,
                min(2, len(write_panels)),
            ),
            encoding="utf-8",
        )
    print(f"Generated supacsv-style {rt_title} SVG charts")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--runtime",
        choices=["cpython", "pyodide", "all"],
        default="all",
    )
    args = parser.parse_args()
    targets = ["cpython", "pyodide"] if args.runtime == "all" else [args.runtime]
    for rt in targets:
        _render_runtime(rt)


if __name__ == "__main__":
    main()
