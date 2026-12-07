import {useRef, useState} from 'react';
import {EXTENSOES_SUPORTADAS, extensaoDe} from '../conversions';
import {formatarBytes} from '../formatar';
import {ehPdf} from '../services/juntarPdfs';
import ListaPdfs from './ListaPdfs';

const ACCEPT = EXTENSOES_SUPORTADAS.map((ext) => `.${ext}`).join(',');

export default function SeletorArquivo({
                                           arquivos,
                                           limiteBytes,
                                           onSelecionar,
                                           onAdicionar,
                                           onMover,
                                           onRemover,
                                       }) {
    const inputRef = useRef(null);
    const acrescentar = useRef(false);
    const [arrastando, setArrastando] = useState(false);

    const varios = arquivos.length > 1;
    const unico = arquivos.length === 1 ? arquivos[0] : null;

    function escolher(lista, juntar) {
        const novos = [...(lista ?? [])];
        if (novos.length > 0) {
            (juntar ? onAdicionar : onSelecionar)(novos);
        }
    }

    function abrirExplorador(juntar) {
        acrescentar.current = juntar;
        inputRef.current.click();
    }

    function aoArrastarPorCima(evento) {
        evento.preventDefault();
        setArrastando(true);
    }

    function aoSairDaArea(evento) {
        if (!evento.currentTarget.contains(evento.relatedTarget)) {
            setArrastando(false);
        }
    }

    // Com a lista de PDFs aberta, soltar mais arquivos entra no fim da lista.
    function aoSoltar(evento) {
        evento.preventDefault();
        setArrastando(false);
        escolher(evento.dataTransfer.files, varios);
    }

    const classes = [
        'seletor',
        arrastando && 'seletor--arrastando',
        arquivos.length > 0 && 'seletor--com-arquivo',
    ]
        .filter(Boolean)
        .join(' ');

    const botaoAdicionar = (
        <button type="button" className="botao botao--secundario" onClick={() => abrirExplorador(true)}>
            Adicionar PDFs
        </button>
    );

    return (
        <section
            className={classes}
            onDragOver={aoArrastarPorCima}
            onDragLeave={aoSairDaArea}
            onDrop={aoSoltar}
        >
            <input
                ref={inputRef}
                type="file"
                hidden
                multiple
                accept={ACCEPT}
                onChange={(evento) => {
                    escolher(evento.target.files, acrescentar.current);
                    evento.target.value = '';
                }}
            />

            {varios && (
                <>
                    <div className="seletor__arquivo">
                        <span className="seletor__extensao">{arquivos.length}×</span>
                        <div>
                            <strong>{arquivos.length} PDFs para juntar</strong>
                            <small>{formatarBytes(arquivos.reduce((soma, arquivo) => soma + arquivo.size, 0))} no
                                total</small>
                        </div>
                        <span className="seletor__botoes">
                {botaoAdicionar}
                            <button type="button" className="botao botao--secundario"
                                    onClick={() => abrirExplorador(false)}>
                  Trocar arquivos
                </button>
              </span>
                    </div>
                    <ListaPdfs arquivos={arquivos} onMover={onMover} onRemover={onRemover}/>
                </>
            )}

            {unico && (
                <div className="seletor__arquivo">
                    <span className="seletor__extensao">{extensaoDe(unico.name) || '?'}</span>
                    <div>
                        <strong title={unico.name}>{unico.name}</strong>
                        <small>{formatarBytes(unico.size)}</small>
                    </div>
                    <span className="seletor__botoes">
              {ehPdf(unico) && botaoAdicionar}
                        <button type="button" className="botao botao--secundario"
                                onClick={() => abrirExplorador(false)}>
                Trocar arquivo
              </button>
            </span>
                </div>
            )}

            {arquivos.length === 0 && (
                <button type="button" className="seletor__vazio" onClick={() => abrirExplorador(false)}>
                    <span className="seletor__icone" aria-hidden="true">⇪</span>
                    <strong>Arraste um arquivo aqui</strong>
                    <span>ou clique para escolher no computador</span>
                    <small>
                        Até {formatarBytes(limiteBytes)} · imagens, PDF, Office, vídeo e áudio · vários PDFs de uma vez
                        para juntar
                    </small>
                </button>
            )}
        </section>
    );
}