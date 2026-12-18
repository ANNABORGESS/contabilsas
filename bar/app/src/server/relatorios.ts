// Relatórios e visão geral do turno.
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '@/db';
import { schema } from '@/db';
import { resumir, type PedidoRel } from '@/domain/relatorio';
import { horaLocal } from '@/domain/turno';
import { ordemLocal } from '@/domain/mesas';
import { FUSO } from './config';
import { listarPedidos, type PedidoLista } from './pedidos';
import { mesasPagarDepois } from './pagarDepois';

export function paraRelatorio(lista: PedidoLista[]): PedidoRel[] {
  return lista.map((p) => ({
    id: p.id,
    numero: p.numero,
    mesa: p.mesa,
    garcom: p.garcom,
    totalCentavos: p.totalCentavos,
    taxaServicoCentavos: p.taxaValendoCentavos,
    itensCanceladosCentavos: p.itensCanceladosCentavos,
    formaPagamento: p.formaPagamento,
    valendoPorForma: p.valendoPorForma,
    status: p.status,
    hora: horaLocal(new Date(p.pagoEm), FUSO),
    divergenciaPreco: p.divergenciaPreco,
    itens: p.itens,
    preparos: p.preparos.map((x) => ({ setor: x.setor, criadoEm: new Date(x.criadoEm), prontoEm: x.prontoEm ? new Date(x.prontoEm) : null })),
  }));
}

export async function relatorio(db: Db, de: string, ate: string) {
  const lista = await listarPedidos(db, { de, ate, limite: 5000 });
  return { de, ate, resumo: resumir(paraRelatorio(lista)), pedidos: lista.length };
}

/**
 * Situação de cada mesa no turno. A mesa mostra só a conta atual: os pedidos ainda na cozinha ou no
 * bar. Quando tudo é entregue ou finalizado, ela volta limpa (os pedidos continuam em Vendas e
 * Relatórios). O total do turno por forma de pagamento vem à parte.
 */
export async function mesasDoTurno(db: Db, data: string) {
  const [mesas, pedidos, aPagar, comPagarDepois] = await Promise.all([
    db.select().from(schema.mesas).where(eq(schema.mesas.ativa, true)).orderBy(schema.mesas.numero),
    listarPedidos(db, { de: data, ate: data, limite: 5000 }),
    // enviados ao preparo e ainda sem pagamento: ficam na mesa até cobrar, de qualquer dia
    listarPedidos(db, { status: 'aberto', limite: 500 }),
    mesasPagarDepois(db),
  ]);
  const pendente = (st: string) => st === 'novo' || st === 'preparando' || st === 'pronto';
  const pagos = pedidos.filter((p) => p.status === 'pago');
  const abertos = [...aPagar, ...pagos.filter((p) => p.preparos.some((x) => pendente(x.status)))];
  const porFormaDe = (lista: typeof pagos) => {
    const r: Record<string, number> = {};
    for (const p of lista) for (const f of p.valendoPorForma) r[f.forma] = (r[f.forma] || 0) + f.valorCentavos;
    return r;
  };
  return {
    mesas: [...mesas].sort(ordemLocal).map((m) => {
      const conta = abertos.filter((p) => p.mesaId === m.id);
      const prs = conta.flatMap((p) => p.preparos);
      return {
        id: m.id,
        numero: m.numero,
        nome: m.nome,
        pedidos: conta.length,
        abertos: conta.length,
        totalCentavos: conta.reduce((a, p) => a + p.liquidoCentavos, 0),
        ultimoEm: conta[0]?.pagoEm ?? null,
        // nomes dos clientes da conta atual, do mais recente para o mais antigo
        clientes: [...new Set(conta.map((p) => p.cliente).filter((c): c is string => !!c))],
        emPreparo: prs.filter((x) => x.status === 'novo' || x.status === 'preparando').length,
        prontos: prs.filter((x) => x.status === 'pronto').length,
        porForma: porFormaDe(conta.filter((p) => p.status === 'pago')),
        /** quanto falta cobrar (pedidos enviados sem pagamento) */
        aPagarCentavos: conta.filter((p) => p.status === 'aberto').reduce((a, p) => a + p.liquidoCentavos, 0),
        aPagar: conta.filter((p) => p.status === 'aberto').length,
        /** esta mesa pode enviar sem cobrar e pagar depois */
        pagaDepois: comPagarDepois.includes(m.numero),
      };
    }),
    turno: { totalCentavos: pagos.reduce((a, p) => a + p.liquidoCentavos, 0), porForma: porFormaDe(pagos) },
  };
}

export async function visaoGeral(db: Db, data: string) {
  const [rel, fila, pendentes] = await Promise.all([
    relatorio(db, data, data),
    db
      .select({ setor: schema.preparos.setor, status: schema.preparos.status, n: sql<number>`count(*)::int` })
      .from(schema.preparos)
      .innerJoin(schema.pedidos, eq(schema.pedidos.id, schema.preparos.pedidoId))
      .where(and(inArray(schema.preparos.status, ['novo', 'preparando', 'pronto']), inArray(schema.pedidos.status, ['pago', 'aberto'])))
      .groupBy(schema.preparos.setor, schema.preparos.status),
    db.select({ n: sql<number>`count(*)::int` }).from(schema.solicitacoes).where(eq(schema.solicitacoes.status, 'pendente')),
  ]);
  const contar = (setor: string, status: string) => Number(fila.find((f) => f.setor === setor && f.status === status)?.n ?? 0);
  return {
    data,
    resumo: rel.resumo,
    fila: {
      cozinha: { novo: contar('cozinha', 'novo'), preparando: contar('cozinha', 'preparando'), pronto: contar('cozinha', 'pronto') },
      bar: { novo: contar('bar', 'novo'), preparando: contar('bar', 'preparando'), pronto: contar('bar', 'pronto') },
    },
    solicitacoesPendentes: Number(pendentes[0]?.n ?? 0),
  };
}
