from __future__ import annotations

import uuid
from datetime import datetime, timezone
from io import BytesIO
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from app.config import get_settings
from app.database import SessionLocal
from app.models import Job, JobStatus
from app.operations import Operation
from app.workers import tasks
from app.workers.processors.base import ProcessorResult
from app.workers.progress import report_progress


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


@pytest.fixture
def storage_falso(monkeypatch):
    apagados: list[tuple[str, str]] = []
    monkeypatch.setattr(tasks, "download_bytes", lambda *_: BytesIO(b"entrada"))
    monkeypatch.setattr(tasks, "upload_stream", lambda **_: None)
    monkeypatch.setattr(tasks, "delete_object", lambda *args: apagados.append(args))
    return apagados


@pytest.fixture
def webhooks(monkeypatch):
    enfileirados: list[str] = []
    monkeypatch.setattr(tasks, "deliver_webhook", SimpleNamespace(delay=enfileirados.append))
    return enfileirados


def _resultado() -> ProcessorResult:
    return ProcessorResult(
        output=BytesIO(b"saida"),
        output_content_type="image/png",
        output_extension="png",
    )


def _processa_cancelando(client: TestClient, monkeypatch, depois_de_cancelar) -> uuid.UUID:
    monkeypatch.setattr("app.api.jobs.celery_app.send_task", lambda *_, **__: None)
    job_id = _create_job(JobStatus.PENDING, callback_url="https://cliente.example/webhook")

    def processor(_stream, _parameters):
        client.post(f"/jobs/{job_id}/cancel")
        return depois_de_cancelar()

    monkeypatch.setitem(tasks._PROCESSORS, Operation.IMAGE_THUMBNAIL, processor)
    tasks.process_job(str(job_id))
    return job_id


def test_cancelar_em_processamento_interrompe_no_proximo_progresso(
        client: TestClient, monkeypatch, storage_falso, webhooks
) -> None:
    passou_do_progresso = []

    def reporta():
        report_progress(0.5)
        passou_do_progresso.append(True)
        return _resultado()

    job_id = _processa_cancelando(client, monkeypatch, reporta)

    assert passou_do_progresso == []
    job = _load_job(job_id)
    assert job.status == JobStatus.CANCELED
    assert job.progress is None
    assert job.output_key is None
    assert storage_falso == []
    assert webhooks == []


def test_cancelar_job_rapido_descarta_o_resultado(
        client: TestClient, monkeypatch, storage_falso, webhooks
) -> None:
    job_id = _processa_cancelando(client, monkeypatch, _resultado)

    job = _load_job(job_id)
    assert job.status == JobStatus.CANCELED
    assert job.output_key is None
    assert storage_falso == [(get_settings().minio_bucket_output, f"{job_id}/output.png")]
    assert webhooks == []


def test_erro_depois_do_cancelamento_mantem_canceled(
        client: TestClient, monkeypatch, storage_falso, webhooks
) -> None:
    def falha():
        raise ValueError("arquivo corrompido")

    job_id = _processa_cancelando(client, monkeypatch, falha)

    job = _load_job(job_id)
    assert job.status == JobStatus.CANCELED
    assert job.error_message is None
    assert webhooks == []


def test_cancelar_com_callback_enfileira_webhook(client: TestClient, monkeypatch) -> None:
    enviados = []
    monkeypatch.setattr(
        "app.api.jobs.celery_app.send_task",
        lambda name, args=None, **kw: enviados.append((name, args)),
    )
    com_callback = _create_job(JobStatus.PENDING, callback_url="https://cliente.example/webhook")
    sem_callback = _create_job(JobStatus.PENDING)

    client.post(f"/jobs/{com_callback}/cancel")
    client.post(f"/jobs/{sem_callback}/cancel")

    assert enviados == [("app.workers.tasks.deliver_webhook", [str(com_callback)])]


def test_cancelar_com_fila_fora_do_ar_ainda_cancela(client: TestClient, monkeypatch) -> None:
    def fila_fora(*_, **__):
        raise ConnectionError("redis fora")

    monkeypatch.setattr("app.api.jobs.celery_app.send_task", fila_fora)
    job_id = _create_job(JobStatus.PENDING, callback_url="https://cliente.example/webhook")

    r = client.post(f"/jobs/{job_id}/cancel")

    assert r.status_code == 200
    assert _load_job(job_id).status == JobStatus.CANCELED
