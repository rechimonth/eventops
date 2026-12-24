-- 0018_budget_tax_rate_fraction.sql
-- Canonical tax_rate is a fraction: 0.21 = 21%, 0.105 = 10.5%.
-- Older clients/rows persisted percentages (21, 10.5). Normalize them once
-- and make the DB default match the UI, repository and calculation engine.

do $$
begin
  if exists (
    select 1 from public.budget_items
    where tax_rate < 0 or tax_rate > 100
  ) then
    raise exception 'budget_items.tax_rate contains values outside 0..100; reconcile manually before migration 0018';
  end if;
end $$;

-- Remove either the schema-level check (fresh installs) or the named
-- migration check before converting historical percentage values.
alter table public.budget_items
  drop constraint if exists budget_items_tax_rate_check;
alter table public.budget_items
  drop constraint if exists budget_items_tax_rate_fraction_check;

-- Widen precision BEFORE updating: assigning 10.5/100 into the historical
-- numeric(5,2) column would round 0.105 to 0.11 and silently charge 11%.
alter table public.budget_items
  alter column tax_rate type numeric(7,4)
  using tax_rate::numeric(7,4);

update public.budget_items
   set tax_rate = case
     when tax_rate is null then 0.2100
     when tax_rate > 1 then tax_rate / 100
     else tax_rate
   end;

alter table public.budget_items
  alter column tax_rate type numeric(5,4)
  using tax_rate::numeric(5,4);

alter table public.budget_items
  alter column tax_rate set default 0.2100,
  alter column tax_rate set not null;

alter table public.budget_items
  drop constraint if exists budget_items_tax_rate_fraction_check;

alter table public.budget_items
  add constraint budget_items_tax_rate_fraction_check
  check (tax_rate between 0 and 1);
