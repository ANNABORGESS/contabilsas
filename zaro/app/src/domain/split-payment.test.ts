import { describe, expect, it } from 'vitest';
import { analisarOperacoes, divergenciasDe, lerRetornoPsp, type OperacaoSplit, projecaoSplit, resumoSplit, simularCaixaAnual, simularSplit } from './split-payment';

const op = (o: Partial<OperacaoSplit>): OperacaoSplit => ({
  id: 'x', evento: 'pagamento', data: '2026-10-10', competencia: '2026-10', nf: '3976', tituloId: 't1', valorDocumento: 1000, valorBruto: 1000,
  ibsDestacado: 1, cbsDestacado: 9, ibsSegregado: null, cbsSegregado: null, taxaPsp: null, valorLiquido: null, psp: null, idTransacao: null, status: 'nao_informado', extratoId: null, ...o,
});

describe('Split Payment', () => {
  it('venda à vista conferida pelo PSP: sem divergência além da conciliação', () => {
    const o = op({ ibsSegregado: 1, cbsSegregado: 9, taxaPsp: 20, valorLiquido: 970, status: 'informado_psp', psp: 'PSP', idTransacao: 'A1', extratoId: 'e1' });
    expect(divergenciasDe(o)).toEqual([]);
  });

  it('destacado na NF não vira segregado: sem retorno do PSP fica pendente', () => {
    expect(divergenciasDe(op({}))).toEqual(['sem_retorno_psp']);
  });

  it('pagamento parcial compara o segregado com o destaque proporcional', () => {
    const o = op({ evento: 'parcial', valorBruto: 500, ibsSegregado: 0.5, cbsSegregado: 4.5, valorLiquido: 495, status: 'informado_psp', extratoId: 'e' });
    expect(divergenciasDe(o)).toEqual(['parcial']);
    expect(divergenciasDe({ ...o, cbsSegregado: 6 })).toEqual(expect.arrayContaining(['parcial', 'bruto_liquido', 'tributo_divergente']));
  });

  it('estorno, sem documento, tributação não determinada e duplicidade', () => {
    expect(divergenciasDe(op({ evento: 'estorno' }))).toContain('estorno');
    expect(divergenciasDe(op({ nf: null, tituloId: null, ibsDestacado: null, cbsDestacado: null }))).toContain('sem_documento');
    expect(divergenciasDe(op({ ibsDestacado: null, cbsDestacado: null }))).toContain('tributacao_indeterminada');
    const a = analisarOperacoes([op({ id: 'a', psp: 'P', idTransacao: '9' }), op({ id: 'b', psp: 'P', idTransacao: '9' })]);
    expect(a.every((x) => x.divergencias.includes('duplicidade'))).toBe(true);
  });

  it('resumo separa confirmado, informado pelo PSP e estimado; estorno subtrai', () => {
    const r = resumoSplit([
      op({ id: '1', ibsSegregado: 1, cbsSegregado: 9, valorLiquido: 990, status: 'confirmado' }),
      op({ id: '2', ibsSegregado: 2, cbsSegregado: 18, valorBruto: 2000, valorDocumento: 2000, valorLiquido: 1980, status: 'informado_psp' }),
      op({ id: '3', evento: 'estorno', valorBruto: 1000, ibsDestacado: null, cbsDestacado: null }),
    ]);
    expect(r).toMatchObject({ transacoes: 3, bruto: 2000, ibsConfirmado: 1, cbsConfirmado: 9, ibsInformadoPsp: 2, cbsInformadoPsp: 18, aguardandoConfirmacao: 1 });
  });

  it('simulador: parcelado, antecipação e tributação não determinada', () => {
    const s = simularSplit({ valor: 1000, ibsPct: 0.1, cbsPct: 0.9, taxaPct: 2, parcelas: 3, primeiraLiquidacao: '2026-11-10' });
    expect(s.parcelas.map((p) => [p.data, p.bruto])).toEqual([['2026-11-10', 333.33], ['2026-12-10', 333.33], ['2027-01-09', 333.34]]);
    expect(s).toMatchObject({ bruto: 1000, ibs: 1, cbs: 9, segregado: 10, taxa: 20, liquido: 970 });
    const a = simularSplit({ valor: 1000, ibsPct: 0.1, cbsPct: 0.9, taxaPct: 2, parcelas: 3, primeiraLiquidacao: '2026-11-10', antecipacaoPct: 3 });
    expect(a.parcelas.every((p) => p.data === '2026-11-10')).toBe(true);
    expect(a.custoAntecipacao).toBe(29.1);
    expect(() => simularSplit({ valor: 1000, ibsPct: null, cbsPct: 0.9, taxaPct: 0, parcelas: 1, primeiraLiquidacao: '2026-11-10' })).toThrow(/não determinada/);
  });

  it('projeção 30/60/90: segregação só pelos destaques, sem destaque fica separado', () => {
    const p = projecaoSplit([
      { venc: '2026-11-10', saldo: 1000, valorDocumento: 1000, ibsDestacado: 1, cbsDestacado: 9 },
      { venc: '2026-12-20', saldo: 500, valorDocumento: 1000, ibsDestacado: 1, cbsDestacado: 9 },
      { venc: '2026-11-01', saldo: 300, valorDocumento: 300, ibsDestacado: null, cbsDestacado: null },
    ], '2026-10-26', 1);
    expect(p[0]).toMatchObject({ dias: 30, bruto: 1300, segregacao: 10, taxas: 13, liquido: 1277, semDestaque: 300 });
    expect(p[1]).toMatchObject({ dias: 60, bruto: 1800, segregacao: 15 });
  });

  it('lê o retorno do PSP em CSV com vírgula decimal', () => {
    const r = lerRetornoPsp('Data;Transação;Valor bruto;IBS;CBS;Taxa;Valor líquido;NF;Tipo\n10/11/2026;TX1;1.000,00;1,00;9,00;20,00;970,00;3976;pagamento\n11/11/2026;TX2;100,00;;;;;;Estorno');
    expect(r[0]).toMatchObject({ data: '2026-11-10', idTransacao: 'TX1', valorBruto: 1000, ibs: 1, cbs: 9, taxa: 20, liquido: 970, nf: '3976', evento: 'pagamento' });
    expect(r[1]).toMatchObject({ evento: 'estorno', ibs: null, liquido: null });
    expect(() => lerRetornoPsp('a;b\n1;2')).toThrow(/colunas/);
  });

  it('caixa anual: com split o imposto sai antes, mas no ano o líquido é o mesmo', () => {
    const base = { ano: 2027, faturamentoMensal: 100000, prazoDias: 30, cbsPct: 9, ibsPct: 1, comprasMensais: 40000, mesesCredito: 1, pisCofinsPct: 3.65, saldoInicial: 0 };
    const s = simularCaixaAnual(base);
    expect(s).toMatchObject({ debitoMensal: 10000, creditoMensal: 4000, atrasoMeses: 1 });
    const [jan, fev, mar] = s.meses;
    // janeiro: recebe venda de dezembro (regime antigo) e paga o PIS/COFINS de dezembro
    expect(jan.semSplit).toMatchObject({ entrada: 100000, imposto: 0, pisCofins: 3650, liquido: 96350 });
    expect(jan.comSplit).toMatchObject({ entrada: 100000, retido: 0, pisCofins: 3650, creditoDevolvido: 0, liquido: 96350 });
    // fevereiro: sem split entra o IBS/CBS e paga o líquido de janeiro; com split o banco retém e o crédito ainda não voltou
    expect(fev.semSplit).toMatchObject({ entrada: 110000, imposto: 6000, liquido: 104000 });
    expect(fev.comSplit).toMatchObject({ entrada: 100000, retido: 10000, creditoDevolvido: 0, liquido: 100000 });
    expect(fev.diferenca).toBe(-4000);
    // março em diante: o crédito volta e a diferença para de crescer
    expect(mar.comSplit.creditoDevolvido).toBe(4000);
    expect(mar.diferenca).toBe(-4000);
    expect(s.maiorAperto).toEqual({ mes: '2027-02', valor: -4000 });
  });

  it('caixa anual: crédito maior que débito vira restituição nos dois cenários', () => {
    const s = simularCaixaAnual({ ano: 2027, faturamentoMensal: 10000, prazoDias: 0, cbsPct: 9, ibsPct: 1, comprasMensais: 15000, mesesCredito: 0, pisCofinsPct: 0, saldoInicial: 0 });
    const ultimo = s.meses[11];
    expect(ultimo.semSplit.restituicao).toBe(500);
    expect(ultimo.semSplit.liquido).toBe(ultimo.comSplit.liquido);
  });

  it('caixa anual: sem alíquota informada não simula', () => {
    expect(() => simularCaixaAnual({ ano: 2027, faturamentoMensal: 1000, prazoDias: 30, cbsPct: null, ibsPct: 1, comprasMensais: 0, mesesCredito: 1, pisCofinsPct: 0, saldoInicial: 0 })).toThrow(/não determinada/);
  });
});
