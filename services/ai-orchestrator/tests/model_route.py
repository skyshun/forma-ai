"""Make one normal route request against the isolated AI container."""

import os

import grpc
import httpx

from forma.v1 import core_pb2 as pb
from forma.v1 import core_pb2_grpc as rpc


def check_route():
    address = os.environ["FORMA_TEST_GRPC_ADDR"]
    ai = os.environ["FORMA_TEST_AI_ADDR"]
    assert address.startswith("127.0.0.1:") and ai.startswith("127.0.0.1:")
    bff = [("x-forma-service", "bff"), ("x-forma-service-key", os.environ["CORE_BFF_KEY"])]
    with grpc.insecure_channel(address) as channel:
        auth = rpc.AuthServiceStub(channel)
        login = auth.Login(
            pb.LoginRequest(
                email=os.environ["FORMA_OPERATOR_EMAIL"], password=os.environ["FORMA_TEST_PASSWORD"]
            ),
            metadata=bff,
            timeout=5,
        )
        token = auth.IssueDelegation(
            pb.IssueDelegationRequest(scope="route"),
            metadata=[*bff, ("authorization", "Bearer " + login.access_token)],
            timeout=5,
        )
    with httpx.Client(
        base_url=f"http://{ai}",
        headers={"authorization": "Bearer " + token.access_token},
        trust_env=False,
    ) as client:
        path = "/internal/ai/sessions"
        session = client.post(path).raise_for_status().json()
        response = client.post(
            path + "/" + session["session_id"] + "/route",
            json={"question": "统计客户总数", "expected_seq": 0},
        )
        if os.environ["EXPECT_MODEL"] == "none":
            assert response.status_code == 503
        else:
            assert response.raise_for_status().json()["intent"] == "query"


if __name__ == "__main__":
    check_route()
