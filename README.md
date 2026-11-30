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

Open http://127.0.0.1:3000. Start de planner in een tweede terminal vanuit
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

De basis staat op `master`. Elk ticket krijgt een eigen branch. Na de tests en
Nuxt-build pusht Night Shift die branch en integreert hij die in
`nightshift/integration`. Bij een fout pauzeert de wachtrij. Als alle tickets
zijn geïntegreerd, verschijnt een draft PR naar `master` op het ticketbord.

Haal de integratiebranch op om vóór de merge te testen:

```sh
git clone --branch nightshift/integration https://github.com/<owner>/<repo>.git
cd <repo>
npm install
npm run dev
```

### Modellen voor bouwen en herstellen

De Developer start een nieuw ticket met `qwen3.5:9b` en gebruikt `gemma4:26b`
voor herstel na een code- of testfout. Beide modellen moeten lokaal beschikbaar
zijn. Stel `OLLAMA_REPAIR_MODEL` in om een ander herstelmodel te kiezen.
Night Shift vraagt Ollama om het developer-model na elk antwoord vrij te geven.

Optioneel kun je `OPENAI_API_KEY` in de omgeving van de worker instellen.
Bij aanhoudende code- of testfouten gebruikt alleen de laatste modelpoging
OpenAI. De ticketcontext, relevante code en foutoutput worden dan naar OpenAI
verstuurd. Zonder sleutel blijven alle pogingen lokaal. Gebruik eventueel
`OPENAI_REPAIR_MODEL` om de standaard `gpt-5-mini` te wijzigen. Bewaar de
API-sleutel buiten Git. API-gebruik wordt apart gefactureerd.
