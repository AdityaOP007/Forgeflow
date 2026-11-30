import re

from fastapi.testclient import TestClient

from app.metrics import REGISTRY


def requests_total(method: str, route: str, status: str) -> float:
    value = REGISTRY.get_sample_value(
        "http_requests_total", {"method": method, "route": route, "status": status}
    )
    return value or 0.0


def duration_count(method: str, route: str) -> float:
    value = REGISTRY.get_sample_value(
        "http_request_duration_seconds_count", {"method": method, "route": route}
    )
    return value or 0.0


def test_counts_requests_by_route_template_and_status(client: TestClient) -> None:
    created_before = requests_total("POST", "/items", "201")
    invalid_before = requests_total("POST", "/items", "422")
    missing_before = requests_total("GET", "/items/{item_id}", "404")
    durations_before = duration_count("GET", "/items/{item_id}")

    assert client.post("/items", json={"name": "Desk", "quantity": 2}).status_code == 201
    assert client.post("/items", json={"name": ""}).status_code == 422
    assert client.get("/items/424242").status_code == 404

    assert requests_total("POST", "/items", "201") == created_before + 1
    assert requests_total("POST", "/items", "422") == invalid_before + 1
    assert requests_total("GET", "/items/{item_id}", "404") == missing_before + 1
    assert duration_count("GET", "/items/{item_id}") == durations_before + 1


def test_unmatched_routes_use_a_fixed_label(client: TestClient) -> None:
    before = requests_total("GET", "unmatched", "404")
    assert client.get("/no/such/path/123").status_code == 404
    assert requests_total("GET", "unmatched", "404") == before + 1


def test_metrics_endpoint_exposes_series_without_raw_paths(client: TestClient) -> None:
    client.get("/items/987654")
    response = client.get("/metrics")
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/plain")
    body = response.text
    assert "http_requests_total" in body
    assert "http_request_duration_seconds_bucket" in body
    assert 'route="/items/{item_id}"' in body
    route_labels = re.findall(r'route="([^"]*)"', body)
    assert route_labels
    assert not any(any(ch.isdigit() for ch in label) for label in route_labels)


def test_metrics_and_health_are_not_measured(client: TestClient) -> None:
    health_before = requests_total("GET", "/health", "200")
    client.get("/health")
    client.get("/health/ready")
    client.get("/metrics")
    assert requests_total("GET", "/health", "200") == health_before == 0.0
    assert requests_total("GET", "/health/ready", "200") == 0.0
    assert requests_total("GET", "/metrics", "200") == 0.0
