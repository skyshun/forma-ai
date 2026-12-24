"""Loopback-only Chat Completions fixture for the isolated browser regression."""

import json
from http.server import BaseHTTPRequestHandler, HTTPServer


class Stub(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        model = body["model"]
        probe = body["messages"][-1]["content"] == "ping"
        valid = self.headers["Authorization"] == "Bearer test-secret-" + model
        with open("/tmp/requests.jsonl", "a", encoding="utf-8") as log:
            print(json.dumps([self.path, model, probe, valid]), file=log)
        self.send_response(200 if valid else 401)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        # Deliberately reflect a synthetic invalid key to exercise error redaction.
        response = {"error": {"message": self.headers["Authorization"]}}
        if valid:
            system = body["messages"][0]["content"] if len(body["messages"]) > 1 else ""
            user_content = body["messages"][-1]["content"]
            if probe:
                reply = "OK"
            elif "只读统计规划助手" in system:
                reply = json.dumps(
                    {
                        "groupBy": ["status"],
                        "metrics": [
                            {"op": "count", "field": "*", "alias": "customer_count", "label": "人数"}
                        ],
                        "sort": [{"field": "status", "direction": "asc"}],
                    },
                    ensure_ascii=False,
                )
            elif "单表结构设计助手" in system:
                if "新建时仅返回一个 Data 对象" in system:
                    reply = json.dumps(
                        {
                            "schemaVersion": "1.0",
                            "resource": "customers",
                            "revision": 0,
                            "displayName": "客户管理",
                            "fields": [
                                {
                                    "name": "full_name",
                                    "label": "客户姓名",
                                    "type": "text",
                                    "validation": {
                                        "required": True,
                                        "minLength": 1,
                                        "maxLength": 64,
                                    },
                                },
                                {
                                    "name": "phone",
                                    "label": "手机号",
                                    "type": "text",
                                    "permissionKey": "customers.phone",
                                    "validation": {
                                        "required": True,
                                        "unique": True,
                                        "pattern": "^1[3-9]\\d{9}$",
                                    },
                                },
                                {
                                    "name": "company",
                                    "label": "所属公司",
                                    "type": "text",
                                    "validation": {"required": False, "maxLength": 128},
                                },
                                {
                                    "name": "status",
                                    "label": "客户状态",
                                    "type": "enum",
                                    "defaultValue": "lead",
                                    "validation": {
                                        "required": True,
                                        "enumOptions": [
                                            {"value": "lead", "label": "潜在客户"},
                                            {"value": "active", "label": "已成交"},
                                            {"value": "paused", "label": "暂停跟进"},
                                            {"value": "churned", "label": "已流失"},
                                        ],
                                    },
                                },
                            ],
                        },
                        ensure_ascii=False,
                    )
                else:
                    reply = json.dumps(
                        [
                            {
                                "op": "mount_action",
                                "action": {
                                    "id": "export_excel",
                                    "label": "导出 Excel",
                                    "scope": "toolbar",
                                    "variant": "outline",
                                    "icon": "file-spreadsheet",
                                    "permission": "app:customers:export",
                                    "handler": {
                                        "kind": "builtin_export",
                                        "format": "xlsx",
                                        "columns": [
                                            "full_name",
                                            "phone",
                                            "company",
                                            "status",
                                            "created_at",
                                        ],
                                        "asyncThresholdRows": 5000,
                                    },
                                    "enabled": True,
                                },
                            }
                        ],
                        ensure_ascii=False,
                    )
            else:
                intent = (
                    "change"
                    if any(w in user_content for w in ("创建", "新建", "导出", "按钮", "增加", "字段"))
                    else "query"
                )
                reply = json.dumps({"intent": intent})
            response = {
                "id": "chat-test",
                "object": "chat.completion",
                "created": 1,
                "model": model,
                "choices": [
                    {
                        "index": 0,
                        "finish_reason": "stop",
                        "message": {
                            "role": "assistant",
                            "content": reply,
                        },
                    }
                ],
            }
        self.wfile.write(json.dumps(response).encode())


if __name__ == "__main__":
    HTTPServer(("127.0.0.1", 18765), Stub).serve_forever()
