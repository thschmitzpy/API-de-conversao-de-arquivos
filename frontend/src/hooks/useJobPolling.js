import { useEffect, useState } from 'react';
import { cancelarJob, consultarJob, mensagemDeErro } from '../services/api';

// 1,5 s fica em 40 req/min, abaixo do limite de 60/min do GET /jobs/{id}.
const INTERVALO_MS = 1500;
const ESPERA_APOS_429_MS = 10000;
const MAX_FALHAS_SEGUIDAS = 5;
// Rede de segurança: o reaper do backend encerra jobs parados bem antes disso.
const LIMITE_ESPERA_MS = 30 * 60 * 1000;
const STATUS_FINAIS = ['DONE', 'FAILED', 'CANCELED'];

export default function useJobPolling(jobId) {
  const [job, setJob] = useState(null);
  const [erro, setErro] = useState(null);
  const [tentativa, setTentativa] = useState(0);

  useEffect(() => {
    if (!jobId) {
      return undefined;
    }

    setErro(null);

    const controle = new AbortController();
    let timer = null;
    let falhas = 0;
    const inicio = Date.now();

    async function consultar() {
      try {
        const atual = await consultarJob(jobId, controle.signal);
        falhas = 0;
        setJob(atual);
        if (STATUS_FINAIS.includes(atual.status)) {
          return;
        }
        if (Date.now() - inicio >= LIMITE_ESPERA_MS) {
          setErro('A conversão está demorando mais que o esperado. Tente de novo mais tarde.');
          return;
        }
        timer = setTimeout(consultar, INTERVALO_MS);
      } catch (e) {
        if (controle.signal.aborted) {
          return;
        }
        const status = e.response?.status;
        const transitorio = !status || status === 429 || status >= 500;
        falhas += 1;
        if (!transitorio || falhas >= MAX_FALHAS_SEGUIDAS) {
          setErro(mensagemDeErro(e));
          return;
        }
        timer = setTimeout(consultar, status === 429 ? ESPERA_APOS_429_MS : INTERVALO_MS * falhas);
      }
    }

    consultar();

    return () => {
      controle.abort();
      clearTimeout(timer);
    };
  }, [jobId, tentativa]);

  function consultarDeNovo() {
    setTentativa((atual) => atual + 1);
  }

  // Reiniciar a consulta aborta o GET em voo, que poderia trazer de volta o status antigo.
  // 409: o job terminou antes do cancelamento; a consulta reiniciada mostra o desfecho.
  async function cancelar() {
    try {
      const cancelado = await cancelarJob(jobId);
      setJob(cancelado);
    } catch (e) {
      if (e.response?.status !== 409) {
        throw e;
      }
    }
    consultarDeNovo();
  }

  return {job, erro, consultarDeNovo, cancelar};
}
