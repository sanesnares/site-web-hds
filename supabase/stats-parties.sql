-- 92 Rush — stats des parties (lecture seule, à coller dans Supabase → SQL Editor → Run)
-- Raisons : win (arrivé), seine, chems (trap du parking), rocket, spike (schlass de glace),
--           police, angry, boss

-- Total : parties, joueurs, victoires, distance moyenne
select count(*) as parties, count(distinct device_id) as joueurs,
       count(*) filter (where win) as victoires,
       round(avg(meters)) as metres_moyens, round(avg(time_ms) / 1000.0, 1) as secondes_moyennes
from public.runs;

-- De quoi on meurt
select reason, count(*) as parties, round(avg(meters)) as metres_moyens
from public.runs group by reason order by parties desc;

-- Où on meurt (tranches de 50 m)
select (meters / 50) * 50 as a_partir_de_m, count(*) as morts
from public.runs where not win group by 1 order by 1;

-- Heures de jeu (heure de Paris)
select extract(hour from at at time zone 'Europe/Paris') as heure, count(*) as parties
from public.runs group by 1 order by 1;

-- Par jour
select (at at time zone 'Europe/Paris')::date as jour, count(*) as parties,
       count(distinct device_id) as joueurs, count(*) filter (where new_record) as records_perso
from public.runs group by 1 order by 1 desc;

-- Records battus, avec l'heure
select (r.at at time zone 'Europe/Paris') as quand, p.name as joueur, r.meters, r.cams,
       round(r.time_ms / 1000.0, 1) as secondes, r.reason
from public.runs r left join public.players p on p.device_id = r.device_id
where r.new_record order by r.at desc limit 50;

-- Mobile vs ordi, jetpack / Air Max
select platform, count(*) as parties, count(*) filter (where jet) as avec_jetpack,
       count(*) filter (where shoe) as avec_air_max
from public.runs group by platform;
