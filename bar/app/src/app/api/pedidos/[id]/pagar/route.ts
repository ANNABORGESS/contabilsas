import { param, rota } from '@/server/http';
import { pagarPedido } from '@/server/pedidos';

/** Cobra um pedido que foi enviado para a cozinha/bar sem pagamento. */
export const POST = rota(['garcom'], async ({ db, u, req, corpo }) => pagarPedido(db, u, param(req, 1), corpo as never));
