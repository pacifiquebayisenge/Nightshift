# Night Shift

Een lokaal AI-softwareteam. Deze eerste versie bespreekt een idee met je, bewaart
een goedgekeurde productbrief en zet die om in tickets via een aparte worker.

## Op je Mac draaien

Gebruik Node.js 24 of nieuwer, installeer pnpm 10.34.9 en start Ollama. Kies een geïnstalleerd model.
De standaard is `qwen3.5:9b`. Gebruik dezelfde omgevingsvariabelen voor de webapp
en de worker als je die aanpast.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open http://127.0.0.1:1997. Night Shift gebruikt bewust poort 1997, zodat de
gegenereerde Nuxt-apps op poort 3000 kunnen draaien. Start de planner in een tweede terminal vanuit
dezelfde repo.

```sh
pnpm worker
```

Maak een project, bespreek je idee met de Product Manager, pas de brief aan en
klik op **Start bouw**. De worker plant tickets en het projectlogboek toont wat
er gebeurd is. Laat één worker tegelijk draaien. Een onderbroken planning kan
na herstart opnieuw beginnen. Een mislukte planning kun je opnieuw klaarzetten
door de worker te starten met `pnpm worker --retry-failed`.

| Variabele | Standaard |
| --- | --- |
| `OLLAMA_URL` | `http://127.0.0.1:11434` |
| `OLLAMA_MODEL` | `qwen3.5:9b` |
| `NIGHT_SHIFT_DB` | `.night-shift/project.sqlite` |
| `NIGHTSHIFT_CONTEXT_TOKENS` | `16384` (chat en planner; de ladder gebruikt eigen waarden) |
| `NIGHTSHIFT_CONFIG` | `nightshift.config.json` |
| `NIGHTSHIFT_GPU_LIMIT` | `off` schakelt de GPU-limiet uit |

Night Shift draait op `http://127.0.0.1:1997`. Gegenereerde Nuxt-apps gebruiken poort 3000.

Deze versie is bedoeld voor lokaal gebruik op loopback.

## Een ticket uitvoeren

Start Docker op je Mac. Open een bestaand ticket op het bord en klik op
**Voer ticket uit**. De worker maakt een zelfstandige JavaScript-module en een
testbestand onder `.night-shift/workspaces`. Hij voert het testbestand uit in
een container zonder netwerk en met de bestanden alleen-lezen gemount.
Docker haalt de Node-image op als die lokaal ontbreekt. Na geslaagde tests
verschijnt het ticket in **Review**. De kaart toont de map en de testuitvoer.
Bij een fout kun je het ticket opnieuw uitvoeren.

Per ticket blijft de map gelijk: `.night-shift/workspaces/<planning-id>/ticket-<nummer>`.
Herstelpogingen werken de bestanden in die map bij. De laatste testuitvoer
staat op de kaart. Oude mappen van vóór deze wijziging blijven bewaard. Deze versie levert één geïsoleerde
module per ticket op. App-integratie, GitHub-PR’s en preview volgen later.

## Opleveren op GitHub

Installeer GitHub CLI (`gh`), meld je op je eigen machine aan en start Docker.
Vul bij het geplande ticketbord een vrije reponaam en beschrijving in en klik
op **Maak repo en start bouw**. De worker gebruikt je aangemelde GitHub-account
om een privé-repo te maken. De goedgekeurde productbrief staat in de README.

De basis staat op `master`. Elk ticket krijgt een eigen branch `nightshift/ticket-N`,
gemaakt vanaf de laatste `master`. Qwen schrijft eerst de Nuxt-implementatie in
TypeScript en Night Shift controleert de build. Daarna schrijft Qwen apart de
Vitest-tests in `tests/**/*.test.ts`. Na een geslaagde Vitest-run pusht Night
Shift de branch en opent hij een pull request naar `master`. Het ticket staat
dan in Review en de worker wacht.

Het model mag een volledige Nuxt 4-app bouwen: `app/` (pages, components, layouts,
middleware, plugins, composables, assets met SCSS), `server/` (API-routes),
`shared/`, `lib/`, `public/` (SVG, JSON) en `nuxt.config.ts` of `app.config.ts`.
Pinia (`pinia` en `@pinia/nuxt`) zit standaard in elke gebouwde app. Stores staan in
`app/stores`. Night Shift voegt de module ook toe aan `nuxt.config.ts` van repo's die vóór
Pinia zijn gemaakt.

`nuxt.config.ts` moet `devServer` op `localhost:3000` houden. Modules mogen alleen
als het pakket in `package.json` staat. `package.json` bevat de basispakketten van
Night Shift plus de extra pakketten van het project. `tsconfig.json` en
`vitest.config.ts` beheert Night Shift zelf.

### Extra pakketten

Heeft een ticket een extra npm-pakket nodig (bijvoorbeeld `pinia` en `@pinia/nuxt`),
dan noemt de planner dat. Night Shift zoekt het op met `npm view` en pint de nieuwste
versie exact. Het pakket wordt geweigerd als het niet bestaat, als het deprecated is of
als het jonger is dan 30 dagen. Daarna schrijft Night Shift het in `package.json`,
bouwt hij de Docker-image opnieuw en noemt hij de nieuwe pakketten in de PR onder
"Nieuwe pakketten". Controleer die lijst voordat je merget. pnpm voert geen
installatiescripts van pakketten uit. Extra pakketten uit eerdere gemergede tickets
blijven behouden.

Merge de PR op GitHub. Binnen ongeveer 20 seconden ziet de worker de merge,
haalt hij de nieuwe `master` op en maakt hij de branch voor het volgende ticket
vanaf daar. Als een ticket mislukt, pauzeert de wachtrij. Een PR die je sluit
zonder merge zet het ticket op "heeft een mens nodig".

Start je de worker opnieuw, dan herstelt hij eerst de volgorde: mislukte tickets
staan weer vooraan in de wachtrij, gevolgd door de tickets die nog moeten komen.
Tickets in Review blijven op hun PR wachten.

Test een ticket vóór de merge door zijn branch op te halen:

```sh
git clone --branch nightshift/ticket-1 https://github.com/<owner>/<repo>.git
cd <repo>
corepack enable
pnpm install
pnpm dev
```

### Model voor bouwen en herstellen

De Developer gebruikt hetzelfde lokale Ollama-model voor bouwen en herstel.
De standaard is `qwen3.5:9b`. Stel `OLLAMA_MODEL` in om dit te wijzigen.

## Modelladder en GPU-limiet

Met `ladder.heavyFromStep` in `nightshift.config.json` begint een ticket met een store, component of pagina (`app/stores`, `app/components`, `app/pages`, `app/composables`, `app/layouts` of een `.vue`-bestand) bij die stap. Standaard is dat stap 2, dus bij gemma. Kleine tickets met types of `lib/`-functies beginnen nog bij stap 1 (qwen). Zet de waarde op 1 om altijd bij stap 1 te beginnen.

Elk ticket begint op stap 1 van de ladder. Een stap slaagt pas als de checks in
Docker slagen: `pnpm exec nuxi typecheck`, `pnpm run build` en `pnpm test`
(Vitest). De dependencies zitten vast in de Docker-image, dus er is geen
`pnpm install` per ticket. Faalt een stap, dan gaat het ticket naar de volgende
met het ticket, de bestanden, de **diff van de mislukte poging** en de exacte
checkuitvoer, met de opdracht de oorzaak te herstellen.

Je Mac met 18 GB geheugen laat standaard ongeveer 12 GB aan de GPU. De ladder
staat in `nightshift.config.json`:

| Stap | Model | `num_ctx` | GPU-limiet |
| --- | --- | --- | --- |
| 1 | `qwen3.5:9b` | 8192 | standaard |
| 2 | `gemma4:12b-mlx` | 8192 | standaard |
| 3 | `gemma4:12b-mlx` | 32768 | verhoogd |
| 4 | `gemma4:12b-mxfp8` | 16384 | verhoogd |

Wijzig modellen of volgorde in dat bestand, zonder de code aan te raken. Voor
een andere machine (bijvoorbeeld de NUC met Linux) wijs je met
`NIGHTSHIFT_CONFIG=pad/naar/nuc.json` naar een ander bestand. Met
`retriesPerStep` kun je extra pogingen op dezelfde stap toestaan en
`infraRetryPauseSeconds` bepaalt de pauze na een infrastructuurfout.

Uitkomsten per ticket:

- **Review**: een stap loste het op. Het bord toont welke stap en welk model.
- **needs-human** (“Heeft een mens nodig”): alle stappen faalden, of de GPU-limiet
  kon niet worden verhoogd. Alle pogingen en checkuitvoer staan op het ticket
  (kolom `attempts` in `ticket_runs`). De worker gaat door met het volgende ticket.
- **blocked-infra**: Ollama draait niet, het model ontbreekt, een time-out,
  te weinig geheugen, Docker of Git faalt. Dit escaleert nooit naar een ander
  model. Na één nieuwe poging na een pauze stopt het ticket en pauzeert de
  wachtrij tot je het probleem oplost en het ticket opnieuw start.

Hoe vaak elk model nodig is zie je met:

```sh
sqlite3 .night-shift/project.sqlite "SELECT solved_step, count(*) FROM ticket_runs GROUP BY solved_step"
```

### Geheugen

Er staat steeds één model geladen. Bij een ander model of een andere `num_ctx`
haalt de worker het vorige model eerst uit het geheugen (`keep_alive: 0`), en
ook vóór elke Docker-check. Elke aanvraag stuurt expliciet `num_ctx`.

### GPU-limiet instellen

De worker verhoogt `iogpu.wired_limit_mb` (standaard 15360, nooit hoger) alleen
voor stap 3 en 4, en zet hem terug naar `0` zodra het ticket klaar is, ook bij een
fout, SIGINT, SIGTERM of een crash. Bij het opstarten leest hij de waarde en
herstelt een achtergebleven limiet. De worker vraagt nooit om een wachtwoord:
hij gebruikt `sudo -n`. Zet daarom eenmalig dit sudoers-bestand neer
(vervang `USER` door je gebruikersnaam):

```sh
sudo visudo -f /etc/sudoers.d/nightshift-gpu
# inhoud:
USER ALL=(root) NOPASSWD: /usr/sbin/sysctl iogpu.wired_limit_mb=*
```

Zonder die regel slaat de worker stap 3 en 4 over, toont een waarschuwing en zet
het ticket op needs-human. Zet `gpuLimit.enabled` op `false` (of
`NIGHTSHIFT_GPU_LIMIT=off`) om de module uit te schakelen. Buiten macOS doet de
module niets.

Handmatig bekijken of terugzetten:

```sh
sysctl iogpu.wired_limit_mb                       # 0 = macOS-standaard
sudo sysctl iogpu.wired_limit_mb=0                # terugzetten
```

### Tests

`pnpm test` draait de Vitest-tests van Night Shift zelf: de ladder (met nagebootste
Ollama en checks), het altijd terugzetten van de GPU-limiet (succes, falen en een
gegooide fout), de configuratie en de Ollama-foutclassificatie.

## Tickets en samenwerking tussen de agents

- De Project Manager schrijft per ticket 1 tot 3 bestanden (exact pad, doel, exports) in de Nuxt 4-structuur. Paden zonder `app/` worden automatisch hersteld.
- Daarna volgt een kritische ronde (maximaal drie): vage criteria, te grote tickets, een pagina samen met een store en verkeerde paden worden gemeld en door de PM verbeterd.
- De Developer gebruikt het bestandenplan uit het ticket en geeft elk bestand een contract mee: de echte importpaden en exportnamen van de andere bestanden.

## Pauzeren, starten en afbreken

- Na `pnpm worker` begint de worker **gepauzeerd**. Druk in het dashboard op **Start** (of start met `pnpm worker --start`, of `NIGHTSHIFT_AUTOSTART=1`). Planning van een nieuwe brief draait ook zonder Start.
- **Pauzeer na dit ticket**: het lopende ticket wordt afgemaakt, daarna pakt de worker niets meer op.
- **Afbreken**: stopt het lopende ticket direct (Ollama-aanvraag, Git, Docker), maakt het model vrij, zet de GPU-limiet terug en zet het ticket terug in de wachtrij. Het ticket krijgt de status **Afgebroken** en de overige tickets gaan terug naar Te doen. Er draait dan niets meer. Daarna kies je zelf: **Hervat uitvoering** (het afgebroken ticket en de rest, in volgorde), **één specifiek ticket starten**, tickets **aanpassen** of de **brief heropenen**. Een hervat ticket begint opnieuw vanaf zijn eigen start; klare tickets en de volgorde blijven behouden.

## Productbrief

- De Product Manager schrijft de brief met vaste kopjes: Doel, Gegevensmodel, Schermen, Gebruikersflows, Regels en randgevallen, Acceptatiecriteria en Buiten scope.
- Een kritische controle zoekt vage formuleringen en ontbrekende onderdelen en laat de PM de brief maximaal twee keer verbeteren.
- **Brief opnieuw genereren** (naast Start planning) schrijft de brief preciezer opnieuw. Je kunt een wens meegeven; de huidige tekst in het veld wordt als basis gebruikt, ook als je die zelf hebt aangepast.

## Tussentijds pushen

- Een ticket gaat in stukken naar GitHub: eerst een commit **implementatie** (na geslaagde typecheck en build), daarna een commit **tests** (na geslaagde Vitest). Elke commit wordt meteen naar `nightshift/ticket-N` gepusht, zodat het werk zichtbaar is en niet verloren gaat.
- Mislukt ook de laatste stap van de modelladder, dan wordt de laatste poging gepusht naar `nightshift/ticket-N-wip`. Daar kun je het zelf bekijken en afmaken. Master blijft onaangeroerd.
- De PR naar master wordt pas gemaakt als het hele ticket klaar is.

## Autonome proefbouw (afzonderlijke privé-repo)

Kies een **nieuwe** doelrepo met naam `nightshift-sandbox-<naam>`. Start de
worker met de exacte GitHub-doelrepo:

```sh
NIGHTSHIFT_SANDBOX_REPO='jouw-account/nightshift-sandbox-todo' pnpm worker --start
```

Kies diezelfde naam bij **Maak repo en start bouw**. Alleen die privé-repo
kan automatisch doorgaan. Night Shift controleert de definitieve code met
typecheck, Nuxt-build, Vitest en een korte HTTP-test van de draaiende build
in Docker. Daarna mag alleen de exacte geteste commit van de eigen ticketbranch
in `master` worden gesquasht. Geblokkeerde, conflicterende en gewijzigde PR's
blijven in Review. Zonder deze variabele blijft handmatig mergen de standaard.
Pauzeren stopt nieuwe automatische merges. Dit publiceert niets naar productie;
koppel deze proefrepo niet aan een productieproject.

De proef kent per uitvoering een werkbudget van 15 minuten (plus korte
opruimtijd) en gebruikt alleen de eerste twee stappen van de ingestelde
modelladder. Bij een time-out pauzeert de ticketketen; de werkmap blijft staan.
De proef commit ook de `pnpm-lock.yaml` die de Docker-check gebruikt.
Een volgende build installeert met `--frozen-lockfile`; pas bij een gewijzigde
pakketlijst wordt een nieuwe lockfile gemaakt.
