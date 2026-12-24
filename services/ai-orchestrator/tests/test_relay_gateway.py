from __future__ import annotations

import json

import httpx
import pytest

from app.agents.gateway import ModelGateway, Unavailable, unwrap_json_fence
from forma.v1 import core_pb2 as pb


def _resolved(base_url: str, model_id: str = "gpt-6.3-astra", api_key: str = "fixture-key"):
    return pb.ResolveModelResponse(
        model=pb.ModelConfig(
            id="cfg-relay-1",
            version=1,
            enabled=True,
            is_default=True,
            base_url=base_url,
            model_id=model_id,
            timeout_seconds=15,
            max_retries=0,
        ),
        api_key=api_key,
    )


def test_dynamic_wildcard_allows_public_relays_and_blocks_ssrf(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AI_MODEL_BASE_URLS", "*")

    gw = ModelGateway(_resolved("https://fast-jp.lai.vc/responses"))
    assert gw.protocol == "responses"
    assert gw.base == "https://fast-jp.lai.vc/responses"

    gw_direct = ModelGateway(_resolved("https://relay.example.com/v1/chat/completions"))
    assert gw_direct.protocol == "chat_completions_direct"

    gw_std = ModelGateway(_resolved("https://openrouter.ai/api/v1"))
    assert gw_std.protocol == "chat_completions"

    for blocked in [
        "http://fast-jp.lai.vc/responses",
        "http://127.0.0.1:8080/v1",
        "https://127.0.0.1/v1",
        "https://localhost/v1",
        "https://metadata.internal/v1",
        "https://169.254.169.254/latest/meta-data",
        "https://10.0.0.5/v1",
        "https://192.168.1.2/v1",
        "https://100.64.0.1/v1",
        "https://user:pass@fast-jp.lai.vc/responses",
    ]:
        with pytest.raises(Unavailable):
            ModelGateway(_resolved(blocked))


def test_responses_api_standard_reasoning_and_fenced_json(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AI_MODEL_BASE_URLS", "*")
    monkeypatch.setattr("app.agents.gateway._verify_dns_public", lambda host: None)
    seen: list[httpx.Request] = []

    def respond(self, request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(
            200,
            json={
                "id": "resp_1",
                "status": "completed",
                "output": [
                    {"type": "reasoning", "summary": []},
                    {
                        "type": "message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": '```json\n{"intent":"query"}\n```'}],
                    },
                ],
                "usage": {"input_tokens": 12, "output_tokens": 8, "total_tokens": 20},
            },
        )

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", respond)
    gw = ModelGateway(_resolved("https://fast-jp.lai.vc/responses"))
    decision = gw.classify("统计客户状态", "customers")
    assert decision.intent == "query"
    assert len(seen) == 1
    assert str(seen[0].url) == "https://fast-jp.lai.vc/responses"
    assert seen[0].headers["authorization"] == "Bearer fixture-key"
    body = json.loads(seen[0].content)
    assert body["model"] == "gpt-6.3-astra"
    assert "instructions" in body and "input" in body
    assert gw.usage == [{"input": 12, "output": 8, "total": 20}]


def test_responses_api_minimal_payload_fallback_and_sse(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AI_MODEL_BASE_URLS", "*")
    monkeypatch.setattr("app.agents.gateway._verify_dns_public", lambda host: None)
    payloads: list[dict] = []

    def respond_minimal(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        payloads.append(body)
        if "instructions" in body:
            return httpx.Response(400, json={"error": "unsupported parameter: instructions"})
        return httpx.Response(200, json={"output_text": "OK"})

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", respond_minimal)
    gw = ModelGateway(_resolved("https://fast-jp.lai.vc/responses"))
    assert gw.complete("Respond with OK only.", "ping", probe=True) == "OK"
    assert len(payloads) == 2
    assert list(payloads[1].keys()) == ["model", "input"]

    # SSE response on /responses endpoint is also parsed cleanly.
    sse_body = (
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"{\\"intent\\":"}\n\n'
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"\\"change\\"}"}\n\n'
        "data: [DONE]\n\n"
    )
    monkeypatch.setattr(
        httpx.HTTPTransport,
        "handle_request",
        lambda self, req: httpx.Response(200, headers={"content-type": "text/event-stream"}, text=sse_body),
    )
    assert gw.classify("给客户表加一个备注字段", "customers").intent == "change"


def test_direct_chat_completions_and_token_limit_fallback(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("AI_MODEL_BASE_URLS", "*")
    monkeypatch.setattr("app.agents.gateway._verify_dns_public", lambda host: None)
    seen_urls: list[str] = []
    seen_bodies: list[dict] = []

    def respond(self, request: httpx.Request) -> httpx.Response:
        seen_urls.append(str(request.url))
        body = json.loads(request.content)
        seen_bodies.append(body)
        if "max_tokens" in body:
            return httpx.Response(
                400,
                json={"error": {"message": "Use max_completion_tokens instead of max_tokens"}},
            )
        return httpx.Response(
            200,
            json={
                "id": "chat-1",
                "object": "chat.completion",
                "created": 1,
                "model": "gpt-6.3-astra",
                "choices": [
                    {
                        "index": 0,
                        "finish_reason": "STOP",
                        "message": {"role": "assistant", "content": '{"intent":"query"}'},
                    }
                ],
            },
        )

    monkeypatch.setattr(httpx.HTTPTransport, "handle_request", respond)
    gw = ModelGateway(_resolved("https://relay.example.com/v1/chat/completions"))
    assert gw.classify("查询客户", "customers").intent == "query"
    assert seen_urls == [
        "https://relay.example.com/v1/chat/completions",
        "https://relay.example.com/v1/chat/completions",
    ]
    assert "max_tokens" in seen_bodies[0]
    assert "max_completion_tokens" in seen_bodies[1]
    assert unwrap_json_fence('```json\n{"a": 1}\n```') == '{"a": 1}'


def test_tun_fake_ip_allowed_for_public_domain_only(monkeypatch: pytest.MonkeyPatch) -> None:
    from app.agents.gateway import _verify_dns_public

    monkeypatch.setenv("AI_MODEL_BASE_URLS", "*")
    # Raw 198.18.x.x IP literal in URL is still rejected.
    with pytest.raises(Unavailable):
        ModelGateway(_resolved("https://198.18.0.92/chat/completions"))

    # Public domain resolving to 198.18.x.x via local TUN Fake-IP proxy is permitted.
    monkeypatch.setattr(
        "socket.getaddrinfo",
        lambda host, port, type=0: [(2, 1, 6, "", ("198.18.0.92", 0))],
    )
    _verify_dns_public("fast-jp.lai.vc")

    # Public domain resolving to real private/metadata IP is still strictly blocked.
    monkeypatch.setattr(
        "socket.getaddrinfo",
        lambda host, port, type=0: [(2, 1, 6, "", ("169.254.169.254", 0))],
    )
    with pytest.raises(Unavailable):
        _verify_dns_public("evil-rebind.example.com")

