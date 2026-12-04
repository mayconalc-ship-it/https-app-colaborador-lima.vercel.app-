import { createHmac, createHash, timingSafeEqual } from "node:crypto";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { createAdminClient } from "@/lib/supabase/admin";
import { cpfParaEmail, somenteDigitos } from "@/lib/auth-helpers";
import { ehOwner } from "@/lib/acessos";

/**
 * Login da aba Vales do Gestor LOG (03/12/2026, pedido do dono: Controle, Sup. Armazém e Coord. DU lançam na aba e é
 * preciso saber QUEM lançou, mesmo quando o Gestor LOG está aberto no computador de outra pessoa).
 *
 * Mesmo CPF e senha do App Colaborador. A senha é conferida no Supabase com um cliente que não guarda sessão (não mexe
 * no login do app de ninguém) e NUNCA é guardada. Em troca vem um "passe" assinado pelo servidor (HMAC) com o id e o
 * nome da pessoa e a validade; o Gestor LOG guarda o passe (30 dias se "lembrar neste computador") e o confere aqui a
 * cada abertura da aba.
 */
const VALIDADE_MS = 30 * 24 * 60 * 60 * 1000;

function segredo(): Buffer {
  const base = process.env.GESTOR_LOG_VALES_SEGREDO || process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  if (!base) throw new Error("Servidor sem segredo para o login da aba Vales.");
  return createHash("sha256").update("gestor-log-vales|" + base).digest();
}
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");
const assinar = (corpo: string) => createHmac("sha256", segredo()).update(corpo).digest("base64url");

export type PasseVales = { pid: string; nome: string; exp: number };

function emitir(pid: string, nome: string): { passe: string } & PasseVales {
  const dados: PasseVales = { pid, nome, exp: Date.now() + VALIDADE_MS };
  const corpo = b64(JSON.stringify(dados));
  return { passe: corpo + "." + assinar(corpo), ...dados };
}

export function conferirPasse(passe: unknown): PasseVales | null {
  if (typeof passe !== "string" || passe.length > 2000) return null;
  const [corpo, ass] = passe.split(".");
  if (!corpo || !ass) return null;
  const certo = Buffer.from(assinar(corpo)), veio = Buffer.from(ass);
  if (certo.length !== veio.length || !timingSafeEqual(certo, veio)) return null;
  try {
    const d = JSON.parse(Buffer.from(corpo, "base64url").toString("utf8")) as PasseVales;
    if (typeof d.pid !== "string" || typeof d.nome !== "string" || !(d.exp > Date.now())) return null;
    return d;
  } catch {
    return null;
  }
}

/**
 * GOD da aba Vales (04/12/2026, pedido do dono: tratativa fechada só reabre com autorização do GOD). O dono do app é o GOD;
 * conferido no cadastro a cada login e a cada abertura da aba (não fica gravado no passe: muda na hora se o papel mudar).
 */
export async function ehGodVales(pid: string): Promise<boolean> {
  const { data } = await createAdminClient().from("profiles").select("role").eq("id", pid).maybeSingle();
  return ehOwner(data?.role ?? undefined);
}

export async function entrarVales(cpf: unknown, senha: unknown): Promise<({ passe: string; god: boolean } & PasseVales) | { erro: string }> {
  const doc = somenteDigitos(String(cpf ?? ""));
  if (doc.length !== 11 || typeof senha !== "string" || !senha) return { erro: "Informe o CPF (11 números) e a senha do App Colaborador." };
  const cli = createSupabaseClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { data, error } = await cli.auth.signInWithPassword({ email: cpfParaEmail(doc), password: senha });
  if (error || !data.user) return { erro: "CPF ou senha não conferem (é o mesmo login do App Colaborador)." };
  const { data: perfil } = await createAdminClient().from("profiles").select("id, nome, role").eq("id", data.user.id).maybeSingle();
  if (!perfil?.nome) return { erro: "Login sem cadastro no App Colaborador." };
  return { ...emitir(perfil.id, perfil.nome), god: ehOwner(perfil.role ?? undefined) };
}
