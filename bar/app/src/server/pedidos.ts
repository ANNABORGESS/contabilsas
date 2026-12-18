// Pedidos pagos. A confirmação do pagamento grava, numa única transação, o pedido, os itens,
// um preparo por setor e o evento. A chave de envio do celular torna a operação idempotente:
// toque duplo, rede instável ou reenvio devolvem o mesmo pedido, nunca um segundo.
import { nomeLocal } from '@/domain/mesas';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '@/db';
import { schema } from '@/db';
import { reais } from '@/domain/dinheiro';
import { A_PAGAR, ErroPedido, NOME_FORMA, pedidoAtivo, NOME_SETOR, aplicarPrecosCobrados, chaveValida, ehFormaPagamento, juntarCombos, montarPedido, type ItemSolicitado } from '@/domain/pedido';
import { situacaoPedido, type StatusPreparo } from '@/domain/preparo';
import { dataOperacional } from '@/domain/turno';
import { FUSO, VIRADA } from './config';
import { ErroRegra } from './erros';
import { registrar } from './eventos';
import { baixarEstoque } from './estoque';
import { faltaNoEstoque } from '@/domain/estoque';
import { ErroPagamento, formaDoPedido, nomeForma, validarPartes, valendoPorForma } from '@/domain/pagamento';
import type { Usuario } from './auth';
import { combosParaPedido, promocoesParaPedido } from './promocoes';
import { ErroCombo, linhasDosCombos, type Combo, type ComboSolicitado } from '@/domain/combo';
import type { PromocaoVigente } from '@/domain/pedido';
import { TAXA_SERVICO_LIGADA, taxaServico } from '@/domain/servico';
import { mesasPagarDepois } from './pagarDepois';

/** Unidades que saem do estoque: no combo da promoção cada item leva várias (2 Original). */
export const unidadesDoEstoque = <L extends { produtoId: string; nome: string; quantidade: number; unidades?: number }>(linhas: L[]) =>
  linhas.map((l) => ({ produtoId: l.produtoId, nome: l.nome, quantidade: l.quantidade * (l.unidades ?? 1) }));

/** Nome do cliente: opcional, uma linha, até 60 letras. */
export function nomeCliente(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const n = v.replace(/\s+/g, ' ').trim().slice(0, 60);
  return n || null;
}

async function cardapio(db: Db, ids: string[]) {
  const validos = ids.filter((i) => typeof i === 'string' && /^[0-9a-f-]{36}$/i.test(i));
  if (!validos.length) return [];
  return db.select().from(schema.produtos).where(inArray(schema.produtos.id, validos));
}

async function mesaAtiva(db: Db, mesaId: unknown) {
  if (typeof mesaId !== 'string' || !/^[0-9a-f-]{36}$/i.test(mesaId)) throw new ErroRegra('Escolha a mesa.');
  const [m] = await db.select().from(schema.mesas).where(eq(schema.mesas.id, mesaId));
  if (!m || !m.ativa) throw new ErroRegra('Mesa não encontrada ou desativada.');
  return m;
}

function montar(itens: ItemSolicitado[], produtos: Awaited<ReturnType<typeof cardapio>>, promocoes: PromocaoVigente[] = [], combos: { pedidos: ComboSolicitado[]; validos: Combo[] } = { pedidos: [], validos: [] }) {
  try {
    const avulsos = itens.length ? montarPedido(itens, produtos, promocoes) : null;
    return juntarCombos(avulsos, linhasDosCombos(combos.pedidos, combos.validos, produtos));
  } catch (e) {
    if (e instanceof ErroPedido || e instanceof ErroCombo) throw new ErroRegra(e.message);
    throw e;
  }
}

/** Produtos que o pedido usa: os avulsos e os dos combos (fixos e escolhidos). */
function idsDoPedido(itens: ItemSolicitado[], combosPedidos: ComboSolicitado[], validos: Combo[]) {
  const ids = itens.map((i) => i?.produtoId);
  for (const cp of combosPedidos) {
    const c = validos.find((x) => x.id === cp?.comboId);
    if (c) for (const it of c.itens) if (!('escolha' in it)) ids.push(it.produtoId);
    ids.push(...Object.keys(cp?.escolhas || {}));
  }
  return ids;
}

const listaCombos = (v: unknown): ComboSolicitado[] => (Array.isArray(v) ? (v as ComboSolicitado[]).filter((x) => x && typeof x.comboId === 'string') : []);

/** Antes de cobrar: confere mesa e produtos e devolve o total calculado com o cardápio atual. */
export async function previa(db: Db, entrada: { mesaId: unknown; itens: ItemSolicitado[]; combos?: unknown }) {
  const mesa = await mesaAtiva(db, entrada.mesaId);
  const itens = Array.isArray(entrada.itens) ? entrada.itens : [];
  const combosPedidos = listaCombos(entrada.combos);
  const validos = combosPedidos.length ? await combosParaPedido(db, new Date()) : [];
  const produtos = await cardapio(db, idsDoPedido(itens, combosPedidos, validos));
  const m = montar(itens, produtos, await promocoesParaPedido(db, new Date(), mesa.numero), { pedidos: combosPedidos, validos });
  // confere o estoque antes de cobrar (depois do pagamento aprovado o pedido nunca é recusado)
  // só trava os produtos com a trava ligada (comida sem estoque inicial vende e só registra)
  const falta = faltaNoEstoque(unidadesDoEstoque(m.linhas), new Map(produtos.map((p) => [p.id, p.estoqueTrava ? p.estoque : null])));
  if (falta) throw new ErroRegra(falta, 409);
  return { mesa: { id: mesa.id, numero: mesa.numero }, ...m, taxaServicoCentavos: taxaDoPedido(m.linhas, produtos) };
}

export interface Confirmacao {
  chave: unknown;
  mesaId: unknown;
  itens: ItemSolicitado[];
  formaPagamento: unknown;
  /** conta dividida: várias partes, cada uma com forma e valor (soma = total) */
  pagamentos?: unknown;
  totalCobradoCentavos?: number;
  precosCobrados?: { produtoId: string; precoCentavos: number; promocaoId?: string | null }[];
  observacao?: unknown;
  cliente?: unknown;
  /** combos do happy hour (o preço é o do combo; as linhas dele não vão em itens) */
  combos?: unknown;
  /** 10% do garçom: o cliente aceitou pagar */
  taxaServico?: unknown;
  /** envia para a cozinha/bar agora e cobra depois (o pedido fica "a pagar") */
  pagarDepois?: unknown;
}

/** 10% do garçom sobre os itens (couver fora). */
function taxaDoPedido(linhas: { produtoId: string; nome: string; subtotalCentavos: number }[], produtos: { id: string; categoria: string }[]) {
  if (!TAXA_SERVICO_LIGADA) return 0;
  const cat = new Map(produtos.map((p) => [p.id, p.categoria]));
  return taxaServico(linhas.map((l) => ({ ...l, categoria: cat.get(l.produtoId) })));
}

export async function confirmarPagamento(db: Db, u: Usuario, c: Confirmacao, agora = new Date()) {
  if (!chaveValida(c.chave)) throw new ErroRegra('Envio sem identificação. Atualize a tela e tente de novo.');
  const chave = c.chave;
  const existente = await pedidoPorChave(db, chave);
  if (existente) return { pedido: existente, duplicado: true };

  const depois = c.pagarDepois === true;
  const dividido = !depois && Array.isArray(c.pagamentos) && c.pagamentos.length > 0;
  if (!depois && !dividido && !ehFormaPagamento(c.formaPagamento)) throw new ErroRegra('Informe a forma de pagamento.');
  const mesa = await mesaAtiva(db, c.mesaId);
  if (depois && !(await mesasPagarDepois(db)).includes(mesa.numero)) throw new ErroRegra(`${nomeLocal(mesa.numero)} paga na hora: escolha a forma de pagamento.`, 409);
  const itens = Array.isArray(c.itens) ? c.itens : [];
  const combosPedidos = listaCombos(c.combos);
  // combo cobrado pouco antes do fim do happy hour ainda vale ao confirmar
  const validosCombos = combosPedidos.length ? await combosParaPedido(db, agora, true) : [];
  const produtosPedido = await cardapio(db, idsDoPedido(itens, combosPedidos, validosCombos));
  const cobradasCom = (Array.isArray(c.precosCobrados) ? c.precosCobrados : []).map((x) => x?.promocaoId).filter((x): x is string => typeof x === 'string');
  const montado = montar(itens, produtosPedido, await promocoesParaPedido(db, agora, mesa.numero, cobradasCom), { pedidos: combosPedidos, validos: validosCombos });
  const diretos = new Set(produtosPedido.filter((x) => x.servirDireto).map((x) => x.id));
  let final;
  try {
    final = aplicarPrecosCobrados(montado, c.precosCobrados, c.totalCobradoCentavos);
  } catch (e) {
    if (e instanceof ErroPedido) throw new ErroRegra(e.message);
    throw e;
  }
  const taxa = !depois && c.taxaServico === true ? taxaDoPedido(final.linhas, produtosPedido) : 0;
  const totalCobrar = final.totalCentavos + taxa;
  let partes: ReturnType<typeof validarPartes> = [];
  if (!depois)
    try {
      partes = validarPartes(dividido ? c.pagamentos : [{ forma: c.formaPagamento, valorCentavos: totalCobrar }], totalCobrar);
    } catch (e) {
      if (e instanceof ErroPagamento) throw new ErroRegra(e.message);
      throw e;
    }
  const forma = depois ? A_PAGAR : formaDoPedido(partes);
  const observacao = typeof c.observacao === 'string' && c.observacao.trim() ? c.observacao.trim().slice(0, 300) : null;
  const cliente = nomeCliente(c.cliente);

  const criado = await db.transaction(async (tx) => {
    const [p] = await tx
      .insert(schema.pedidos)
      .values({
        chave,
        mesaId: mesa.id,
        garcomId: u.id,
        totalCentavos: totalCobrar,
        taxaServicoCentavos: taxa,
        formaPagamento: forma,
        pagoEm: agora, // no "a pagar" vira a hora da cobrança
        status: depois ? 'aberto' : 'pago',
        dataOperacional: dataOperacional(agora, FUSO, VIRADA),
        divergenciaPreco: final.divergencia,
        observacao,
        cliente,
      })
      .onConflictDoNothing({ target: schema.pedidos.chave })
      .returning();
    if (!p) return null; // outro envio com a mesma chave chegou primeiro
    await tx.insert(schema.pedidoItens).values(final.linhas.map((l) => ({ pedidoId: p.id, ...l })));
    if (partes.length) await tx.insert(schema.pedidoPagamentos).values(partes.map((x) => ({ pedidoId: p.id, ...x })));
    await baixarEstoque(tx as unknown as Db, unidadesDoEstoque(final.linhas), p.id, p.numero, u.id);
    // setor só com itens que saem direto (cerveja, refrigerante...): já nasce entregue e não entra no painel
    const soDireto = (s: string) => final.linhas.filter((l) => l.setor === s).every((l) => diretos.has(l.produtoId));
    await tx.insert(schema.preparos).values(
      final.setores.map((setor) =>
        soDireto(setor) ? { pedidoId: p.id, setor, criadoEm: agora, status: 'entregue', iniciadoEm: agora, prontoEm: agora, entregueEm: agora } : { pedidoId: p.id, setor, criadoEm: agora },
      ),
    );
    const tx2 = tx as unknown as Db;
    if (depois)
      await registrar(tx2, {
        tipo: 'enviado_sem_pagamento',
        pedidoId: p.id,
        usuarioId: u.id,
        descricao: `Pedido #${p.numero} · ${nomeLocal(mesa.numero).toLowerCase()}${cliente ? ` (${cliente})` : ''} · ${reais(p.totalCentavos)} enviado por ${u.nome} sem cobrar: a pagar`,
        dados: { totalCentavos: p.totalCentavos, chave },
      });
    else await registrar(tx2, {
      tipo: 'pagamento_confirmado',
      pedidoId: p.id,
      usuarioId: u.id,
      descricao: `Pedido #${p.numero} · ${nomeLocal(mesa.numero).toLowerCase()}${cliente ? ` (${cliente})` : ''} · ${reais(p.totalCentavos)} ${partes.length === 1 ? `no ${nomeForma(forma)}` : `dividido em ${partes.length} (${partes.map((x) => `${nomeForma(x.forma)} ${reais(x.valorCentavos)}${x.pessoa ? ` ${x.pessoa}` : ''}`).join(', ')})`} confirmado por ${u.nome} (confirmação manual)${taxa ? `; inclui ${reais(taxa)} de taxa de serviço (10%)` : ''}`,
      dados: { forma, totalCentavos: p.totalCentavos, chave, partes },
    });
    for (const s of final.setores)
      await registrar(
        tx2,
        soDireto(s)
          ? { tipo: 'entregue_direto', pedidoId: p.id, usuarioId: u.id, descricao: `Pedido #${p.numero}: bebidas entregues direto por ${u.nome} (sem passar pelo painel)` }
          : { tipo: 'enviado_preparo', pedidoId: p.id, usuarioId: u.id, descricao: `Pedido #${p.numero} enviado para ${NOME_SETOR[s]}` },
      );
    if (final.divergencia)
      await registrar(tx2, { tipo: 'divergencia_preco', pedidoId: p.id, usuarioId: u.id, descricao: `Pedido #${p.numero} cobrado com preço diferente do cardápio atual (${reais(montado.totalCentavos)} pelo cardápio)` });
    return p;
  });
  const pedido = await pedidoPorChave(db, chave);
  if (!pedido) throw new ErroRegra('Não foi possível registrar o pedido. Tente de novo.', 500);
  return { pedido, duplicado: !criado };
}

/** Cobra um pedido que foi enviado ao preparo sem pagamento. Repetir a cobrança não cobra duas vezes. */
export async function pagarPedido(db: Db, u: Usuario, pedidoId: string, c: { formaPagamento?: unknown; pagamentos?: unknown }, agora = new Date()) {
  if (!/^[0-9a-f-]{36}$/i.test(pedidoId)) throw new ErroRegra('Pedido não encontrado.', 404);
  const [p] = await db.select().from(schema.pedidos).where(eq(schema.pedidos.id, pedidoId));
  if (!p) throw new ErroRegra('Pedido não encontrado.', 404);
  if (p.status === 'pago') return { pedido: await detalhePedido(db, p.id), duplicado: true };
  if (p.status !== 'aberto') throw new ErroRegra('Este pedido foi cancelado.', 409);
  const valor = p.totalCentavos - p.itensCanceladosCentavos;
  const dividido = Array.isArray(c.pagamentos) && c.pagamentos.length > 0;
  if (!dividido && !ehFormaPagamento(c.formaPagamento)) throw new ErroRegra('Informe a forma de pagamento.');
  let partes;
  try {
    partes = validarPartes(dividido ? c.pagamentos : [{ forma: c.formaPagamento, valorCentavos: valor }], valor);
  } catch (e) {
    if (e instanceof ErroPagamento) throw new ErroRegra(e.message);
    throw e;
  }
  // com itens cancelados, as partes somam o que sobrou; gravamos na proporção do total do pedido
  const partesTotal = valor === p.totalCentavos ? partes : partes.map((x, i) => ({ ...x, valorCentavos: i === partes.length - 1 ? p.totalCentavos - partes.slice(0, -1).reduce((a, y) => a + Math.round((y.valorCentavos * p.totalCentavos) / valor), 0) : Math.round((x.valorCentavos * p.totalCentavos) / valor) }));
  const forma = formaDoPedido(partes);
  const [mesa] = await db.select({ numero: schema.mesas.numero }).from(schema.mesas).where(eq(schema.mesas.id, p.mesaId));
  const feito = await db.transaction(async (tx) => {
    const r = await tx
      .update(schema.pedidos)
      .set({ status: 'pago', formaPagamento: forma, pagoEm: agora, dataOperacional: dataOperacional(agora, FUSO, VIRADA) })
      .where(and(eq(schema.pedidos.id, p.id), eq(schema.pedidos.status, 'aberto')))
      .returning({ id: schema.pedidos.id });
    if (!r.length) return false; // outra cobrança chegou primeiro
    await tx.insert(schema.pedidoPagamentos).values(partesTotal.map((x) => ({ pedidoId: p.id, ...x })));
    await registrar(tx as unknown as Db, {
      tipo: 'pagamento_confirmado',
      pedidoId: p.id,
      usuarioId: u.id,
      descricao: `Pedido #${p.numero} · ${nomeLocal(mesa?.numero ?? 0).toLowerCase()}${p.cliente ? ` (${p.cliente})` : ''} · ${reais(valor)} ${partes.length === 1 ? `no ${nomeForma(forma)}` : `dividido em ${partes.length} (${partes.map((x) => `${nomeForma(x.forma)} ${reais(x.valorCentavos)}${x.pessoa ? ` ${x.pessoa}` : ''}`).join(', ')})`} cobrado depois por ${u.nome} (confirmação manual)`,
      dados: { forma, totalCentavos: valor, partes },
    });
    return true;
  });
  const atual = await db.select({ status: schema.pedidos.status }).from(schema.pedidos).where(eq(schema.pedidos.id, p.id));
  if (!feito && atual[0]?.status !== 'pago') throw new ErroRegra('Este pedido foi cancelado.', 409);
  return { pedido: await detalhePedido(db, p.id), duplicado: !feito };
}

async function pedidoPorChave(db: Db, chave: string) {
  const [p] = await db.select({ id: schema.pedidos.id }).from(schema.pedidos).where(eq(schema.pedidos.chave, chave));
  return p ? detalhePedido(db, p.id) : null;
}

/** Pedido com itens, preparos e linha do tempo (rastreabilidade). */
export async function detalhePedido(db: Db, id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const [p] = await db
    .select({ pedido: schema.pedidos, mesa: schema.mesas.numero, garcom: schema.usuarios.nome })
    .from(schema.pedidos)
    .innerJoin(schema.mesas, eq(schema.mesas.id, schema.pedidos.mesaId))
    .innerJoin(schema.usuarios, eq(schema.usuarios.id, schema.pedidos.garcomId))
    .where(eq(schema.pedidos.id, id));
  if (!p) return null;
  const [itens, preparos, linhaDoTempo, solicitacoes, pagamentos] = await Promise.all([
    db.select().from(schema.pedidoItens).where(eq(schema.pedidoItens.pedidoId, id)).orderBy(asc(schema.pedidoItens.setor), asc(schema.pedidoItens.nome)),
    db.select().from(schema.preparos).where(eq(schema.preparos.pedidoId, id)).orderBy(asc(schema.preparos.setor)),
    db
      .select({ id: schema.eventos.id, tipo: schema.eventos.tipo, descricao: schema.eventos.descricao, criadoEm: schema.eventos.criadoEm, usuario: schema.usuarios.nome })
      .from(schema.eventos)
      .leftJoin(schema.usuarios, eq(schema.usuarios.id, schema.eventos.usuarioId))
      .where(eq(schema.eventos.pedidoId, id))
      .orderBy(asc(schema.eventos.id)),
    db.select().from(schema.solicitacoes).where(eq(schema.solicitacoes.pedidoId, id)).orderBy(desc(schema.solicitacoes.criadoEm)),
    db.select().from(schema.pedidoPagamentos).where(eq(schema.pedidoPagamentos.pedidoId, id)),
  ]);
  const encerradoPor = p.pedido.encerradoPorId
    ? (await db.select({ nome: schema.usuarios.nome }).from(schema.usuarios).where(eq(schema.usuarios.id, p.pedido.encerradoPorId)))[0]?.nome
    : null;
  const { chave: _chave, ...pedido } = p.pedido;
  return {
    ...pedido,
    mesa: p.mesa,
    garcom: p.garcom,
    encerradoPor,
    itens,
    preparos,
    pagamentos: pagamentos.map(({ forma, valorCentavos, pessoa }) => ({ forma, valorCentavos, pessoa })),
    situacao: pedidoAtivo(pedido.status) ? situacaoPedido(preparos.map((x) => ({ setor: x.setor as 'cozinha', status: x.status as StatusPreparo }))) : 'cancelado',
    linhaDoTempo,
    solicitacaoPendente: solicitacoes.some((s) => s.status === 'pendente'),
  };
}

export type DetalhePedido = NonNullable<Awaited<ReturnType<typeof detalhePedido>>>;

export interface FiltroPedidos {
  de?: string;
  ate?: string;
  mesaId?: string;
  garcomId?: string;
  status?: string;
  limite?: number;
}

/** Lista resumida para histórico de mesa, vendas e celular do garçom. */
export async function listarPedidos(db: Db, f: FiltroPedidos) {
  const cond = [];
  if (f.de) cond.push(sql`${schema.pedidos.dataOperacional} >= ${f.de}`);
  if (f.ate) cond.push(sql`${schema.pedidos.dataOperacional} <= ${f.ate}`);
  if (f.mesaId) cond.push(eq(schema.pedidos.mesaId, f.mesaId));
  if (f.garcomId) cond.push(eq(schema.pedidos.garcomId, f.garcomId));
  if (f.status) cond.push(eq(schema.pedidos.status, f.status));
  const lista = await db
    .select({
      id: schema.pedidos.id,
      numero: schema.pedidos.numero,
      mesaId: schema.pedidos.mesaId,
      mesa: schema.mesas.numero,
      garcomId: schema.pedidos.garcomId,
      garcom: schema.usuarios.nome,
      totalCentavos: schema.pedidos.totalCentavos,
      itensCanceladosCentavos: schema.pedidos.itensCanceladosCentavos,
      taxaServicoCentavos: schema.pedidos.taxaServicoCentavos,
      formaPagamento: schema.pedidos.formaPagamento,
      pagoEm: schema.pedidos.pagoEm,
      dataOperacional: schema.pedidos.dataOperacional,
      status: schema.pedidos.status,
      divergenciaPreco: schema.pedidos.divergenciaPreco,
      observacao: schema.pedidos.observacao,
      cliente: schema.pedidos.cliente,
    })
    .from(schema.pedidos)
    .innerJoin(schema.mesas, eq(schema.mesas.id, schema.pedidos.mesaId))
    .innerJoin(schema.usuarios, eq(schema.usuarios.id, schema.pedidos.garcomId))
    .where(cond.length ? and(...cond) : undefined)
    .orderBy(desc(schema.pedidos.numero))
    .limit(Math.min(f.limite || 500, 5000));
  if (!lista.length) return [];
  const ids = lista.map((p) => p.id);
  const [itens, preparos, pendentes, pags] = await Promise.all([
    db.select().from(schema.pedidoItens).where(inArray(schema.pedidoItens.pedidoId, ids)),
    db.select().from(schema.preparos).where(inArray(schema.preparos.pedidoId, ids)),
    db.select({ pedidoId: schema.solicitacoes.pedidoId }).from(schema.solicitacoes).where(and(inArray(schema.solicitacoes.pedidoId, ids), eq(schema.solicitacoes.status, 'pendente'))),
    db.select().from(schema.pedidoPagamentos).where(inArray(schema.pedidoPagamentos.pedidoId, ids)),
  ]);
  const comPendencia = new Set(pendentes.map((s) => s.pedidoId));
  const porPedido = new Map<string, { forma: string; valorCentavos: number; pessoa: string | null }[]>();
  for (const x of pags) porPedido.set(x.pedidoId, [...(porPedido.get(x.pedidoId) || []), { forma: x.forma, valorCentavos: x.valorCentavos, pessoa: x.pessoa }]);
  const pagamentosDe = (id: string, p = lista.find((x) => x.id === id)!) => porPedido.get(id) ?? [{ forma: p.formaPagamento, valorCentavos: p.totalCentavos, pessoa: null }];
  return lista.map((p) => {
    const prs = preparos.filter((x) => x.pedidoId === p.id).sort((a, b) => a.setor.localeCompare(b.setor));
    return {
      ...p,
      itens: itens
        .filter((i) => i.pedidoId === p.id)
        .map((i) => ({ id: i.id, nome: i.nome, setor: i.setor, quantidade: i.quantidade, precoCentavos: i.precoCentavos, subtotalCentavos: i.subtotalCentavos, balde: i.balde, quantidadeCancelada: i.quantidadeCancelada })),
      /** o que vale depois dos itens cancelados um a um */
      liquidoCentavos: p.totalCentavos - p.itensCanceladosCentavos,
      /** 10% do garçom que vale (sem a parte dos itens cancelados) */
      taxaValendoCentavos: p.taxaServicoCentavos
        ? taxaServico(itens.filter((i) => i.pedidoId === p.id).map((i) => ({ nome: i.nome, subtotalCentavos: (i.quantidade - i.quantidadeCancelada) * i.precoCentavos })))
        : 0,
      pagamentos: pagamentosDe(p.id),
      /** o que vale em cada forma (conta dividida reparte o que foi cancelado) */
      valendoPorForma: valendoPorForma(pagamentosDe(p.id), p.totalCentavos, p.totalCentavos - p.itensCanceladosCentavos),
      preparos: prs.map((x) => ({ id: x.id, setor: x.setor, status: x.status, criadoEm: x.criadoEm, prontoEm: x.prontoEm, entregueEm: x.entregueEm })),
      situacao: pedidoAtivo(p.status) ? situacaoPedido(prs.map((x) => ({ setor: x.setor as 'cozinha', status: x.status as StatusPreparo }))) : 'cancelado',
      solicitacaoPendente: comPendencia.has(p.id),
    };
  });
}

export type PedidoLista = Awaited<ReturnType<typeof listarPedidos>>[number];
