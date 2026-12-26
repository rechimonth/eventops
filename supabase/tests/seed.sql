-- Fixtures de dos inquilinos (A y B). Se ejecuta como superusuario: el bypass
-- de RLS es intencional y exclusivo del setup de pruebas.
--
-- A = 11111111-1111-1111-1111-111111111111
-- B = 22222222-2222-2222-2222-222222222222

insert into public.events (id, owner_id, name, event_date, mode, guest_count)
values
  ('a0000000-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111', 'A Boda',        '2027-01-01T18:00:00Z', 'zen',     10),
  ('a0000000-0000-0000-0000-000000000002', '11111111-1111-1111-1111-111111111111', 'A Corporativo', '2027-02-01T09:00:00Z', 'mission',  5),
  ('b0000000-0000-0000-0000-000000000001', '22222222-2222-2222-2222-222222222222', 'B Boda',        '2027-03-01T18:00:00Z', 'zen',      8);

-- Estos inserts disparan log_guest_change(): generan audit_logs por evento.
insert into public.guests (id, event_id, full_name, rsvp_status)
values
  ('a1000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-000000000001', 'A Guest', 'pending'),
  ('b1000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'B Guest', 'pending');

-- HITO 73: un pago por inquilino en el libro privado. La app los lee por la
-- vista public.payments; acá se insertan como superusuario (bypass de setup).
insert into private.payments
  (mp_payment_id, event_id, status, amount, currency, mp_last_updated, received_at, updated_at)
values
  ('911111111111', 'a0000000-0000-0000-0000-000000000001', 'approved', 1000.00, 'ARS',
   '2027-01-01T18:00:00Z', '2027-01-01T18:00:00Z', '2027-01-01T18:00:00Z'),
  ('922222222222', 'b0000000-0000-0000-0000-000000000001', 'pending', 2000.00, 'ARS',
   '2027-03-01T18:00:00Z', '2027-03-01T18:00:00Z', '2027-03-01T18:00:00Z');

insert into public.providers (id, event_id, category, name, qr_token, status)
values
  ('a2000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-000000000001', 'catering', 'A Catering', 'qr-a1', 'confirmed'),
  ('b2000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'catering', 'B Catering', 'qr-b1', 'confirmed');

insert into public.budget_items (id, event_id, concept, amount, tax_rate)
values
  ('a3000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-000000000001', 'A menu', 1000.00, 0.21),
  ('b3000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'B menu', 2000.00, 0.21);

insert into public.timeline_nodes (id, event_id, title, starts_at, ends_at, sort_order)
values
  ('a4000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-000000000001', 'A ceremony', '2027-01-01T18:00:00Z', '2027-01-01T19:00:00Z', 0),
  ('b4000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'B ceremony', '2027-03-01T18:00:00Z', '2027-03-01T19:00:00Z', 0);

-- HITO 20: colaboradores. C = manager de A Boda, D = staff de A Boda,
-- E = manager de B Boda. Se insertan como superusuario (bypass RLS de setup).
insert into public.event_members (event_id, user_id, role)
values
  ('a0000000-0000-0000-0000-000000000001', '33333333-3333-3333-3333-333333333333', 'manager'),
  ('a0000000-0000-0000-0000-000000000001', '44444444-4444-4444-4444-444444444444', 'staff'),
  ('b0000000-0000-0000-0000-000000000001', '55555555-5555-5555-5555-555555555555', 'manager');
