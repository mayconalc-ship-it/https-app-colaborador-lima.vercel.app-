-- ==================================================================
-- 185 - GESTOR LOG: HISTORICO DE VERSOES DA BASE COMPARTILHADA
-- Execute no Supabase do App Colaborador: SQL Editor > New query > Run
-- Pode rodar mais de uma vez (nao duplica).
-- ==================================================================
-- Pedido do dono (02/12/2026, analise do Gestor LOG): ate aqui cada
-- gravacao de uma chave (pedidos:BAR, frota:SF...) apagava o arquivo da
-- versao anterior no bucket gestor-log. Um relatorio errado importado
-- sobrescrevia a base de todos sem volta.
--
-- Agora o arquivo anterior fica guardado e esta tabela lista as versoes
-- de cada chave (quem gravou e quando). A rota /api/gestor-log poda
-- sozinha: fica tudo dos ultimos 7 dias, no minimo as 10 ultimas e no
-- maximo 60 por chave. "Restaurar" (aba Atualizar > Versoes) copia uma
-- versao antiga como versao nova -- a de antes continua guardada.
--
-- A mesma tabela da a "versao de partida" para juntar gravacoes feitas
-- ao mesmo tempo por duas pessoas (o programa baixa a versao em que as
-- duas partiram e junta o que cada uma mudou).
--
-- Sem politica de RLS de proposito, como a gestor_log_dados: so as rotas
-- do app (chave de servico) leem e gravam.
--
-- Rodar ANTES do push. Se o codigo novo subir antes desta migration, a
-- gravacao continua funcionando como antes (apaga a versao anterior).

create table if not exists public.gestor_log_versoes (
  chave               text not null,
  versao              bigint not null,
  caminho             text not null,
  tamanho             integer,
  atualizado_em       timestamptz not null default now(),
  atualizado_por      uuid references public.profiles(id) on delete set null,
  atualizado_por_nome text,
  restaurada_de       bigint,
  primary key (chave, versao)
);

alter table public.gestor_log_versoes enable row level security;

-- a versao atual de cada chave entra no historico (sem ela, a primeira
-- gravacao depois desta migration nao teria a "versao de partida")
insert into public.gestor_log_versoes (chave, versao, caminho, tamanho, atualizado_em, atualizado_por, atualizado_por_nome)
select chave, versao, caminho, tamanho, atualizado_em, atualizado_por, atualizado_por_nome
from public.gestor_log_dados
on conflict (chave, versao) do nothing;

notify pgrst, 'reload schema';

-- Conferencia: uma linha por chave da base (a versao atual de cada uma).
select 'versoes no historico' as item, count(*)::text as valor from public.gestor_log_versoes
union all
select 'chaves na base', count(*)::text from public.gestor_log_dados;
