"""Isolated end-to-end M3-4 synchronous XLSX export verification (BFF -> Python -> Go Core)."""

from __future__ import annotations

import io
import json
import os
import zipfile
from pathlib import Path

import httpx
import openpyxl

EXAMPLES = Path(__file__).resolve().parents[3] / "examples" / "schemas"
XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


def login_bff(base_url: str, origin: str, email: str, password: str) -> tuple[httpx.Client, dict[str, str]]:
    client = httpx.Client(base_url=base_url, timeout=30.0)
    res = client.post(
        "/api/login",
        headers={"Origin": origin, "Content-Type": "application/json"},
        json={"email": email, "password": password},
    )
    assert res.status_code == 200, res.text
    csrf = res.json()["csrfToken"]
    headers = {"Origin": origin, "X-CSRF-Token": csrf}
    return client, headers


def submit_and_approve(client: httpx.Client, headers: dict[str, str], payload: dict, key: str):
    created = client.post(
        "/api/proposals",
        headers={**headers, "Idempotency-Key": key},
        json=payload,
    )
    assert created.status_code == 200, created.text
    prop = created.json()["proposal"]
    approved = client.post(
        f"/api/proposals/{prop['proposalId']}/approve",
        headers=headers,
        json={"baseRevision": prop["baseRevision"], "planHash": prop["planHash"]},
    )
    assert approved.status_code == 200, approved.text
    return approved.json()["result"]


def publish_with_export(
    client: httpx.Client,
    headers: dict[str, str],
    example_dir: str,
    resource: str,
    action_id: str,
    columns: list[str],
):
    data = json.loads((EXAMPLES / example_dir / "data.json").read_bytes())
    data["revision"] = 0
    submit_and_approve(
        client,
        headers,
        {
            "schemaVersion": "1.0",
            "resource": resource,
            "baseRevision": 0,
            "summary": f"Create {resource}",
            "operations": [{"op": "create_resource", "dataSchema": data}],
        },
        f"m34-create-{resource}",
    )
    submit_and_approve(
        client,
        headers,
        {
            "schemaVersion": "1.0",
            "resource": resource,
            "baseRevision": 1,
            "summary": f"Mount export on {resource}",
            "operations": [
                {
                    "op": "mount_action",
                    "action": {
                        "id": action_id,
                        "label": "导出 Excel",
                        "scope": "toolbar",
                        "variant": "outline",
                        "icon": "file-spreadsheet",
                        "permission": f"app:{resource}:export",
                        "handler": {
                            "kind": "builtin_export",
                            "format": "xlsx",
                            "columns": columns,
                            "asyncThresholdRows": 5000,
                        },
                        "enabled": True,
                    },
                }
            ],
        },
        f"m34-mount-{resource}",
    )


def test_sync_xlsx_export_end_to_end():
    bff_url = os.environ["FORMA_TEST_BFF_URL"]
    origin = os.environ["BFF_ORIGIN"]
    password = os.environ["FORMA_TEST_PASSWORD"]
    admin_email = os.environ["FORMA_OPERATOR_EMAIL"]

    admin, admin_h = login_bff(bff_url, origin, admin_email, password)
    reader, reader_h = login_bff(bff_url, origin, "reader@example.test", password)
    nophone, nophone_h = login_bff(bff_url, origin, "nophone@example.test", password)

    try:
        publish_with_export(
            admin,
            admin_h,
            "customer",
            "customers",
            "export_excel",
            ["full_name", "phone", "company", "status", "created_at"],
        )
        publish_with_export(
            admin,
            admin_h,
            "order",
            "orders",
            "export_orders",
            ["order_no", "amount", "status", "order_date"],
        )

        # Seed active, formula-like, and soft-deleted customers.
        r1 = admin.post(
            "/api/resources/customers/records",
            headers=admin_h,
            json={
                "payload": {
                    "full_name": "=SUM(A1:A2)",
                    "phone": "13900000001",
                    "company": "星河科技",
                    "status": "active",
                }
            },
        )
        assert r1.status_code == 201, r1.text
        r2 = admin.post(
            "/api/resources/customers/records",
            headers=admin_h,
            json={
                "payload": {
                    "full_name": "乙",
                    "phone": "13900000002",
                    "company": "星河科技",
                    "status": "active",
                }
            },
        )
        assert r2.status_code == 201, r2.text
        del_id = r2.json()["recordId"]
        d2 = admin.request(
            "DELETE",
            f"/api/resources/customers/records/{del_id}",
            headers=admin_h,
            json={"expectedRowVersion": 1},
        )
        assert d2.status_code == 200, d2.text
        r3 = admin.post(
            "/api/resources/customers/records",
            headers=admin_h,
            json={"payload": {"full_name": "+1+1", "phone": "13900000003", "status": "lead"}},
        )
        assert r3.status_code == 201, r3.text

        # 1. Filtered export (active): 1 row, exact 5 Chinese headers, formula literal string.
        active_filters = json.dumps([{"field": "status", "operator": "eq", "value": "active"}])
        res = admin.post(
            "/api/resources/customers/actions/export_excel/export",
            headers={**admin_h, "X-Request-Id": "m34-e2e-active"},
            json={"expectedRevision": 2, "filters": active_filters},
        )
        assert res.status_code == 200, res.text
        assert res.headers["content-type"].startswith(XLSX_TYPE)
        assert res.headers["x-export-row-count"] == "1"
        raw = res.content
        with zipfile.ZipFile(io.BytesIO(raw)) as zf:
            xml = zf.read("xl/worksheets/sheet1.xml").decode("utf-8")
            assert "<f>" not in xml and "<f " not in xml
        wb = openpyxl.load_workbook(io.BytesIO(raw), data_only=False)
        ws = wb.active
        assert ws.max_row == 2
        assert [ws.cell(1, i).value for i in range(1, 6)] == [
            "客户姓名",
            "手机号",
            "所属公司",
            "客户状态",
            "创建时间",
        ]
        assert ws.cell(2, 1).value == "=SUM(A1:A2)" and ws.cell(2, 1).data_type == "s"
        assert ws.cell(2, 2).value == "13900000001" and ws.cell(2, 2).data_type == "s"
        assert ws.cell(2, 3).value == "星河科技"
        assert ws.cell(2, 4).value == "已成交"

        # 2. Empty set (0 rows): valid workbook with Chinese headers only.
        empty_filters = json.dumps([{"field": "status", "operator": "eq", "value": "churned"}])
        empty = admin.post(
            "/api/resources/customers/actions/export_excel/export",
            headers={**admin_h, "X-Request-Id": "m34-e2e-empty"},
            json={"expectedRevision": 2, "filters": empty_filters},
        )
        assert empty.status_code == 200, empty.text
        assert empty.headers["x-export-row-count"] == "0"
        wb_empty = openpyxl.load_workbook(io.BytesIO(empty.content), data_only=False)
        ws_empty = wb_empty.active
        assert ws_empty.max_row == 1
        assert [ws_empty.cell(1, i).value for i in range(1, 6)] == [
            "客户姓名",
            "手机号",
            "所属公司",
            "客户状态",
            "创建时间",
        ]

        # 3. Authorization checks: reader and nophone cannot see or execute export_excel.
        for client, h, req_id in [
            (reader, reader_h, "m34-e2e-reader-deny"),
            (nophone, nophone_h, "m34-e2e-nophone-deny"),
        ]:
            schema_res = client.get("/api/resources/customers", headers={"Origin": origin})
            assert schema_res.status_code == 200, schema_res.text
            action_ids = [a["id"] for a in schema_res.json()["action"]["actions"]]
            assert "export_excel" not in action_ids
            denied = client.post(
                "/api/resources/customers/actions/export_excel/export",
                headers={**h, "X-Request-Id": req_id},
                json={"expectedRevision": 2, "filters": "[]"},
            )
            assert denied.status_code == 403, denied.text

        # 4. Stale revision returns 409.
        stale = admin.post(
            "/api/resources/customers/actions/export_excel/export",
            headers=admin_h,
            json={"expectedRevision": 1, "filters": "[]"},
        )
        assert stale.status_code == 409, stale.text

        # 5. Boundary: 5000 rows seeded by harness -> 200 with 5000 rows; 5001 -> 422 EXPORT_LIMIT_EXCEEDED.
        mode = os.getenv("FORMA_EXPORT_PHASE", "base")
        if mode == "5000":
            res5000 = admin.post(
                "/api/resources/orders/actions/export_orders/export",
                headers={**admin_h, "X-Request-Id": "m34-e2e-5000"},
                json={"expectedRevision": 2, "filters": "[]"},
            )
            assert res5000.status_code == 200, res5000.text
            assert res5000.headers["x-export-row-count"] == "5000"
            wb5000 = openpyxl.load_workbook(io.BytesIO(res5000.content), read_only=True)
            assert wb5000.active.max_row == 5001
            wb5000.close()
    finally:
        admin.close()
        reader.close()
        nophone.close()


def test_sync_xlsx_export_boundaries_5000_and_5001():
    if os.getenv("FORMA_EXPORT_BOUNDARY") != "1":
        return
    bff_url = os.environ["FORMA_TEST_BFF_URL"]
    origin = os.environ["BFF_ORIGIN"]
    password = os.environ["FORMA_TEST_PASSWORD"]
    admin_email = os.environ["FORMA_OPERATOR_EMAIL"]
    admin, admin_h = login_bff(bff_url, origin, admin_email, password)
    try:
        phase = os.environ["FORMA_EXPORT_PHASE"]
        if phase == "5000":
            res = admin.post(
                "/api/resources/orders/actions/export_orders/export",
                headers={**admin_h, "X-Request-Id": "m34-e2e-5000"},
                json={"expectedRevision": 2, "filters": "[]"},
            )
            assert res.status_code == 200, res.text
            assert res.headers["x-export-row-count"] == "5000"
            wb = openpyxl.load_workbook(io.BytesIO(res.content), read_only=True)
            ws = wb.active
            assert sum(1 for _ in ws.iter_rows(values_only=True)) == 5001
            wb.close()
        elif phase == "5001":
            res = admin.post(
                "/api/resources/orders/actions/export_orders/export",
                headers={**admin_h, "X-Request-Id": "m34-e2e-5001"},
                json={"expectedRevision": 2, "filters": "[]"},
            )
            assert res.status_code == 422, res.text
            body = res.json()
            assert body["code"] == "EXPORT_LIMIT_EXCEEDED"
            assert "5000" in body["message"]
    finally:
        admin.close()
