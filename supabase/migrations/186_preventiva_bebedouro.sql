-- ==================================================================
-- 186 - PREVENTIVA DO BEBEDOURO: limpeza mensal + troca do filtro
-- Execute no Supabase do App Colaborador: SQL Editor > New query > Run
-- ==================================================================
-- Pedido do dono (10/12/2026): dentro da Manutencao, a preventiva do
-- bebedouro. Dois ciclos para o MESMO aparelho:
--
--   - Limpeza do bebedouro: checklist, a cada 30 dias.
--   - Troca do filtro: a cada 90 dias, com FOTO OBRIGATORIA do filtro
--     novo, a DATA da troca (dela sai a proxima), QUEM fez e ASSINATURA.
--
-- O que o motor da Preventiva (174/178) ganha, e que serve para qualquer
-- modelo futuro:
--
--   1) equipamentos_de: o modelo usa os aparelhos de OUTRO modelo. Os
--      bebedouros sao cadastrados uma vez so (na Limpeza) e a Troca do
--      filtro usa os mesmos -- sem cadastrar BEB-01 duas vezes.
--   2) pede_realizacao: o formulario pede a data em que foi feito e quem
--      fez (pode ser um tecnico de fora). O prazo da proxima conta dessa
--      data, nao do dia em que se lancou no app.
--   3) pede_assinatura: assinatura desenhada no celular (a mesma do Check
--      da Frota), guardada no bucket `manutencao`.
--   4) foto_obrigatoria no item: sem a foto, nao finaliza.

-- ------------------------------------------------------------------
-- 1) COLUNAS NOVAS
-- ------------------------------------------------------------------
alter table public.manut_prev_modelos
  add column if not exists equipamentos_de uuid references public.manut_prev_modelos(id) on delete set null,
  add column if not exists pede_realizacao boolean not null default false,
  add column if not exists pede_assinatura boolean not null default false,
  -- A palavra da realizacao: 'troca' -> "Data da troca", "Quem fez a troca",
  -- "Proxima troca". Nulo = "realizacao".
  add column if not exists rotulo_realizacao text check (rotulo_realizacao is null or char_length(rotulo_realizacao) <= 30);

alter table public.manut_prev_itens
  add column if not exists foto_obrigatoria boolean not null default false;

alter table public.manut_prev_execucoes
  add column if not exists realizada_em date,
  add column if not exists realizada_por_nome text check (realizada_por_nome is null or char_length(realizada_por_nome) <= 80),
  add column if not exists assinatura_caminho text;

-- ------------------------------------------------------------------
-- 2) OS DOIS MODELOS, nas duas revendas
-- ------------------------------------------------------------------
insert into public.manut_prev_modelos
  (revenda_id, nome, equipamento, emoji, periodicidade_dias, ordem, usa_equipamentos, descricao)
select r.id, 'Limpeza do Bebedouro', 'Limpeza do bebedouro', E'🚰', 30, 4, true,
       'Gabinete, torneiras, cuba, reservatório, vazamento e água.'
from public.revendas r
on conflict (revenda_id, nome) do nothing;

insert into public.manut_prev_modelos
  (revenda_id, nome, equipamento, emoji, periodicidade_dias, ordem, usa_equipamentos, descricao,
   pede_realizacao, pede_assinatura, rotulo_realizacao)
select r.id, 'Troca do Filtro do Bebedouro', 'Filtro do bebedouro', E'💧', 90, 5, true,
       'Troca do filtro a cada 3 meses: foto do filtro novo, data, quem trocou e assinatura.',
       true, true, 'troca'
from public.revendas r
on conflict (revenda_id, nome) do nothing;

-- A troca usa os bebedouros cadastrados na Limpeza.
update public.manut_prev_modelos t
   set equipamentos_de = l.id
  from public.manut_prev_modelos l
 where t.nome = 'Troca do Filtro do Bebedouro'
   and l.nome = 'Limpeza do Bebedouro'
   and l.revenda_id = t.revenda_id
   and t.equipamentos_de is null;

-- ------------------------------------------------------------------
-- 3) ITENS DA LIMPEZA (mensal)
-- ------------------------------------------------------------------
insert into public.manut_prev_itens
  (modelo_id, revenda_id, ordem, bloco, pergunta, ajuda, tipo, opcoes, unidade, casas_decimais,
   obrigatorio, aceita_foto, alerta_valores, minimo, maximo)
select m.id, m.revenda_id, i.ordem, i.bloco, i.pergunta, i.ajuda, i.tipo, i.opcoes, i.unidade, i.casas,
       i.obrig, i.foto, i.alerta, i.minimo, i.maximo
from public.manut_prev_modelos m
cross join (values
  (1, 'Limpeza', 'Gabinete por fora limpo, sem poeira, mancha ou ferrugem?', null::text,
   'sim_nao', '{}'::text[], null::text, 0, true, true, '{false}'::text[], null::numeric, null::numeric),
  (2, 'Limpeza', 'Torneiras e protetor da boca higienizados?', 'Pano limpo com álcool 70% em cada torneira.',
   'sim_nao', '{}', null, 0, true, true, '{false}', null, null),
  (3, 'Limpeza', 'Cuba e ralo limpos, sem limo e sem água parada?', null,
   'sim_nao', '{}', null, 0, true, true, '{false}', null, null),
  (4, 'Limpeza', 'Reservatório interno lavado com solução clorada e enxaguado?',
   'Desligue da tomada e feche o registro antes. Depois, deixe correr a água das torneiras.',
   'sim_nao', '{}', null, 0, true, true, '{false}', null, null),
  (5, 'Limpeza', 'Grade de trás (condensador) sem poeira acumulada?', null,
   'sim_nao', '{}', null, 0, true, false, '{false}', null, null),
  (6, 'Funcionamento', 'Temperatura da água gelada', 'Com termômetro, no copo. Deixe em branco se não tiver.',
   'numero', '{}', '°C', 1, false, false, '{}', null, 12),
  (7, 'Funcionamento', 'Água sem cheiro, gosto ou cor estranha?', null,
   'sim_nao', '{}', null, 0, true, false, '{false}', null, null),
  (8, 'Funcionamento', 'Sem vazamento nas torneiras, mangueiras e no ralo?', null,
   'sim_nao', '{}', null, 0, true, true, '{false}', null, null),
  (9, 'Funcionamento', 'Tomada, plugue e fio em bom estado, sem emenda nem aquecimento?', null,
   'sim_nao', '{}', null, 0, true, true, '{false}', null, null),
  (10, 'Fechamento', 'Como o bebedouro ficou?', null,
   'opcao', '{"Funcionando normal","Funcionando com restrição","Parado"}', null, 0, true, true,
   '{"Funcionando com restrição","Parado"}', null, null)
) as i(ordem, bloco, pergunta, ajuda, tipo, opcoes, unidade, casas, obrig, foto, alerta, minimo, maximo)
where m.nome = 'Limpeza do Bebedouro'
on conflict (modelo_id, ordem) do nothing;

-- ------------------------------------------------------------------
-- 4) ITENS DA TROCA DO FILTRO (trimestral)
-- ------------------------------------------------------------------
insert into public.manut_prev_itens
  (modelo_id, revenda_id, ordem, bloco, pergunta, ajuda, tipo, opcoes, unidade, casas_decimais,
   obrigatorio, aceita_foto, foto_obrigatoria, alerta_valores, minimo, maximo)
select m.id, m.revenda_id, i.ordem, i.bloco, i.pergunta, i.ajuda, i.tipo, i.opcoes, null, 0,
       i.obrig, i.foto, i.foto_obrig, i.alerta, null, null
from public.manut_prev_modelos m
cross join (values
  (1, 'Troca do filtro', 'Filtro velho retirado e filtro novo instalado?',
   'Foto obrigatória: o filtro novo no lugar, com a etiqueta à mostra.',
   'sim_nao', '{}'::text[], true, true, true, '{false}'::text[]),
  (2, 'Troca do filtro', 'Marca / modelo do filtro novo', null,
   'texto', '{}', false, false, false, '{}'),
  (3, 'Troca do filtro', 'Deixou correr a água das torneiras por 2 a 3 minutos depois da troca?',
   'Tira o pó de carvão do filtro novo antes de alguém beber.',
   'sim_nao', '{}', true, false, false, '{false}'),
  (4, 'Troca do filtro', 'Sem vazamento nas conexões do filtro?', null,
   'sim_nao', '{}', true, true, false, '{false}'),
  (5, 'Fechamento', 'Como o bebedouro ficou?', null,
   'opcao', '{"Funcionando normal","Funcionando com restrição","Parado"}', true, true, false,
   '{"Funcionando com restrição","Parado"}')
) as i(ordem, bloco, pergunta, ajuda, tipo, opcoes, obrig, foto, foto_obrig, alerta)
where m.nome = 'Troca do Filtro do Bebedouro'
on conflict (modelo_id, ordem) do nothing;

notify pgrst, 'reload schema';

select m.nome, r.nome as revenda, m.periodicidade_dias, m.equipamentos_de is not null as usa_aparelhos_da_limpeza,
       (select count(*) from public.manut_prev_itens i where i.modelo_id = m.id) as itens
from public.manut_prev_modelos m join public.revendas r on r.id = m.revenda_id
where m.nome in ('Limpeza do Bebedouro', 'Troca do Filtro do Bebedouro')
order by r.nome, m.ordem;
