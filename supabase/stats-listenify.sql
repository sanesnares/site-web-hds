-- 92 Rush — stats des clics Listenify (lecture seule, à coller dans Supabase → SQL Editor → Run)

-- Total des clics + personnes différentes
select count(*) as clics, count(distinct device_id) as personnes from public.link_clicks;

-- Par bouton (accueil, pause, fin, radio…)
select place, count(*) as clics, count(distinct device_id) as personnes
from public.link_clicks group by place order by clics desc;

-- Par jour (heure de Paris)
select (at at time zone 'Europe/Paris')::date as jour, count(*) as clics, count(distinct device_id) as personnes
from public.link_clicks group by jour order by jour desc;
