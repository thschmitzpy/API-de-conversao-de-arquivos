import { useEffect, useState } from 'react';
import './App.css';
import Andamento from './components/Andamento';
import OpcoesConversao from './components/OpcoesConversao';
import SeletorArquivo from './components/SeletorArquivo';
import { LIMITE_UPLOAD_BYTES, extensaoDe, opcoesJuntarPdfs, opcoesPara } from './conversions';
import { formatarBytes } from './formatar';
import useBloquearDrop from './hooks/useBloquearDrop';
import { criarJob, mensagemDeErro } from './services/api';
import { carregarLimiteUpload } from './services/config';
import { carregarJob, esquecerJob, salvarJob } from './services/jobSalvo';
import { ehPdf, empacotarPdfs } from './services/juntarPdfs';

function opcoesDos(arquivos) {
  if (arquivos.length > 1) {
    return opcoesJuntarPdfs(arquivos.length);
  }
  return arquivos.length === 1 ? opcoesPara(arquivos[0].name) : [];
}

async function prepararEnvio(arquivos) {
  if (arquivos.length === 1) {
    return { arquivo: arquivos[0], extras: {} };
  }
  const { arquivo, ordem } = await empacotarPdfs(arquivos);
  return { arquivo, extras: { order: ordem } };
}

function envioRestaurado() {
  const salvo = carregarJob();
  return salvo ? { ...salvo, progresso: 100, erro: null } : null;
}

export default function App() {
  const [arquivos, setArquivos] = useState([]);
  const [avisoSelecao, setAvisoSelecao] = useState(null);
  const [opcao, setOpcao] = useState(null);
  const [valores, setValores] = useState({});
  const [envio, setEnvio] = useState(envioRestaurado);
  const [limiteBytes, setLimiteBytes] = useState(LIMITE_UPLOAD_BYTES);

  useBloquearDrop();

  useEffect(() => {
    carregarLimiteUpload().then((bytes) => {
      if (bytes) {
        setLimiteBytes(bytes);
      }
    });
  }, []);

  const varios = arquivos.length > 1;
  const opcoes = opcoesDos(arquivos);
  const totalBytes = arquivos.reduce((soma, arquivo) => soma + arquivo.size, 0);
  const muitoGrande = totalBytes > limiteBytes;

  function definirArquivos(novos) {
    const disponiveis = opcoesDos(novos);
    setArquivos(novos);
    setOpcao(disponiveis.length === 1 ? disponiveis[0] : null);
    setValores({});
  }

  function selecionarArquivos(novos) {
    if (novos.length > 1 && !novos.every(ehPdf)) {
      setAvisoSelecao('Para enviar vários arquivos de uma vez, escolha só PDFs: eles são juntados em um.');
      return;
    }
    setAvisoSelecao(null);
    definirArquivos(novos);
  }

  function adicionarPdfs(novos) {
    if (!novos.every(ehPdf)) {
      setAvisoSelecao('Só PDFs podem entrar na lista para juntar.');
      return;
    }
    setAvisoSelecao(null);
    definirArquivos([...arquivos, ...novos]);
  }

  function moverArquivo(indice, destino) {
    setArquivos((atuais) => {
      const nova = [...atuais];
      const [movido] = nova.splice(indice, 1);
      nova.splice(destino, 0, movido);
      return nova;
    });
  }

  function removerArquivo(indice) {
    definirArquivos(arquivos.filter((_, posicao) => posicao !== indice));
  }

  async function converter() {
    const nomeArquivo = varios ? `${arquivos.length} PDFs` : arquivos[0].name;
    const descricao = { nomeArquivo, titulo: opcao.titulo };
    setEnvio({ ...descricao, progresso: 0, jobId: null, erro: null });
    try {
      const { arquivo, extras } = await prepararEnvio(arquivos);
      const parametros = { ...opcao.parametros(valores), ...extras };
      const criado = await criarJob(arquivo, opcao.operation, parametros, (progresso) =>
        setEnvio((atual) => ({ ...atual, progresso }))
      );
      salvarJob({ ...descricao, jobId: criado.id });
      setEnvio((atual) => ({ ...atual, progresso: 100, jobId: criado.id }));
    } catch (erro) {
      setEnvio((atual) => ({ ...atual, erro: mensagemDeErro(erro) }));
    }
  }

  function voltarAoArquivo() {
    esquecerJob();
    setEnvio(null);
  }

  function recomecar() {
    esquecerJob();
    setArquivos([]);
    setAvisoSelecao(null);
    setOpcao(null);
    setValores({});
    setEnvio(null);
  }

  return (
    <div className="app">
      <header className="topo">
        <h1>Conversor de Arquivos</h1>
        <p>
          Imagens, PDFs, documentos Office, vídeo e áudio. O processamento roda em segundo plano e o
          resultado fica pronto para baixar.
        </p>
      </header>

      <main className="conteudo">
        {envio ? (
          <Andamento
            nomeArquivo={envio.nomeArquivo}
            titulo={envio.titulo}
            progresso={envio.progresso}
            jobId={envio.jobId}
            erroEnvio={envio.erro}
            onVoltarAoArquivo={arquivos.length > 0 ? voltarAoArquivo : null}
            onRecomecar={recomecar}
          />
        ) : (
          <>
            <SeletorArquivo
              arquivos={arquivos}
              limiteBytes={limiteBytes}
              onSelecionar={selecionarArquivos}
              onAdicionar={adicionarPdfs}
              onMover={moverArquivo}
              onRemover={removerArquivo}
            />

            {avisoSelecao && (
              <p className="alerta alerta--erro" role="alert">
                {avisoSelecao}
              </p>
            )}

            {muitoGrande && (
              <p className="alerta alerta--erro" role="alert">
                {varios ? `Os ${arquivos.length} PDFs somam` : 'O arquivo tem'} {formatarBytes(totalBytes)}; o
                limite é {formatarBytes(limiteBytes)}.
              </p>
            )}

            {arquivos.length > 0 && !muitoGrande && (
              <OpcoesConversao
                extensao={extensaoDe(arquivos[0].name)}
                opcoes={opcoes}
                selecionada={opcao}
                valores={valores}
                onSelecionar={setOpcao}
                onAlterarValor={(nome, valor) => setValores((atuais) => ({ ...atuais, [nome]: valor }))}
                onConverter={converter}
              />
            )}
          </>
        )}
      </main>

      <footer className="rodape">FastAPI · Celery · MinIO · React (projeto de portfólio)</footer>
    </div>
  );
}
