'use client';
// Peças comuns da administração: detalhe do pedido com cancelamento/estorno e período.
import { nomeForma } from '@/domain/pagamento';
import { nomeLocal } from '@/domain/mesas';
import { useState } from 'react';
import { api, useDados } from '@/cliente/api';
import { dataBr, dataHora, hora, reais } from '@/cliente/formato';
import { Aviso, ChipPedido, ChipPreparo, ChipSituacao, Modal } from '@/cliente/ui';
import { NOME_FORMA, type FormaPagamento } from '@/domain/pedido';
import type { DetalhePedido } from '@/server/pedidos';

export function Cabecalho({ titulo, sub, children }: { titulo: string; sub?: string; children?: React.ReactNode }) {
  return (
    <div className="cabecalho">
      <div>
        <h1>{titulo}</h1>
        {sub && <p>{sub}</p>}
      </div>
      {children && <div className="fila nao-imprimir">{children}</div>}
    </div>
  );
}

export function AvisoConfirmacaoManual() {
  return (
    <Aviso tipo="info">
      Os pagamentos são <b>confirmados manualmente pelos garçons</b> (forma informada por eles). Isso não é conciliação bancária: confira com o extrato da maquininha/adquirente no fechamento.
    </Aviso>
  );
}

export function DetalhePedidoAdmin({ id, fechar }: { id: string; fechar: () => void }) {
  const { dados, erro } = useDados<{ pedido: DetalhePedido }>(`/api/pedidos/${id}`);
  const [encerrar, setEncerrar] = useState(false);
  const [motivo, setMotivo] = useState('');
  const [msg, setMsg] = useState<{ tipo: 'ok' | 'erro'; texto: string } | null>(null);
  const [ocupado, setOcupado] = useState(false);
  const [itemCancelar, setItemCancelar] = useState<DetalhePedido['itens'][number] | null>(null);
  const p = dados?.pedido;
  const vaiSerEstorno = p?.status !== 'aberto' && p?.preparos.some((x) => x.status !== 'novo' && x.status !== 'cancelado');

  async function finalizar() {
    setOcupado(true);
    setMsg(null);
    try {
      await api(`/api/pedidos/${id}/finalizar`, 'POST', {});
      setMsg({ tipo: 'ok', texto: 'Pedido finalizado: entregue e fora dos painéis da cozinha e do bar.' });
    } catch (e) {
      setMsg({ tipo: 'erro', texto: (e as Error).message });
    } finally {
      setOcupado(false);
    }
  }

  async function confirmarEncerramento() {
    setOcupado(true);
    setMsg(null);
    try {
      const r = await api<{ tipo: string }>(`/api/pedidos/${id}/cancelamento`, 'POST', { motivo });
      setMsg({ tipo: 'ok', texto: `${r.tipo === 'cancelado' ? 'Cancelamento' : 'Estorno'} registrado. Faça a devolução do valor na maquininha.` });
      setEncerrar(false);
    } catch (e) {
      setMsg({ tipo: 'erro', texto: (e as Error).message });
    } finally {
      setOcupado(false);
    }
  }

  return (
    <Modal titulo={p ? `Pedido #${p.numero} · ${nomeLocal(p.mesa)}` : 'Pedido'} aoFechar={fechar} largura={640}>
      {erro && <Aviso tipo="erro">{erro}</Aviso>}
      {p && (
        <>
          <div className="grade g2">
            <div>
              <div className="fraco">Pago em</div>
              <b>{dataHora(p.pagoEm)}</b> <span className="fraco">(turno {p.dataOperacional.split('-').reverse().join('/')})</span>
            </div>
            <div>
              <div className="fraco">Garçom</div>
              <b>{p.garcom}</b>
            </div>
            <div>
              <div className="fraco">Cliente</div>
              <b>{p.cliente || '—'}</b>
            </div>
            <div>
              <div className="fraco">Forma informada</div>
              <b>{nomeForma(p.formaPagamento)}</b> <span className="fraco">· confirmação manual</span>
              {p.pagamentos.length > 1 && (
                <div className="fraco">
                  {p.pagamentos.map((x, i) => (
                    <div key={i}>
                      {x.pessoa ? `${x.pessoa}: ` : ''}
                      {nomeForma(x.forma)} {reais(x.valorCentavos)}
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div>
              <div className="fraco">Situação</div>
              {p.status === 'pago' ? <ChipSituacao s={p.situacao} /> : <ChipPedido status={p.status} />}
            </div>
          </div>
          <table className="tabela">
            <thead>
              <tr>
                <th>Item</th>
                <th>Setor</th>
                <th className="direita">Qtd.</th>
                <th className="direita">Unit.</th>
                <th className="direita">Subtotal</th>
                {(p.status === 'pago' || p.status === 'aberto') && <th className="nao-imprimir"></th>}
              </tr>
            </thead>
            <tbody>
              {p.itens.map((i) => (
                <tr key={i.id} className={i.quantidadeCancelada >= i.quantidade ? 'apagado' : ''}>
                  <td>
                    {i.nome}
                    {i.balde && <span className="fraco"> · 🪣 Balde {i.balde}</span>}
                    {i.quantidadeCancelada > 0 && (
                      <div style={{ color: 'var(--vermelho)', fontSize: 13 }}>
                        {i.quantidadeCancelada} cancelado{i.quantidadeCancelada > 1 ? 's' : ''} (−{reais(i.quantidadeCancelada * i.precoCentavos)})
                      </div>
                    )}
                  </td>
                  <td>{i.setor === 'cozinha' ? 'Cozinha' : 'Bar'}</td>
                  <td className="direita num">{i.quantidade}</td>
                  <td className="direita num">{reais(i.precoCentavos)}</td>
                  <td className="direita num">{reais(i.subtotalCentavos)}</td>
                  {(p.status === 'pago' || p.status === 'aberto') && (
                    <td className="direita nao-imprimir">
                      {i.quantidade > i.quantidadeCancelada && (
                        <button className="btn pequeno contorno-perigo" onClick={() => setItemCancelar(i)}>
                          Cancelar item
                        </button>
                      )}
                    </td>
                  )}
                </tr>
              ))}
              {p.taxaServicoCentavos > 0 && (
                <tr>
                  <td colSpan={4}>Taxa de serviço do garçom (10%)</td>
                  <td className="direita num">{reais(p.taxaServicoCentavos)}</td>
                </tr>
              )}
              <tr>
                <td colSpan={4}>
                  <b>{p.status === 'aberto' ? 'Total a pagar (ainda não cobrado)' : 'Total pago'}</b>
                </td>
                <td className="direita num">
                  <b>{reais(p.totalCentavos)}</b>
                </td>
              </tr>
              {p.itensCanceladosCentavos > 0 && (
                <>
                  <tr>
                    <td colSpan={4} style={{ color: 'var(--vermelho)' }}>
                      Itens cancelados (devolver na maquininha)
                    </td>
                    <td className="direita num" style={{ color: 'var(--vermelho)' }}>
                      −{reais(p.itensCanceladosCentavos)}
                    </td>
                  </tr>
                  <tr>
                    <td colSpan={4}>
                      <b>Valendo</b>
                    </td>
                    <td className="direita num">
                      <b>{reais(p.totalCentavos - p.itensCanceladosCentavos)}</b>
                    </td>
                  </tr>
                </>
              )}
            </tbody>
          </table>
          {p.divergenciaPreco && <Aviso tipo="alerta">Cobrado com preço diferente do cardápio da hora da confirmação (o cardápio mudou durante o atendimento). Confira.</Aviso>}
          {p.observacao && <Aviso tipo="alerta">Obs.: {p.observacao}</Aviso>}
          <div className="fila">
            {p.preparos.map((x) => (
              <ChipPreparo key={x.id} setor={x.setor} status={x.status} />
            ))}
          </div>
          {p.status === 'aberto' && <Aviso tipo="alerta">💳 Pedido enviado para o preparo sem pagamento. O garçom cobra pelo celular (abre o pedido e toca em Cobrar).</Aviso>}
          {p.status !== 'pago' && p.status !== 'aberto' && (
            <Aviso tipo="erro">
              {p.status === 'cancelado' ? 'Cancelado' : 'Estornado'} em {dataHora(p.encerradoEm)} por {p.encerradoPor}. Motivo: {p.motivoEncerramento}
            </Aviso>
          )}
          {p.solicitacaoPendente && <Aviso tipo="alerta">Há uma solicitação de cancelamento pendente para este pedido.</Aviso>}
          {msg && <Aviso tipo={msg.tipo}>{msg.texto}</Aviso>}
          {(p.status === 'pago' || p.status === 'aberto') && p.preparos.some((x) => ['novo', 'preparando', 'pronto'].includes(x.status)) && (
            <button className="btn sucesso grande bloco" disabled={ocupado} onClick={finalizar}>
              ✓ Finalizar pedido (entregue)
            </button>
          )}
          {(p.status === 'pago' || p.status === 'aberto') && !encerrar && (
            <button className="btn contorno-perigo" onClick={() => setEncerrar(true)}>
              {vaiSerEstorno && p.status !== 'aberto' ? 'Estornar pedido' : 'Cancelar pedido'}
            </button>
          )}
          {encerrar && (
            <div className="cartao formulario">
              <b>{vaiSerEstorno ? 'Estorno (o pedido já entrou em preparo)' : 'Cancelamento (ainda não preparado)'}</b>
              <label className="campo">
                Motivo (fica registrado)
                <textarea rows={2} value={motivo} onChange={(e) => setMotivo(e.target.value)} />
              </label>
              <p className="fraco">O pedido sai dos painéis. A devolução do dinheiro é feita na maquininha, pelo procedimento da adquirente.</p>
              <div className="fila">
                <button className="btn perigo" disabled={ocupado || motivo.trim().length < 5} onClick={confirmarEncerramento}>
                  Autorizar {vaiSerEstorno ? 'estorno' : 'cancelamento'}
                </button>
                <button className="btn" onClick={() => setEncerrar(false)}>
                  Voltar
                </button>
              </div>
            </div>
          )}
          <div>
            <h3 style={{ marginBottom: 10 }}>Rastreabilidade</h3>
            <ul className="linha-tempo">
              {p.linhaDoTempo.map((e) => (
                <li key={e.id}>
                  <span className="fraco">{hora(e.criadoEm)}</span> {e.descricao}
                </li>
              ))}
            </ul>
          </div>
        </>
      )}
      {p && itemCancelar && <CancelarItem pedidoId={p.id} item={itemCancelar} fechar={() => setItemCancelar(null)} aoCancelar={(t) => setMsg({ tipo: 'ok', texto: t })} />}
    </Modal>
  );
}

export function hojeLocal() {
  const d = new Date();
  if (d.getHours() < 6) d.setDate(d.getDate() - 1); // madrugada conta na noite anterior
  return iso(d);
}
export function iso(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
export function somarDias(s: string, n: number) {
  const d = new Date(`${s}T12:00:00`);
  d.setDate(d.getDate() + n);
  return iso(d);
}

export function Periodo({ de, ate, mudar }: { de: string; ate: string; mudar: (de: string, ate: string) => void }) {
  const h = hojeLocal();
  const atalhos: [string, string, string][] = [
    ['Hoje', h, h],
    ['Ontem', somarDias(h, -1), somarDias(h, -1)],
    ['7 dias', somarDias(h, -6), h],
    ['Mês', `${h.slice(0, 8)}01`, h],
  ];
  return (
    <div className="fila">
      {atalhos.map(([n, a, b]) => (
        <button key={n} className={`btn pequeno ${de === a && ate === b ? 'primario' : ''}`} onClick={() => mudar(a, b)}>
          {n}
        </button>
      ))}
      <input type="date" value={de} onChange={(e) => e.target.value && mudar(e.target.value, e.target.value > ate ? e.target.value : ate)} style={{ width: 150 }} />
      <span className="fraco">até</span>
      <input type="date" value={ate} min={de} onChange={(e) => e.target.value && mudar(de, e.target.value)} style={{ width: 150 }} />
    </div>
  );
}

/** Cancela uma parte do pedido: o item e quantas unidades, com motivo. Só o administrador. */
function CancelarItem({ pedidoId, item, fechar, aoCancelar }: { pedidoId: string; item: DetalhePedido['itens'][number]; fechar: () => void; aoCancelar: (texto: string) => void }) {
  const restante = item.quantidade - item.quantidadeCancelada;
  const [qtd, setQtd] = useState(restante);
  const [motivo, setMotivo] = useState('');
  const [erro, setErro] = useState('');
  const [ocupado, setOcupado] = useState(false);
  async function confirmar() {
    setOcupado(true);
    setErro('');
    try {
      const r = await api<{ cancelados: number; valorCentavos: number; tipo: string }>(`/api/pedidos/${pedidoId}/cancelar-item`, 'POST', { itemId: item.id, quantidade: qtd, motivo });
      aoCancelar(`${r.cancelados}× ${item.nome} ${r.tipo === 'cancelado' ? 'cancelado' : 'estornado'}. Devolva ${reais(r.valorCentavos)} na maquininha.`);
      fechar();
    } catch (e) {
      setErro((e as Error).message);
      setOcupado(false);
    }
  }
  return (
    <Modal titulo={`Cancelar ${item.nome}`} aoFechar={fechar}>
      <p>
        Valem ainda <b>{restante}</b> de {item.quantidade}. Quantos cancelar?
      </p>
      <div className="qtd" style={{ justifyContent: 'center', marginBottom: 12 }}>
        <button onClick={() => setQtd((q) => Math.max(1, q - 1))} aria-label="Menos">
          −
        </button>
        <span style={{ minWidth: 40, textAlign: 'center', fontSize: 22 }}>{qtd}</span>
        <button className="mais" onClick={() => setQtd((q) => Math.min(restante, q + 1))} aria-label="Mais">
          +
        </button>
      </div>
      <p style={{ textAlign: 'center' }}>
        Devolver na maquininha: <b>{reais(qtd * item.precoCentavos)}</b>
      </p>
      <label className="campo">
        Motivo
        <input value={motivo} onChange={(e) => setMotivo(e.target.value)} placeholder="ex.: cliente desistiu, acabou o produto" maxLength={500} autoFocus />
      </label>
      {erro && <Aviso tipo="erro">{erro}</Aviso>}
      <button className="btn perigo bloco" disabled={ocupado || motivo.trim().length < 5} onClick={confirmar}>
        {ocupado ? 'Cancelando…' : `Cancelar ${qtd}× ${item.nome}`}
      </button>
    </Modal>
  );
}

export interface EstornoPendente {
  id: string;
  numero: number;
  data: string;
  totalCentavos: number;
  itensCanceladosCentavos: number;
  formaPagamento: string;
  motivo: string | null;
  encerradoEm: string | null;
  autorizadoPor: string | null;
}

/** Estornos autorizados que ainda precisam da confirmação de que a devolução foi feita. */
export function EstornosPendentes({ lista, aviso }: { lista: EstornoPendente[]; aviso: (m: { tipo: 'ok' | 'erro'; texto: string }) => void }) {
  async function conferir(e: EstornoPendente) {
    const onde = e.formaPagamento === 'dinheiro' ? 'devolvido em dinheiro' : 'feito na maquininha';
    if (!confirm(`Confirmar que o estorno do pedido #${e.numero} foi ${onde}?`)) return;
    try {
      await api(`/api/pedidos/${e.id}/estorno-conferido`, 'POST', {});
      aviso({ tipo: 'ok', texto: `Estorno do pedido #${e.numero} conferido.` });
    } catch (x) {
      aviso({ tipo: 'erro', texto: (x as Error).message });
    }
  }
  return (
    <div className="cartao" style={{ marginBottom: 14, borderColor: 'var(--vermelho)' }}>
      <header>
        <h2>⚠️ Estornos a confirmar ({lista.length})</h2>
        <span className="fraco">Autorizados no sistema; falta confirmar que o dinheiro voltou para o cliente</span>
      </header>
      <table className="tabela">
        <tbody>
          {lista.map((e) => (
            <tr key={e.id}>
              <td>
                <b>#{e.numero}</b> <span className="fraco">· {dataBr(e.data)}</span>
                <div className="fraco">{e.motivo}</div>
              </td>
              <td className="direita num">{reais(e.totalCentavos - e.itensCanceladosCentavos)}</td>
              <td>{nomeForma(e.formaPagamento)}</td>
              <td className="fraco">autorizado por {e.autorizadoPor || '—'}</td>
              <td>
                <button className="btn pequeno sucesso" onClick={() => conferir(e)}>
                  {e.formaPagamento === 'dinheiro' ? '✓ Devolvido em dinheiro' : '✓ Estorno feito na maquininha'}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
