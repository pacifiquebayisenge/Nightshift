<script setup lang="ts">
type ProjectSummary = { id: string; title: string }
type Project = ProjectSummary & {
  revision: number
  brief: string | null
  messages: { role: string; content: string }[]
  events: { id: number; detail: string }[]
  build: null | {
    status: string
    brief: string
    error: string | null
    tickets: { title: string; criteria: string[] }[]
  }
}

const { data: projects, refresh } = await useFetch<ProjectSummary[]>('/api/projects')
const selected = ref<Project | null>(null)
const title = ref('')
const message = ref('')
const brief = ref('')
const busy = ref(false)
const error = ref('')
let poll: ReturnType<typeof setInterval> | undefined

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

function send() {
  return run(async () => {
    show(await $fetch<Project>('/api/projects', {
      method: 'POST', body: { action: 'chat', id: selected.value?.id, message: message.value },
    }))
    message.value = ''
  })
}

function approve() {
  return run(async () => show(await $fetch<Project>('/api/projects', {
    method: 'POST', body: { action: 'approve', id: selected.value?.id, revision: selected.value?.revision, brief: brief.value },
  })))
}

onMounted(() => {
  poll = setInterval(async () => {
    const id = selected.value?.id
    if (!id || busy.value || selected.value?.build?.status !== 'queued') return
    try {
      const updated = await $fetch<Project>('/api/projects', { query: { id } })
      if (selected.value?.id === id && !busy.value) show(updated)
    } catch {
      // A temporary connection loss can be retried on the next refresh.
    }
  }, 2000)
})
onUnmounted(() => clearInterval(poll))
</script>

<template>
  <header><strong>Night Shift</strong></header>
  <main>
    <aside>
      <h2>Projecten</h2>
      <form @submit.prevent="create">
        <label for="name">Projectnaam</label>
        <input id="name" v-model="title" maxlength="120" required>
        <button :disabled="busy">Nieuw project</button>
      </form>
      <button v-for="item in projects" :key="item.id" class="project" :disabled="busy" :aria-current="selected?.id === item.id ? 'true' : undefined" @click="open(item.id)">{{ item.title }}</button>
    </aside>
    <article>
      <p v-if="error" role="alert" class="error">{{ error }}</p>
      <template v-if="selected">
        <h1>{{ selected.title }}</h1>
        <section>
          <h2>Product Manager</h2>
          <div v-for="(entry, index) in selected.messages" :key="index" class="message">
            <strong>{{ entry.role === 'user' ? 'Jij' : 'Product Manager' }}</strong>
            <p>{{ entry.content }}</p>
          </div>
          <form v-if="!selected.build" @submit.prevent="send">
            <label for="message">Jouw bericht</label>
            <textarea id="message" v-model="message" rows="3" maxlength="8000" required />
            <button :disabled="busy || !message.trim()">Verstuur</button>
            <span v-if="busy" role="status">Even wachten…</span>
          </form>
        </section>
        <section v-if="selected.brief || selected.build">
          <h2>Productbrief</h2>
          <textarea v-model="brief" aria-label="Productbrief" rows="10" maxlength="24000" :readonly="!!selected.build" />
          <button v-if="!selected.build" :disabled="busy || !brief.trim()" @click="approve">Start bouw</button>
        </section>
        <section v-if="selected.build">
          <h2>Tickets</h2>
          <p v-if="selected.build.status === 'queued'" role="status">De planning staat klaar voor de worker.</p>
          <p v-if="selected.build.error" role="alert" class="error">{{ selected.build.error }}</p>
          <ol v-if="selected.build.tickets.length">
            <li v-for="(ticket, index) in selected.build.tickets" :key="index">
              <strong>{{ ticket.title }}</strong>
              <ul><li v-for="(criterion, number) in ticket.criteria" :key="number">{{ criterion }}</li></ul>
            </li>
          </ol>
        </section>
        <section>
          <h2>Logboek</h2>
          <ul><li v-for="entry in selected.events" :key="entry.id">{{ entry.detail }}</li></ul>
        </section>
      </template>
      <h1 v-else>Open of maak een project</h1>
    </article>
  </main>
</template>

<style>
:root { font: 16px/1.6 system-ui, sans-serif; color: #232537; background: #f7f7fb; }
body { margin: 0; }
header { padding: 1rem max(1.25rem, calc((100% - 68rem)/2)); background: #242443; color: #fff; letter-spacing: .05em; }
main { display: grid; grid-template-columns: 15rem minmax(0, 1fr); gap: 1.5rem; margin: 2rem auto; max-width: 68rem; padding: 0 1.25rem; }
aside, section { border: 1px solid #dedee9; border-radius: .85rem; padding: 1rem 1.25rem; background: white; }
aside { align-self: start; }
section { margin: 1rem 0; }
h1, h2 { line-height: 1.2; }
h2 { margin-top: 0; font-size: 1.15rem; }
label { display: block; font-weight: 600; }
input, textarea { display: block; box-sizing: border-box; width: 100%; font: inherit; padding: .55rem; border: 1px solid #aaaabd; border-radius: .4rem; }
textarea { resize: vertical; }
button { margin: .55rem .5rem 0 0; border: 0; border-radius: .45rem; padding: .5rem .9rem; font: inherit; cursor: pointer; background: #47408b; color: white; }
button:disabled { opacity: .55; cursor: default; }
.project { display: block; width: 100%; text-align: left; background: #efedf8; color: #2b2457; overflow-wrap: anywhere; }
.project[aria-current="true"] { box-shadow: inset 0 0 0 2px #574ba4; }
.message { padding: .65rem .85rem; margin: .65rem 0; background: #f5f4fa; border-radius: .5rem; }
.message p { white-space: pre-wrap; overflow-wrap: anywhere; margin: .25rem 0; }
.error { color: #9d2636; }
@media (max-width: 650px) { main { grid-template-columns: 1fr; } }
</style>
