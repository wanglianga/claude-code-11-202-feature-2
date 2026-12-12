"""发布数据治理库：从制图交接资料生成“仅含审定公开内容”的公众发布件。

规则（来自题目）：
- 只有 data-approval="public" 的路线 / 地点 / 图例可以进入公开发布件；
- 公开标记（<use>）所引用的图例定义本身也必须是 public，否则一并剔除；
- 每层图纸的图例在本图 JSON 内自包含，同名图例各以本图定义为准；
- 馆内工作信息（internal 字段、visible=false 的交接点、staff 元素）不进入发布目录。

仅使用 Python 标准库。build_data.py 与 server.py 的发布端交接 API 共用本模块。
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from xml.etree import ElementTree as ET

SVG_NS = "{http://www.w3.org/2000/svg}"
XLINK_HREF = "{http://www.w3.org/1999/xlink}href"

# 发布批次的固定签发时间（合成样本，保证可重复重建）。
ISSUED_AT = {
    "open": "2026-12-12T09:00:00+08:00",
    "closed": "2026-12-12T09:06:00+08:00",
}
SEQ = {"open": 1, "closed": 2}


def local_name(tag: str) -> str:
    return tag.split("}", 1)[-1] if "}" in tag else tag


def _parse_points(raw: str) -> list[list[int]]:
    return [list(map(int, pair.split(","))) for pair in raw.split()]


@dataclass
class ParsedSvg:
    routes: list[dict] = field(default_factory=list)
    exits: list[dict] = field(default_factory=list)
    legend: dict[str, dict] = field(default_factory=dict)
    rejected: list[dict] = field(default_factory=list)


def parse_svg_public(svg_path: Path) -> ParsedSvg:
    """解析一层 SVG，返回经审定可公开的路线、出口/标记与图例定义。"""
    root = ET.parse(svg_path).getroot()
    out = ParsedSvg()

    # defs 中被审定的图例定义（本题为圆形出口图例 out / 馆内图例 staff-mark）。
    # 随题 SVG 未声明 xmlns，因此按本地标签名遍历，兼容有无命名空间两种情况。
    approved_defs: dict[str, dict] = {}
    for node in root.iter():
        if local_name(node.tag) != "circle":
            continue
        if node.attrib.get("data-approval") == "public" and "id" in node.attrib:
            approved_defs[node.attrib["id"]] = {
                "kind": "circle",
                "r": int(float(node.attrib.get("r", "8"))),
                "fill": node.attrib.get("fill", "#444444"),
            }
    out.legend.update(approved_defs)

    for node in root.iter():
        name = local_name(node.tag)
        approval = node.attrib.get("data-approval")

        if name == "polyline":
            if approval != "public":
                out.rejected.append({
                    "kind": "route", "id": node.attrib.get("id"),
                    "label": node.attrib.get("data-kind"),
                    "reason": "route-not-approved",
                })
                continue
            out.routes.append({
                "id": node.attrib["id"],
                "kind": node.attrib.get("data-kind", "route"),
                "points": _parse_points(node.attrib["points"]),
                "arrow": True,
            })

        elif name == "use":
            href = node.attrib.get("href") or node.attrib.get(XLINK_HREF) or ""
            target = href.removeprefix("#")
            label = node.attrib.get("aria-label", "")
            if approval != "public":
                out.rejected.append({
                    "kind": "marker", "label": label, "target": target,
                    "x": int(node.attrib.get("x", 0)), "y": int(node.attrib.get("y", 0)),
                    "reason": "marker-not-approved",
                })
                continue
            legend_def = approved_defs.get(target)
            if legend_def is None:
                # 公开标记引用了未获批准的图例（如 public 的 use 指向 staff-mark）。
                out.rejected.append({
                    "kind": "marker", "label": label, "target": target,
                    "x": int(node.attrib.get("x", 0)), "y": int(node.attrib.get("y", 0)),
                    "reason": "referenced-legend-not-approved",
                })
                continue
            out.exits.append({
                "name": label,
                "x": int(float(node.attrib["x"])),
                "y": int(float(node.attrib["y"])),
                "color": legend_def["fill"],
                "legend": target,
            })

    return out


def public_rooms(entry: dict) -> list[list]:
    """只保留交接单中 visible=true 的公开地点，并剥离 internal 工作字段。"""
    rooms: list[list] = []
    for room in entry.get("rooms", []):
        if not room.get("visible"):
            continue
        name = room.get("name", "")
        # 纵深防御：任何含馆内工作前缀的地点都不进入公开件。
        if "馆内值班" in name or "馆内交接" in name:
            continue
        rooms.append([room["key"], name, int(room["x"]), int(room["y"])])
    return rooms


def build_map(materials: Path, floor: int, revision: str, entry: dict,
              shared_shapes: dict) -> dict:
    """组装一层完整的、自包含的公众图纸 JSON。"""
    svg = parse_svg_public(materials / f"floor-{floor}-{revision}.svg")

    marks = [[x, y, str(key)] for x, y, key in entry["symbols_at"]]
    referenced = sorted({m[2] for m in marks}, key=lambda k: int(k))
    legend: dict = dict(svg.legend)  # 出口圆形图例（如 out）
    for key in referenced:
        if key in shared_shapes:
            # 本图内的图例定义：同名编号只在本图命名空间内解释。
            legend[key] = shared_shapes[key]

    return {
        "schema": "venue-map/1",
        "floor": floor,
        "revision": revision,
        "size": [640, 300],
        "routes": svg.routes,
        "exits": svg.exits,
        "rooms": public_rooms(entry),
        "marks": marks,
        "legend": legend,
        "guide": entry.get("descriptions", {}),
    }


def build_wayfinding(materials: Path) -> tuple[dict, dict]:
    """从通道审批来样 wayfinding-networks.json 构建公众文字问路网络。

    发布边界（题目要求）：
    - 仅 public=true 的有向通道可进入公开件；馆内通道（public=false）与
      二楼已撤回的楼梯（public=false 的停用记录）整体剔除，其指引文字不落盘；
    - 仅 roomsToNode 中获准公开的展位可作为问路起点（与 maps/N.json 公开地点同源，
      未列入审批来样的地点不出现）；
    - needsRamp 以 1 标记，通行与否由运行时结合前台公布的坡板状态判定。

    返回 (files, audit)：files 为 {相对路径: 对象}，audit 仅进 reports 台账。
    """
    source = json.loads((materials / "wayfinding-networks.json").read_text(encoding="utf-8"))
    files: dict[str, dict] = {}
    audit: dict = {"floors": {}, "sourceScenarios": source.get("scenarios", [])}

    for entry in source["floors"]:
        floor = entry["floor"]
        rooms = [
            [key.removeprefix(f"{floor}-"), name, entry["roomsToNode"][key]]
            for key, name in sorted(entry["roomNames"].items(), key=lambda kv: kv[0])
            if key in entry["roomsToNode"]
        ]
        exits = {str(node): name for node, name in sorted(entry["exits"].items(), key=lambda kv: int(kv[0]))}
        edges = []
        rejected = []
        for edge in entry["edges"]:
            if not edge.get("public"):
                # 馆内通道 / 已撤回楼梯：拒绝原因只进构建审计，不进发布目录。
                rejected.append({
                    "id": edge["id"], "from": edge["from"], "to": edge["to"],
                    "reason": "edge-not-public",
                })
                continue
            edges.append([
                edge["id"], edge["from"], edge["to"],
                int(edge["meters"]), int(edge["width"]),
                1 if edge["stepFree"] else 0,
                1 if edge["needsRamp"] else 0,
                edge["instruction"],
            ])
        plan = {
            "schema": "venue-wf/1",
            "f": floor,
            "r": rooms,
            "x": exits,
            "e": edges,
        }
        rel = f"wayfinding/{floor}.json"
        files[rel] = plan
        audit["floors"][str(floor)] = {
            "publicRooms": len(rooms),
            "exits": len(exits),
            "includedEdges": [e[0] for e in edges],
            "rampEdges": [e[0] for e in edges if e[6]],
            "rejectedEdges": rejected,
        }
    return files, audit


def load_handover(materials: Path) -> dict:
    plans = json.loads((materials / "plans.json").read_text(encoding="utf-8"))
    release_open = json.loads((materials / "release-open.json").read_text(encoding="utf-8"))
    release_closed = json.loads((materials / "release-closed.json").read_text(encoding="utf-8"))
    return {"plans": plans, "releaseOpen": release_open, "releaseClosed": release_closed}


def build_release_tree(materials: Path) -> dict:
    """返回待写入 public/data 的文件映射 {相对路径: (对象或文本, 说明)} 与审计信息。"""
    handover = load_handover(materials)
    plans = handover["plans"]
    shared = plans["shared"]
    open_entries = {m["floor"]: m for m in plans["maps"]}
    closed_entry = plans["replacement"]

    files: dict[str, dict] = {}
    audit = {"floors": {}, "releases": {}}

    # 原批次：三层各自的 open 图纸（F1/F3 在封闭批次中被同一指针复用，不重传）。
    open_pointer_floors = {}
    for floor in (1, 2, 3):
        entry = open_entries[floor]
        plan = build_map(materials, floor, "open", entry, shared)
        rel = f"open/floors/{floor}.open.json"
        files[rel] = plan
        open_pointer_floors[str(floor)] = {"rev": "open", "map": rel}
        audit["floors"][f"{floor}-open"] = {
            "includedRoutes": [r["id"] for r in plan["routes"]],
            "includedExits": [e["name"] for e in plan["exits"]],
            "publicRooms": len(plan["rooms"]),
            "marks": len(plan["marks"]),
            "legendKeys": len(plan["legend"]),
            "rejected": parse_svg_public(
                materials / f"floor-{floor}-open.svg").rejected,
        }

    open_pointer = {
        "schema": "venue-release/2",
        "seq": SEQ["open"],
        "batch": "open",
        "issuedAt": ISSUED_AT["open"],
        "notice": None,
        "floors": open_pointer_floors,
    }
    files["open/pointer.json"] = open_pointer

    # 封闭批次：仅二楼替换为 closed 完整改图；通告单独成文件。
    closed_plan = build_map(materials, 2, "closed", closed_entry, shared)
    files["closed/floors/2.closed.json"] = closed_plan
    closed_svg_audit = parse_svg_public(materials / "floor-2-closed.svg")
    audit["floors"]["2-closed"] = {
        "includedRoutes": [r["id"] for r in closed_plan["routes"]],
        "includedExits": [e["name"] for e in closed_plan["exits"]],
        "publicRooms": len(closed_plan["rooms"]),
        "marks": len(closed_plan["marks"]),
        "legendKeys": len(closed_plan["legend"]),
        "rejected": closed_svg_audit.rejected,
    }

    notice_src = handover["releaseClosed"]["notice"]
    notice = {
        "schema": "venue-notice/1",
        "floor": 2,
        "batch": "closed",
        "title": notice_src["title"],
        "ordinary": notice_src["ordinary"],
        "stepFree": notice_src["stepFree"],
    }
    files["closed/notice.json"] = notice

    closed_pointer = {
        "schema": "venue-release/2",
        "seq": SEQ["closed"],
        "batch": "closed",
        "issuedAt": ISSUED_AT["closed"],
        "notice": "closed/notice.json",
        "floors": {
            "1": {"rev": "open", "map": "open/floors/1.open.json"},
            "2": {"rev": "closed", "map": "closed/floors/2.closed.json"},
            "3": {"rev": "open", "map": "open/floors/3.open.json"},
        },
    }
    files["closed/pointer.json"] = closed_pointer
    audit["releases"] = {
        "openConvention": handover["releaseOpen"],
        "closedConvention": handover["releaseClosed"],
    }
    return {"files": files, "audit": audit,
            "pointers": {"open": open_pointer, "closed": closed_pointer}}


def dumps(obj) -> str:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


def handover_report(materials: Path) -> dict:
    """发布端使用的完整制图交接台账（仅经 /api/handover 鉴权后读取，不进 dist）。"""
    handover = load_handover(materials)
    plans = handover["plans"]
    drawings = []
    specs = [
        (1, "open", plans["maps"][0]),
        (2, "open", plans["maps"][1]),
        (3, "open", plans["maps"][2]),
        (2, "closed", plans["replacement"]),
    ]
    for floor, revision, entry in specs:
        parsed = parse_svg_public(materials / f"floor-{floor}-{revision}.svg")
        hidden = [
            {"key": r["key"], "name": r["name"]}
            for r in entry.get("rooms", [])
            if not r.get("visible")
        ]
        internal_fields = sorted({r.get("internal", "") for r in entry.get("rooms", []) if r.get("internal")})
        drawings.append({
            "floor": floor,
            "revision": revision,
            "routesIncluded": parsed.routes,
            "markersIncluded": parsed.exits,
            "legendsApproved": list(parsed.legend.keys()),
            "rejected": parsed.rejected,
            "publicLocationCount": len(public_rooms(entry)),
            "internalHiddenLocations": hidden,
            "internalWorkTags": internal_fields[:4] + (["…"] if len(internal_fields) > 4 else []),
            "guide": entry.get("descriptions", {}),
        })
    return {
        "sharedLineartSymbols": len(plans["shared"]),
        "releases": {
            "open": handover["releaseOpen"],
            "closed": handover["releaseClosed"],
        },
        "drawings": drawings,
    }
