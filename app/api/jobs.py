import io
import json
import logging
import re
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import PurePosixPath, PureWindowsPath
from typing import Annotated, Any, Literal
from urllib.parse import quote

from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    HTTPException,
    Query,
    Request,
    Response,
    UploadFile,
    status,
)
from fastapi.responses import StreamingResponse
from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from app.auth import require_api_key
from app.broker.celery_app import celery_app
from app.config import get_settings
from app.database import get_db
from app.metrics import JOBS_CREATED, JOBS_FINISHED
from app.operations import Operation, parameter_examples_markdown
from app.rate_limit import limiter
from app.models import Job, JobStatus
from app.schemas import (
    ErrorResponse,
    JobCreateResponse,
    JobListResponse,
    JobStatusResponse,
    JobSummary,
)
from app.storage.minio_client import (
    delete_object,
    open_stream,
    presigned_get_url,
    upload_stream,
)
from app.tracing import tag_job
from app.webhook.url_guard import UnsafeCallbackUrl, validate_callback_url


logger = logging.getLogger(__name__)


def _error(description: str, example: str) -> dict[str, Any]:
    return {
        "model": ErrorResponse,
        "description": description,
        "content": {"application/json": {"example": {"detail": example}}},
    }


router = APIRouter(
    prefix="/jobs",
    tags=["jobs"],
    dependencies=[Depends(require_api_key)],
    responses={
        401: _error("Header X-API-Key ausente", "Header X-API-Key ausente"),
        403: _error("API key invalida", "API key invalida"),
        429: _error(
            "Limite de requisicoes excedido",
            "Limite de requisicoes excedido: 10 per 1 minute",
        ),
    },
)


def _parse_parameters(raw: str | None) -> dict[str, Any]:
    if not raw:
        return {}
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            f"parameters deve ser JSON valido: {exc.msg}",
        ) from exc
    if not isinstance(parsed, dict):
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            "parameters deve ser um objeto JSON",
        )
    return parsed


MAX_FILENAME_BYTES = 255
MAX_CONTENT_TYPE_LENGTH = 128

_CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f]")


def _safe_filename(raw: str) -> str:
    name = _CONTROL_CHARS.sub("", PureWindowsPath(raw).name).strip()
    if not name:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Nome de arquivo invalido")
    if len(name.encode("utf-8")) > MAX_FILENAME_BYTES:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            f"Nome de arquivo excede {MAX_FILENAME_BYTES} bytes",
        )
    return name


def _safe_content_type(raw: str | None) -> str:
    if not raw or len(raw) > MAX_CONTENT_TYPE_LENGTH or _CONTROL_CHARS.search(raw):
        return "application/octet-stream"
    return raw


@router.post(
    "",
    response_model=JobCreateResponse,
    status_code=status.HTTP_202_ACCEPTED,
    summary="Cria um novo job de processamento",
    description=(
            "Envia o arquivo e enfileira o processamento. O campo `parameters` e um "
            "objeto JSON cujas chaves dependem da `operation`; chaves omitidas usam "
            "o default do processor.\n\n" + parameter_examples_markdown()
    ),
    responses={
        400: _error(
            "Arquivo sem nome, nome acima de 255 bytes, arquivo vazio "
            "ou parameters com JSON invalido",
            "Arquivo vazio",
        ),
        413: _error("Arquivo acima do limite de upload", "Arquivo excede o limite de 100 MB"),
        500: _error("Falha ao registrar o job no banco", "Falha ao registrar job"),
        502: _error("Falha ao salvar o arquivo no storage", "Falha ao salvar arquivo no storage"),
        503: _error("Fila de processamento indisponivel", "Fila de processamento indisponivel"),
    },
)
@limiter.limit(get_settings().rate_limit_create_job)
def create_job(
        request: Request,
        response: Response,
        file: Annotated[UploadFile, File(description="Arquivo a ser processado")],
        operation: Annotated[
            Operation,
            Form(description="Operacao a executar sobre o arquivo"),
        ],
        parameters: Annotated[
            str | None,
            Form(
                description="JSON com parametros especificos da operacao "
                            "(veja a tabela de exemplos acima)",
                examples=['{"width": 256, "height": 256, "format": "webp"}'],
            ),
        ] = None,
        callback_url: Annotated[
            str | None,
            Form(description="URL que recebera POST assinado ao concluir"),
        ] = None,
        db: Session = Depends(get_db),
) -> JobCreateResponse:
    if not file.filename:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Arquivo sem nome")

    filename = _safe_filename(file.filename)
    content = file.file.read()
    size = len(content)

    if size == 0:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Arquivo vazio")
    max_upload_mb = get_settings().max_upload_mb
    if size > max_upload_mb * 1024 * 1024:
        raise HTTPException(
            status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            f"Arquivo excede o limite de {max_upload_mb} MB",
        )

    params_dict = _parse_parameters(parameters)

    settings = get_settings()
    callback_url = callback_url or None
    if callback_url:
        try:
            validate_callback_url(
                callback_url,
                allow_private=settings.webhook_allow_private_targets,
            )
        except UnsafeCallbackUrl as exc:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc

    job_id = uuid.uuid4()
    tag_job(str(job_id), operation.value)
    input_key = f"{job_id}/{filename}"
    content_type = _safe_content_type(file.content_type)

    try:
        upload_stream(
            bucket=settings.minio_bucket_input,
            key=input_key,
            stream=io.BytesIO(content),
            size=size,
            content_type=content_type,
        )
    except Exception as exc:
        raise HTTPException(
            status.HTTP_502_BAD_GATEWAY,
            "Falha ao salvar arquivo no storage",
        ) from exc

    job = Job(
        id=job_id,
        status=JobStatus.PENDING,
        operation=operation.value,
        input_key=input_key,
        input_filename=filename,
        input_content_type=content_type,
        input_size_bytes=size,
        parameters=params_dict,
        callback_url=callback_url,
    )

    try:
        db.add(job)
        db.commit()
        db.refresh(job)
    except Exception as exc:
        db.rollback()
        try:
            delete_object(settings.minio_bucket_input, input_key)
        except Exception:
            pass
        raise HTTPException(
            status.HTTP_500_INTERNAL_SERVER_ERROR,
            "Falha ao registrar job",
        ) from exc

    try:
        # Ninguem le o resultado da task, e sem ignore_result o Celery assina o
        # result backend antes de publicar: com o Redis fora, a requisicao trava.
        celery_app.send_task(
            "app.workers.tasks.process_job",
            args=[str(job.id)],
            ignore_result=True,
        )
    except Exception as exc:
        db.delete(job)
        db.commit()
        try:
            delete_object(settings.minio_bucket_input, input_key)
        except Exception:
            pass
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "Fila de processamento indisponivel",
        ) from exc
    JOBS_CREATED.labels(operation=operation.value).inc()

    return JobCreateResponse(
        id=job.id,
        status=job.status,
        status_url=str(request.url_for("get_job", job_id=job.id)),
    )


JobOrder = Literal["created_at:desc", "created_at:asc"]


@router.get(
    "",
    response_model=JobListResponse,
    name="list_jobs",
    summary="Lista jobs com paginacao e filtros",
)
@limiter.limit(get_settings().rate_limit_get_job)
def list_jobs(
        request: Request,
        response: Response,
        status_: Annotated[
            list[JobStatus] | None,
            Query(alias="status", description="Filtra por um ou mais status"),
        ] = None,
        operation: Annotated[
            Operation | None,
            Query(description="Filtra por operation"),
        ] = None,
        limit: Annotated[
            int, Query(ge=1, le=100, description="Itens por pagina (1-100)")
        ] = 20,
        offset: Annotated[
            int, Query(ge=0, description="Offset a partir do inicio")
        ] = 0,
        order: Annotated[
            JobOrder,
            Query(description="Ordenacao por data de criacao"),
        ] = "created_at:desc",
        db: Session = Depends(get_db),
) -> JobListResponse:
    stmt = select(Job)
    count_stmt = select(func.count()).select_from(Job)

    if status_:
        stmt = stmt.where(Job.status.in_(status_))
        count_stmt = count_stmt.where(Job.status.in_(status_))
    if operation:
        stmt = stmt.where(Job.operation == operation.value)
        count_stmt = count_stmt.where(Job.operation == operation.value)

    if order == "created_at:desc":
        stmt = stmt.order_by(Job.created_at.desc())
    else:
        stmt = stmt.order_by(Job.created_at.asc())

    total = db.execute(count_stmt).scalar_one()
    rows = db.execute(stmt.limit(limit).offset(offset)).scalars().all()

    return JobListResponse(
        items=[JobSummary.model_validate(row) for row in rows],
        total=total,
        limit=limit,
        offset=offset,
    )


@router.get(
    "/{job_id}",
    response_model=JobStatusResponse,
    name="get_job",
    summary="Consulta o estado de um job",
    responses={404: _error("Job nao encontrado", "Job nao encontrado")},
)
@limiter.limit(get_settings().rate_limit_get_job)
def get_job(
        request: Request,
        response: Response,
        job_id: uuid.UUID,
        db: Session = Depends(get_db),
) -> JobStatusResponse:
    job = db.get(Job, job_id)
    if job is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Job nao encontrado")

    return _status_response(request, job)


def _status_response(request: Request, job: Job) -> JobStatusResponse:
    body = JobStatusResponse.model_validate(job)
    settings = get_settings()

    if job.finished_at:
        body.expires_at = job.finished_at + timedelta(hours=settings.file_retention_hours)

    if job.output_key and job.files_purged_at is None:
        body.download_url = str(
            request.url_for("download_job_output", job_id=job.id)
        )
        body.output_url = presigned_get_url(
            bucket=settings.minio_bucket_output,
            key=job.output_key,
        )

    return body


CANCELABLE_STATUSES = (JobStatus.PENDING, JobStatus.PROCESSING)


@router.post(
    "/{job_id}/cancel",
    response_model=JobStatusResponse,
    name="cancel_job",
    summary="Cancela um job na fila ou em processamento",
    description=(
            "Marca o job como `CANCELED`. Na fila, o worker nem chega a processa-lo; "
            "em processamento, o worker interrompe a conversao e descarta o resultado. "
            "Cancelar um job ja `CANCELED` devolve o proprio job, sem erro."
    ),
    responses={
        404: _error("Job nao encontrado", "Job nao encontrado"),
        409: _error(
            "Job ja finalizado (DONE ou FAILED)",
            "Job ja finalizado (status: DONE)",
        ),
    },
)
@limiter.limit(get_settings().rate_limit_get_job)
def cancel_job(
        request: Request,
        response: Response,
        job_id: uuid.UUID,
        db: Session = Depends(get_db),
) -> JobStatusResponse:
    job = db.scalars(
        update(Job)
        .where(Job.id == job_id, Job.status.in_(CANCELABLE_STATUSES))
        .values(status=JobStatus.CANCELED, finished_at=datetime.now(timezone.utc))
        .returning(Job)
    ).one_or_none()
    db.commit()

    if job is not None:
        tag_job(str(job.id), job.operation)
        JOBS_FINISHED.labels(operation=job.operation, status="canceled").inc()
        if job.callback_url:
            _enqueue_webhook(job.id)
        return _status_response(request, job)

    job = db.get(Job, job_id)
    if job is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Job nao encontrado")
    if job.status != JobStatus.CANCELED:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            f"Job ja finalizado (status: {job.status.value})",
        )
    return _status_response(request, job)


def _enqueue_webhook(job_id: uuid.UUID) -> None:
    # O cancelamento ja esta gravado; fila fora do ar nao deve virar erro para o cliente.
    try:
        celery_app.send_task(
            "app.workers.tasks.deliver_webhook",
            args=[str(job_id)],
            ignore_result=True,
        )
    except Exception:
        logger.warning(
            "Falha ao enfileirar webhook de cancelamento",
            extra={"job_id": str(job_id)},
            exc_info=True,
        )


def _download_filename(job: Job) -> str:
    stem = PurePosixPath(job.input_filename).stem or "resultado"
    extension = PurePosixPath(job.output_key or "").suffix
    return f"{stem}{extension}"


def _content_disposition(filename: str) -> str:
    fallback = filename.encode("ascii", "ignore").decode().replace('"', "") or "resultado"
    return f"attachment; filename=\"{fallback}\"; filename*=UTF-8''{quote(filename)}"


@router.get(
    "/{job_id}/download",
    name="download_job_output",
    summary="Baixa o arquivo resultante do job",
    description=(
            "Transmite o resultado direto do storage, sem expor o MinIO ao cliente. "
            "Disponivel apenas quando o status e `DONE`. O nome do arquivo segue o "
            "original com a extensao do resultado (ex.: `foto.jpg` -> `foto.webp`)."
    ),
    response_class=StreamingResponse,
    responses={
        200: {
            "description": "Conteudo binario do resultado",
            "content": {"application/octet-stream": {}},
        },
        404: _error("Job nao encontrado", "Job nao encontrado"),
        410: _error(
            "Resultado removido apos o prazo de retencao",
            "Resultado expirado e removido do storage",
        ),
        409: _error(
            "Job sem resultado disponivel (status diferente de DONE)",
            "Job sem resultado para download (status: PROCESSING)",
        ),
        502: _error("Falha ao ler o resultado no storage", "Falha ao ler arquivo no storage"),
    },
)
@limiter.limit(get_settings().rate_limit_get_job)
def download_job_output(
        request: Request,
        response: Response,
        job_id: uuid.UUID,
        db: Session = Depends(get_db),
) -> StreamingResponse:
    job = db.get(Job, job_id)
    if job is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Job nao encontrado")

    if job.files_purged_at is not None:
        raise HTTPException(
            status.HTTP_410_GONE,
            "Resultado expirado e removido do storage",
        )

    if job.status != JobStatus.DONE or not job.output_key:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            f"Job sem resultado para download (status: {job.status.value})",
        )

    try:
        chunks, length = open_stream(get_settings().minio_bucket_output, job.output_key)
    except Exception as exc:
        raise HTTPException(
            status.HTTP_502_BAD_GATEWAY,
            "Falha ao ler arquivo no storage",
        ) from exc

    headers = {"Content-Disposition": _content_disposition(_download_filename(job))}
    if length is not None:
        headers["Content-Length"] = str(length)

    return StreamingResponse(
        chunks,
        media_type=job.output_content_type or "application/octet-stream",
        headers=headers,
    )
