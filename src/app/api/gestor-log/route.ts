import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  avisarAoVivo,
  BUCKET_GESTOR_LOG,
  chaveDaPessoa,
  chaveValida,
  contextoGestorLog,
  pastaDaChave,
  REVENDA_DO_CODIGO,
} from "@/lib/gestor-log-server";
import { FrotaCheckNaoInstalado, painelFrota } from "@/lib/frota-check-server";
import { hojeIso } from "@/lib/pesquisa";
import { conferirPasse, ehGodVales, entrarVales } from "@/lib/gestor-log-vales-login";

export const dynamic = "force-dynamic";

/**
 * A base compartilhada do Gestor LOG online (migration 182). Quem chama é
 * o app-nuvem.js de dentro do Gestor LOG, aberto em /gestor-log.
 *
 * Os arquivos não passam por aqui: a rota só entrega links assinados e o
 * navegador sobe/baixa direto do Storage. A base de uma revenda passa de
 * 4,5 MB sem compactar, e esse é o teto do corpo de uma rota na Vercel.
 *
 *   manifesto  chaves, versões e quem atualizou (só das revendas da pessoa)
 *   baixar     links de leitura das chaves pedidas (5 min)
 *   subir      link de envio de uma versão nova (precisa de "editar")
 *   confirmar  a versão enviada passa a valer; a anterior fica no histórico
 *   apagar     tira a chave da base (descartar a base de uma revenda)
 *   historico  versões guardadas das chaves da pessoa (migration 185)
 *   versaoLink link de leitura de uma versão guardada (a "de partida" para juntar gravações)
 *   restaurar  uma versão guardada volta a valer, como versão nova
 *
 * Gravação ao mesmo tempo (02/12/2026): o programa manda em "base" a versão de que partiu. Se outra pessoa
 * gravou no meio, a gravação é recusada com { conflito } e o programa junta as duas alterações e manda de novo.
 * Programa aberto antes desta mudança (sem "base"): desde 05/12 não grava mais; recebe o pedido de recarregar a página.
 */
type Pedido = {
  acao?: string;
  chave?: unknown;
  chaves?: unknown;
  gz?: unknown;
  caminho?: unknown;
  versao?: unknown;
  tamanho?: unknown;
  vers?: unknown;
  rev?: unknown;
  nome?: unknown;
  base?: unknown;
  cpf?: unknown;
  senha?: unknown;
  passe?: unknown;
};

/** Pasta dos arquivos da Frota no bucket do Gestor LOG (fora das pastas das chaves). */
const PASTA_ANEXOS_FROTA = "frota-anexos";

const erro = (msg: string, status = 400) => NextResponse.json({ erro: msg }, { status });

type Admin = ReturnType<typeof createAdminClient>;
type Storage = ReturnType<Admin["storage"]["from"]>;

/**
 * Histórico de versões (migration 185). Fica tudo dos últimos 7 dias, no mínimo as 10 últimas e no máximo 60 de
 * cada chave. Sem a tabela (migration ainda não rodada), a gravação segue como antes: apaga a versão anterior.
 */
const VERSOES = "gestor_log_versoes";
const VERSOES_MIN = 10;
const VERSOES_MAX = 60;
const VERSOES_DIAS = 7;
const semTabela = (e: { code?: string; message?: string } | null) =>
  !!e && (e.code === "42P01" || e.code === "PGRST205" || /gestor_log_versoes/.test(e.message ?? ""));

/** Guarda a versão no histórico. false = sem a tabela (quem chama apaga a anterior, como antes). */
async function guardarVersao(
  admin: Admin,
  linha: { chave: string; versao: number; caminho: string; tamanho: number | null; atualizado_em: string; atualizado_por: string; atualizado_por_nome: string; restaurada_de?: number | null },
) {
  const { error } = await admin.from(VERSOES).upsert(linha);
  if (error) {
    if (!semTabela(error)) console.error("gestor-log: histórico de versões", error.message);
    return false;
  }
  return true;
}

/** Poda o histórico da chave (os arquivos que saem são apagados do Storage). Nunca toca a versão atual. */
async function podarVersoes(admin: Admin, storage: Storage, chave: string, atual: string) {
  const { data, error } = await admin
    .from(VERSOES)
    .select("versao, caminho, atualizado_em")
    .eq("chave", chave)
    .order("versao", { ascending: false });
  if (error || !data) return;
  const limite = Date.now() - VERSOES_DIAS * 86_400_000;
  const sair = data.filter(
    (x, i) => x.caminho !== atual && (i >= VERSOES_MAX || (i >= VERSOES_MIN && Date.parse(x.atualizado_em) < limite)),
  );
  if (!sair.length) return;
  await storage.remove(sair.map((x) => x.caminho));
  await admin.from(VERSOES).delete().eq("chave", chave).in("versao", sair.map((x) => Number(x.versao)));
}

export async function POST(request: Request) {
  const ctx = await contextoGestorLog();
  if (!ctx) return erro("Sem acesso ao Gestor LOG.", 403);

  let p: Pedido;
  try {
    p = (await request.json()) as Pedido;
  } catch {
    return erro("Pedido inválido.");
  }

  const admin = createAdminClient();
  const storage = admin.storage.from(BUCKET_GESTOR_LOG);

  // Check da Frota (25/11/2026, migration 184): o farol do bimestre de cada
  // revenda da pessoa, para a aba Frota > Check bimestral. Só leitura.
  // aba Vales (03/12/2026): login próprio com o CPF e a senha do app, para cada lançamento levar quem fez (ver gestor-log-vales-login.ts)
  if (p.acao === "valesEntrar") {
    const r = await entrarVales(p.cpf, p.senha);
    if ("erro" in r) return erro(r.erro, 400);   // 401 o Gestor LOG lê como "sessão do app expirou"
    return NextResponse.json(r, { headers: { "cache-control": "no-store" } });
  }
  if (p.acao === "valesQuem") {
    const d = conferirPasse(p.passe);
    if (!d) return erro("Login da aba Vales vencido. Entre de novo.", 400);
    return NextResponse.json({ ...d, god: await ehGodVales(d.pid) }, { headers: { "cache-control": "no-store" } });
  }

  if (p.acao === "checkFrota") {
    const saida: Record<string, unknown> = {};
    for (const codigo of ctx.revendas) {
      const id = REVENDA_DO_CODIGO[codigo];
      if (!id) continue;
      try {
        saida[codigo] = await painelFrota(id, hojeIso(), admin);
      } catch (e) {
        if (e instanceof FrotaCheckNaoInstalado) return erro("O Check da Frota ainda não foi instalado no app (migration 184).", 503);
        throw e;
      }
    }
    return NextResponse.json({ revendas: saida, em: new Date().toISOString() }, { headers: { "cache-control": "private, no-store" } });
  }

  // Arquivos das tratativas da Frota (26/11/2026): documento novo, certificado do
  // cronotacógrafo. O navegador sobe direto para o Storage com o link assinado;
  // a base 'frota:<rev>' guarda só o caminho. Abrir = link de leitura de 5 min.
  if (p.acao === "frotaAnexo") {
    if (!ctx.podeEditar) return erro("Seu acesso ao Gestor LOG é só de leitura.", 403);
    const rev = typeof p.rev === "string" ? p.rev : "";
    if (!ctx.revendas.has(rev)) return erro("Revenda que não é a sua.", 403);
    const nome = typeof p.nome === "string" ? p.nome : "";
    const ext = (nome.match(/\.(pdf|jpe?g|png|webp|hei[cf])$/i)?.[1] ?? "").toLowerCase();
    if (!ext) return erro("Envie PDF ou foto (JPG, PNG).");
    if (!(Number(p.tamanho) > 0) || Number(p.tamanho) > 15 * 1048576) return erro("Arquivo vazio ou maior que 15 MB.");
    const caminho = `${PASTA_ANEXOS_FROTA}/${rev}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const { data, error } = await storage.createSignedUploadUrl(caminho);
    if (error || !data) return erro(error?.message ?? "Não foi possível preparar o envio.", 500);
    return NextResponse.json({ url: data.signedUrl, caminho });
  }
  if (p.acao === "frotaAnexoLink") {
    const caminho = typeof p.caminho === "string" ? p.caminho : "";
    const m = caminho.match(new RegExp(`^${PASTA_ANEXOS_FROTA}/(SF|BAR)/\\d{13}-[a-z0-9]{1,8}\\.(pdf|jpe?g|png|webp|hei[cf])$`));
    if (!m) return erro("Arquivo inválido.");
    if (!ctx.revendas.has(m[1])) return erro("Arquivo de uma revenda que não é a sua.", 403);
    const { data, error } = await storage.createSignedUrl(caminho, 300);
    if (error || !data) return erro(error?.message ?? "Arquivo não encontrado.", 404);
    return NextResponse.json({ url: data.signedUrl }, { headers: { "cache-control": "private, no-store" } });
  }

  if (p.acao === "manifesto") {
    const { data, error } = await admin
      .from("gestor_log_dados")
      .select("chave, versao, caminho, tamanho, atualizado_em, atualizado_por_nome");
    if (error) return erro(error.message, 500);
    const chaves = (data ?? [])
      .filter((x) => chaveDaPessoa(ctx, x.chave))
      .map((x) => ({
        chave: x.chave,
        versao: Number(x.versao),
        caminho: x.caminho,
        tamanho: x.tamanho,
        em: x.atualizado_em,
        por: x.atualizado_por_nome,
      }));
    // velocidade (25/11/2026): com as versões que o navegador já tem (vers), devolve junto os links do que mudou -- a
    // abertura faz uma ida ao servidor em vez de duas ("baixar" segue para o programa aberto em versão antiga)
    if (p.vers && typeof p.vers === "object" && !Array.isArray(p.vers)) {
      const tem = p.vers as Record<string, unknown>;
      const trocar = chaves.filter((x) => tem[x.chave] !== x.versao);
      const urls: Record<string, string> = {};
      if (trocar.length) {
        const { data: links, error: e2 } = await storage.createSignedUrls(
          trocar.map((x) => x.caminho),
          300,
        );
        if (e2) return erro(e2.message, 500);
        const porCaminho = new Map((links ?? []).map((l) => [l.path, l.signedUrl]));
        for (const x of trocar) {
          const u = porCaminho.get(x.caminho);
          if (u) urls[x.chave] = u;
        }
      }
      return NextResponse.json({ chaves, podeEditar: ctx.podeEditar, urls });
    }
    return NextResponse.json({ chaves, podeEditar: ctx.podeEditar });
  }

  if (p.acao === "baixar") {
    const pedidas = Array.isArray(p.chaves) ? p.chaves.filter(chaveValida) : [];
    const minhas = pedidas.filter((c) => chaveDaPessoa(ctx, c));
    if (!minhas.length) return NextResponse.json({ urls: {} });
    const { data, error } = await admin
      .from("gestor_log_dados")
      .select("chave, caminho")
      .in("chave", minhas);
    if (error) return erro(error.message, 500);
    const linhas = data ?? [];
    if (!linhas.length) return NextResponse.json({ urls: {} });
    const { data: links, error: e2 } = await storage.createSignedUrls(
      linhas.map((x) => x.caminho),
      300,
    );
    if (e2) return erro(e2.message, 500);
    const porCaminho = new Map((links ?? []).map((l) => [l.path, l.signedUrl]));
    const urls: Record<string, string> = {};
    for (const x of linhas) {
      const u = porCaminho.get(x.caminho);
      if (u) urls[x.chave] = u;
    }
    return NextResponse.json({ urls });
  }

  // caixa de entrada do carteiro (migration 183): só quem grava processa
  if (p.acao === "entrada") {
    const { data: ultimo } = await admin
      .from("gestor_log_entrada")
      .select("recebido_em")
      .order("recebido_em", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!ctx.podeEditar) return NextResponse.json({ itens: [], ultimo: ultimo?.recebido_em ?? null });
    const { data, error } = await admin
      .from("gestor_log_entrada")
      .select("id, rev, nome, caminho, tamanho, modificado, recebido_em")
      .is("processado_em", null)
      .order("recebido_em");
    if (error) return erro(error.message, 500);
    const minhas = (data ?? []).filter((x) => ctx.revendas.has(x.rev));
    let links: { path: string | null; signedUrl: string | null }[] = [];
    if (minhas.length) {
      const r = await storage.createSignedUrls(minhas.map((x) => x.caminho), 600);
      if (r.error) return erro(r.error.message, 500);
      links = r.data ?? [];
    }
    const porCaminho = new Map(links.map((l) => [l.path, l.signedUrl]));
    const itens = minhas.map((x) => ({
      id: x.id,
      rev: x.rev,
      nome: x.nome,
      tamanho: x.tamanho,
      modificado: x.modificado,
      recebido: x.recebido_em,
      gz: x.caminho.endsWith(".gz"),
      dispo: x.caminho.includes("/dispo/"),
      otif: x.caminho.includes("/otif/"),
      estoque: x.caminho.includes("/estoque/"),
      frota: x.caminho.includes("/frota/"),
      url: porCaminho.get(x.caminho) ?? null,
    }));
    return NextResponse.json({ itens, ultimo: ultimo?.recebido_em ?? null });
  }

  // 15/12/2026: os abertos leem a caixa quando chega arquivo de robô (aviso "entrada" do Realtime). Para dois navegadores não
  // lerem o mesmo arquivo, cada um reserva antes: a reserva vale 5 min ("pegando:<ms>:<nome>" em processado_por_nome, ainda
  // sem processado_em) e quem chega depois não leva. Travou no meio? Em 5 min outro pode pegar.
  if (p.acao === "entradaPegar") {
    if (!ctx.podeEditar) return erro("Sem permissão para gravar.", 403);
    const ids = Array.isArray(p.chaves) ? p.chaves.map(Number).filter(Number.isFinite) : [];
    if (!ids.length) return NextResponse.json({ pegos: [] });
    const agora = Date.now(), corte = "pegando:" + String(agora - 5 * 60 * 1000);
    const { data, error } = await admin
      .from("gestor_log_entrada")
      .update({ processado_por_nome: `pegando:${agora}:${ctx.nome}` })
      .in("id", ids)
      .in("rev", [...ctx.revendas])
      .is("processado_em", null)
      .or(`processado_por_nome.is.null,processado_por_nome.lt."${corte}"`)
      .select("id");
    if (error) return erro(error.message, 500);
    return NextResponse.json({ pegos: (data ?? []).map((x) => x.id) });
  }

  if (p.acao === "entradaFeita") {
    if (!ctx.podeEditar) return erro("Sem permissão para gravar.", 403);
    const ids = Array.isArray(p.chaves) ? p.chaves.map(Number).filter(Number.isFinite) : [];
    if (!ids.length) return NextResponse.json({ ok: true });
    const { data } = await admin
      .from("gestor_log_entrada")
      .select("id, rev, caminho")
      .in("id", ids)
      .is("processado_em", null);
    const feitas = (data ?? []).filter((x) => ctx.revendas.has(x.rev));
    if (feitas.length) {
      const { error } = await admin
        .from("gestor_log_entrada")
        .update({ processado_em: new Date().toISOString(), processado_por_nome: ctx.nome })
        .in("id", feitas.map((x) => x.id));
      if (error) return erro(error.message, 500);
      await storage.remove(feitas.map((x) => x.caminho));
    }
    return NextResponse.json({ ok: true, feitas: feitas.length });
  }

  // versões guardadas das chaves da pessoa (aba Atualizar > Versões). A senha fica de fora.
  if (p.acao === "historico") {
    const { data, error } = await admin
      .from(VERSOES)
      .select("chave, versao, tamanho, atualizado_em, atualizado_por_nome, restaurada_de")
      .order("versao", { ascending: false })
      .limit(5000);
    if (error) {
      if (semTabela(error)) return erro("O histórico de versões ainda não foi instalado no app (migration 185).", 503);
      return erro(error.message, 500);
    }
    const versoes = (data ?? [])
      .filter((x) => x.chave !== "senha" && chaveValida(x.chave) && chaveDaPessoa(ctx, x.chave))
      .map((x) => ({
        chave: x.chave,
        versao: Number(x.versao),
        tamanho: x.tamanho,
        em: x.atualizado_em,
        por: x.atualizado_por_nome,
        de: x.restaurada_de == null ? null : Number(x.restaurada_de),
      }));
    return NextResponse.json({ versoes, podeEditar: ctx.podeEditar }, { headers: { "cache-control": "private, no-store" } });
  }

  // link de leitura de uma versão guardada: a "de partida" para juntar duas gravações feitas ao mesmo tempo
  if (p.acao === "versaoLink") {
    if (!chaveValida(p.chave) || !chaveDaPessoa(ctx, p.chave)) return erro("Chave inválida.", 403);
    const versao = Number(p.versao);
    if (!Number.isFinite(versao) || versao <= 0) return erro("Versão inválida.");
    const { data } = await admin.from(VERSOES).select("caminho").eq("chave", p.chave).eq("versao", versao).maybeSingle();
    if (!data) return NextResponse.json({ url: null });
    const { data: link } = await storage.createSignedUrl(data.caminho, 300);
    return NextResponse.json({ url: link?.signedUrl ?? null, gz: data.caminho.endsWith(".gz") }, { headers: { "cache-control": "private, no-store" } });
  }

  // daqui para baixo grava: precisa de "editar" e de ser da revenda da chave
  if (!ctx.podeEditar) return erro("Você só pode consultar o Gestor LOG (sem permissão para gravar).", 403);
  if (!chaveValida(p.chave)) return erro("Chave inválida.");
  const chave = p.chave;
  if (!chaveDaPessoa(ctx, chave)) return erro("Esta base é de uma revenda que não é a sua.", 403);
  // senha de alteração do Gestor LOG: só o dono do app cria, troca ou tira (pedido 27/11/2026)
  if (chave === "senha" && !ctx.dono) return erro("Só o dono do app pode criar, trocar ou tirar a senha.", 403);
  const pasta = pastaDaChave(chave);

  // versão de que o programa partiu (undefined = programa aberto antes de 02/12, sem a conferência)
  const base = p.base === undefined ? undefined : Number(p.base) || 0;
  const conflito = (agora: { versao: unknown; atualizado_por_nome?: string | null; atualizado_em?: string | null } | null) =>
    NextResponse.json({
      conflito: true,
      versao: agora ? Number(agora.versao) : 0,
      por: agora?.atualizado_por_nome ?? null,
      em: agora?.atualizado_em ?? null,
    });

  if (p.acao === "subir") {
    // 05/12/2026: aba aberta antes de 02/12 (sem a versão de partida) gravava a base inteira por cima do que outra pessoa
    // tinha acabado de gravar (a TOOS do Estoque voltou 3 dias). Agora ela precisa recarregar para gravar.
    if (base === undefined) {
      return erro("Este Gestor LOG foi aberto antes de uma atualização do programa. Recarregue a página (F5) e grave de novo.", 409);
    }
    // outra pessoa já gravou depois da versão de que o programa partiu: avisa antes de subir o arquivo
    {
      const { data: atual } = await admin
        .from("gestor_log_dados")
        .select("versao, atualizado_por_nome, atualizado_em")
        .eq("chave", chave)
        .maybeSingle();
      if (atual && Number(atual.versao) !== base) return conflito(atual);
    }
    const versao = Date.now();
    const caminho = `${pasta}/${versao}.json${p.gz === false ? "" : ".gz"}`;
    const { data, error } = await storage.createSignedUploadUrl(caminho);
    if (error || !data) return erro(error?.message ?? "Não foi possível preparar o envio.", 500);
    return NextResponse.json({ url: data.signedUrl, caminho, versao });
  }

  if (p.acao === "confirmar") {
    const caminho = typeof p.caminho === "string" ? p.caminho : "";
    const versao = Number(p.versao);
    // o caminho tem de ser o que "subir" entregou para esta chave
    if (!new RegExp(`^${pasta.replace("/", "\\/")}\\/\\d{13}\\.json(\\.gz)?$`).test(caminho) || !Number.isFinite(versao)) {
      return erro("Envio inválido.");
    }
    const { data: existe } = await storage.exists(caminho);
    if (!existe) return erro("O arquivo não chegou ao servidor. Tente de novo.", 409);

    const { data: atual } = await admin
      .from("gestor_log_dados")
      .select("versao, caminho, atualizado_por_nome, atualizado_em")
      .eq("chave", chave)
      .maybeSingle();
    const tamanho = Number.isFinite(Number(p.tamanho)) ? Math.round(Number(p.tamanho)) : null;
    const linha = {
      chave,
      versao,
      caminho,
      tamanho,
      atualizado_em: new Date().toISOString(),
      atualizado_por: ctx.perfilId,
      atualizado_por_nome: ctx.nome,
    };
    if (base === undefined) {
      // programa antigo: duas pessoas gravando a mesma chave, vale a mais nova e a outra é descartada
      if (atual && Number(atual.versao) > versao) {
        await storage.remove([caminho]);
        return NextResponse.json({ versao: Number(atual.versao), descartada: true });
      }
      const { error } = await admin.from("gestor_log_dados").upsert(linha);
      if (error) return erro(error.message, 500);
    } else {
      // só grava se a versão atual ainda é a de que o programa partiu. A troca é condicional no próprio banco
      // (update ... where versao = base), então duas gravações no mesmo instante não passam as duas.
      let gravou = false;
      if (atual && Number(atual.versao) === base) {
        const { data: feito, error } = await admin
          .from("gestor_log_dados")
          .update(linha)
          .eq("chave", chave)
          .eq("versao", base)
          .select("chave");
        if (error) return erro(error.message, 500);
        gravou = !!feito?.length;
      } else if (!atual) {
        // chave nova (ou apagada no servidor): a primeira gravação vale; duas ao mesmo tempo, a segunda dá conflito
        const { error } = await admin.from("gestor_log_dados").insert(linha);
        if (error && error.code !== "23505") return erro(error.message, 500);
        gravou = !error;
      }
      if (!gravou) {
        await storage.remove([caminho]);
        const { data: agora } = await admin
          .from("gestor_log_dados")
          .select("versao, atualizado_por_nome, atualizado_em")
          .eq("chave", chave)
          .maybeSingle();
        return conflito(agora);
      }
    }
    // a versão anterior fica no histórico (migration 185); sem a tabela, é apagada como antes
    const guardou = await guardarVersao(admin, linha);
    if (guardou) await podarVersoes(admin, storage, chave, caminho);
    else if (atual && atual.caminho !== caminho) await storage.remove([atual.caminho]);
    await avisarAoVivo(chave, versao);   // os abertos trocam na hora (10/12)
    return NextResponse.json({ versao });
  }

  // uma versão guardada volta a valer: o arquivo é copiado como versão nova (a de agora continua no histórico)
  if (p.acao === "restaurar") {
    if (chave === "senha") return erro("A senha não tem histórico.");
    const de = Number(p.versao);
    if (!Number.isFinite(de) || de <= 0) return erro("Versão inválida.");
    const { data: antiga, error: e1 } = await admin
      .from(VERSOES)
      .select("caminho, tamanho")
      .eq("chave", chave)
      .eq("versao", de)
      .maybeSingle();
    if (e1) return erro(semTabela(e1) ? "O histórico de versões ainda não foi instalado no app (migration 185)." : e1.message, semTabela(e1) ? 503 : 500);
    if (!antiga) return erro("Esta versão não está mais guardada.", 404);
    const versao = Date.now();
    const caminho = `${pasta}/${versao}.json${antiga.caminho.endsWith(".gz") ? ".gz" : ""}`;
    const { error: e2 } = await storage.copy(antiga.caminho, caminho);
    if (e2) return erro("Não foi possível copiar a versão guardada: " + e2.message, 500);
    const linha = {
      chave,
      versao,
      caminho,
      tamanho: antiga.tamanho,
      atualizado_em: new Date().toISOString(),
      atualizado_por: ctx.perfilId,
      atualizado_por_nome: ctx.nome,
    };
    const { error: e3 } = await admin.from("gestor_log_dados").upsert(linha);
    if (e3) {
      await storage.remove([caminho]);
      return erro(e3.message, 500);
    }
    await guardarVersao(admin, { ...linha, restaurada_de: de });
    await podarVersoes(admin, storage, chave, caminho);
    await avisarAoVivo(chave, versao);
    return NextResponse.json({ versao });
  }

  if (p.acao === "apagar") {
    const { data: atual } = await admin
      .from("gestor_log_dados")
      .select("caminho")
      .eq("chave", chave)
      .maybeSingle();
    const { error } = await admin.from("gestor_log_dados").delete().eq("chave", chave);
    if (error) return erro(error.message, 500);
    // com o histórico, o arquivo fica guardado (dá para restaurar a base descartada por engano)
    if (atual) {
      const { data: guardada } = await admin.from(VERSOES).select("versao").eq("chave", chave).eq("caminho", atual.caminho).maybeSingle();
      if (!guardada) await storage.remove([atual.caminho]);
    }
    await avisarAoVivo(chave, null);
    return NextResponse.json({ ok: true });
  }

  return erro("Ação desconhecida.");
}
