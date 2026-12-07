import {useEffect, useRef, useState} from 'react';
import {formatarBytes} from '../formatar';

const ACOES = ['subir', 'descer', 'remover'];

export default function ListaPdfs({arquivos, onMover, onRemover}) {
    const botoes = useRef([]);
    const [foco, setFoco] = useState(null);
    const [anuncio, setAnuncio] = useState('');


    useEffect(() => {
        if (!foco) {
            return;
        }
        const linha = botoes.current[foco.indice] ?? {};
        const alvo = [foco.acao, ...ACOES].map((acao) => linha[acao]).find((botao) => botao && !botao.disabled);
        alvo?.focus();
        setFoco(null);
    }, [foco]);

    function registrar(indice, acao, botao) {
        botoes.current[indice] = {...botoes.current[indice], [acao]: botao};
    }

    function mover(indice, destino, acao) {
        onMover(indice, destino);
        setFoco({indice: destino, acao});
        setAnuncio(`${arquivos[indice].name} na posição ${destino + 1} de ${arquivos.length}.`);
    }

    function remover(indice) {
        onRemover(indice);
        setFoco({indice: Math.min(indice, arquivos.length - 2), acao: 'remover'});
        setAnuncio(`${arquivos[indice].name} removido.`);
    }

    return (
        <>
            <ol className="lista-pdfs" aria-label="Ordem dos PDFs">
                {arquivos.map((arquivo, indice) => (
                    <li key={indice} className="lista-pdfs__item">
              <span className="lista-pdfs__posicao" aria-hidden="true">
                {indice + 1}
              </span>
                        <div className="lista-pdfs__nome">
                            <strong title={arquivo.name}>{arquivo.name}</strong>
                            <small>{formatarBytes(arquivo.size)}</small>
                        </div>
                        <button
                            type="button"
                            className="botao-icone"
                            ref={(botao) => registrar(indice, 'subir', botao)}
                            aria-label={`Mover ${arquivo.name} para cima`}
                            disabled={indice === 0}
                            onClick={() => mover(indice, indice - 1, 'subir')}
                        >
                            ↑
                        </button>
                        <button
                            type="button"
                            className="botao-icone"
                            ref={(botao) => registrar(indice, 'descer', botao)}
                            aria-label={`Mover ${arquivo.name} para baixo`}
                            disabled={indice === arquivos.length - 1}
                            onClick={() => mover(indice, indice + 1, 'descer')}
                        >
                            ↓
                        </button>
                        <button
                            type="button"
                            className="botao-icone"
                            ref={(botao) => registrar(indice, 'remover', botao)}
                            aria-label={`Remover ${arquivo.name}`}
                            onClick={() => remover(indice)}
                        >
                            ✕
                        </button>
                    </li>
                ))}
            </ol>
            <p className="visualmente-oculto" role="status">
                {anuncio}
            </p>
        </>
    );
}