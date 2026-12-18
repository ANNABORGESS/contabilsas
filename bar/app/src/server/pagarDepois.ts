// Mesas que podem mandar o pedido para a cozinha/bar e cobrar depois (ex.: evento na Mesa 1).
// Fica na tabela configuracoes, chave "pagar_depois": { mesas: [1] } (números; Balcão N = 1000 + N).
import { eq } from 'drizzle-orm';
import type { Db } from '@/db';
import { schema } from '@/db';

export async function mesasPagarDepois(db: Db): Promise<number[]> {
  const [r] = await db.select().from(schema.configuracoes).where(eq(schema.configuracoes.chave, 'pagar_depois'));
  const v = r?.valor as { mesas?: unknown } | undefined;
  return Array.isArray(v?.mesas) ? v.mesas.map(Number).filter((n) => Number.isInteger(n)) : [];
}
