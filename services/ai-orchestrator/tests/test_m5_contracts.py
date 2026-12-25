from __future__ import annotations

import json
from pathlib import Path

import pytest
from pydantic import ValidationError

from app.contracts import AiCapabilityDeclaration, MigrationPreflightReport
from forma.v1 import core_pb2 as pb

FIXTURE_PATH = Path(__file__).resolve().parents[3] / "contracts" / "fixtures" / "m5_permissions.json"


def _fixture() -> dict:
    return json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))


def test_python_ai_capability_contract_enforces_admin_boundary() -> None:
    fx = _fixture()
    for cap in fx["validCapabilities"]:
        validated = AiCapabilityDeclaration.model_validate(cap)
        assert validated.capability_id == cap["capabilityId"]

    for bad in fx["invalidCapabilities"]:
        with pytest.raises(ValidationError):
            AiCapabilityDeclaration.model_validate(bad)


def test_python_preflight_report_and_admin_proto_stubs() -> None:
    fx = _fixture()
    report = MigrationPreflightReport.model_validate(fx["samplePreflightBlocked"])
    assert report.status == "blocked"
    assert len(report.legacy_admins) == 2

    # Verify AdminService proto messages are generated and strictly separate profile vs privileged mutations.
    profile_req = pb.UpdateUserProfileRequest(user_id="u-1", display_name="测试员", expected_version=1)
    assert profile_req.display_name == "测试员"
    assert not hasattr(profile_req, "role_codes")
    assert not hasattr(profile_req, "status")
    priv_req = pb.ChangePrivilegedRoleRequest(
        target_user_id="u-2",
        role_code="super_admin",
        operation="grant",
        expected_version=1,
        reauth_token="tok-1234567890123456",
        reason="backup",
    )
    assert priv_req.role_code == "super_admin"
