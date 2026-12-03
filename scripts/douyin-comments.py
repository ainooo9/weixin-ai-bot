#!/usr/bin/env python3
"""抓取抖音视频评论并生成 Excel。

数据源优先用 monid 的 TikHub 评论接口，按游标偏移并行抓取，速度比逐页串行快很多。
默认抓全部可访问的一级评论，再按回复数从多到少补抓高回复评论的二级回复。
性价比拐点：只抓回复数 >= 5 的评论，约用 13% 的回复页数换取 58% 的回复。
--limit 可只抓前 N 条，--no-replies 关闭二级回复。
"""
from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from typing import Any

from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

MOBILE_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) "
    "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"
)
DEFAULT_OUT_DIR = os.environ.get("WECHAT_OUTBOX_DIR") or os.path.join(
    tempfile.gettempdir(), "weixin-bot-outbox"
)
BEIJING = timezone(timedelta(hours=8))
PAGE_SIZE = 20
DEFAULT_WORKERS = 12
DEFAULT_MAX_PAGES = 300
DEFAULT_TIME_LIMIT = 120
DEFAULT_REPLY_MIN = 5
DEFAULT_REPLY_PAGES = 40
DEFAULT_REPLY_WORKERS = 6
REPLY_ENDPOINT = "/api/v1/douyin/app/v3/fetch_video_comment_replies"


class FetchError(RuntimeError):
    pass


def resolve_video_id(raw: str) -> str:
    value = (raw or "").strip()
    if re.fullmatch(r"\d{10,}", value):
        return value

    req = urllib.request.Request(value, headers={"User-Agent": MOBILE_UA})
    try:
        with urllib.request.urlopen(req, timeout=30) as response:
            final_url = response.geturl()
    except Exception as exc:  # noqa: BLE001 - surface a short actionable error
        raise FetchError(f"打不开这个抖音链接：{exc}") from exc

    match = re.search(r"/video/(\d+)", final_url) or re.search(
        r"[?&]modal_id=(\d+)", final_url
    )
    if not match:
        raise FetchError(f"没有从链接里找到视频 ID：{final_url}")
    return match.group(1)


def find_monid() -> str:
    configured = os.environ.get("MONID_BIN")
    if configured:
        return configured
    return "monid"


def _run_command(args: list[str], timeout: int = 120) -> str:
    command = args
    if os.name == "nt":
        command = ["cmd.exe", "/c", *args]
    proc = subprocess.run(
        command,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )
    output = (proc.stdout or "").strip()
    if proc.returncode != 0 and not output:
        raise FetchError((proc.stderr or "").strip()[:500] or "monid 调用失败")
    return output


def _parse_monid_json(output: str) -> dict[str, Any]:
    start = output.find("{")
    end = output.rfind("}")
    if start < 0 or end < start:
        raise FetchError(f"monid 没有返回 JSON：{output[:300]}")
    try:
        return json.loads(output[start : end + 1])
    except json.JSONDecodeError as exc:
        raise FetchError(f"monid 返回的不是有效 JSON：{exc}") from exc


def _result_payload(result: dict[str, Any]) -> dict[str, Any]:
    if result.get("status") != "COMPLETED":
        provider = result.get("providerResponse") or {}
        raise FetchError(
            f"接口没有完成（{result.get('status')}）："
            f"{json.dumps(provider, ensure_ascii=False)[:400]}"
        )

    output = result.get("output") or {}
    if not isinstance(output, dict):
        return {}
    data = output.get("data")
    if isinstance(data, dict) and data.get("download_link"):
        with urllib.request.urlopen(data["download_link"], timeout=30) as response:
            return json.loads(response.read().decode("utf-8", "replace"))
    return output


def _normalize_tikhub(comment: dict[str, Any]) -> dict[str, Any]:
    user = comment.get("user") or {}
    return {
        "id": comment.get("cid"),
        "authorNickname": user.get("nickname") or "",
        "authorUniqueId": user.get("unique_id") or user.get("short_id") or user.get("uid") or "",
        "authorSecUserId": user.get("sec_uid") or "",
        "ipLabel": comment.get("ip_label") or "",
        "text": comment.get("text") or "",
        "likes": comment.get("digg_count") or 0,
        "replyCount": comment.get("reply_comment_total") or 0,
        "createdUtc": comment.get("create_time"),
    }


def _normalize_reply(reply: dict[str, Any], parent_id: str) -> dict[str, Any]:
    user = reply.get("user") or {}
    reply_to = reply.get("reply_to_reply_id") or ""
    return {
        "id": reply.get("cid"),
        # reply_id 才是这条回复所属的一级评论；
        # root_comment_id 是楼中楼里第一条回复的 id，不能用来挂树。
        "parentId": str(reply.get("reply_id") or parent_id),
        "replyToId": "" if str(reply_to) in ("", "0") else str(reply_to),
        "authorNickname": user.get("nickname") or "",
        "authorUniqueId": user.get("unique_id") or user.get("short_id") or user.get("uid") or "",
        "authorSecUserId": user.get("sec_uid") or "",
        "ipLabel": reply.get("ip_label") or "",
        "text": reply.get("text") or "",
        "likes": reply.get("digg_count") or 0,
        "replyCount": reply.get("comment_reply_total") or 0,
        "createdUtc": reply.get("create_time"),
    }


def _run_tikhub_page(
    video_id: str, cursor: int, timeout: int
) -> tuple[list[dict[str, Any]], int | None]:
    query = json.dumps(
        {"aweme_id": video_id, "cursor": cursor, "count": PAGE_SIZE},
        ensure_ascii=False,
    )
    raw = _run_command(
        [
            find_monid(),
            "run",
            "-p",
            "tikhub",
            "-e",
            "/api/v1/douyin/app/v3/fetch_video_comments",
            "--query",
            query,
            "--wait",
            "90",
            "--json",
        ],
        timeout=timeout,
    )
    payload = _result_payload(_parse_monid_json(raw))
    comments = payload.get("comments") or []
    total = payload.get("total")
    return [_normalize_tikhub(item) for item in comments if isinstance(item, dict)], total


def _run_anyapi_page(
    video_id: str, cursor: int, timeout: int
) -> tuple[list[dict[str, Any]], int | None]:
    body = json.dumps({"videoId": video_id, "cursor": cursor}, ensure_ascii=False)
    raw = _run_command(
        [
            find_monid(),
            "run",
            "-p",
            "anyapi",
            "-e",
            "/douyin.video_comments",
            "-i",
            body,
            "--wait",
            "90",
            "--json",
        ],
        timeout=timeout,
    )
    payload = _result_payload(_parse_monid_json(raw))
    data = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(data, dict):
        data = payload if isinstance(payload, dict) else {}
    comments = data.get("comments") or []
    total = data.get("total")
    return [item for item in comments if isinstance(item, dict)], total


def run_page(
    video_id: str, cursor: int, timeout: int = 60
) -> tuple[list[dict[str, Any]], int | None]:
    try:
        return _run_tikhub_page(video_id, cursor, timeout)
    except subprocess.TimeoutExpired:
        raise
    except Exception as first_error:  # noqa: BLE001 - TikHub 失败时退到 AnyAPI
        try:
            return _run_anyapi_page(video_id, cursor, timeout)
        except Exception as second_error:  # noqa: BLE001
            raise FetchError(
                f"第 {cursor} 条开始的一页抓取失败：{first_error}；备用接口也失败：{second_error}"
            ) from second_error


def run_reply_page(
    video_id: str, comment_id: str, cursor: int, timeout: int = 60
) -> list[dict[str, Any]]:
    query = json.dumps(
        {
            "item_id": video_id,
            "comment_id": comment_id,
            "cursor": cursor,
            "count": PAGE_SIZE,
        },
        ensure_ascii=False,
    )
    raw = _run_command(
        [
            find_monid(),
            "run",
            "-p",
            "tikhub",
            "-e",
            REPLY_ENDPOINT,
            "--query",
            query,
            "--wait",
            "90",
            "--json",
        ],
        timeout=timeout,
    )
    payload = _result_payload(_parse_monid_json(raw))
    replies = payload.get("comments") or []
    return [
        _normalize_reply(item, comment_id)
        for item in replies
        if isinstance(item, dict) and item.get("cid")
    ]


def fetch_comments(
    video_id: str,
    limit: int | None,
    max_pages: int,
    workers: int,
    deadline: float | None,
) -> tuple[
    list[dict[str, Any]], int | None, int, int, bool, bool, bool, bool, float
]:
    started = time.time()
    time_left_text = (
        "不限" if deadline is None else f"{max(0, int(deadline - started))} 秒"
    )
    seen: dict[str, dict[str, Any]] = {}
    total: int | None = None

    first_timeout = 60
    if deadline is not None:
        first_timeout = max(8, min(60, int(deadline - time.time()) + 5))
    first_comments, total = run_page(video_id, 0, timeout=first_timeout)
    for comment in first_comments:
        if comment.get("id"):
            seen[comment["id"]] = comment

    max_positions = (total if total and total > 0 else 2000)
    if limit is not None:
        # 去重率大约八成，多抓一些位置才能凑够用户要的条数。
        max_positions = min(max_positions, max(limit + PAGE_SIZE * 2, limit * 2))
    capped = False
    if max_pages > 0 and max_pages * PAGE_SIZE < max_positions:
        max_positions = max_pages * PAGE_SIZE
        capped = True

    offsets = list(range(PAGE_SIZE, max_positions + PAGE_SIZE, PAGE_SIZE))
    print(
        f"接口总数 {total if total is not None else '未知'}，计划抓 {len(offsets) + 1} 页，"
        f"并发 {workers}，剩余时间 {time_left_text}",
        file=sys.stderr,
    )

    pages_done = 1
    failed_offsets: list[int] = []
    timed_out = False
    exhausted = False
    tail_done = False
    stalled = False
    duplicate_streak = 0
    empty_offsets: set[int] = set()
    pending: dict[concurrent.futures.Future, int] = {}
    next_index = 0
    last_report = 1

    def submit_next(pool: concurrent.futures.ThreadPoolExecutor) -> None:
        nonlocal next_index
        while next_index < len(offsets) and len(pending) < workers * 2:
            if deadline is not None and time.time() >= deadline:
                return
            cursor = offsets[next_index]
            next_index += 1
            call_timeout = 60
            if deadline is not None:
                remaining = deadline - time.time()
                if remaining <= 0:
                    return
                call_timeout = max(8, min(60, int(remaining) + 5))
            future = pool.submit(run_page, video_id, cursor, call_timeout)
            pending[future] = cursor

    pool = concurrent.futures.ThreadPoolExecutor(max_workers=workers)
    try:
        submit_next(pool)
        while pending:
            wait_timeout = None
            if deadline is not None:
                remaining = deadline - time.time()
                if remaining <= 0:
                    timed_out = True
                    break
                wait_timeout = remaining
            done, _ = concurrent.futures.wait(
                pending.keys(),
                timeout=wait_timeout,
                return_when=concurrent.futures.FIRST_COMPLETED,
            )
            if not done:
                timed_out = True
                break

            for future in done:
                cursor = pending.pop(future)
                try:
                    comments, _ = future.result()
                except Exception as exc:  # noqa: BLE001 - 失败的页最后重试
                    failed_offsets.append(cursor)
                    print(f"第 {cursor} 条开始的一页失败：{exc}", file=sys.stderr)
                    continue
                pages_done += 1
                before = len(seen)
                if not comments:
                    empty_offsets.add(cursor)
                for comment in comments:
                    comment_id = comment.get("id")
                    if comment_id and comment_id not in seen:
                        seen[comment_id] = comment
                # 整页都是已经见过的评论，说明接口在重复下发（多半是限流）。
                # 连续 15 页这样，结果大概率不全，要如实标出来。
                if comments and len(seen) == before:
                    duplicate_streak += 1
                    if duplicate_streak >= 15:
                        stalled = True
                elif comments:
                    duplicate_streak = 0

            if pages_done - last_report >= 20:
                last_report = pages_done
                print(
                    f"已抓 {pages_done} 页，累计去重 {len(seen)} 条，"
                    f"用时 {time.time() - started:.1f} 秒",
                    file=sys.stderr,
                )

            if limit is not None and len(seen) >= limit:
                break
            # 并发完成顺序是乱的，按游标顺序从高位往低位数连续空页。
            # 确认空尾后不再提交新页，等已经在跑的页收完再停，避免漏数据。
            if not tail_done:
                empty_run = 0
                for cursor in reversed(offsets[:next_index]):
                    if cursor in empty_offsets:
                        empty_run += 1
                    else:
                        break
                if next_index >= len(offsets) or empty_run >= max(8, workers // 2):
                    tail_done = True
            if tail_done:
                if not pending:
                    exhausted = not capped
                    break
            else:
                submit_next(pool)
    finally:
        for future in pending:
            future.cancel()
        pool.shutdown(wait=False, cancel_futures=True)

    final_failed = len(failed_offsets)
    remaining_for_retry = None if deadline is None else deadline - time.time()
    can_retry = remaining_for_retry is None or (
        remaining_for_retry >= 15 and len(failed_offsets) <= 10
    )
    if failed_offsets and can_retry:
        print(f"重试 {len(failed_offsets)} 个失败页", file=sys.stderr)
        final_failed = 0
        retry_timeout = 30
        if deadline is not None:
            retry_timeout = max(6, min(30, int(remaining_for_retry) + 5))
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(4, workers)) as retry_pool:
            futures = {
                retry_pool.submit(run_page, video_id, cursor, retry_timeout): cursor
                for cursor in failed_offsets
            }
            for future in concurrent.futures.as_completed(futures):
                cursor = futures[future]
                try:
                    comments, _ = future.result()
                except Exception as exc:  # noqa: BLE001
                    final_failed += 1
                    print(f"重试仍失败：第 {cursor} 条开始的一页：{exc}", file=sys.stderr)
                    continue
                pages_done += 1
                for comment in comments:
                    comment_id = comment.get("id")
                    if comment_id and comment_id not in seen:
                        seen[comment_id] = comment
    elif failed_offsets:
        print(
            f"到时间上限或剩余时间不足，放弃重试 {len(failed_offsets)} 个失败页",
            file=sys.stderr,
        )

    rows = sorted(seen.values(), key=lambda item: -(item.get("likes") or 0))
    if limit is not None:
        rows = rows[:limit]
    elapsed = round(time.time() - started, 1)
    print(
        f"抓取完成：{len(rows)} 条，用时 {elapsed} 秒，"
        f"到点停止={timed_out}，可抓完={exhausted}",
        file=sys.stderr,
    )
    return (
        rows,
        total,
        pages_done,
        final_failed,
        capped,
        timed_out,
        exhausted,
        stalled,
        elapsed,
    )


def fetch_replies(
    video_id: str,
    comments: list[dict[str, Any]],
    min_replies: int,
    max_pages: int,
    workers: int,
    deadline: float | None,
) -> tuple[list[dict[str, Any]], int, int, int, bool, bool, float]:
    """按回复数从多到少补抓二级回复。

    max_pages 是硬预算：只加入能整条装下的评论，避免抓一半的楼。
    """
    started = time.time()
    # 一级评论刚跑完一大串请求，回复接口再用 16 路并发容易被限流。
    # 这里单独降到 6 路，慢一两秒但稳定。
    workers = max(1, min(workers, DEFAULT_REPLY_WORKERS))
    selected = sorted(
        (
            comment
            for comment in comments
            if comment.get("id")
            and int(comment.get("replyCount") or 0) >= min_replies
        ),
        key=lambda item: -(int(item.get("replyCount") or 0)),
    )

    tasks: list[tuple[str, int]] = []
    capped = False
    for comment in selected:
        count = int(comment.get("replyCount") or 0)
        pages_needed = (count + PAGE_SIZE - 1) // PAGE_SIZE
        if max_pages > 0 and len(tasks) + pages_needed > max_pages:
            capped = True
            break
        comment_id = str(comment["id"])
        tasks.extend((comment_id, cursor) for cursor in range(0, count, PAGE_SIZE))

    scheduled_comments = len({comment_id for comment_id, _ in tasks})
    if not tasks:
        return [], 0, 0, 0, capped, False, 0.0

    print(
        f"二级回复：选中 {scheduled_comments} 条评论，计划 {len(tasks)} 页，"
        f"并发 {workers}",
        file=sys.stderr,
    )

    seen: dict[str, dict[str, Any]] = {}
    pending: dict[concurrent.futures.Future, tuple[str, int]] = {}
    failed: list[tuple[str, int]] = []
    next_index = 0
    pages_done = 0
    timed_out = False

    def submit_next(pool: concurrent.futures.ThreadPoolExecutor) -> None:
        nonlocal next_index
        while next_index < len(tasks) and len(pending) < workers * 2:
            if deadline is not None and time.time() >= deadline:
                return
            comment_id, cursor = tasks[next_index]
            call_timeout = 60
            if deadline is not None:
                remaining = deadline - time.time()
                if remaining <= 0:
                    return
                call_timeout = max(8, min(60, int(remaining) + 5))
            next_index += 1
            future = pool.submit(
                run_reply_page, video_id, comment_id, cursor, call_timeout
            )
            pending[future] = (comment_id, cursor)

    pool = concurrent.futures.ThreadPoolExecutor(max_workers=workers)
    try:
        submit_next(pool)
        while pending:
            wait_timeout = None
            if deadline is not None:
                remaining = deadline - time.time()
                if remaining <= 0:
                    timed_out = True
                    break
                wait_timeout = remaining
            done, _ = concurrent.futures.wait(
                pending.keys(),
                timeout=wait_timeout,
                return_when=concurrent.futures.FIRST_COMPLETED,
            )
            if not done:
                timed_out = True
                break

            for future in done:
                task = pending.pop(future)
                try:
                    replies = future.result()
                except Exception as exc:  # noqa: BLE001 - 失败的页最后重试
                    failed.append(task)
                    print(
                        f"回复页失败（评论 {task[0]}，游标 {task[1]}）：{exc}",
                        file=sys.stderr,
                    )
                    continue
                pages_done += 1
                for reply in replies:
                    reply_id = reply.get("id")
                    if reply_id and reply_id not in seen:
                        seen[reply_id] = reply
            submit_next(pool)
    finally:
        for future in pending:
            future.cancel()
        pool.shutdown(wait=False, cancel_futures=True)

    # 回复页失败大多是短时限流，冷却后降并发再试两轮。
    pending_retry = list(failed)
    for attempt in range(1, 3):
        if not pending_retry:
            break
        remaining_for_retry = None if deadline is None else deadline - time.time()
        if remaining_for_retry is not None and remaining_for_retry < 8:
            print(
                f"剩余时间不足，放弃重试 {len(pending_retry)} 个回复页",
                file=sys.stderr,
            )
            break
        time.sleep(1.5 * attempt)
        print(f"第 {attempt} 次重试 {len(pending_retry)} 个回复页", file=sys.stderr)
        retry_timeout = 30
        if deadline is not None:
            retry_timeout = max(6, min(30, int(deadline - time.time()) + 5))
        next_failed: list[tuple[str, int]] = []
        with concurrent.futures.ThreadPoolExecutor(
            max_workers=min(4, workers)
        ) as retry_pool:
            futures = {
                retry_pool.submit(run_reply_page, video_id, cid, cur, retry_timeout): (
                    cid,
                    cur,
                )
                for cid, cur in pending_retry
            }
            for future in concurrent.futures.as_completed(futures):
                task = futures[future]
                try:
                    replies = future.result()
                except Exception as exc:  # noqa: BLE001
                    next_failed.append(task)
                    print(f"回复页第 {attempt} 次重试仍失败：{exc}", file=sys.stderr)
                    continue
                pages_done += 1
                for reply in replies:
                    reply_id = reply.get("id")
                    if reply_id and reply_id not in seen:
                        seen[reply_id] = reply
        pending_retry = next_failed

    final_failed = len(pending_retry)

    elapsed = round(time.time() - started, 1)
    print(
        f"二级回复完成：{len(seen)} 条，{pages_done} 页，用时 {elapsed} 秒",
        file=sys.stderr,
    )
    return (
        list(seen.values()),
        scheduled_comments,
        pages_done,
        final_failed,
        capped,
        timed_out,
        elapsed,
    )


def build_excel(
    video_id: str,
    rows: list[dict[str, Any]],
    replies: list[dict[str, Any]],
    total: int | None,
    pages: int,
    failed_pages: int,
    capped: bool,
    timed_out: bool,
    exhausted: bool,
    stalled: bool,
    reply_comments: int,
    reply_pages: int,
    reply_failed: int,
    reply_capped: bool,
    reply_timed_out: bool,
    reply_min: int,
    time_limit: int,
    elapsed: float,
    out_path: str,
) -> None:
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "评论列表"

    headers = [
        "序号",
        "评论者昵称",
        "抖音号",
        "IP属地",
        "评论内容",
        "点赞数",
        "回复数",
        "评论时间",
        "用户主页",
        "评论链接",
        "层级",
        "父评论ID",
        "回复对象",
    ]
    sheet.append(headers)

    header_fill = PatternFill("solid", fgColor="2F5597")
    header_font = Font(bold=True, color="FFFFFF", size=11)
    thin = Side(style="thin", color="BFBFBF")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)

    def created_text(value: Any) -> str:
        try:
            return datetime.fromtimestamp(int(value), BEIJING).strftime("%Y-%m-%d %H:%M")
        except (TypeError, ValueError, OSError):
            return ""

    def append_row(
        index: int, item: dict[str, Any], level: str, parent_id: str, reply_to: str
    ) -> None:
        user_id = item.get("authorUniqueId") or item.get("authorUserId") or ""
        sec_uid = item.get("authorSecUserId") or ""
        sheet.append(
            [
                index,
                item.get("authorNickname") or "",
                user_id,
                item.get("ipLabel") or "",
                item.get("text") or "",
                item.get("likes") or 0,
                item.get("replyCount") or 0,
                created_text(item.get("createdUtc")),
                f"https://www.douyin.com/user/{sec_uid}" if sec_uid else "",
                f"https://www.douyin.com/video/{video_id}?comment_id={item.get('id', '')}",
                level,
                parent_id,
                reply_to,
            ]
        )

    # 回复按父评论归档，跟在一级评论下面，读起来就是完整的一楼。
    top_ids = {str(comment.get("id")) for comment in rows if comment.get("id")}
    replies_by_parent: dict[str, list[dict[str, Any]]] = {}
    for reply in replies:
        parent = str(reply.get("parentId") or "")
        if parent in top_ids:
            replies_by_parent.setdefault(parent, []).append(reply)
    for items in replies_by_parent.values():
        items.sort(key=lambda item: -(item.get("likes") or 0))
    reply_names = {
        str(reply.get("id")): reply.get("authorNickname") or "" for reply in replies
    }

    index = 0
    for comment in rows:
        index += 1
        append_row(index, comment, "一级", "", "")
        for reply in replies_by_parent.get(str(comment.get("id")), []):
            index += 1
            reply_to = str(reply.get("replyToId") or "")
            append_row(
                index,
                reply,
                "二级",
                str(comment.get("id") or ""),
                reply_names.get(reply_to) or reply_to,
            )

    for cell in sheet[1]:
        cell.fill = header_fill
        cell.font = header_font
        cell.alignment = Alignment(horizontal="center", vertical="center")
        cell.border = border

    widths = [6, 22, 18, 10, 72, 10, 8, 18, 45, 55, 6, 24, 20]
    for index, width in enumerate(widths, 1):
        sheet.column_dimensions[get_column_letter(index)].width = width

    for row in sheet.iter_rows(min_row=2, max_row=sheet.max_row):
        for cell in row:
            cell.border = border
            cell.alignment = Alignment(
                vertical="center", wrap_text=(cell.column == 5)
            )

    sheet.freeze_panes = "A2"
    sheet.row_dimensions[1].height = 24

    info = workbook.create_sheet("抓取说明")
    info_rows = [
        ("视频ID", video_id),
        ("视频链接", f"https://www.douyin.com/video/{video_id}"),
        ("接口显示评论总数", total if total is not None else "未知"),
        ("一级评论数", len(rows)),
        ("二级回复数（已抓）", len(replies)),
        ("合计行数", len(rows) + len(replies)),
        ("回复抓取范围", f"回复数≥{reply_min} 的一级评论，按回复数从多到少"),
        ("有回复的评论数（已抓）", reply_comments),
        ("抓取页数（一级/回复）", f"{pages} / {reply_pages}"),
        ("失败页数（一级/回复）", f"{failed_pages} / {reply_failed}"),
        (
            "是否因页数上限截断",
            f"一级：{'是' if capped else '否'}；回复：{'是' if reply_capped else '否'}",
        ),
        ("时间上限（秒）", time_limit if time_limit > 0 else "不限"),
        ("实际用时（秒）", elapsed),
        (
            "是否到时间上限停止",
            f"一级：{'是' if timed_out else '否'}；回复：{'是' if reply_timed_out else '否'}",
        ),
        ("是否抓完可访问评论", "是" if exhausted else "否"),
        (
            "是否遇到接口重复页（可能限流）",
            "是，结果可能不全，建议隔一会儿重跑" if stalled else "否",
        ),
        ("费用估算（美元）", round((pages + reply_pages) * 0.001, 4)),
        ("抓取方式", "monid TikHub 评论/回复接口，游标偏移并行抓取，到时间上限即停"),
        ("抓取时间", datetime.now(BEIJING).strftime("%Y-%m-%d %H:%M")),
    ]
    for row in info_rows:
        info.append(list(row))
    info.column_dimensions["A"].width = 26
    info.column_dimensions["B"].width = 70
    for row in info.iter_rows(min_row=1, max_row=info.max_row):
        row[0].font = Font(bold=True)
        row[0].fill = PatternFill("solid", fgColor="D9E2F3")
        for cell in row:
            cell.border = border
            cell.alignment = Alignment(vertical="center", wrap_text=True)

    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    workbook.save(out_path)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="抓取抖音评论并生成 Excel")
    parser.add_argument("url", help="抖音分享链接或视频 ID")
    parser.add_argument(
        "--limit",
        type=int,
        default=None,
        help="只抓前 N 条；默认抓全部可访问的一级评论",
    )
    parser.add_argument(
        "--all",
        action="store_true",
        help="抓全部（默认行为，保留此参数兼容旧命令）",
    )
    parser.add_argument(
        "--max-pages", type=int, default=DEFAULT_MAX_PAGES, help="最多抓多少页，防止失控"
    )
    parser.add_argument(
        "--workers", type=int, default=DEFAULT_WORKERS, help="并行抓取页数，默认 12"
    )
    parser.add_argument(
        "--time-limit",
        type=int,
        default=DEFAULT_TIME_LIMIT,
        help="最多抓多少秒，到点停止并返回已抓到的部分；0 表示不限时",
    )
    parser.add_argument(
        "--no-replies", action="store_true", help="不抓二级回复，只抓一级评论"
    )
    parser.add_argument(
        "--reply-min",
        type=int,
        default=DEFAULT_REPLY_MIN,
        help="只抓回复数不少于 N 的评论下的回复，默认 5",
    )
    parser.add_argument(
        "--reply-pages",
        type=int,
        default=DEFAULT_REPLY_PAGES,
        help="二级回复最多抓多少页，默认 40",
    )
    parser.add_argument("--out", help="输出 xlsx 路径")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    started = time.time()
    try:
        video_id = resolve_video_id(args.url)
        limit = None if args.all or args.limit is None else max(1, args.limit)
        time_limit = max(0, args.time_limit)
        deadline = started + time_limit if time_limit > 0 else None
        rows, total, pages, failed_pages, capped, timed_out, exhausted, stalled, _ = (
            fetch_comments(
                video_id,
                limit,
                max(1, args.max_pages),
                max(1, args.workers),
                deadline,
            )
        )
        if not rows:
            raise FetchError("没有抓到评论")

        replies: list[dict[str, Any]] = []
        reply_comments = 0
        reply_pages = 0
        reply_failed = 0
        reply_capped = False
        reply_timed_out = False
        if not args.no_replies:
            (
                replies,
                reply_comments,
                reply_pages,
                reply_failed,
                reply_capped,
                reply_timed_out,
                _,
            ) = fetch_replies(
                video_id,
                rows,
                max(1, args.reply_min),
                max(0, args.reply_pages),
                max(1, args.workers),
                deadline,
            )

        elapsed = round(time.time() - started, 1)
        out_path = args.out or os.path.join(
            DEFAULT_OUT_DIR, f"抖音评论-{video_id}.xlsx"
        )
        if not out_path.lower().endswith(".xlsx"):
            out_path += ".xlsx"
        build_excel(
            video_id,
            rows,
            replies,
            total,
            pages,
            failed_pages,
            capped,
            timed_out,
            exhausted,
            stalled,
            reply_comments,
            reply_pages,
            reply_failed,
            reply_capped,
            reply_timed_out,
            max(1, args.reply_min),
            time_limit,
            elapsed,
            out_path,
        )
        print(
            json.dumps(
                {
                    "ok": True,
                    "videoId": video_id,
                    "rows": len(rows) + len(replies),
                    "topLevelRows": len(rows),
                    "replyRows": len(replies),
                    "replyComments": reply_comments,
                    "pages": pages,
                    "replyPages": reply_pages,
                    "failedPages": failed_pages,
                    "replyFailedPages": reply_failed,
                    "total": total,
                    "capped": capped,
                    "replyCapped": reply_capped,
                    "timedOut": timed_out,
                    "replyTimedOut": reply_timed_out,
                    "stalled": stalled,
                    "exhausted": exhausted,
                    "timeLimitSec": time_limit,
                    "elapsedSec": elapsed,
                    "costUsd": round((pages + reply_pages) * 0.001, 4),
                    "out": os.path.abspath(out_path),
                },
                ensure_ascii=False,
            )
        )
        return 0
    except FetchError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
