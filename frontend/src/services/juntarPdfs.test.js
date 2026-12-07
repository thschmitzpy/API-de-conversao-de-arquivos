import {strFromU8, unzipSync} from 'fflate';
import {NOME_ZIP, ehPdf, empacotarPdfs, nomesUnicos} from './juntarPdfs';

function pdf(nome, conteudo = nome) {
    return new File([conteudo], nome, {type: 'application/pdf'});
}

function lerZip(arquivo) {
    return new Promise((resolve) => {
        const leitor = new FileReader();
        leitor.onload = () => resolve(unzipSync(new Uint8Array(leitor.result)));
        leitor.readAsArrayBuffer(arquivo);
    });
}

test('ehPdf olha a extensão sem diferenciar maiúsculas', () => {
    expect(ehPdf(pdf('CONTRATO.PDF'))).toBe(true);
    expect(ehPdf(pdf('pdfs.zip'))).toBe(false);
});

test('nomes repetidos ganham sufixo sem colidir com os que já existem', () => {
    const arquivos = ['a.pdf', 'a (2).pdf', 'a.pdf', 'b.pdf', 'a.pdf'].map((nome) => pdf(nome));

    expect(nomesUnicos(arquivos)).toEqual(['a.pdf', 'a (2).pdf', 'a (3).pdf', 'b.pdf', 'a (4).pdf']);
});

test('empacota os PDFs num ZIP e devolve a ordem da lista', async () => {
    const arquivos = [pdf('b.pdf', 'segundo'), pdf('a.pdf', 'primeiro'), pdf('b.pdf', 'terceiro')];

    const {arquivo, ordem} = await empacotarPdfs(arquivos);
    const entradas = await lerZip(arquivo);

    expect(arquivo.name).toBe(NOME_ZIP);
    expect(arquivo.type).toBe('application/zip');
    expect(ordem).toEqual(['b.pdf', 'a.pdf', 'b (2).pdf']);
    expect(strFromU8(entradas['b.pdf'])).toBe('segundo');
    expect(strFromU8(entradas['a.pdf'])).toBe('primeiro');
    expect(strFromU8(entradas['b (2).pdf'])).toBe('terceiro');
});