import { fireEvent, render, screen } from '@testing-library/react';
  import SeletorArquivo from './SeletorArquivo';

  const LIMITE = 100 * 1024 * 1024;

  function renderizar(props = {}) {
    const onSelecionar = jest.fn();
    const onAdicionar = jest.fn();
    const utils = render(
        <SeletorArquivo
            arquivos={[]}
            limiteBytes={LIMITE}
            onSelecionar={onSelecionar}
            onAdicionar={onAdicionar}
            onMover={jest.fn()}
            onRemover={jest.fn()}
            {...props}
        />
    );
    return {...utils, onSelecionar, onAdicionar};
  }

  test('soltar vários arquivos repassa todos de uma vez', () => {
    const {container, onSelecionar} = renderizar();
    const soltos = [new File(['a'], 'a.pdf'), new File(['b'], 'b.pdf')];

    fireEvent.drop(container.querySelector('.seletor'), {dataTransfer: {files: soltos}});

    expect(onSelecionar).toHaveBeenCalledTimes(1);
    expect(onSelecionar).toHaveBeenCalledWith(soltos);
  });

  test('arrastar por cima destaca a área até o arquivo sair dela', () => {
    const { container } = renderizar();
    const area = container.querySelector('.seletor');

    fireEvent.dragOver(area);
    expect(area).toHaveClass('seletor--arrastando');

    fireEvent.dragLeave(area, { relatedTarget: null });
    expect(area).not.toHaveClass('seletor--arrastando');
  });

  test('clicar na área abre o explorador de arquivos', () => {
    const { container } = renderizar();
    const input = container.querySelector('input[type="file"]');
    const abrir = jest.spyOn(input, 'click');

    fireEvent.click(screen.getByRole('button', { name: /Arraste um arquivo aqui/ }));

    expect(abrir).toHaveBeenCalled();
  });

  test('o input é limpo para aceitar o mesmo arquivo de novo', () => {
    const { container, onSelecionar } = renderizar();
    const input = container.querySelector('input[type="file"]');
    const novo = new File(['a'], 'a.pdf');

    fireEvent.change(input, { target: { files: [novo] } });

    expect(onSelecionar).toHaveBeenCalledWith([novo]);
    expect(input.value).toBe('');
  });

  test('com arquivo escolhido mostra nome, tamanho e o botão de trocar', () => {
      renderizar({ arquivos: [new File([new Uint8Array(2048)], 'planilha.xlsx')] });

      expect(screen.getByText('planilha.xlsx')).toBeInTheDocument();
      expect(screen.getByText('xlsx')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Trocar arquivo' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Adicionar PDFs' })).not.toBeInTheDocument();
    });

  test('um PDF escolhido pode receber outros para juntar', () => {
    const {container, onAdicionar, onSelecionar} = renderizar({arquivos: [new File(['a'], 'a.pdf')]});
    const input = container.querySelector('input[type="file"]');
    const outro = new File(['b'], 'b.pdf');

    fireEvent.click(screen.getByRole('button', {name: 'Adicionar PDFs'}));
    fireEvent.change(input, {target: {files: [outro]}});

    expect(onAdicionar).toHaveBeenCalledWith([outro]);
    expect(onSelecionar).not.toHaveBeenCalled();
  });

  test('com vários PDFs mostra o total, a lista e soltar acrescenta no fim', () => {
    const arquivos = [new File([new Uint8Array(1024)], 'a.pdf'), new File([new Uint8Array(1024)], 'b.pdf')];
    const {container, onAdicionar} = renderizar({arquivos});
    const solto = new File(['c'], 'c.pdf');

    expect(screen.getByText('2 PDFs para juntar')).toBeInTheDocument();
    expect(screen.getByText('2 KB no total')).toBeInTheDocument();
    expect(screen.getByRole('list', {name: 'Ordem dos PDFs'})).toBeInTheDocument();

    fireEvent.drop(container.querySelector('.seletor'), {dataTransfer: {files: [solto]}});

    expect(onAdicionar).toHaveBeenCalledWith([solto]);
  });