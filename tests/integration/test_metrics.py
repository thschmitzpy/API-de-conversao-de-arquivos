from __future__ import annotations

from datetime import timedelta

from fastapi.testclient import TestClient
from sqlalchemy import func

from app.database import SessionLocal
from app.models import Job, JobStatus
from tests.integration.conftest import make_png_bytes


def test_endpoint_metrics_responde_formato_prometheus(client: TestClient) -> None:
    r = client.get("/metrics")
    assert r.status_code == 200
    assert "text/plain" in r.headers["content-type"]
    body = r.text
    assert "# HELP" in body
    assert "# TYPE" in body


def test_criar_job_incrementa_jobs_created_total(client: TestClient) -> None:
    png = make_png_bytes()
    r = client.post(
        "/jobs",
        files={"file": ("teste.png", png, "image/png")},
        data={
            "operation": "image.thumbnail",
            "parameters": '{"width": 50, "height": 50}',
        },
    )
    assert r.status_code == 202

    body = client.get("/metrics").text
    assert 'jobs_created_total{operation="image.thumbnail"}' in body


def test_requisicao_http_aparece_nas_metricas_do_instrumentator(
        client: TestClient,
) -> None:
    client.get("/jobs?limit=1")
    body = client.get("/metrics").text
    assert "http_request" in body


def _insere_job(status: JobStatus, idade: timedelta) -> None:
    with SessionLocal() as db:
        db.add(Job(
            status=status,
            operation="image.thumbnail",
            input_key="metricas/fila.png",
            input_filename="fila.png",
            input_content_type="image/png",
            input_size_bytes=1,
            created_at=func.now() - idade,
        ))
        db.commit()


def test_metricas_de_fila_refletem_jobs_em_andamento(client: TestClient) -> None:
    _insere_job(JobStatus.PENDING, timedelta(minutes=2))
    _insere_job(JobStatus.PENDING, timedelta(seconds=5))
    _insere_job(JobStatus.PROCESSING, timedelta(minutes=10))
    _insere_job(JobStatus.DONE, timedelta(hours=1))

    body = client.get("/metrics").text
    linhas = dict(
        linha.rsplit(" ", 1) for linha in body.splitlines() if not linha.startswith("#")
    )

    assert float(linhas['jobs_in_progress{status="PENDING"}']) == 2
    assert float(linhas['jobs_in_progress{status="PROCESSING"}']) == 1
    assert 120 <= float(linhas["jobs_oldest_pending_seconds"]) < 180
    assert float(linhas['celery_queue_length{queue="celery"}']) >= 0
