from __future__ import annotations

import logging
from collections.abc import Callable, Iterator
from dataclasses import dataclass

from opentelemetry.instrumentation.utils import suppress_instrumentation
from prometheus_client.core import GaugeMetricFamily
from prometheus_client.registry import Collector
from redis import Redis
from redis.exceptions import RedisError
from sqlalchemy import func, select
from sqlalchemy.exc import SQLAlchemyError

from app.config import get_settings
from app.database import SessionLocal
from app.models import Job, JobStatus

logger = logging.getLogger(__name__)

CELERY_QUEUE = "celery"
IN_PROGRESS = (JobStatus.PENDING, JobStatus.PROCESSING)


@dataclass(frozen=True)
class JobStats:
    counts: dict[JobStatus, int]
    oldest_pending_seconds: float


def read_queue_length() -> int:
    with Redis.from_url(get_settings().celery_broker_url, socket_timeout=2) as client:
        return client.llen(CELERY_QUEUE)


def read_job_stats() -> JobStats:
    age = func.extract("epoch", func.now() - func.min(Job.created_at))
    stmt = (
        select(Job.status, func.count(), age)
        .where(Job.status.in_(IN_PROGRESS))
        .group_by(Job.status)
    )
    with SessionLocal() as db:
        rows = db.execute(stmt).all()

    counts = dict.fromkeys(IN_PROGRESS, 0)
    oldest_pending = 0.0
    for status, count, oldest_seconds in rows:
        counts[status] = count
        if status is JobStatus.PENDING:
            oldest_pending = max(float(oldest_seconds), 0.0)
    return JobStats(counts=counts, oldest_pending_seconds=oldest_pending)


def _read_or_none[T](read: Callable[[], T], source: str) -> T | None:
    try:
        return read()
    except Exception as exc:  # um erro aqui derrubaria o /metrics inteiro
        logger.warning(
            "Falha ao ler metrica de fila",
            extra={"source": source, "error": exc.__class__.__name__},
            exc_info=not isinstance(exc, (RedisError, SQLAlchemyError, OSError)),
        )
        return None


def _queue_length_family() -> GaugeMetricFamily:
    return GaugeMetricFamily(
        "celery_queue_length",
        "Mensagens aguardando na fila do Celery (ainda nao entregues a um worker)",
        labels=["queue"],
    )


def _in_progress_family() -> GaugeMetricFamily:
    return GaugeMetricFamily(
        "jobs_in_progress",
        "Jobs em PENDING ou PROCESSING no banco",
        labels=["status"],
    )


def _oldest_pending_family(value: float | None = None) -> GaugeMetricFamily:
    return GaugeMetricFamily(
        "jobs_oldest_pending_seconds",
        "Idade do job PENDING mais antigo (0 sem jobs na fila)",
        value=value,
    )


class QueueCollector(Collector):
    """Le fila e jobs em andamento a cada scrape, sem estado no processo."""

    def __init__(
            self,
            queue_length: Callable[[], int] = read_queue_length,
            job_stats: Callable[[], JobStats] = read_job_stats,
    ) -> None:
        self._queue_length = queue_length
        self._job_stats = job_stats

    def describe(self) -> list[GaugeMetricFamily]:
        return [_queue_length_family(), _in_progress_family(), _oldest_pending_family()]

    def collect(self) -> Iterator[GaugeMetricFamily]:
        with suppress_instrumentation():
            queue_length = _read_or_none(self._queue_length, "redis")
            job_stats = _read_or_none(self._job_stats, "postgres")

        if queue_length is not None:
            family = _queue_length_family()
            family.add_metric([CELERY_QUEUE], queue_length)
            yield family

        if job_stats is not None:
            family = _in_progress_family()
            for status, count in job_stats.counts.items():
                family.add_metric([status.value], count)
            yield family
            yield _oldest_pending_family(job_stats.oldest_pending_seconds)
