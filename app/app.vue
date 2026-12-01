<script setup lang="ts">
import {
  ArrowUpRight, Check, Circle, ClipboardList, FolderClosed, LayoutGrid,
  ListChecks, MessageCircle, MoonStar, Plus, Send, Sparkles,
} from '@lucide/vue'

type ProjectSummary = { id: string; title: string }
type Project = ProjectSummary & {
  revision: number
  brief: string | null
  messages: { role: string; content: string }[]
  events: { id: number; detail: string; created_at: string }[]
  build: null | {
    id: string
    status: string
    brief: string
    error: string | null
    github: { name: string; repo: string | null; pr: string | null } | null
    runs: { ticket_index: number; status: string; workspace: string | null; result: string | null; attempts: string | null; solved_step: number | null; pr_url: string | null }[]
    tickets: { title: string; criteria: string[] }[]
  }
  worker?: { paused: boolean; online: boolean }
}

const { data: projects, refresh } = await useFetch<ProjectSummary[]>('/api/projects')
const selected = ref<Project | null>(null)
const title = ref('')
const message = ref('')
const brief = ref('')
const busy = ref(false)
const activity = ref<'chat' | null>(null)
const error = ref('')
let poll: ReturnType<typeof setInterval> | undefined
const projectName = ref<HTMLInputElement | null>(null)
const columns = [
  { id: 'todo', label: 'Te doen', icon: Circle },
  { id: 'doing', label: 'In uitvoering', icon: LayoutGrid },
  { id: 'review', label: 'Review', icon: ListChecks },
  { id: 'done', label: 'Klaar', icon: Check },
] as const

const status = computed(() => {
  switch (selected.value?.build?.status) {
    case 'queued': return 'Planning in wachtrij'
    case 'failed': return 'Planning mislukt'
    case 'planned': return 'Tickets klaar om op te pakken'
    default: return selected.value?.brief ? 'Brief klaar voor akkoord' : 'Idee bespreken'
  }
})

function focusProjectName() {
  projectName.value?.focus()
}

function show(project: Project) {
  selected.value = project
  brief.value = project.build?.brief ?? project.brief ?? ''
}

async function run(action: () => Promise<void>) {
  busy.value = true
  error.value = ''
  try {
    await action()
  } catch (failure) {
    const response = failure as { data?: { statusMessage?: string } }
    error.value = response.data?.statusMessage ?? 'Er ging iets mis. Probeer opnieuw.'
  } finally {
    busy.value = false
  }
}

function open(id: string) {
  return run(async () => show(await $fetch<Project>('/api/projects', { query: { id } })))
}

function create() {
  return run(async () => {
    show(await $fetch<Project>('/api/projects', { method: 'POST', body: { action: 'create', title: title.value } }))
    title.value = ''
    await refresh()
  })
}

async function send() {
  activity.value = 'chat'
  await run(async () => {
    show(await $fetch<Project>('/api/projects', {
      method: 'POST', body: { action: 'chat', id: selected.value?.id, message: message.value },
    }))
    message.value = ''
  })
  activity.value = null
}

function approve() {
  return run(async () => show(await $fetch<Project>('/api/projects', {
    method: 'POST', body: { action: 'approve', id: selected.value?.id, revision: selected.value?.revision, brief: brief.value },
  })))
}

const regenNotes = ref('')
function regenerateBrief() {
  activity.value = 'chat'
  return run(async () => {
    show(await $fetch<Project>('/api/projects', {
      method: 'POST', body: { action: 'regenerate-brief', id: selected.value?.id, revision: selected.value?.revision, notes: regenNotes.value, brief: brief.value },
    }))
    regenNotes.value = ''
  }).finally(() => { activity.value = null })
}

function deleteProject() {
  const project = selected.value
  if (!project || !window.confirm(
    'Verwijder ' + project.title + ' en alle gesprekken, tickets en logboekregels uit Night Shift? GitHub en gegenereerde bestanden blijven bewaard.',
  )) return

  return run(async () => {
    await $fetch('/api/projects', { method: 'POST', body: { action: 'delete-project', id: project.id } })
    selected.value = null
    brief.value = ''
    message.value = ''
    await refresh()
  })
}

function reopen() {
  return run(async () => show(await $fetch<Project>('/api/projects', {
    method: 'POST',
    body: { action: 'reopen', id: selected.value?.id, buildId: selected.value?.build?.id },
  })))
}

const chatOpen = ref(true)
const chatScroll = ref<HTMLElement | null>(null)
const ticketEdit = ref<{ index: number; title: string; criteria: string } | null>(null)

watch(() => [selected.value?.id, selected.value?.build?.status] as const, ([id, status], [oldId, oldStatus]) => {
  if (id !== oldId || status !== oldStatus) chatOpen.value = status !== 'planned'
  if (id !== oldId || status !== 'planned') ticketEdit.value = null
})
watch(() => [chatOpen.value, selected.value?.messages.length], async () => {
  await nextTick()
  if (chatScroll.value) chatScroll.value.scrollTop = chatScroll.value.scrollHeight
})

const runningTicket = computed(() => selected.value?.build?.runs.some(run => run.status === 'running'))
// Een wachtend ticket telt alleen als bezig als de worker draait en niet gepauzeerd is.
const activeTicket = computed(() => selected.value?.build?.runs.some(run =>
  run.status === 'running' || (run.status === 'queued' && !!selected.value?.worker?.online && !selected.value.worker.paused),
))

function ticketsIn(column: string) {
  const build = selected.value?.build
  return build?.tickets.map((ticket, index) => {
    const run = build.runs.find(entry => entry.ticket_index === index)
    const stage = run?.status === 'done' ? 'done' : run?.status === 'review' ? 'review' : run?.status === 'running' ? 'doing' : 'todo'
    return { ...ticket, index, run, stage }
  }).filter(ticket => ticket.stage === column) ?? []
}

// Statussen waarbij het ticket opnieuw gestart mag worden.
const restartable = ['failed', 'needs-human', 'blocked-infra', 'aborted', 'queued']
const hasAborted = computed(() => selected.value?.build?.runs.some(run => run.status === 'aborted'))

// Welke stap van de modelladder loste het ticket op, of hoeveel stappen faalden.
function ladderNote(run?: { attempts: string | null; solved_step: number | null }) {
  if (!run?.attempts) return ''
  const attempts = JSON.parse(run.attempts) as { step: number; model: string; contextTokens: number }[]
  const solved = attempts.find(attempt => attempt.step === run.solved_step)
  return solved ? 'Opgelost met stap ' + solved.step + ': ' + solved.model + ' (num_ctx ' + solved.contextTokens + ')' : attempts.length + ' poging(en) mislukt'
}

const openTicketCount = computed(() => ticketsIn('todo').length)

const githubName = ref('')
const githubDescription = ref('')

function ticketAction(action: string, ticketIndex?: number, fields?: { title: string; criteria: string } | { github: { name: string; description: string } }) {
  return run(async () => {
    const updated = await $fetch<Project>('/api/projects', {
      method: 'POST',
      body: { action, id: selected.value?.id, buildId: selected.value?.build?.id, ticketIndex, ...fields },
    })
    show(updated)
    ticketEdit.value = null
  })
}

function workerAction(action: 'worker-start' | 'worker-pause' | 'worker-abort') {
  return run(async () => {
    const updated = await $fetch<Project>('/api/projects', { method: 'POST', body: { action, id: selected.value?.id } })
    show(updated)
  })
}

function saveTicket() {
  const draft = ticketEdit.value
  if (draft) return ticketAction('edit-ticket', draft.index, { title: draft.title, criteria: draft.criteria })
}

onMounted(() => {
  poll = setInterval(async () => {
    const project = selected.value
    const build = project?.build
    if (!project || !build || busy.value || !(build.status === 'queued' || activeTicket.value)) return
    try {
      const updated = await $fetch<Project>('/api/projects', { query: { id: project.id } })
      if (selected.value === project && !busy.value) show(updated)
    } catch {
      // A temporary connection loss can be retried on the next refresh.
    }
  }, 2000)
})
onUnmounted(() => clearInterval(poll))
</script>

<template>
  <header class="site-header">
    <div class="site-header-inner">
      <div class="brand"><span class="brand-icon"><MoonStar :size="21" /></span> Night Shift</div>
      <button class="btn tactile subtle" type="button" @click="focusProjectName"><Plus :size="17" /> Nieuw project</button>
    </div>
  </header>

  <main class="workspace">
    <aside class="card projects">
      <h2><FolderClosed :size="17" /> Projecten</h2>
      <form class="project-form" @submit.prevent="create">
        <label for="name">Projectnaam</label>
        <input id="name" ref="projectName" v-model="title" class="input field" placeholder="Bijv. Credits Shop" maxlength="120" required>
        <button class="btn tactile lavender" :disabled="busy || !title.trim()"><Plus :size="17" /> Aanmaken</button>
      </form>
      <nav v-if="projects?.length" class="project-list" aria-label="Projecten">
        <button
          v-for="item in projects" :key="item.id" class="project-link"
          :disabled="busy" :aria-current="selected?.id === item.id ? 'true' : undefined" @click="open(item.id)"
        >
          <FolderClosed :size="16" /><span>{{ item.title }}</span><ArrowUpRight :size="15" />
        </button>
      </nav>
    </aside>

    <article class="project-content">
      <p v-if="error" class="alert error-box" role="alert">{{ error }}</p>
      <Transition name="panel" mode="out-in">
        <section v-if="!selected" key="welcome" class="welcome">
          <div class="welcome-copy">
            <h1>Wat gaan we bouwen?</h1>
            <p>Maak een project aan en bespreek je idee met je Product Manager.</p>
            <button class="btn tactile mint" type="button" @click="focusProjectName">Start een project <ArrowUpRight :size="17" /></button>
          </div>
          <div class="orbit" aria-hidden="true">
            <span class="orbit-track"></span>
            <span class="orbit-moon"><MoonStar :size="38" :stroke-width="1.6" /></span>
            <Sparkles class="orbit-sparkle top" :size="25" />
            <Sparkles class="orbit-sparkle bottom" :size="18" />
          </div>
        </section>

        <div v-else :key="selected.id" class="project-view">
          <header class="project-heading">
            <h1>{{ selected.title }}</h1>
            <button class="btn btn-sm tactile peach" :disabled="busy || activeTicket" @click="deleteProject">Project verwijderen</button>
            <span class="badge project-status" role="status"><span class="status-dot"></span>{{ status }}</span>
          </header>

          <div class="conversation-grid">
            <section class="card surface">
              <div class="board-toolbar">
                <h2><span class="section-icon lavender"><MessageCircle :size="18" /></span> Product Manager</h2>
                <button v-if="selected.build?.status === 'planned'" class="btn btn-sm tactile subtle" :aria-expanded="chatOpen"
                  aria-controls="project-chat" @click="chatOpen = !chatOpen">{{ chatOpen ? 'Chat inklappen' : 'Chat openen' }}</button>
              </div>
              <div v-if="chatOpen" id="project-chat" class="chat-content">
              <p v-if="!selected.messages.length" class="muted">Beschrijf de app die je wilt bouwen.</p>
              <div v-if="selected.messages.length" ref="chatScroll" class="chat-scroll" tabindex="0" aria-label="Gespreksgeschiedenis">
              <TransitionGroup name="message" tag="div" class="messages" aria-live="polite">
                <div v-for="(entry, index) in selected.messages" :key="index" class="bubble" :class="{ own: entry.role === 'user' }">
                  <strong>{{ entry.role === 'user' ? 'Jij' : 'Product Manager' }}</strong>
                  <p>{{ entry.content }}</p>
                </div>
              </TransitionGroup>
              </div>
              <form v-if="!selected.build" class="composer" @submit.prevent="send">
                <label for="message">Jouw bericht</label>
                <textarea id="message" v-model="message" class="textarea field" rows="3" maxlength="8000" required />
                <div class="action-row">
                  <button class="btn tactile lavender" :disabled="busy || !message.trim()">Verstuur <Send :size="15" /></button>
                  <span v-if="busy && activity === 'chat'" class="thinking" role="status"><i></i><i></i><i></i> PM denkt na</span>
                </div>
              </form>
              </div>
            </section>

            <section v-if="selected.brief || selected.build" class="card surface brief-card">
              <h2><span class="section-icon mint"><ClipboardList :size="18" /></span> Productbrief</h2>
              <textarea v-model="brief" class="textarea field" aria-label="Productbrief" rows="10" maxlength="24000" :readonly="!!selected.build" />
              <div v-if="!selected.build" class="brief-regenerate">
                <input v-model="regenNotes" class="input field" aria-label="Wat moet beter aan de brief?" placeholder="Wat moet beter? (optioneel)" maxlength="2000">
                <button class="btn tactile subtle" :disabled="busy" @click="regenerateBrief">{{ busy && activity === 'chat' ? 'Brief genereren…' : 'Brief opnieuw genereren' }}</button>
              </div>
              <button v-if="!selected.build" class="btn tactile mint" :disabled="busy || !brief.trim()" @click="approve">Start planning <ArrowUpRight :size="17" /></button>
              <button v-else class="btn tactile subtle" :disabled="busy || activeTicket" @click="reopen">Brief heropenen</button>
            </section>
          </div>

          <section v-if="selected.build" class="board-section">
            <div class="board-toolbar">
              <h2><span class="section-icon peach"><LayoutGrid :size="18" /></span> Ticketbord</h2>
              <button v-if="selected.build.github && (openTicketCount || activeTicket)" class="btn tactile mint"
                :disabled="busy || activeTicket || !!ticketEdit" @click="ticketAction('execute-all')">
                <span v-if="activeTicket" class="loading loading-spinner loading-xs" aria-hidden="true"></span>
                {{ activeTicket ? 'Uitvoering bezig' : hasAborted ? 'Hervat uitvoering' : 'Start uitvoering' }}
              </button>
            </div>
            <div v-if="selected.build.github" class="worker-bar" role="status">
              <span>
                <strong>Worker:</strong>
                {{ !selected.worker?.online ? 'niet verbonden (start pnpm worker)' : selected.worker.paused ? 'gepauzeerd' : runningTicket ? 'werkt aan een ticket' : 'wacht op werk' }}
              </span>
              <span v-if="hasAborted && !activeTicket" class="worker-hint">Afgebroken. Kies: Hervat uitvoering, start één ticket, pas tickets aan of heropen de brief.</span>
              <button v-if="selected.worker?.online && selected.worker.paused && !hasAborted" class="btn btn-sm tactile mint" :disabled="busy" @click="workerAction('worker-start')">Start</button>
              <button v-if="selected.worker?.online && !selected.worker.paused" class="btn btn-sm tactile subtle" :disabled="busy" @click="workerAction('worker-pause')">Pauzeer na dit ticket</button>
              <button v-if="selected.worker?.online && runningTicket" class="btn btn-sm tactile peach" :disabled="busy" @click="workerAction('worker-abort')">Afbreken</button>
            </div>
            <form v-if="selected.build.status === 'planned' && !selected.build.github" class="card surface ticket-editor"
              @submit.prevent="ticketAction('execute-all', undefined, { github: { name: githubName, description: githubDescription } })">
              <h3>Nieuw privéproject op GitHub</h3>
              <label for="repo-name">Reponaam</label>
              <input id="repo-name" v-model.trim="githubName" class="input field" pattern="[A-Za-z0-9][A-Za-z0-9-]*" maxlength="80" required>
              <label for="repo-description">GitHub-beschrijving</label>
              <input id="repo-description" v-model.trim="githubDescription" class="input field" maxlength="300" required>
              <p class="muted">Night Shift bouwt alle tickets in één Nuxt-app. Eerdere losse proefresultaten worden vervangen.</p>
              <button class="btn tactile mint" :disabled="busy || activeTicket || !!ticketEdit">Maak repo en start bouw</button>
            </form>
            <p v-if="selected.build.github?.repo" class="action-row">
              <a class="link" :href="'https://github.com/' + selected.build.github.repo" target="_blank" rel="noopener">GitHub-repo</a>
              <a v-if="selected.build.github.pr" class="link" :href="selected.build.github.pr" target="_blank" rel="noopener">Laatste PR bekijken</a>
            </p>
            <form v-if="ticketEdit" class="card surface ticket-editor" @submit.prevent="saveTicket">
              <h3>Ticket aanpassen</h3>
              <label for="ticket-title">Titel</label>
              <input id="ticket-title" v-model="ticketEdit.title" class="input field" maxlength="160" required>
              <label for="ticket-criteria">Acceptatiecriteria, één per regel</label>
              <textarea id="ticket-criteria" v-model="ticketEdit.criteria" class="textarea field" maxlength="12000" rows="5" required />
              <div class="action-row">
                <button class="btn tactile mint" :disabled="busy || activeTicket || !ticketEdit.title.trim() || !ticketEdit.criteria.trim()">{{ busy ? 'Opslaan…' : 'Opslaan' }}</button>
                <button type="button" class="btn tactile subtle" :disabled="busy" @click="ticketEdit = null">Annuleren</button>
              </div>
            </form>
            <p v-if="selected.build.status === 'queued'" class="muted" role="status">De planning staat klaar voor de worker.</p>
            <p v-if="selected.build.error" class="alert error-box" role="alert">{{ selected.build.error }}</p>
            <div class="board">
              <section v-for="column in columns" :key="column.id" class="board-column" :class="column.id">
                <h3><component :is="column.icon" :size="14" />{{ column.label }}<span class="badge count">{{ ticketsIn(column.id).length }}</span></h3>
                <TransitionGroup name="ticket-motion" tag="div" class="ticket-list">
                  <div v-for="ticket in ticketsIn(column.id)" :key="ticket.index" class="ticket" :class="{ 'ticket-running': ticket.run?.status === 'running' }">
                  <div v-if="ticket.run?.status === 'running'" class="ticket-activity" role="status">
                    <span class="loading loading-spinner loading-xs ticket-spinner" aria-hidden="true"></span>
                    Developer werkt aan dit ticket
                  </div>
                  <p v-else-if="ticket.run?.status === 'queued'" class="ticket-activity" role="status">{{ selected.worker?.online && !selected.worker.paused ? 'Wacht op Developer' : 'Wacht op Start van de worker' }}</p>
                  <p v-else-if="ticket.run?.status === 'aborted'" class="ticket-activity" role="status">Afgebroken · klaar om te hervatten</p>
                  <p v-else-if="ticket.run?.status === 'failed'" class="ticket-activity" role="status">Uitvoering mislukt</p>
                  <p v-else-if="ticket.run?.status === 'needs-human'" class="ticket-activity" role="status">Heeft een mens nodig · {{ ladderNote(ticket.run) }}</p>
                  <p v-else-if="ticket.run?.status === 'blocked-infra'" class="ticket-activity" role="status">Geblokkeerd door infrastructuur (Ollama, Docker of Git)</p>
                  <p v-else-if="ticket.run?.status === 'review' && ticket.run.pr_url" class="ticket-activity" role="status">Wacht op merge van de PR in master</p>
                  <p v-else-if="ticket.run?.solved_step" class="ticket-activity" role="status">{{ ladderNote(ticket.run) }}</p>
                  <details>
                    <summary>{{ ticket.title }}</summary>
                    <p>Acceptatiecriteria</p>
                    <ul><li v-for="(criterion, number) in ticket.criteria" :key="number">{{ criterion }}</li></ul>
                    <p v-if="ticket.run?.workspace" class="break-all">{{ ticket.run.workspace }}</p>
                    <pre v-if="ticket.run?.result" class="max-h-48 overflow-auto whitespace-pre-wrap text-xs">{{ ticket.run.result }}</pre>
                    <button v-if="selected.build.github && (!ticket.run || restartable.includes(ticket.run.status))" class="btn btn-sm tactile mint"
                      :disabled="busy || activeTicket || !!ticketEdit" @click="ticketAction('execute-ticket', ticket.index)">
                      {{ ticket.run?.status === 'aborted' ? 'Dit ticket hervatten' : ticket.run?.status === 'queued' ? 'Dit ticket starten' : ticket.run ? 'Opnieuw uitvoeren' : 'Voer ticket uit' }}
                    </button>
                    <button v-if="!activeTicket" class="btn btn-sm tactile subtle" :disabled="busy || !!ticketEdit"
                      @click="ticketEdit = { index: ticket.index, title: ticket.title, criteria: ticket.criteria.join('\n') }">Aanpassen</button>
                    <a v-if="ticket.run?.pr_url" class="link" :href="ticket.run.pr_url" target="_blank" rel="noopener">PR bekijken en mergen</a>
                    <button v-if="ticket.run?.status === 'review' && !ticket.run.pr_url" class="btn btn-sm tactile mint" :disabled="busy || activeTicket || !!ticketEdit"
                      @click="ticketAction('accept-ticket', ticket.index)">Goedkeuren</button>
                  </details>
                  </div>
                </TransitionGroup>
                <p v-if="!ticketsIn(column.id).length" class="empty-column">Geen tickets</p>
              </section>
            </div>
          </section>

          <section class="card surface journal">
            <h2><span class="section-icon peach"><ListChecks :size="18" /></span> Logboek</h2>
            <ol>
              <li v-for="entry in selected.events" :key="entry.id"><span class="event-dot"></span>{{ entry.detail }}</li>
            </ol>
          </section>
        </div>
      </Transition>
    </article>
  </main>
</template>
