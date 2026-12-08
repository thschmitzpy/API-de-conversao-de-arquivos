# ConversorArquivos

API Python/FastAPI de **conversão e processamento assíncrono de arquivos** (imagem, CSV, Excel, PDF, vídeo e áudio), com fila Celery, armazenamento S3-compatível e notificação por webhook assinado.

Projeto de portfólio — foco em arquitetura clara, testes, empacotamento Docker completo e deploy em Kubernetes.

![CI](https://github.com/thschmitzpy/API-de-conversao-de-arquivos/actions/workflows/ci.yml/badge.svg)

---

## Stack

| Camada | Tecnologia |
|---|---|
| Frontend | React 19 + nginx |
| API | FastAPI 0.115 + Uvicorn |
| Fila | Celery 5 + Redis 7 |
| Storage | MinIO (S3-compatível) |
| Banco | Postgres 16 + SQLAlchemy 2.0 (síncrono) + Alembic |
| Processamento | Pillow, pandas, openpyxl, pypdf, FFmpeg, Tesseract, LibreOffice headless |
| Rate limiting | slowapi |
| Observabilidade | Prometheus + Grafana + logs estruturados JSON + tracing OpenTelemetry/Jaeger |
| Testes | pytest (250+ casos, incluindo integração end-to-end) |
| Deploy | Docker Compose · Kubernetes (Kustomize) · VM com Caddy (HTTPS automático) |

Python 3.13 · Poetry 1.8

---

## Arquitetura

```
      POST /jobs                send_task                        upload output
┌──────────┐  ───────────────▶ ┌─────────┐  ──────────────────▶ ┌────────┐  ──────────────▶ ┌────────┐
│ Cliente  │                   │   API   │                      │ Worker │                  │ MinIO  │
│          │                   │ FastAPI │                      │ Celery │                  │ (S3)   │
│          │  ◀─────────────── │         │                      │        │  ◀─────────────  │        │
└──────────┘   202 Accepted    └─────────┘                      └────────┘   download input └────────┘
      │        + status_url         │                                │
      │                             ▼                                │
      │                      ┌──────────────┐                        │
      │                      │  Postgres    │  ◀─── atualiza status, metadata, output_key
      │                      │  tabela jobs │
      │                      └──────────────┘
      │
      │  GET /jobs/{id}  ──▶  API devolve status + download_url (+ presigned URL, se o MinIO for público)
      │
      ▼
┌─────────────┐  ◀─── POST assinado HMAC-SHA256 (se callback_url informado)
│ callback_url│       task própria, retry exponencial pela fila
└─────────────┘
```

Fluxo:

1. Cliente envia arquivo + `operation` + `parameters` (JSON) → `POST /jobs`.
2. API valida tamanho/formato, salva o input no MinIO, cria a linha em `jobs` e enfileira a task Celery. Devolve `202 Accepted` com `job_id` e `status_url`.
3. Worker consome a fila, baixa o input, chama o processor correspondente e salva o output no MinIO. Em vídeo e áudio, grava em `progress` a porcentagem informada pelo FFmpeg enquanto converte.
4. Worker atualiza o `Job` no Postgres (status, `output_key`, `result_metadata`, `finished_at`).
5. Se o cliente informou `callback_url`, o worker enfileira a task `deliver_webhook`, que envia o resultado assinado com HMAC-SHA256 (retry exponencial pela fila).
6. Cliente consulta `GET /jobs/{id}`. Com o job em `DONE`, a resposta traz `download_url`, que aponta para `GET /jobs/{id}/download` e entrega o arquivo pela própria API. Esse é o caminho que o frontend usa. Quando `MINIO_PUBLIC_ENDPOINT` está definido, a resposta também traz `output_url`, um link presigned para baixar direto do storage.
7. Enquanto o job está em `PENDING` ou `PROCESSING`, `POST /jobs/{id}/cancel` o marca como `CANCELED`. Na fila, o worker nem chega a processá-lo; em processamento, o worker interrompe a conversão e descarta o que já tinha gerado.

---

## Operações suportadas

| `operation` | Entrada | Saída | Parâmetros principais |
|---|---|---|---|
| `image.thumbnail` | PNG / JPEG / WEBP / GIF | mesmo formato (ou `format` escolhido); aplica a orientação EXIF, e transparência vira fundo branco em JPEG | `width`, `height`, `format`, `quality` |
| `csv.validate` | CSV | relatório JSON | `columns` (schema declarativo), `delimiter`, `has_header`, `encoding`, `mode` |
| `excel.to-csv` | XLSX | CSV | `sheet` (nome ou índice), `delimiter`, `encoding`, `include_header` |
| `pdf.extract-text` | PDF | TXT ou JSON | `pages` (ex: `"1-3,5"`), `output_format` (`text` ou `json`) |
| `pdf.merge` | ZIP de PDFs | PDF único | `order` (lista de nomes; se ausente, ordem alfabética) |
| `pdf.watermark` | PDF | PDF com marca d'água | `text`, `position` (`diagonal`/`center`/`footer`/`header`), `opacity` (0–1), `font_size` (omitido: até 48, reduzido para o texto caber na página), `color` (`gray`/`black`/`red`/`blue`) |
| `video.transcode` | MP4 / MOV / MKV / WebM / AVI e outros containers comuns | MP4 ou WebM | `format`, `resolution` (`480p`/`720p`/`1080p`), `crf` (18-28), `strip_audio` |
| `audio.extract` | áudio (MP3 / WAV / OGG / AAC / M4A / FLAC) ou vídeo | MP3 / WAV / OGG / AAC | `format`, `bitrate`, `sample_rate`, `channels` |
| `ocr.extract` | PDF ou imagem (PNG/JPEG/WEBP/GIF) | TXT ou JSON | `lang` (`eng`, `por`, `por+eng`, …), `output_format` (`text` ou `json`), `dpi` (72-600, só para PDF) |
| `document.convert` | DOCX / DOC / ODT / RTF / XLSX / XLS / ODS / PPTX / PPT / ODP | PDF | — (formato detectado pelo conteúdo, não pela extensão) |

Progresso: `video.transcode` e `audio.extract` informam a porcentagem da conversão no campo `progress` do `GET /jobs/{id}` enquanto o job está em `PROCESSING`, e a tela troca o spinner por uma barra. Nas demais operações, e enquanto o job está na fila, o campo vem `null`.

Limite de upload: **100 MB** por job (`MAX_UPLOAD_MB`). A API, o nginx do front e a tela leem a mesma variável; o front busca o valor em `/config.json`, que o nginx gera no boot, então mudar o limite não exige rebuild.

Juntar PDFs pela tela: além de enviar um ZIP, dá para escolher vários PDFs de uma vez, ou acrescentar outros a um PDF já escolhido, e ordená-los numa lista com os botões ↑ ↓ ✕. Os botões funcionam pelo teclado, o foco acompanha o arquivo movido e a nova posição é anunciada para leitores de tela. O navegador monta o ZIP e envia como `pdf.merge`, com `order` na sequência da lista; nomes repetidos ganham sufixo (`a (2).pdf`). O limite de upload vale para a soma dos PDFs.

Limites de processamento: entradas ZIP (`pdf.merge`, XLSX e documentos Office) até **200 MB descompactados**; imagens e páginas renderizadas no OCR até **50 megapixels**; OCR de PDF até **50 páginas**. Acima disso o job termina em `FAILED` com a mensagem explicando o limite.

Retenção: o arquivo enviado e o resultado ficam no MinIO por **24 h** após o fim do job (`FILE_RETENTION_HOURS`). O `GET /jobs/{id}` informa o prazo em `expires_at`; depois da limpeza, a resposta deixa de trazer `download_url` e `output_url`, o download responde `410 Gone` e o frontend troca o botão por um aviso.

Uma `operation` fora da lista é rejeitada com `422 Unprocessable Entity` antes de qualquer upload ou gravação no banco; a resposta lista as operações aceitas. A lista vem do enum `Operation` (`app/operations.py`), compartilhado entre API e worker — um teste unitário garante que todo valor do enum tem processor registrado e vice-versa. No Swagger (`/docs`), o campo `operation` aparece como dropdown.

---

## Como rodar

Pré-requisitos: Docker Desktop (ou Docker Engine) + Compose v2.

```bash
cp .env.example .env         # ajuste segredos se quiser
docker compose up -d --build
```

Isso sobe 10 containers: `frontend`, `api`, `worker`, `beat`, `postgres`, `redis`, `minio`, `prometheus`, `grafana` e `jaeger`. A API aplica as migrations Alembic no startup.

Endpoints disponíveis:

- **Frontend** — http://localhost:8081
- **API** — http://localhost:8000
- **Swagger UI** — http://localhost:8000/docs
- **Health / Readiness** — http://localhost:8000/health e http://localhost:8000/ready
- **Métricas Prometheus** — http://localhost:8000/metrics (API) e http://localhost:9100 (worker)
- **Grafana** — http://localhost:3000 (login `admin/admin`, dashboard "ConversorArquivos" pré-provisionado)
- **Prometheus** — http://localhost:9090 (regras de alerta em `/alerts`)
- **Alertmanager** — http://localhost:9093
- **Jaeger** — http://localhost:16686 (traces da API e do worker)
- **Console MinIO** — http://localhost:9001 (usuário/senha: `minioadmin` / `minioadmin`)
- **Postgres** — `localhost:5434` (usuário/senha/db: `conversor`)

Para parar:

```bash
docker compose down            # mantém os volumes (banco e storage)
docker compose down -v         # também apaga os volumes
```

---

## Kubernetes

O mesmo stack roda num cluster Kubernetes local, descrito com Kustomize em `k8s/`. O alvo é o Kubernetes embutido no Docker Desktop (modo **kind**, v1.34): os Services `LoadBalancer` respondem em `localhost`, em portas próprias do cluster para conviver com o compose.

Pré-requisitos: Docker Desktop com Kubernetes habilitado (Settings → Kubernetes → kind) e `kubectl` apontando para o contexto dele.

```bash
cp k8s/secrets.env.example k8s/secrets.env           # segredos locais, fora do git
./k8s/load-images.sh                                  # builda api/worker/frontend e importa no nó do kind
kubectl apply -k k8s
kubectl -n conversor get pods -w
```

> No Windows, use `Copy-Item` no lugar de `cp` e `./k8s/load-images.ps1` no lugar do `.sh`. Os dois scripts fazem a mesma coisa.

O nó do kind tem um containerd próprio e não enxerga as imagens do Docker local. Por isso os manifests usam `imagePullPolicy: Never` e o `load-images.sh` builda, exporta (`docker save`) e importa as imagens direto no nó. Depois de alterar código:

```bash
./k8s/load-images.sh
kubectl -n conversor rollout restart deploy/api deploy/worker deploy/beat deploy/frontend
```

O cluster publica em portas próprias, com um `1` na frente das do compose: Frontend (http://localhost:18081), MinIO (19000/19001), Grafana (http://localhost:13000) e Prometheus (http://localhost:19090). Assim os dois ambientes ficam de pé juntos, sem disputa de porta. A API e o Postgres ficam só dentro do cluster, então o acesso direto é por port-forward:

```bash
kubectl -n conversor port-forward svc/api 8000:8000
kubectl -n conversor port-forward svc/postgres 5434:5432
```

| Componente | Recursos | Detalhes |
|---|---|---|
| `frontend` | Deployment (2 réplicas) + LoadBalancer 18081 | nginx serve o build e faz proxy de `/api` com allowlist de rotas; `externalTrafficPolicy: Local` preserva o IP do cliente |
| `api` | Deployment (1 réplica) + Service ClusterIP | initContainer roda `alembic upgrade head`; startup/liveness em `/health`, readiness em `/ready` |
| `worker` | Deployment (2 réplicas) + Service headless | `terminationGracePeriodSeconds: 120` para terminar o job em andamento antes de sair |
| `beat` | Deployment (1 réplica, `strategy: Recreate`) | Celery beat com a imagem do worker; agenda o reaper de jobs presos a cada minuto e a limpeza de arquivos expirados a cada 15 min. `Recreate` evita dois agendadores vivos durante o rollout |
| `postgres` | StatefulSet + PVC 1Gi | Service ClusterIP |
| `minio` | StatefulSet + PVC 5Gi + Service ClusterIP 9000/9001 + `minio-public` LoadBalancer 19000/19001 | `MINIO_PUBLIC_ENDPOINT=localhost:19000` assina os links de download com a porta pública do cluster; a API e o worker seguem em `minio:9000` |
| `redis` | Deployment | sem persistência — broker, result backend e storage do rate limit |
| `prometheus` | StatefulSet + PVC 2Gi + Service ClusterIP 9090 + `prometheus-public` LoadBalancer 19090 | descobre cada pod do worker via DNS do Service headless; avalia as mesmas regras de alerta do compose, sem Alertmanager; o Grafana consulta `prometheus:9090` |
| `grafana` | Deployment + LoadBalancer 13000 | sem PVC — datasource e dashboard vêm de ConfigMaps |

A config não sensível vem de um `configMapGenerator` e os segredos de um `secretGenerator` lido de `k8s/secrets.env`. O sufixo de hash que o Kustomize põe nos nomes faz os pods serem recriados sozinhos quando a config muda.

Para remover tudo, inclusive volumes:

```bash
kubectl delete -k k8s
```

---

## Deploy numa VM

Para uma demo pública, `docker-compose.prod.yml` sobe o mesmo stack numa VM única com o [Caddy](https://caddyserver.com) na frente. O Caddy emite e renova o certificado HTTPS sozinho e exige usuário e senha (basic auth) em todas as rotas.

Pré-requisitos: VM com Docker + Compose v2 (4 GB de RAM bastam com `CELERY_CONCURRENCY=1`), um domínio com registro `A` apontando para o IP dela e as portas 80 e 443 liberadas no firewall. A 80 é usada pelo desafio do Let's Encrypt e pelo redirecionamento para HTTPS.

```bash
cp .env.prod.example .env.prod      # fora do git; troque todos os "troque-me"
docker run --rm caddy:2-alpine caddy hash-password --plaintext 'sua-senha'
# cole o hash em BASIC_AUTH_HASH entre aspas simples e defina DOMAIN
docker compose --env-file .env.prod -f docker-compose.prod.yml up -d --build
```

O hash bcrypt tem `$` no meio. Sem as aspas simples, o compose tenta interpolar esses trechos como variáveis e o basic auth recusa qualquer senha.

O que fica exposto:

| Rota | Destino | Acesso |
|---|---|---|
| `https://<DOMAIN>/` | frontend (nginx) | basic auth |
| `https://<DOMAIN>/api/...` | API, pela allowlist do nginx do front | basic auth + chave injetada pelo nginx |
| `https://<DOMAIN>/grafana/` | Grafana | basic auth; anônimo como Viewer, `admin` com `GRAFANA_ADMIN_PASSWORD` |

Só o Caddy publica portas. API (e o `/docs`), Postgres, Redis, MinIO, Prometheus e Alertmanager ficam na rede interna do compose. Sem `MINIO_PUBLIC_ENDPOINT`, os downloads saem todos por `download_url`. As migrations rodam no serviço `migrate`, que executa uma vez por deploy; `api`, `worker` e `beat` só sobem depois que ele termina com sucesso. Para atualizar, basta `git pull` e o mesmo `up -d --build`.

Para testar na própria máquina, use `DOMAIN=localhost`. O Caddy troca o Let's Encrypt por uma CA interna e o navegador avisa sobre o certificado, mas o fluxo é o mesmo. As portas 80 e 443 do host precisam estar livres.

---

## Exemplos de uso

### 1. Criar um job de thumbnail

```bash
curl -X POST http://localhost:8000/jobs \
  -F "file=@foto.jpg" \
  -F "operation=image.thumbnail" \
  -F 'parameters={"width": 300, "height": 300, "format": "WEBP", "quality": 80}'
```

Resposta (`202 Accepted`):

```json
{
  "id": "9a7b1c2d-3e4f-5061-7283-94a5b6c7d8e9",
  "status": "PENDING",
  "status_url": "http://localhost:8000/jobs/9a7b1c2d-3e4f-5061-7283-94a5b6c7d8e9"
}
```

### 2. Consultar o status

```bash
curl http://localhost:8000/jobs/9a7b1c2d-3e4f-5061-7283-94a5b6c7d8e9
```

Resposta (job concluído):

```json
{
  "id": "9a7b1c2d-...",
  "status": "DONE",
  "operation": "image.thumbnail",
  "progress": null,
  "input_filename": "foto.jpg",
  "download_url": "http://localhost:8000/jobs/9a7b1c2d-.../download",
  "output_url": "http://localhost:9000/outputs/9a7b.../output.webp?X-Amz-Signature=...",
  "result_metadata": {"width": 300, "height": 300, "format": "WEBP"},
  "created_at": "2026-10-01T18:00:00Z",
  "finished_at": "2026-10-01T18:00:02Z",
  "expires_at": "2026-10-02T18:00:02Z",
  "files_purged_at": null
}
```

O `download_url` vem sempre que há resultado disponível. O `output_url` só aparece com `MINIO_PUBLIC_ENDPOINT` definido (no compose de dev ele é `localhost:9000`); sem ele, o campo vem `null`, inclusive no payload do webhook.

Durante um `video.transcode`, a mesma consulta devolve `"status": "PROCESSING"` e `"progress": 42`, por exemplo. O valor é atualizado no máximo uma vez por segundo e vai a `100` quando o job termina.

### 3. Listar jobs com filtros

```bash
curl "http://localhost:8000/jobs?status=DONE&operation=image.thumbnail&limit=10&offset=0"
```

Resposta:

```json
{
  "items": [ /* ... JobSummary ... */ ],
  "total": 42,
  "limit": 10,
  "offset": 0
}
```

### 4. Receber webhook ao concluir

Passe `-F "callback_url=https://seu-endpoint/..."` no `POST /jobs`. Ao finalizar, o worker envia `POST` no endpoint com o payload JSON do resultado e dois headers: `X-Conversor-Timestamp` (Unix, em segundos) e `X-Conversor-Signature` (`sha256=<hmac hex>`), o HMAC-SHA256 de `"<timestamp>." + corpo bruto` com o segredo `WEBHOOK_SIGNING_SECRET` do `.env`. O receptor confere a assinatura e recusa timestamps com mais de 5 minutos, o que impede reenviar uma requisição capturada. Respostas 5xx, timeout e erros de rede reagendam a entrega na fila com espera exponencial (1 s a 30 s, até `WEBHOOK_MAX_RETRIES` tentativas), cada uma com timestamp novo; 4xx é tratado como falha definitiva. O código de verificação e o payload completo, com exemplos, estão na seção **Webhooks** do `/docs`.

O `callback_url` precisa usar `http` ou `https`, não pode ter credenciais na URL e tem limite de 2048 caracteres. O host é resolvido no `POST /jobs` e todos os IPs retornados precisam ser públicos: `localhost`, faixas privadas, link-local (inclusive `169.254.169.254`, o metadata de nuvem) e nomes internos como `minio` ou `postgres` levam `400` antes do upload. O worker repete a checagem logo antes de enviar, porque o DNS pode mudar entre a criação do job e o disparo. Para testar com um receptor local, use `WEBHOOK_ALLOW_PRIVATE_TARGETS=true` no `.env`. O padrão é `false`.

### 5. Cancelar um job

```bash
curl -X POST http://localhost:8000/jobs/9a7b1c2d-3e4f-5061-7283-94a5b6c7d8e9/cancel
```

Devolve o job com `"status": "CANCELED"` e `finished_at` preenchido. Cancelar de novo um job já cancelado devolve o mesmo job, sem erro; um job que já terminou (`DONE` ou `FAILED`) leva `409`, e um id inexistente leva `404`. Se o job tinha `callback_url`, o webhook é disparado com `"event": "job.canceled"`. Na tela, o botão **Cancelar conversão** aparece enquanto o job está na fila ou convertendo.

---

## Rate limiting

Por padrão (configurável no `.env`):

- `POST /jobs` — **10 requisições/minuto por IP**
- `GET /jobs/{id}` e `GET /jobs` — **60 requisições/minuto por IP**
- `POST /jobs/{id}/cancel` — **60 requisições/minuto por IP** (mesma variável `RATE_LIMIT_GET_JOB`)

Quando excedido, a API responde `429 Too Many Requests`.

Os contadores ficam no Redis. Se ele cair, o limiter passa a contar em memória no próprio processo da API em vez de derrubar as requisições com erro.

---

## Observabilidade

A API e o worker expõem cinco camadas de observabilidade — todas prontas no `docker compose up`, sem configuração adicional.

### Health checks

- `GET /health` — liveness: responde `200 OK` enquanto o processo está de pé.
- `GET /ready` — readiness: verifica Postgres (`SELECT 1`), Redis (`PING`) e MinIO (`list_buckets`). Devolve `200` com `{"status":"ready"}` quando tudo responde, ou `503 Service Unavailable` detalhando qual dependência caiu.

Nenhuma das rotas passa pelo rate limiter — seguras para probes de orquestrador.

### Métricas Prometheus

A API expõe `/metrics` via `prometheus-fastapi-instrumentator`. O worker Celery expõe suas próprias métricas em um HTTP server na porta **9100**, iniciado no signal `worker_ready`.

Métricas de negócio (em `app/metrics.py`, compartilhadas entre API e worker):

| Métrica | Labels | Descrição |
|---|---|---|
| `jobs_created_total` | `operation` | Jobs criados por tipo de operação |
| `jobs_finished_total` | `operation`, `status` | Jobs finalizados (`done` / `failed` / `unsupported` / `reaped` / `canceled`) |
| `job_processing_seconds` | `operation` | Histograma do tempo de processamento (0.1s → 300s) |

Métricas de fila (em `app/queue_metrics.py`, só na API, lidas a cada scrape):

| Métrica | Labels | Descrição |
|---|---|---|
| `celery_queue_length` | `queue` | Mensagens no Redis ainda não entregues a um worker |
| `jobs_in_progress` | `status` | Jobs em `PENDING` e `PROCESSING` no banco |
| `jobs_oldest_pending_seconds` | — | Idade do job `PENDING` mais antigo (0 com a fila vazia) |

Além dessas, o instrumentator exporta `http_requests_total` e `http_request_duration_seconds_bucket` — excluindo `/metrics`, `/health` e `/ready` do próprio tráfego medido.

### Dashboard Grafana

O compose provisiona o Grafana com datasource Prometheus e um dashboard pré-carregado — abra http://localhost:3000 e procure por **ConversorArquivos**. Seis painéis:

1. **RPS por endpoint (API)** — taxa por `handler`.
2. **Latência p95 por endpoint (API)** — `histogram_quantile(0.95, ...)` sobre o bucket de duração.
3. **Jobs criados por operation** — stacked.
4. **Jobs finalizados por status** — stacked, cores fixas (verde `done`, vermelho `failed`, laranja `unsupported`, roxo `reaped`, cinza `canceled`).
5. **Fila do Celery e jobs em andamento** — mensagens na fila e jobs em `PENDING`/`PROCESSING`.
6. **Idade do job PENDING mais antigo** — com a faixa vermelha a partir de 5 min, o limite do alerta `ConversorQueueStalled`.

Os alertas disparados aparecem como faixas vermelhas em todos os painéis (anotação sobre a série `ALERTS` do Prometheus), então dá para ver o alerta junto da métrica que o causou.

Prometheus (http://localhost:9090) retém 7 dias no volume `conversor-prometheus`.

### Alertas

As regras ficam em `monitoring/alerts.yml` e o Prometheus as avalia a cada 15 s:

| Alerta | Severidade | Dispara quando |
|---|---|---|
| `ConversorWorkerDown` | critical | nenhum worker responde ao scrape por 1 min |
| `ConversorApiDown` | critical | a API não responde ao scrape por 1 min |
| `ConversorQueueStalled` | warning | o job `PENDING` mais antigo passa de 5 min, por 2 min |
| `ConversorHighFailureRate` | warning | mais de 25% dos jobs dos últimos 10 min terminam em `failed` ou `reaped` (com pelo menos 5 jobs), por 5 min |
| `ConversorSlowProcessing` | warning | o p95 de uma operation passa de 4 min, por 15 min |

Os alertas seguem para o Alertmanager (http://localhost:9093), que os agrupa por nome e aplica uma regra de inibição: com `ConversorWorkerDown` disparado, `ConversorQueueStalled` e `ConversorHighFailureRate` ficam suprimidos, porque são consequência do mesmo problema. Na interface, eles só aparecem marcando **Inhibited** no filtro. O receiver `padrao` não tem integração configurada; é nele que entraria um Slack, e-mail ou PagerDuty. Os silences ficam no volume `conversor-alertmanager` e sobrevivem a um restart.

Para ver na prática: `docker compose stop worker`, envie uma conversão pelo front e aguarde. Em ~2 min o `ConversorWorkerDown` aparece no Alertmanager. Em ~7 min o `ConversorQueueStalled` dispara no Prometheus, mas chega ao Alertmanager como inibido. Depois, `docker compose start worker`.

As regras têm testes unitários em `monitoring/alerts.test.yml` (7 cenários, rodados com `promtool test rules`), que simulam séries temporais e conferem quais alertas disparam, com quais labels e anotações.

### Logs estruturados JSON

Toda saída de log — API, worker, Uvicorn e Celery — é renderizada em JSON single-line, pronta para Loki, Elastic ou Datadog. Cada linha carrega `timestamp` (ISO 8601 em UTC, ex.: `2026-11-16T14:03:21.512Z`), `level`, `logger`, `message` e campos estruturados injetados via `extra={...}`.

Os call sites de processamento injetam `job_id` e `operation` como campos top-level — você filtra `job_id="abc-123"` direto no backend de logs em vez de regex em texto livre. Com o tracing ligado, cada linha escrita dentro de um span também carrega `trace_id` e `span_id`, que levam do log ao trace no Jaeger:

```json
{"timestamp":"2026-10-05T18:00:02.431Z","level":"INFO","logger":"app.workers.tasks","message":"Job concluido","job_id":"abc-123","operation":"image.thumbnail","trace_id":"88d2b104…","span_id":"…"}
```

Configuração em `app/logging_setup.py` (`ConversorJsonFormatter` + `configure_logging()`). A API chama o setup antes de instanciar o FastAPI; o worker, via signal `setup_logging` do Celery.

### Tracing distribuído (OpenTelemetry + Jaeger)

Um job vira um único trace, do `POST /jobs` até a entrega do webhook, mesmo passando por dois processos e pela fila. A instrumentação do Celery leva o contexto nos headers da mensagem, então o span da task no worker nasce filho do span da requisição na API.

O que aparece em cada trace:

- **API** — a requisição HTTP (FastAPI), os comandos SQL (SQLAlchemy), o `storage.upload` do arquivo enviado e a publicação da task.
- **Worker** — a execução de `process_job`, o `storage.download` da entrada, o span `processor {operation}` com a conversão em si, o `storage.upload` do resultado e os `UPDATE` no banco.
- **Webhook** — a task `deliver_webhook` e o `POST` para o `callback_url` (httpx), cada tentativa no seu próprio span.

Os spans de storage carregam `storage.bucket` e `storage.size_bytes`. Uma exceção no processor marca o span como erro e registra o evento `exception` com a mensagem. `/health`, `/ready` e `/metrics` ficam fora do tracing, como já ficam fora das métricas.

Para achar o trace de um job, abra http://localhost:16686, escolha o serviço `conversor-api` ou `conversor-worker` e busque pela tag `conversor.job_id=<id>`. A tag é gravada na requisição que cria o job, no processamento e na entrega do webhook, junto de `conversor.operation`.

A API e o worker exportam por OTLP/HTTP para `http://jaeger:4318`, porta que só existe dentro da rede do compose. O Jaeger guarda os traces em memória: reiniciar o container apaga o histórico, o que basta para desenvolvimento. Para desligar o tracing, deixe `OTEL_EXPORTER_OTLP_ENDPOINT=` vazio no `.env`. Sem endpoint, nenhum instrumentador é ativado e o código roda como antes.

Configuração em `app/tracing.py` (`configure_tracing()` + `tag_job()`). A API chama o setup depois de registrar os middlewares; o worker, via signal `worker_process_init`, em cada processo filho do pool prefork.

---

## Testes

O setup é **dual-container**: as dependências de desenvolvimento estão instaladas tanto no `api` quanto no `worker`, mas apenas o `worker` tem o FFmpeg instalado. Por isso os testes de vídeo e áudio rodam no `worker` e o restante no `api`.

Processors sem FFmpeg + webhook + rate limit + integração (container `api`):

```bash
docker compose run --rm --no-deps --entrypoint="" api pytest tests/ -v \
  --ignore=tests/processors/test_video_transcode.py \
  --ignore=tests/processors/test_audio_extract.py \
  --ignore=tests/processors/test_ffmpeg_progress.py
```

Processors que dependem de binários de sistema — FFmpeg, Tesseract e LibreOffice (container `worker`):

```bash
docker compose run --rm --no-deps --entrypoint="" worker pytest \
  tests/processors/test_video_transcode.py \
  tests/processors/test_audio_extract.py \
  tests/processors/test_ffmpeg_progress.py \
  tests/processors/test_ocr_extract.py \
  tests/processors/test_document_convert.py -v
```

> No PowerShell, use `--entrypoint=""` com o sinal de igual — sem ele o PS descarta a string vazia.

Cobertura atual: **430+ testes** em 36 suites — processors (unit), progresso do FFmpeg, webhook (com e sem retry), rate limit, reaper de jobs presos, retenção de arquivos, cancelamento, spans do tracing e integração end-to-end (POST → worker → GET → MinIO).

Frontend (Node 22):

```bash
cd frontend
npm ci
npm test
```

Ponta a ponta (Playwright), com o compose de pé:

```bash
cd e2e
npm ci
npx playwright install chromium
npx playwright test
```

Os 8 testes usam a tela em :8081 como uma pessoa usaria, num Chromium de verdade: convertem uma imagem e conferem o arquivo baixado, juntam dois PDFs depois de inverter a ordem na lista e conferem as páginas somadas e a sequência do conteúdo, acompanham a barra de progresso de um vídeo até o WebM, recarregam a página no meio da conversão, enviam um arquivo corrompido, cancelam um vídeo no meio da conversão e confirmam que o nginx bloqueia a listagem de jobs e só aceita `POST` no cancelamento. Os PDFs e o vídeo de teste são gerados na hora: os PDFs pelo próprio teste e o vídeo pelo FFmpeg do worker, então a máquina não precisa de nenhum arquivo de exemplo nem do FFmpeg. Com `--headed` o navegador aparece; com `--ui`, cada passo fica navegável com print da tela.

---

## Integração contínua

O workflow `.github/workflows/ci.yml` roda a cada push e pull request na branch `main`, com sete jobs:

- **`lint`** — confere se o `poetry.lock` está em dia com o `pyproject.toml` (`poetry check --lock`) e roda o Ruff sobre todo o código.
- **`test`** — sobe Postgres, Redis e MinIO via `docker compose`, instala Python 3.13 + Poetry e os binários de sistema dos processors (FFmpeg, Tesseract com `eng`/`por` e LibreOffice headless) no runner, aplica migrations Alembic, inicia o worker Celery em background e executa toda a suite `pytest` com cobertura (pytest-cov). A tabela de cobertura vai para o resumo do run, o relatório HTML fica como artefato `coverage-html`, e o job reprova se a cobertura ficar abaixo de 90%.
- **`k8s`** — renderiza os manifests com `kubectl kustomize k8s` e valida o resultado com [kubeconform](https://github.com/yannh/kubeconform) em modo `-strict` (campo desconhecido ou com tipo errado reprova o build). Antes disso, compara os arquivos do Grafana e as regras de alerta em `monitoring/` com as cópias em `k8s/monitoring/`.
- **`monitoring`** — valida as duas configs do Prometheus (compose e cluster) com `promtool check config`, roda os testes das regras de alerta com `promtool test rules` e confere o `alertmanager.yml` com `amtool check-config`. Uma regra com sintaxe errada ou um limite alterado sem atualizar o teste reprova o push.
- **`frontend`** — roda os testes com Jest e cobertura (piso de 90% das linhas; relatório HTML no artefato `frontend-coverage-html`), builda a imagem de produção com o lint como erro (`CI=true`) e valida a config do nginx com `nginx -t`.
- **`deploy`** — valida o `docker-compose.prod.yml` com `docker compose config -q`, usando o `.env.prod.example` como `.env.prod`, e o `deploy/Caddyfile` com `caddy validate`, usando um hash gerado na hora. Uma variável obrigatória esquecida no exemplo ou um erro de sintaxe no Caddyfile reprovam o push, em vez de aparecer só no deploy.
- **`e2e`** — sobe API, worker e frontend com `docker compose up --build`, espera a API responder através do nginx e roda os testes Playwright num Chromium headless. O relatório HTML, com vídeo e trace dos testes que falharem, fica no artefato `playwright-report`; em caso de falha, o job também despeja os logs dos containers.

As cópias existem porque o Kustomize não lê arquivos fora do diretório da kustomization. Sem a verificação, mexer no dashboard do compose e esquecer da cópia faria os dois ambientes divergirem sem nenhum erro aparente.

Os testes de vídeo, áudio, OCR e conversão de documentos usam `skipif` quando o binário correspondente não existe — útil localmente, perigoso no CI, porque uma instalação quebrada transformaria falhas em testes pulados sem ninguém notar. Por isso o step **Verify system binaries** chama `ffmpeg`, `tesseract` e `soffice` antes da suite: se algum faltar, o pipeline falha ali, e o badge verde significa que **todos** os processors foram de fato exercitados.

Em caso de falha, o step final despeja o `celery.log` para facilitar o diagnóstico.

---

## Estrutura do projeto

```
app/
├── api/              Endpoints HTTP (jobs.py, health.py)
├── broker/           Fábrica da app Celery
├── storage/          Cliente MinIO (upload, presigned, ensure_buckets)
├── webhook/          Notifier HMAC com timestamp, guarda de URL, docs do webhook
├── workers/          Celery tasks + processors + reporte de progresso
│   └── processors/   image, csv, excel, pdf (extract/merge/watermark), video, audio, ocr, document
├── auth.py           Validação do header X-API-Key
├── config.py         Settings via pydantic-settings
├── database.py       SessionLocal / get_db
├── logging_setup.py  Formatter JSON + configure_logging()
├── main.py           FastAPI app + lifespan (ensure_buckets com retry)
├── metrics.py        Métricas Prometheus de negócio (API + worker)
├── models.py         ORM (Job, JobStatus)
├── operations.py     Enum Operation (fonte única das operações aceitas)
├── rate_limit.py     Limiter slowapi
├── schemas.py        Pydantic DTOs
└── tracing.py        OpenTelemetry (exporter OTLP, instrumentadores, tag_job)
deploy/               Caddyfile do compose de produção (docker-compose.prod.yml)
e2e/                  Testes de ponta a ponta (Playwright) contra a stack do compose
frontend/             React (CRA) + nginx com proxy para a API
k8s/                  Manifests Kustomize (frontend, api, worker, beat, postgres, redis, minio, prometheus, grafana)
├── monitoring/       Configs do Prometheus/Grafana e regras de alerta para o cluster
├── load-images.sh    Build + import das imagens no nó do kind (Linux/macOS)
└── load-images.ps1   Mesmo script para Windows
migrations/           Alembic
monitoring/           Prometheus, regras de alerta (+ testes), Alertmanager e Grafana para o compose
tests/
├── processors/       Testes unitários dos processors
├── integration/      End-to-end contra Postgres/Redis/MinIO reais do compose
├── unit/             Logging JSON, tracing + consistência enum Operation × processors
├── webhook/          Notifier (assinatura e classificação de erro)
└── rate_limit/       Comportamento do slowapi
```

---

## Decisões de design

- **Celery + Redis** em vez de `BackgroundTasks` do FastAPI — jobs sobrevivem a restart da API e o worker escala horizontalmente de forma independente.
- **MinIO** no lugar de S3 real — mesmo contrato S3, 100% offline, ideal para portfólio e desenvolvimento local.
- **Postgres `jobs` como fonte da verdade** — status, parâmetros, metadados e resultado ficam no banco. O Celery só carrega o `job_id`, evitando payloads grandes na fila.
- **Download pela API, presigned URL opcional** — o `download_url` (`GET /jobs/{id}/download`) funciona em qualquer ambiente, porque só depende da API estar acessível. O `output_url` presigned deixa o cliente baixar direto do storage sem a API virar proxy de arquivo, mas exige o MinIO exposto. Por isso ele só é gerado quando `MINIO_PUBLIC_ENDPOINT` está definido. Em produção o MinIO fica fechado e tudo sai pela API.
- **Chave da API só no nginx** — o navegador nunca recebe a `X-API-Key`; o nginx a injeta nas chamadas para `/api`. Como quem passa pelo proxy já sai autenticado, ele libera só as rotas que a tela usa, e a listagem de jobs fica de fora.
- **`X-Forwarded-For` sobrescrito na borda** — o nginx grava o IP real do cliente em vez de anexar, e no cluster a API fica em ClusterIP. Assim um cabeçalho forjado não burla o rate limit. Atrás de um proxy (Caddy, balanceador da nuvem), o módulo `realip` lê o `X-Forwarded-For` apenas de conexões vindas de `TRUSTED_PROXY_CIDR`; o padrão `127.0.0.1/32` mantém o cabeçalho ignorado.
- **Webhook com HMAC-SHA256 e timestamp** — o cliente valida que o payload veio deste serviço, e como a assinatura cobre o `X-Conversor-Timestamp`, uma requisição capturada não pode ser reenviada fora da janela de 5 minutos.
- **Entrega do webhook em task própria** — o `process_job` e o reaper só enfileiram `deliver_webhook`. Cada execução faz uma tentativa e, em 5xx, timeout ou erro de rede, se reagenda com `self.retry(countdown=...)`. Antes o retry era um `sleep` dentro da task de processamento: um callback fora do ar prendia um dos slots do worker por até um minuto, e os jobs seguintes esperavam na fila. O contador de tentativas fica no banco e o `callback_delivered_at` impede reenviar o que já foi entregue.
- **`callback_url` só para endereços públicos** — o webhook é um `POST` que parte de dentro da rede dos containers, e o nginx do frontend repassa o `callback_url` já com a chave injetada. Sem essa trava, qualquer visitante da tela usaria o worker para alcançar o MinIO, o Postgres ou o metadata da nuvem (SSRF). A validação resolve o DNS e exige `is_global` em todos os IPs, inclusive IPv4 mapeado em IPv6. Ela roda duas vezes, no `POST /jobs` e de novo no worker antes do envio.
- **Dois endpoints MinIO** (`MINIO_ENDPOINT` interno para API/worker; `MINIO_PUBLIC_ENDPOINT` para o host da URL presigned) — resolve o problema clássico de assinatura S3 em ambiente Docker, onde o nome do serviço interno não resolve do browser. Deixar o público vazio desliga o `output_url` em vez de gerar um link que o cliente não conseguiria abrir.
- **SQLAlchemy síncrono** — o Celery worker é síncrono e manter o mesmo paradigma na API elimina complexidade de bridges async/sync.
- **Detecção de formato por conteúdo** em `ocr.extract` e `document.convert` — magic bytes e estrutura interna (streams OLE2, diretórios OOXML, `mimetype` ODF) em vez de confiar na extensão ou no `content_type` do upload.
- **LibreOffice com perfil isolado por job** (`-env:UserInstallation` em diretório temporário) — com mais de uma conversão simultânea por worker (`CELERY_CONCURRENCY`, padrão 2), duas instâncias no perfil padrão se bloqueiam e a segunda sai sem converter. O `soffice` roda em sessão própria para que o timeout mate o grupo inteiro de processos, sem deixar `soffice.bin` órfão.
- **Enum Postgres explícito** para `job_status` — criado na migration, mais confiável do que depender da criação automática pelo SQLAlchemy.
- **Migration em initContainer** no Kubernetes — o Alembic roda antes do container da API subir, e a API fica com 1 réplica porque duas migrations concorrentes no mesmo banco disputariam o lock da `alembic_version`.
- **Portas do cluster separadas das do compose** — o cluster publica em 18081/19000/13000/19090. Quando os dois disputavam as mesmas portas do host, o container do compose que perdia a porta ficava `Up` mas sem rede, e só voltava com `--force-recreate`. MinIO e Prometheus ganharam um Service `-public` à parte para que o tráfego interno continue em `minio:9000` e `prometheus:9090`.
- **Métricas do worker em modo multiprocess** — com o pool prefork do Celery, as tasks rodam nos processos filhos, mas o HTTP server de métricas fica no pai. Com `PROMETHEUS_MULTIPROC_DIR`, cada filho grava as métricas em arquivo e o `MultiProcessCollector` soma tudo no scrape. Sem isso, `jobs_finished_total` e `job_processing_seconds` nunca apareciam.
- **Prometheus com `dns_sd_configs` no Service headless do worker** — cada réplica vira um target próprio. Um target estático `worker:9100` cairia em um pod aleatório a cada scrape.
- **Métricas de fila na API, não no worker** — a métrica precisa existir justamente quando o worker cai, que é quando a fila cresce. A API tem um processo e uma réplica, então cada scrape lê o Redis (`LLEN`) e o Postgres uma vez só, sem duplicar série. As leituras rodam fora do tracing, senão cada scrape geraria um trace novo a cada 15 s. Se o Redis ou o banco falharem, só a família afetada some do `/metrics`, que continua respondendo.
- **`absent(up{...} == 1)` nos alertas de serviço fora** — `up == 0` só dispara se o target existir e falhar. No cluster, um worker sem pods some da descoberta por DNS e deixa de ter série `up`, então a regra nunca dispararia. Com `absent`, o alerta vale para os dois casos: target caído ou target que nem existe.
- **Alertmanager só no compose** — no cluster, o Prometheus avalia as mesmas regras (dá para vê-las em `/alerts`), mas não tem para onde mandar. Sem receiver de verdade, um Alertmanager a mais no kind seria só mais um pod para manter. Ligá-lo é um Deployment e um bloco `alerting:` no `k8s/monitoring/prometheus.yml`.
- **Reaper de jobs presos** — se um worker morre no meio de um job, ou a mensagem se perde na fila, o job ficaria em `PENDING`/`PROCESSING` para sempre. Uma task periódica do Celery beat (a cada minuto) marca como `FAILED` os jobs parados há mais de 15 min em `PENDING` ou 12 min em `PROCESSING`, com uma mensagem pedindo novo envio, e dispara o webhook se houver `callback_url`. O limite de `PROCESSING` fica acima do `task_time_limit` de 10 min do Celery, para nunca encerrar um job que ainda está dentro do tempo. O worker só assume um job com um `UPDATE ... WHERE status = 'PENDING'` atômico: se o reaper chegou antes, a task desiste em vez de processar um job já encerrado. Na métrica, esses casos aparecem como `status="reaped"`. O frontend tem uma rede de segurança própria e para de consultar depois de 30 min.
- **Cancelamento cooperativo, sem `revoke(terminate=True)`** — matar o processo do Celery interromperia a conversão na hora, mas o sinal pega o processo filho em qualquer ponto: no meio de um upload para o MinIO ou de um commit, e com o pool prefork pode até acertar outra task que assumiu o mesmo processo. Em vez disso, a API só grava `CANCELED` com um `UPDATE ... WHERE status IN ('PENDING', 'PROCESSING')` atômico, e o worker percebe sozinho: um job em `PENDING` não passa pela claim, e um em `PROCESSING` é interrompido no próximo reporte de progresso, quando o `UPDATE` do progresso não encontra mais o job em `PROCESSING`. Nesse ponto o FFmpeg é encerrado, o resultado parcial é apagado do MinIO e a finalização também é condicional, então um job cancelado nunca volta a `DONE`. O custo é que conversões sem progresso (imagem, PDF, OCR) só param no fim, mas elas levam segundos. O webhook `job.canceled` sai da API, na hora do cancelamento, sem esperar o worker.
- **ZIP montado no navegador para juntar PDFs** — o `pdf.merge` já recebia um ZIP e aceitava `order`, então a tela empacota os PDFs escolhidos com o `fflate` e manda a ordem da lista em `order`. Aceitar vários arquivos no `POST /jobs` mudaria o contrato da API, a forma de guardar o input e a validação de tamanho só para atender um caso da tela. O ZIP vai sem compressão, porque PDF já vem comprimido e o ZIP serve só de envelope. Clientes da API continuam mandando o ZIP como antes.
- **Falha rápida com a fila fora do ar** — o `POST /jobs` publica a task com `ignore_result=True`. Sem isso, o Celery tenta se inscrever no result backend antes de publicar e, com o Redis fora, a requisição ficava travada por mais de 50 s. Agora a API responde `503` na hora e desfaz a linha no banco e o arquivo no MinIO, sem deixar órfãos.
- **Retenção de 24 h com limpeza periódica** — sem prazo, o MinIO cresceria para sempre com arquivos que ninguém vai baixar de novo. A cada 15 min, uma task do beat pega até 200 jobs finalizados há mais de 24 h e apaga a entrada e o resultado; só depois disso marca `files_purged_at`. Se o MinIO cair no meio, o lote para e esses jobs voltam na rodada seguinte, então nenhum fica marcado com o arquivo ainda lá. Um índice parcial (`WHERE files_purged_at IS NULL`) mantém a busca barata mesmo com o histórico crescendo. A linha do job continua no banco: o histórico e as métricas não se perdem, só os arquivos.
- **Mensagem de erro sem detalhe interno** — o `error_message` vai para o frontend e para o webhook, então só passam as mensagens que os processors escrevem para erro de entrada ou de parâmetro (`ValueError`), com caminhos absolutos trocados por `<arquivo>` e corte em 300 caracteres. Falhas de storage, de banco ou bugs viram uma mensagem genérica, e o traceback completo fica só no log JSON, junto do `job_id`.
- **Limites de recurso nos processors** — um arquivo pequeno pode virar gigabytes na memória do worker: um ZIP de 100 MB descompactado, uma imagem com dimensões absurdas, um PDF renderizado a 600 dpi. Antes de ler, o worker soma o tamanho declarado de cada membro do ZIP (o Python nunca descompacta além disso) e confere os pixels da imagem ou da página, então o arquivo hostil vira um `FAILED` com mensagem clara em vez de derrubar o worker por falta de memória. O FFmpeg roda com `-protocol_whitelist file` e `-format_whitelist` restrito aos containers de áudio e vídeo aceitos: sem isso ele abre qualquer formato que reconhecer, inclusive listas `concat` que apontam para outros arquivos, e chegava a transcodificar um PNG para MP4.
- **Progresso do FFmpeg sem acoplar processor e banco** — antes de converter, o `ffprobe` lê a duração; o FFmpeg roda com `-progress pipe:1` e a porcentagem sai de `out_time_us ÷ duração`. O processor só chama `report_progress()`, e quem decide o destino é a task, por um `ContextVar`: nenhum processor mudou de assinatura, e o OCR pode reportar por página com o mesmo mecanismo. A task grava no máximo uma vez por segundo e só quando o número sobe, com `WHERE status = 'PROCESSING'` para não reescrever um job que o reaper já encerrou. Falha ao gravar só gera um aviso no log, sem derrubar a conversão. O stderr do FFmpeg vai para um arquivo temporário: com os dois em `PIPE`, um log grande encheria o buffer e travaria o processo enquanto o worker lê só o stdout.
- **Containers sem root** — API, worker e beat rodam com o UID 10001, e o frontend usa a variante `nginx-unprivileged` (UID 101, porta 8080). O código em `/code` continua do root, então o processo não consegue alterá-lo. No Kubernetes, `runAsNonRoot`, `allowPrivilegeEscalation: false` e `drop: ["ALL"]` fazem o cluster recusar o pod se a imagem voltar a rodar como root.
- **`poetry.lock` versionado** — as imagens da API e do worker e o CI instalam exatamente as mesmas versões. Sem o lock, cada build resolvia os `^` do `pyproject.toml` na hora, e duas imagens buildadas em dias diferentes podiam divergir sem nenhuma mudança no código. O `COPY` dos Dockerfiles exige o arquivo, e o job `lint` reprova o push se o `pyproject.toml` mudar sem o lock acompanhar. Atualizar dependência vira um diff revisável.
- **Cobertura com piso medido, não chutado** — o CI é o único lugar onde a suíte inteira roda num processo só, com todos os binários dos processors, então o número de referência vem de lá (92% com branch coverage, que conta os dois lados de cada `if`). O piso de 90% deixa folga para refactors e reprova código novo sem teste. O código executado pelo worker Celery em background não entra na medição, mas processors e tasks também são chamados direto pelos testes.
- **Poucos testes de ponta a ponta, nos caminhos que importam** — os testes unitários e de integração verificam cada peça isolada, mas nenhum percorre navegador → nginx → API → fila → worker → MinIO → download. Um campo renomeado na API com o teste do front ainda usando o nome antigo, uma regra do nginx bloqueando uma rota da tela ou um build do React quebrado só dentro da imagem passariam por todos eles. Os testes E2E ficam numa pasta própria (`e2e/`), para o Playwright e os browsers não entrarem nas dependências do front, e são só 8: E2E é lento e depende da stack inteira, então cobre o fluxo principal e deixa os detalhes para os testes rápidos.
- **Caddy na frente do compose de produção** — numa VM única, o Caddy resolve HTTPS (emissão e renovação automáticas) e basic auth com uma config de 25 linhas, sem certbot nem cron. O nginx do front continua responsável pela allowlist de rotas e pela chave da API, e passa a confiar no `X-Forwarded-For` só da rede interna do compose (`TRUSTED_PROXY_CIDR`). O HSTS ficou de fora de propósito: testando com `DOMAIN=localhost`, o navegador gravaria a regra para `localhost` e passaria a forçar HTTPS também no `localhost:8081` do ambiente de dev.
- **Tracing sem o Redis** — o Redis é o broker do Celery, e instrumentá-lo encheria cada trace de `BRPOP`, `PUBLISH` e polling do result backend, comandos da fila e não do job. A ligação entre API e worker já vem da instrumentação do Celery, que propaga o contexto na mensagem. Os buracos que sobravam no trace, de ~60 ms na API e ~70 ms no worker, eram o MinIO e o processor, que ganharam spans manuais.
- **Instrumentador do SQLAlchemy com `skip_dep_check=True`** — o projeto usa SQLAlchemy 2.1, e o `opentelemetry-instrumentation-sqlalchemy` ainda declara suporte só até < 2.1, então sem a flag ele se recusa a instrumentar em silêncio. A instrumentação usa apenas os eventos de engine, que não mudaram na 2.1, e a suíte de tracing confere os spans de SQL. O instrumentador importa `sqlalchemy.ext.asyncio` mesmo num projeto síncrono, por isso o SQLAlchemy entrou com o extra `asyncio`, que traz o `greenlet`.

---

## Licença

Projeto pessoal de portfólio, sem fins comerciais.
