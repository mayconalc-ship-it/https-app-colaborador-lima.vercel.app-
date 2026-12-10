import { temAcessoModulo } from "@/lib/require-admin";
import { getRevendaId } from "@/lib/revendas";
import { MODULO_PREVENTIVA, lerAssinaturaDaPreventiva } from "@/lib/manutencao-preventiva-server";
import { respostaDaFoto } from "@/lib/foto-privada-server";

export const dynamic = "force-dynamic";

/** A assinatura de uma preventiva (PNG), da revenda ativa -- a troca do filtro do bebedouro. */
export async function GET(_request: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return respostaDaFoto(null);

  const revendaId = await getRevendaId();
  if (!revendaId || !(await temAcessoModulo(MODULO_PREVENTIVA))) return new Response("Sem acesso.", { status: 403 });

  return respostaDaFoto(await lerAssinaturaDaPreventiva(id, revendaId));
}
