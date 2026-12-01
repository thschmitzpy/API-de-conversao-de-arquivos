from __future__ import annotations

import uuid
from datetime import datetime, timezone

import pytest
from fastapi.testclient import TestClient

from app.database import SessionLocal
from app.models import Job, JobStatus
from app.operations import Operation
from app.workers import tasks


def _create_job(status: JobStatus, **fields) -> uuid.UUID:
    job_id = uuid.uuid4()
    now = datetime.now(timezone.utc)
    with SessionLocal() as db:
        db.add(
            Job(
                id=job_id,
                status=status,
                operation=Operation.IMAGE_THUMBNAIL.value,
                input_key=f"{job_id}/test.png",
                input_filename="test.png",
                input_content_type="image/png",
                input_size_bytes=1,
                parameters={},
                started_at=now if status == JobStatus.PROCESSING else None,
                **fields,
            )
        )
        db.commit()
    return job_id


def _load_job(job_id: uuid.UUID) -> Job:
    with SessionLocal() as db:
        return db.get(Job, job_id)


@pytest.mark.parametrize("status", [JobStatus.PENDING, JobStatus.PROCESSING])
def test_cancelar_job_em_andamento(client: TestClient, status: JobStatus) -> None:
    job_id = _create_job(status)

    r = client.post(f"/jobs/{job_id}/cancel")

    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "CANCELED"
    assert body["finished_at"] is not None
    assert body["expires_at"] is not None
    assert body["download_url"] is None

    job = _load_job(job_id)
    assert job.status == JobStatus.CANCELED
    assert job.finished_at is not None


@pytest.mark.parametrize("status", [JobStatus.DONE, JobStatus.FAILED])
def test_cancelar_job_finalizado_responde_409(client: TestClient, status: JobStatus) -> None:
    job_id = _create_job(status, finished_at=datetime.now(timezone.utc))

    r = client.post(f"/jobs/{job_id}/cancel")

    assert r.status_code == 409
    assert r.json()["detail"] == f"Job ja finalizado (status: {status.value})"
    assert _load_job(job_id).status == status


def test_cancelar_de_novo_devolve_o_mesmo_job(client: TestClient) -> None:
    job_id = _create_job(JobStatus.PENDING)
    primeiro = client.post(f"/jobs/{job_id}/cancel").json()

    r = client.post(f"/jobs/{job_id}/cancel")

    assert r.status_code == 200
    assert r.json()["status"] == "CANCELED"
    assert r.json()["finished_at"] == primeiro["finished_at"]


def test_cancelar_job_inexistente_responde_404(client: TestClient) -> None:
    r = client.post(f"/jobs/{uuid.uuid4()}/cancel")

    assert r.status_code == 404
    assert r.json()["detail"] == "Job nao encontrado"


def test_worker_ignora_job_cancelado_na_fila(client: TestClient, monkeypatch) -> None:
    job_id = _create_job(JobStatus.PENDING)
    client.post(f"/jobs/{job_id}/cancel")
    chamadas = []
    monkeypatch.setitem(
        tasks._PROCESSORS,
        Operation.IMAGE_THUMBNAIL,
        lambda *args: chamadas.append(args),
    )

    tasks.process_job(str(job_id))

    assert chamadas == []
    job = _load_job(job_id)
    assert job.status == JobStatus.CANCELED
    assert job.started_at is None
    assert job.output_key is None


def test_cancelar_aparece_em_jobs_finished_total(client: TestClient) -> None:
    job_id = _create_job(JobStatus.PENDING)

    client.post(f"/jobs/{job_id}/cancel")

    body = client.get("/metrics").text
    assert 'jobs_finished_total{operation="image.thumbnail",status="canceled"}' in body
