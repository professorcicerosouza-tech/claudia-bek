-- Migracao: webhook do Tally
-- Rode no Supabase: SQL Editor > New query > cole tudo > Run.
-- Pode rodar mais de uma vez.

alter table public.lancamentos
  add column if not exists submissao_tally text;

-- Restricao UNIQUE "inteira" (sem WHERE). O upsert da API usa
-- ON CONFLICT (submissao_tally), que so funciona com indice unico sem condicao.
-- Varios NULL continuam permitidos: lancamentos feitos fora do Tally nao conflitam.
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'lancamentos_submissao_tally_key'
      and conrelid = 'public.lancamentos'::regclass
  ) then
    alter table public.lancamentos
      add constraint lancamentos_submissao_tally_key unique (submissao_tally);
  end if;
end $$;
