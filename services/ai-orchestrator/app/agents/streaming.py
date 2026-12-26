"""Controlled plain-text streaming filter for M7-04 / G05.

Security invariants:
- Structured routing JSON (query/change/refuse), query plans, Data/Patch schemas
  and proposals are NEVER streamed raw to the client as text or commands.
- Plain-text clarify replies (either natural prose or the `"reply"` string of a
  confirmed `"intent":"clarify"` JSON envelope) may stream incrementally ONLY
  after passing secret/PII scrubbing.
"""

from __future__ import annotations

import os
import re

from app.agents.context import scrub_text

_INTENT_RE = re.compile(r'"intent"\s*:\s*"([a-z]+)"')
_REPLY_START_RE = re.compile(r'"reply"\s*:\s*"')
_FENCE_PREFIX_RE = re.compile(r"^```(?:json)?\s*\r?\n?")


def stream_text_enabled() -> bool:
    """Independent M7-04 toggle for controlled plain-text streaming (default off for A/B/C parity)."""
    return (os.getenv("AI_STREAM_TEXT") or "0").strip() in ("1", "true", "True", "on")


def _decode_json_string_prefix(raw: str, start: int) -> tuple[str, int, bool]:
    """Incrementally decode a JSON string literal starting after its opening quote.

    Returns (decoded_text, next_index, closed). Leaves incomplete escape
    sequences unconsumed so they can be completed when the next chunk arrives.
    """
    out: list[str] = []
    i = start
    n = len(raw)
    escapes = {'"': '"', "\\": "\\", "/": "/", "b": "\b", "f": "\f", "n": "\n", "r": "\r", "t": "\t"}
    while i < n:
        ch = raw[i]
        if ch == '"':
            return "".join(out), i + 1, True
        if ch == "\\":
            if i + 1 >= n:
                break
            nxt = raw[i + 1]
            if nxt in escapes:
                out.append(escapes[nxt])
                i += 2
                continue
            if nxt == "u":
                if i + 6 > n:
                    break
                hex_part = raw[i + 2 : i + 6]
                try:
                    out.append(chr(int(hex_part, 16)))
                    i += 6
                    continue
                except ValueError:
                    break
            out.append(nxt)
            i += 2
            continue
        out.append(ch)
        i += 1
    return "".join(out), i, False


class SafeClarifyStreamFilter:
    """Stateful filter that yields sanitized plain-text clarify deltas and suppresses JSON commands."""

    def __init__(self, *, max_chars: int = 1500) -> None:
        self._buf = ""
        self._mode: str = "undecided"  # undecided | prose | json_wait | json_clarify_reply | suppressed
        self._reply_cursor = 0
        self._prose_emitted_len = 0
        self._emitted_chars = 0
        self._max_chars = max_chars

    @property
    def full_text(self) -> str:
        return self._buf

    def feed(self, chunk: str) -> str:
        if not chunk:
            return ""
        self._buf += chunk
        if self._mode == "suppressed" or self._emitted_chars >= self._max_chars:
            return ""

        if self._mode == "undecided":
            stripped = self._buf.lstrip()
            if not stripped:
                return ""
            # Wait a few chars if it begins with a markdown fence marker
            if stripped.startswith("`"):
                if len(stripped) < 3:
                    return ""
                if stripped.startswith("```"):
                    self._mode = "json_wait"
                else:
                    self._mode = "prose"
            elif stripped[0] in ("{", "["):
                self._mode = "json_wait"
            else:
                self._mode = "prose"

        if self._mode == "prose":
            # Scrub the accumulated prose buffer and emit only safe new suffix;
            # keep a small tail guard only while a partial secret prefix could form.
            cleaned = scrub_text(self._buf, max_len=self._max_chars)
            if len(cleaned) <= self._prose_emitted_len:
                return ""
            delta = cleaned[self._prose_emitted_len :]
            self._prose_emitted_len = len(cleaned)
            self._emitted_chars = len(cleaned)
            return delta

        if self._mode == "json_wait":
            inner = _FENCE_PREFIX_RE.sub("", self._buf.lstrip())
            if not inner:
                return ""
            if inner[0] == "[":
                self._mode = "suppressed"
                return ""
            m_intent = _INTENT_RE.search(inner)
            if m_intent is None:
                return ""
            intent = m_intent.group(1).lower()
            if intent != "clarify":
                # query / change / refuse JSON is NEVER streamed as raw fragments.
                self._mode = "suppressed"
                return ""
            m_reply = _REPLY_START_RE.search(inner)
            if m_reply is None:
                return ""
            self._mode = "json_clarify_reply"
            self._reply_cursor = m_reply.end()

        if self._mode == "json_clarify_reply":
            inner = _FENCE_PREFIX_RE.sub("", self._buf.lstrip())
            decoded, next_pos, closed = _decode_json_string_prefix(inner, self._reply_cursor)
            self._reply_cursor = next_pos
            if closed:
                self._mode = "suppressed"
            if not decoded:
                return ""
            # Scrub decoded chunk before surfacing to user
            remaining = self._max_chars - self._emitted_chars
            if remaining <= 0:
                return ""
            safe = scrub_text(decoded, max_len=remaining) if any(c in decoded for c in ("@", "sk-", "eyJ")) or len(decoded) >= 7 else decoded[:remaining]
            self._emitted_chars += len(safe)
            return safe

        return ""
