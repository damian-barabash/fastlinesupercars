-- Powiadomienia o zakupach: lista adresów (jeden w linii), edytowana w panelu → Ustawienia.
-- `settings` ma RLS bez polityk, więc adresy czytają tylko funkcje edge.
insert into settings (key, value)
values ('order_notify_emails', E'maria.szymanska@greywolfgroup.pl\nlukasz.kazmierczak@greywolfgroup.pl')
on conflict (key) do nothing;
