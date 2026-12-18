// Cancelamento e estorno: o garçom só pode pedir; quem decide é o administrador.
import { entraNaTaxa, taxaDe } from '@/domain/servico';
import { tem } from '@/domain/papeis';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '@/db';
import { schema } from '@/db';
import { ErroCancelamento, NOME_ENCERRAMENTO, conferirCancelamentoItem, conferirEncerramento, tipoEncerramento, validarMotivo } from '@/domain/cancelamento';
import { reais } from '@/domain/dinheiro';
import type { StatusPreparo } from '@/domain/preparo';
import type { Usuario } from './auth';
import { ErroRegra } from './erros';
import { registrar } from './eventos';
import { devolverEstoque } from './estoque';

const regra = <T>(f: () => T): T => {
  try {
    return f();
  } catch (e) {
    if (e instanceof ErroCancelamento) throw new ErroRegra(e.message, 409);
    throw e;
  }
};

async function pedido(db: Db, id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ErroRegra('Pedido não encontrado.', 404);
  const [p] = await db.select().from(schema.pedidos).where(eq(schema.pedidos.id, id));
  if (!p) throw new ErroRegra('Pedido não encontrado.', 404);
  return p;
}

export async function solicitar(db: Db, u: Usuario, pedidoId: string, motivoBruto: unknown) {
  const motivo = regra(() => validarMotivo(motivoBruto));
  const p = await pedido(db, pedidoId);
  if (p.status !== 'pago' && p.status !== 'aberto') throw new ErroRegra('Este pedido já foi cancelado ou estornado.', 409);
  const [pendente] = await db.select().from(schema.solicitacoes).where(and(eq(schema.solicitacoes.pedidoId, p.id), eq(schema.solicitacoes.status, 'pendente')));
  if (pendente) return pendente;
  return db.transaction(async (tx) => {
    const [s] = await tx.insert(schema.solicitacoes).values({ pedidoId: p.id, solicitanteId: u.id, motivo }).returning();
    await registrar(tx as unknown as Db, { tipo: 'cancelamento_solicitado', pedidoId: p.id, usuarioId: u.id, descricao: `${u.nome} pediu o cancelamento do pedido #${p.numero}: ${motivo}` });
    return s;
  });
}

/** Cancela (nada preparado) ou estorna (já preparado). Só o administrador. */
export async function encerrar(db: Db, u: Usuario, pedidoId: string, motivoBruto: unknown, solicitacaoId?: string) {
  const motivo = regra(() => validarMotivo(motivoBruto));
  const p = await pedido(db, pedidoId);
  regra(() => conferirEncerramento(u.papel, p.status));
  const prs = await db.select().from(schema.preparos).where(eq(schema.preparos.pedidoId, p.id));
  const preparado = tipoEncerramento(prs.map((x) => x.status as StatusPreparo));
  // ainda a pagar: não houve cobrança, então é sempre cancelamento (nada a devolver)
  const semPagamento = p.status === 'aberto';
  const tipo = semPagamento ? 'cancelado' : preparado;
  const agora = new Date();
  await db.transaction(async (tx) => {
    const r = await tx
      .update(schema.pedidos)
      .set({ status: tipo, encerradoPorId: u.id, encerradoEm: agora, motivoEncerramento: motivo })
      .where(and(eq(schema.pedidos.id, p.id), eq(schema.pedidos.status, p.status)))
      .returning({ id: schema.pedidos.id });
    if (!r.length) throw new ErroRegra('Este pedido já foi cancelado ou estornado.', 409);
    // cancelamento (nada preparado): o que ainda valia volta para o estoque
    if (preparado === 'cancelado') {
      const itens = await tx.select().from(schema.pedidoItens).where(eq(schema.pedidoItens.pedidoId, p.id));
      await devolverEstoque(tx as unknown as Db, itens.map((i) => ({ produtoId: i.produtoId, quantidade: (i.quantidade - i.quantidadeCancelada) * i.unidades })), p.id, p.numero, u.id);
    }
    // tira dos painéis o que ainda não foi entregue
    await tx
      .update(schema.preparos)
      .set({ status: 'cancelado' })
      .where(and(eq(schema.preparos.pedidoId, p.id), inArray(schema.preparos.status, ['novo', 'preparando', 'pronto'])));
    await tx
      .update(schema.solicitacoes)
      .set({ status: 'aprovada', decididoPorId: u.id, decididoEm: agora })
      .where(and(eq(schema.solicitacoes.pedidoId, p.id), eq(schema.solicitacoes.status, 'pendente')));
    await registrar(tx as unknown as Db, {
      tipo: tipo === 'cancelado' ? 'pedido_cancelado' : 'pedido_estornado',
      pedidoId: p.id,
      usuarioId: u.id,
      descricao: `${NOME_ENCERRAMENTO[tipo]} do pedido #${p.numero} (${reais(p.totalCentavos)}) autorizado por ${u.nome}: ${motivo}.${semPagamento ? ' O pedido ainda não tinha sido pago: nada a devolver.' : ' Devolver o valor na maquininha.'}`,
      dados: { solicitacaoId: solicitacaoId ?? null },
    });
  });
  return { tipo };
}

/**
 * Cancela só uma parte do pedido: o item e quantas unidades. Só o administrador. O valor volta na
 * maquininha. Se o setor fica sem nada para preparar, sai do painel; se o pedido fica sem nada,
 * ele inteiro vira cancelado (ou estornado, se já tinha preparo).
 */
export async function cancelarItem(db: Db, u: Usuario, pedidoId: string, itemId: unknown, quantidade: unknown, motivoBruto: unknown) {
  const motivo = regra(() => validarMotivo(motivoBruto));
  const p = await pedido(db, pedidoId);
  if (typeof itemId !== 'string' || !/^[0-9a-f-]{36}$/i.test(itemId)) throw new ErroRegra('Item não encontrado.', 404);
  const itens = await db.select().from(schema.pedidoItens).where(eq(schema.pedidoItens.pedidoId, p.id));
  const item = itens.find((i) => i.id === itemId);
  if (!item) throw new ErroRegra('Item não encontrado.', 404);
  const q = regra(() => conferirCancelamentoItem(u.papel, p.status, quantidade, item.quantidade - item.quantidadeCancelada));
  // se o cliente pagou os 10%, a taxa daquele item volta junto
  const valorItens = q * item.precoCentavos;
  const valor = valorItens + (p.taxaServicoCentavos > 0 && entraNaTaxa(item.nome) ? taxaDe(valorItens) : 0);
  const agora = new Date();
  const prs = await db.select().from(schema.preparos).where(eq(schema.preparos.pedidoId, p.id));
  const restanteDepois = (i: (typeof itens)[number]) => i.quantidade - i.quantidadeCancelada - (i.id === item.id ? q : 0);
  const preparoDoItem = prs.find((x) => x.setor === item.setor);
  const tipoItem = tipoEncerramento(preparoDoItem ? [preparoDoItem.status as StatusPreparo] : []);
  await db.transaction(async (tx) => {
    const r = await tx
      .update(schema.pedidoItens)
      .set({ quantidadeCancelada: item.quantidadeCancelada + q })
      .where(and(eq(schema.pedidoItens.id, item.id), eq(schema.pedidoItens.quantidadeCancelada, item.quantidadeCancelada)))
      .returning({ id: schema.pedidoItens.id });
    if (!r.length) throw new ErroRegra('Este item acabou de ser alterado. Atualize a tela e tente de novo.', 409);
    if (tipoItem === 'cancelado') await devolverEstoque(tx as unknown as Db, [{ produtoId: item.produtoId, quantidade: q * item.unidades }], p.id, p.numero, u.id);
    await tx
      .update(schema.pedidos)
      .set({ itensCanceladosCentavos: sql`${schema.pedidos.itensCanceladosCentavos} + ${valor}` })
      .where(eq(schema.pedidos.id, p.id));
    // setor sem mais nada a preparar sai do painel
    if (!itens.filter((i) => i.setor === item.setor).some((i) => restanteDepois(i) > 0))
      await tx
        .update(schema.preparos)
        .set({ status: 'cancelado' })
        .where(and(eq(schema.preparos.pedidoId, p.id), eq(schema.preparos.setor, item.setor), inArray(schema.preparos.status, ['novo', 'preparando', 'pronto'])));
    const tx2 = tx as unknown as Db;
    await registrar(tx2, {
      tipo: 'item_cancelado',
      pedidoId: p.id,
      usuarioId: u.id,
      descricao: `${NOME_ENCERRAMENTO[tipoItem]} de ${q}× ${item.nome} do pedido #${p.numero} (${reais(valor)}) autorizado por ${u.nome}: ${motivo}.${p.status === 'aberto' ? ' Pedido ainda a pagar: o valor sai da conta.' : ` Devolver ${reais(valor)} na maquininha.`}`,
      dados: { itemId: item.id, quantidade: q, valorCentavos: valor },
    });
    // nada mais valendo: o pedido inteiro fica encerrado
    if (!itens.some((i) => restanteDepois(i) > 0)) {
      const tipo = p.status === 'aberto' ? 'cancelado' : tipoEncerramento(prs.map((x) => x.status as StatusPreparo));
      await tx.update(schema.pedidos).set({ status: tipo, encerradoPorId: u.id, encerradoEm: agora, motivoEncerramento: motivo }).where(eq(schema.pedidos.id, p.id));
      await tx
        .update(schema.solicitacoes)
        .set({ status: 'aprovada', decididoPorId: u.id, decididoEm: agora })
        .where(and(eq(schema.solicitacoes.pedidoId, p.id), eq(schema.solicitacoes.status, 'pendente')));
      await registrar(tx2, { tipo: tipo === 'cancelado' ? 'pedido_cancelado' : 'pedido_estornado', pedidoId: p.id, usuarioId: u.id, descricao: `Pedido #${p.numero} ficou sem itens: ${NOME_ENCERRAMENTO[tipo].toLowerCase()} completo` });
    }
  });
  return { cancelados: q, valorCentavos: valor, tipo: tipoItem };
}

export async function recusar(db: Db, u: Usuario, solicitacaoId: string) {
  if (!tem(u.papel, 'autorizar')) throw new ErroRegra('Só administrador ou gerente decide cancelamentos.', 403);
  if (!/^[0-9a-f-]{36}$/i.test(solicitacaoId)) throw new ErroRegra('Solicitação não encontrada.', 404);
  await db.transaction(async (tx) => {
    const [s] = await tx
      .update(schema.solicitacoes)
      .set({ status: 'recusada', decididoPorId: u.id, decididoEm: new Date() })
      .where(and(eq(schema.solicitacoes.id, solicitacaoId), eq(schema.solicitacoes.status, 'pendente')))
      .returning();
    if (!s) throw new ErroRegra('Esta solicitação já foi decidida.', 409);
    const [p] = await tx.select({ numero: schema.pedidos.numero }).from(schema.pedidos).where(eq(schema.pedidos.id, s.pedidoId));
    await registrar(tx as unknown as Db, { tipo: 'cancelamento_recusado', pedidoId: s.pedidoId, usuarioId: u.id, descricao: `${u.nome} recusou o cancelamento do pedido #${p?.numero}` });
  });
}

export async function listarSolicitacoes(db: Db, status?: string) {
  return db
    .select({
      id: schema.solicitacoes.id,
      pedidoId: schema.solicitacoes.pedidoId,
      motivo: schema.solicitacoes.motivo,
      status: schema.solicitacoes.status,
      criadoEm: schema.solicitacoes.criadoEm,
      decididoEm: schema.solicitacoes.decididoEm,
      solicitante: schema.usuarios.nome,
      numero: schema.pedidos.numero,
      totalCentavos: schema.pedidos.totalCentavos,
      formaPagamento: schema.pedidos.formaPagamento,
      mesa: schema.mesas.numero,
    })
    .from(schema.solicitacoes)
    .innerJoin(schema.usuarios, eq(schema.usuarios.id, schema.solicitacoes.solicitanteId))
    .innerJoin(schema.pedidos, eq(schema.pedidos.id, schema.solicitacoes.pedidoId))
    .innerJoin(schema.mesas, eq(schema.mesas.id, schema.pedidos.mesaId))
    .where(status ? eq(schema.solicitacoes.status, status) : undefined)
    .orderBy(desc(schema.solicitacoes.criadoEm))
    .limit(200);
}
