import logging

from opentelemetry.instrumentation.utils import is_instrumentation_enabled
from prometheus_client import CollectorRegistry
from redis.exceptions import ConnectionError as RedisConnectionError
from sqlalchemy.exc import OperationalError

from app.models import JobStatus
from app.queue_metrics import JobStats, QueueCollector


def _stats(pending=2, processing=1, oldest=42.5):
    return JobStats(
        counts={JobStatus.PENDING: pending, JobStatus.PROCESSING: processing},
        oldest_pending_seconds=oldest,
    )


def _registry(collector):
    registry = CollectorRegistry()
    registry.register(collector)
    return registry


def _falha(exc):
    def read():
        raise exc

    return read


def test_expoe_fila_e_jobs_em_andamento():
    registry = _registry(QueueCollector(queue_length=lambda: 7, job_stats=_stats))

    assert registry.get_sample_value("celery_queue_length", {"queue": "celery"}) == 7
    assert registry.get_sample_value("jobs_in_progress", {"status": "PENDING"}) == 2
    assert registry.get_sample_value("jobs_in_progress", {"status": "PROCESSING"}) == 1
    assert registry.get_sample_value("jobs_oldest_pending_seconds") == 42.5


def test_registrar_nao_consulta_redis_nem_banco():
    nao_chamar = _falha(AssertionError("consultou no registro"))

    _registry(QueueCollector(queue_length=nao_chamar, job_stats=nao_chamar))


def test_redis_fora_omite_so_a_fila(caplog):
    collector = QueueCollector(
        queue_length=_falha(RedisConnectionError("recusado")), job_stats=_stats
    )

    with caplog.at_level(logging.WARNING, logger="app.queue_metrics"):
        registry = _registry(collector)
        fila = registry.get_sample_value("celery_queue_length", {"queue": "celery"})

    assert fila is None
    assert registry.get_sample_value("jobs_in_progress", {"status": "PENDING"}) == 2
    assert caplog.records[0].source == "redis"
    assert caplog.records[0].error == "ConnectionError"


def test_banco_fora_omite_so_os_jobs():
    collector = QueueCollector(
        queue_length=lambda: 3,
        job_stats=_falha(OperationalError("SELECT", {}, Exception("recusado"))),
    )
    registry = _registry(collector)

    assert registry.get_sample_value("celery_queue_length", {"queue": "celery"}) == 3
    assert registry.get_sample_value("jobs_in_progress", {"status": "PENDING"}) is None
    assert registry.get_sample_value("jobs_oldest_pending_seconds") is None


def test_erro_inesperado_nao_derruba_o_scrape(caplog):
    collector = QueueCollector(queue_length=_falha(ValueError("bug")), job_stats=_stats)

    with caplog.at_level(logging.WARNING, logger="app.queue_metrics"):
        registry = _registry(collector)
        fila = registry.get_sample_value("celery_queue_length", {"queue": "celery"})

    assert fila is None
    assert registry.get_sample_value("jobs_in_progress", {"status": "PENDING"}) == 2
    assert caplog.records[0].exc_info is not None


def test_leituras_rodam_sem_instrumentacao():
    durante = []

    def queue_length():
        durante.append(is_instrumentation_enabled())
        return 0

    def job_stats():
        durante.append(is_instrumentation_enabled())
        return _stats()

    _registry(QueueCollector(queue_length, job_stats)).get_sample_value("celery_queue_length")

    assert durante == [False, False]
    assert is_instrumentation_enabled() is True
