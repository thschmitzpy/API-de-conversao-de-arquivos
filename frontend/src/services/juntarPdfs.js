import {zipSync} from 'fflate';
import {extensaoDe} from '../conversions';

export const NOME_ZIP = 'pdfs-juntados.zip';

export function ehPdf(arquivo) {
    return extensaoDe(arquivo.name) === 'pdf';
}

// O processor acha cada PDF pelo nome dentro do ZIP: nomes repetidos ganham sufixo.
export function nomesUnicos(arquivos) {
    const usados = new Set();
    return arquivos.map((arquivo) => {
        const ponto = arquivo.name.lastIndexOf('.');
        const base = arquivo.name.slice(0, ponto);
        const extensao = arquivo.name.slice(ponto);
        let nome = arquivo.name;
        for (let copia = 2; usados.has(nome); copia += 1) {
            nome = `${base} (${copia})${extensao}`;
        }
        usados.add(nome);
        return nome;
    });
}

function lerBytes(arquivo) {
    return new Promise((resolve, reject) => {
        const leitor = new FileReader();
        leitor.onload = () => resolve(new Uint8Array(leitor.result));
        leitor.onerror = () => reject(leitor.error);
        leitor.readAsArrayBuffer(arquivo);
    });
}

// PDF já vem comprimido: guardar sem compressão poupa CPU sem aumentar o envio.
export async function empacotarPdfs(arquivos) {
    const nomes = nomesUnicos(arquivos);
    const conteudos = await Promise.all(arquivos.map(lerBytes));
    const entradas = Object.fromEntries(nomes.map((nome, indice) => [nome, conteudos[indice]]));
    const zip = zipSync(entradas, {level: 0});
    return {
        arquivo: new File([zip], NOME_ZIP, {type: 'application/zip'}),
        ordem: nomes,
    };
}