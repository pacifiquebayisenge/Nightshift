// Twee soorten fouten bepalen of een ticket naar een sterker model gaat.
// ModelFailure: de code of het antwoord van het model deugt niet (checks falen). Dit escaleert.
// InfraFailure: Ollama, Docker, Git of het systeem werkt niet. Dit escaleert nooit.
export class ModelFailure extends Error {
  override name = 'ModelFailure'
}

export class InfraFailure extends Error {
  override name = 'InfraFailure'
}

export function failureKind(error: unknown): 'model' | 'infra' {
  // Onbekende fouten (Git, Docker, een bug in de worker) tellen als infrastructuur: een ander model lost die niet op.
  return error instanceof ModelFailure ? 'model' : 'infra'
}

export function failureMessage(error: unknown) {
  const failure = error as { stderr?: string; stdout?: string; message?: string }
  return (failure?.stderr?.trim() || failure?.stdout?.trim() || failure?.message || String(error)).slice(0, 8000)
}
