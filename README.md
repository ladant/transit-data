# transit-data

Denně sestavované jízdní řády Prahy (PID) a Belgie ve formátu pro backend aplikace Odjezdy.
Hotová data jsou ve vydání **data** (`manifest.json` a archivy po regionech; `search-*.tar.gz` je síť pro hledání spojení
– Belgie a Česko se Slovenskem) a ve vydání **walk** (tabulky chůze po chodnících z OpenStreetMap, obnovují se ručně).

Tohle repo se generuje skriptem `deploy/data-repo/prepare.sh` z repa aplikace – skripty upravovat tam.

## Zdroje a licence dat

- Praha a Středočeský kraj: PID (ROPID), data.pid.cz, CC BY 4.0
- Belgie: NMBS-SNCB, De Lijn, LETEC (TEC), STIB-MIVB přes Belgian Mobility Open Data Portal, CC BY 4.0
- Tvary tras vlaků SNCB (SNCB je v datech nemá): dopočítané po kolejích z OpenStreetMap, © přispěvatelé OpenStreetMap, ODbL

Data jsou přepočítaná do vlastního formátu; poskytovatelé za ně v této podobě neručí.
