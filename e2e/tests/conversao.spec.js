const fs = require('node:fs');
const path = require('node:path');
const {test, expect} = require('@playwright/test');

const VIDEO = path.join(__dirname, '..', '.fixtures', 'video.mp4');

const PNG_1PX = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
    'base64'
);

function pdfComPaginas(marcas) {
    const objetos = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        `<< /Type /Pages /Kids [${marcas.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${marcas.length} >>`,
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ];
    marcas.forEach((marca, i) => {
        const conteudo = `BT /F1 24 Tf 72 720 Td (${marca}) Tj ET`;
        objetos.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5
        + i * 2} 0 R >>`);
        objetos.push(`<< /Length ${conteudo.length} >>\nstream\n${conteudo}\nendstream`);
    });
    let pdf = '%PDF-1.4\n';
    const posicoes = objetos.map((objeto, i) => {
        const posicao = pdf.length;
        pdf += `${i + 1} 0 obj\n${objeto}\nendobj\n`;
        return posicao;
    });
    const xref = pdf.length;
    pdf += `xref\n0 ${objetos.length + 1}\n0000000000 65535 f \n`;
    pdf += posicoes.map((posicao) => `${String(posicao).padStart(10, '0')} 00000 n \n`).join('');
    pdf += `trailer\n<< /Size ${objetos.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return Buffer.from(pdf, 'latin1');
}

async function enviar(page, arquivo, conversao) {
    await page.goto('/');
    const [seletor] = await Promise.all([
        page.waitForEvent('filechooser'),
        page.getByRole('button', {name: /Arraste um arquivo aqui/}).click(),
    ]);
    await seletor.setFiles(arquivo);
    await page.getByRole('button', {name: new RegExp(conversao)}).click();
    await page.getByRole('button', {name: 'Converter', exact: true}).click();
}

async function baixar(page) {
    const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('link', {name: 'Baixar resultado'}).click(),
    ]);
    const conteudo = fs.readFileSync(await download.path());
    return {nome: download.suggestedFilename(), conteudo};
}

test('converte imagem PNG para WebP e baixa o resultado', async ({page}) => {
    await enviar(page, {name: 'pixel.png', mimeType: 'image/png', buffer: PNG_1PX}, 'Converter para WEBP');

    await expect(page.getByText(/^Pronto em/)).toBeVisible();
    const {nome, conteudo} = await baixar(page);

    expect(nome).toBe('pixel.webp');
    expect(conteudo.subarray(0, 4).toString()).toBe('RIFF');
    expect(conteudo.subarray(8, 12).toString()).toBe('WEBP');
});

test('junta dois PDFs na ordem escolhida e soma as páginas', async ({page}) => {
    await page.goto('/');
    const [seletor] = await Promise.all([
        page.waitForEvent('filechooser'),
        page.getByRole('button', {name: /Arraste um arquivo aqui/}).click(),
    ]);
    await seletor.setFiles([
        {name: 'a.pdf', mimeType: 'application/pdf', buffer: pdfComPaginas(['A1'])},
        {name: 'b.pdf', mimeType: 'application/pdf', buffer: pdfComPaginas(['B1', 'B2'])},
    ]);

    await expect(page.getByText('2 PDFs para juntar')).toBeVisible();
    await page.getByRole('button', {name: 'Mover b.pdf para cima'}).click();
    await page.getByRole('button', {name: 'Converter', exact: true}).click();

    await expect(page.getByRole('heading', {name: '2 PDFs'})).toBeVisible();
    await expect(page.getByText(/^Pronto em/)).toBeVisible();
    const {nome, conteudo} = await baixar(page);
    const pdf = conteudo.toString('latin1');

    expect(nome).toBe('pdfs-juntados.pdf');
    expect(pdf.match(/\/Count (\d+)/)[1]).toBe('3');
    const posicoes = ['(B1)', '(B2)', '(A1)'].map((marca) => pdf.indexOf(marca));
    expect(posicoes.every((posicao) => posicao >= 0)).toBe(true);
    expect(posicoes).toEqual([...posicoes].sort((x, y) => x - y));
});

test('vídeo mostra a barra de progresso até o WebM ficar pronto', async ({page}) => {
    await enviar(page, VIDEO, 'Converter para WebM');

    const barra = page.getByRole('progressbar', {name: 'Conversão do arquivo'});
    await expect(barra).toBeVisible({timeout: 60_000});
    await expect(barra).not.toHaveAttribute('aria-valuenow', '0');

    await expect(page.getByRole('link', {name: 'Baixar resultado'})).toBeVisible({timeout: 150_000});
    const {nome, conteudo} = await baixar(page);

    expect(nome).toBe('video.webm');
    expect(conteudo.subarray(0, 4).toString('hex')).toBe('1a45dfa3');
});

test('recarregar a página não perde o job em andamento', async ({page}) => {
    await enviar(page, VIDEO, 'Extrair áudio');
    await expect(page.getByText(/aguardando um worker livre|Convertendo…|^Pronto em/)).toBeVisible();

    await page.reload();

    await expect(page.getByRole('heading', {name: 'video.mp4'})).toBeVisible();
    await expect(page.getByRole('link', {name: 'Baixar resultado'})).toBeVisible({timeout: 60_000});
    const {nome} = await baixar(page);
    expect(nome).toBe('video.mp3');
});

test('arquivo corrompido termina com a mensagem de erro do worker', async ({page}) => {
    await enviar(
        page,
        {name: 'quebrado.mp4', mimeType: 'video/mp4', buffer: Buffer.from('isto nao e um video')},
        'Converter para WebM'
    );

    await expect(page.getByRole('alert')).toContainText('ffmpeg falhou', {timeout: 60_000});
    await expect(page.getByRole('button', {name: 'Ajustar e tentar de novo'})).toBeVisible();
});

test('cancelar no meio da conversão encerra o job sem resultado', async ({page}) => {
    await enviar(page, VIDEO, 'Converter para WebM');
    await expect(page.getByRole('progressbar', {name: 'Conversão do arquivo'})).toBeVisible({timeout: 60_000});

    await page.getByRole('button', {name: 'Cancelar conversão'}).click();

    await expect(page.getByText('Conversão cancelada. Nenhum resultado foi gerado.')).toBeVisible();
    await expect(page.getByRole('link', {name: 'Baixar resultado'})).toHaveCount(0);
    await page.reload();
    await expect(page.getByText('Conversão cancelada. Nenhum resultado foi gerado.')).toBeVisible();
});

test('o proxy do front só aceita POST no cancelamento', async ({request}) => {
    const rota = '/api/jobs/00000000-0000-0000-0000-000000000000/cancel';
    expect((await request.get(rota)).status()).toBe(403);
    expect((await request.post(rota)).status()).toBe(404);
});

test('o proxy do front não expõe a listagem de jobs', async ({request}) => {
    const resposta = await request.get('/api/jobs');
    expect(resposta.status()).toBe(403);
});
