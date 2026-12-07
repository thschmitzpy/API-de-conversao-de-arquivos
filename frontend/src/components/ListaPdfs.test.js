import {fireEvent, render, screen} from '@testing-library/react';
import {useState} from 'react';
import ListaPdfs from './ListaPdfs';

function pdf(nome) {
    return new File(['%PDF'], nome);
}

function Lista({nomes}) {
    const [arquivos, setArquivos] = useState(nomes.map(pdf));

    function mover(indice, destino) {
        const nova = [...arquivos];
        const [movido] = nova.splice(indice, 1);
        nova.splice(destino, 0, movido);
        setArquivos(nova);
    }

    return (
        <ListaPdfs
            arquivos={arquivos}
            onMover={mover}
            onRemover={(indice) => setArquivos(arquivos.filter((_, posicao) => posicao !== indice))}
        />
    );
}

const ordem = () => screen.getAllByRole('listitem').map((item) => item.querySelector('strong').textContent);

test('as pontas da lista não movem para fora', () => {
    render(<Lista nomes={['a.pdf', 'b.pdf']}/>);

    expect(screen.getByRole('button', {name: 'Mover a.pdf para cima'})).toBeDisabled();
    expect(screen.getByRole('button', {name: 'Mover b.pdf para baixo'})).toBeDisabled();
});

test('mover leva o foco junto com o arquivo e anuncia a posição', () => {
    render(<Lista nomes={['a.pdf', 'b.pdf', 'c.pdf']}/>);

    fireEvent.click(screen.getByRole('button', {name: 'Mover a.pdf para baixo'}));

    expect(ordem()).toEqual(['b.pdf', 'a.pdf', 'c.pdf']);
    expect(document.activeElement).toBe(screen.getByRole('button', {name: 'Mover a.pdf para baixo'}));
    expect(screen.getByRole('status')).toHaveTextContent('a.pdf na posição 2 de 3.');
});

test('ao chegar na ponta, o foco passa para o botão que ainda funciona', () => {
    render(<Lista nomes={['a.pdf', 'b.pdf']}/>);

    fireEvent.click(screen.getByRole('button', {name: 'Mover a.pdf para baixo'}));

    expect(ordem()).toEqual(['b.pdf', 'a.pdf']);
    expect(document.activeElement).toBe(screen.getByRole('button', {name: 'Mover a.pdf para cima'}));
});

test('remover tira o arquivo e deixa o foco no seguinte', () => {
    render(<Lista nomes={['a.pdf', 'b.pdf', 'c.pdf']}/>);

    fireEvent.click(screen.getByRole('button', {name: 'Remover b.pdf'}));

    expect(ordem()).toEqual(['a.pdf', 'c.pdf']);
    expect(document.activeElement).toBe(screen.getByRole('button', {name: 'Remover c.pdf'}));
    expect(screen.getByRole('status')).toHaveTextContent('b.pdf removido.');
});