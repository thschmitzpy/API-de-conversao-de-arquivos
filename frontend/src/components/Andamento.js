import { useEffect, useRef, useState } from 'react';
import useJobPolling from '../hooks/useJobPolling';
import { formatarDuracao, formatarExpiracao } from '../formatar';
import { mensagemDeErro } from '../services/api';
import BotaoDownload from './BotaoDownload';

const ETAPAS = ['Envio', 'Na fila', 'Processando', 'Pronto'];

const MAX_TIMEOUT_MS = 2 ** 31 - 1;

// Lido pelo leitor de tela só na troca de etapa, não a cada % do envio.
const ANUNCIOS = ['Enviando o arquivo.', 'Na fila de processamento.', 'Convertendo o arquivo.'];

function etapaAtual(jobId, job) {
  if (!jobId) {
    return 0;
  }
  if (!job || job.status === 'PENDING') {
    return 1;
  }
  if (job.status === 'DONE') {
    return 3;
  }
  if (job.status === 'CANCELED') {
    return job.started_at ? 2 : 1;
  }
  return 2;
}

function BarraProgresso({ rotulo, valor }) {
  return (
    <div
      className="progresso"
      role="progressbar"
      aria-label={rotulo}
      aria-valuenow={valor}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <div className="progresso__barra" style={{ width: `${valor}%` }} />
    </div>
  );
}

function classeEtapa(indice, atual, desfecho, concluido) {
  if (concluido || indice < atual) {
    return 'etapa etapa--feita';
  }
  if (indice === atual) {
    return `etapa etapa--${desfecho}`;
  }
  return 'etapa';
}

export default function Andamento({
  nomeArquivo,
  titulo: tituloOpcao,
  progresso,
  jobId,
  erroEnvio,
  onVoltarAoArquivo,
  onRecomecar,
}) {
  const { job, erro: erroConsulta, consultarDeNovo, cancelar } = useJobPolling(jobId);
  const titulo = useRef(null);
  const [cancelando, setCancelando] = useState(false);
  const [erroCancelamento, setErroCancelamento] = useState(null);

  useEffect(() => {
    titulo.current.focus();
  }, []);

  const erroJob = job?.status === 'FAILED' ? job.error_message || 'O processamento falhou.' : null;
  const falha = erroEnvio || erroConsulta || erroJob;
  const concluido = job?.status === 'DONE';
  const cancelado = job?.status === 'CANCELED';
  const emAndamento = !falha && !concluido && !cancelado;
  const etapa = etapaAtual(jobId, job);
  const porcentagemConversao = emAndamento && etapa === 2 ? job.progress ?? null : null;
  const duracao = concluido ? formatarDuracao(job.created_at, job.finished_at) : null;
  const expiraEm = concluido ? job.expires_at : null;
  const [prazoVencido, setPrazoVencido] = useState(false);

  useEffect(() => {
    setPrazoVencido(false);
    if (!expiraEm) {
      return undefined;
    }
    const prazo = new Date(expiraEm).getTime();
    if (Number.isNaN(prazo)) {
      return undefined;
    }

    let timer = null;

    function conferir() {
      const restante = prazo - Date.now();
      if (restante <= 0) {
        setPrazoVencido(true);
        return;
      }
      timer = setTimeout(conferir, Math.min(restante, MAX_TIMEOUT_MS));
    }

    conferir();
    return () => clearTimeout(timer);
  }, [expiraEm]);

  const expirou = prazoVencido || Boolean(job?.files_purged_at);
  const validade = formatarExpiracao(expiraEm);
  const anuncio = falha
    ? ''
    : concluido
      ? 'Conversão pronta para baixar.'
      : cancelado
        ? 'Conversão cancelada.'
        : ANUNCIOS[etapa];
  const desfecho = falha ? 'falha' : cancelado ? 'cancelada' : 'atual';

  async function cancelarConversao() {
    setCancelando(true);
    setErroCancelamento(null);
    try {
      await cancelar();
    } catch (e) {
      setErroCancelamento(mensagemDeErro(e));
    } finally {
      setCancelando(false);
    }
  }

  return (
    <section className="painel andamento">
      <header className="andamento__cabecalho">
        <h2 ref={titulo} tabIndex={-1} title={nomeArquivo}>
          {nomeArquivo}
        </h2>
        <span>{tituloOpcao}</span>
      </header>

      <p className="visualmente-oculto" role="status">
        {anuncio}
      </p>

      <ol className="etapas">
        {ETAPAS.map((nome, indice) => (
          <li
            key={nome}
            className={classeEtapa(indice, etapa, desfecho, concluido)}
            aria-current={indice === etapa && !concluido ? 'step' : undefined}
          >
            {nome}
          </li>
        ))}
      </ol>

      {emAndamento && etapa === 0 && (
        <>
          <BarraProgresso rotulo="Envio do arquivo" valor={progresso} />
          <p className="andamento__status">
            {progresso < 100 ? `Enviando… ${progresso}%` : 'Registrando o job…'}
          </p>
        </>
      )}

      {porcentagemConversao !== null && (
        <>
          <BarraProgresso rotulo="Conversão do arquivo" valor={porcentagemConversao} />
          <p className="andamento__status">Convertendo… {porcentagemConversao}%</p>
        </>
      )}

      {emAndamento && etapa > 0 && porcentagemConversao === null && (
        <p className="andamento__status">
          <span className="spinner" aria-hidden="true" />
          {etapa === 1 ? 'Na fila, aguardando um worker livre…' : 'Convertendo…'}
        </p>
      )}

      {emAndamento && jobId && (
        <div className="acoes">
          <button
            type="button"
            className="botao botao--secundario"
            onClick={cancelarConversao}
            disabled={cancelando}
          >
            {cancelando ? 'Cancelando…' : 'Cancelar conversão'}
          </button>
        </div>
      )}

      {emAndamento && erroCancelamento && (
        <p className="alerta alerta--erro" role="alert">
          Não foi possível cancelar. {erroCancelamento}
        </p>
      )}

      {falha && (
        <p className="alerta alerta--erro" role="alert">
          {falha}
        </p>
      )}

      {cancelado && (
        <p className="alerta alerta--neutro">Conversão cancelada. Nenhum resultado foi gerado.</p>
      )}

      {concluido && (
        <div className="andamento__resultado">
          <p>{duracao ? `Pronto em ${duracao}.` : 'Pronto!'}</p>
          {expirou ? (
            <div className="andamento__validade">
              O resultado expirou e foi removido. Envie o arquivo de novo para converter.
            </div>
          ) : (
            <>
              <BotaoDownload jobId={jobId} onExpirado={() => setPrazoVencido(true)} />
              {validade && (
                <div className="andamento__validade">Disponível para download até {validade}.</div>
              )}
            </>
          )}
        </div>
      )}

      {!emAndamento && (
        <div className="acoes">
          {erroConsulta && (
            <button type="button" className="botao botao--secundario" onClick={consultarDeNovo}>
              Consultar de novo
            </button>
          )}
          {onVoltarAoArquivo && !erroConsulta && (
            <button type="button" className="botao botao--secundario" onClick={onVoltarAoArquivo}>
              {concluido ? 'Outra conversão deste arquivo' : 'Ajustar e tentar de novo'}
            </button>
          )}
          <button type="button" className="botao botao--secundario" onClick={onRecomecar}>
            Converter outro arquivo
          </button>
        </div>
      )}
    </section>
  );
}
