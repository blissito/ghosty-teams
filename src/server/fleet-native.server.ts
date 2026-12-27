// ── Cliente de la flota NATIVA (Teams → Ghosty Studio) ─────────────────────────
// Gemelo de listFleetAgents/createFleetAgent (easybits-oauth) pero contra el runtime
// nativo de Studio: auth = HMAC de partner (no OAuth Bearer), owner = `user.sub` de la
// sesión (la identidad gs; Studio scopea la flota por ownerUserId). Se usa SOLO cuando
// el tenant es nativo (`nativeRuntimeBase()` != null). Shape de salida IDÉNTICO al de
// EasyBits (`{pools:[{id,name,assistantName,token,workerTemplate}]}`) → el wizard no cambia.
import { partnerHeaders } from "./ghosty-runtime.server";

export type FleetPool = {
  id: string;
  name: string;
  assistantName?: string;
  /** Studio dejó de mandarlo: un agente nativo se opera por HMAC, no por token. */
  token?: string;
  workerTemplate?: string;
  engine?: string;
  model?: string;
  /** Corre con la llave de otro (`sponsorUserId` en Studio): no se ofrece como rol. */
  sponsored?: boolean;
  /**
   * Cómo se le habla a ese agente. Ausente = `sse`, el camino nativo de siempre
   * (`POST …/agui` contra Studio, AG-UI).
   *
   * `acp` es otro transporte: WebSocket contra la caja del agente, con `runAcpTurn`. Studio
   * lo declara por MOTOR y manda además su `runtimeUrl`, que es un dominio FIJO — no la URL
   * con el sandboxId dentro, justamente para que recrear la caja no deje muertos a todos los
   * workspaces donde el agente esté activado.
   */
  protocol?: "sse" | "acp";
  runtimeUrl?: string;
  /**
   * La persona autorada en Studio. Se copia a `system_prompt` al ACTIVAR y ahí termina su
   * viaje: a partir de entonces manda la fila local, que es la que se edita en Ajustes. Dos
   * fuentes para el mismo campo se resuelven en el alta, no en cada turno — sincronizarlas
   * después haría que editar aquí se deshiciera solo, sin que nadie viera por qué.
   */
  prompt?: string | null;
  /** Uso Limitado (Studio, `limitedUseOk`): sus hilos pueden recibir datos de las API de Google.
   *  Ausente (Studio viejo) = no. Ver `limited-use.server.ts`. */
  limitedUse?: boolean;
  /** De quién es el agente en Studio: puede ser un miembro y no el dueño del espacio. Paga él y
   *  sólo él lo configura. Ausente = Studio viejo. */
  owner?: { id: string; name: string | null };
};

/** Lista los FleetAgent del owner en Studio. GET firma HMAC sobre body vacío. */
export async function listNativeFleetAgents(base: string, ownerUserId: string): Promise<FleetPool[]> {
  const { currentNamespace } = await import("./tenant.server");
  const headers = partnerHeaders("", await currentNamespace()); // canonical `${ts}.${ws}.`
  // `ownerUserId` va por compat: Studio lo ignora y resuelve el dueño desde el
  // workspace que firmó. Se manda para que una punta vieja siga funcionando.
  const url = `${base}/api/v2/fleet-agents?ownerUserId=${encodeURIComponent(ownerUserId)}`;
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`fleet-agents(native) ${res.status}: ${await res.text()}`);
  const j = (await res.json()) as { pools?: FleetPool[] };
  return j.pools ?? [];
}

/** Alta de un FleetAgent nativo. Devuelve `{id, token, assistantName}` (shape flat). */
export async function createNativeFleetAgent(
  base: string,
  opts: { ownerUserId: string; engine?: string; name?: string },
): Promise<{ id: string; token: string; assistantName: string }> {
  const name = opts.name || "Ghosty";
  const body = JSON.stringify({
    ownerUserId: opts.ownerUserId,
    engine: opts.engine,
    name,
    persona: { name },
  });
  const { currentNamespace } = await import("./tenant.server");
  const res = await fetch(`${base}/api/v2/fleet-agents`, {
    method: "POST",
    headers: partnerHeaders(body, await currentNamespace()),
    body,
  });
  if (!res.ok) throw new Error(`fleet-agents(native) create ${res.status}: ${await res.text()}`);
  return (await res.json()) as { id: string; token: string; assistantName: string };
}

/**
 * Pide a Studio que la caja de un agente ACP EXISTA (`POST /acp-box`, idempotente). Se llama
 * al activar —para que la fila no nazca apuntando a un dominio sin nadie detrás— y cuando un
 * turno encuentra la caja reciclada. Tarda lo que tarda el boot: hasta ~90 s.
 */
export async function ensureNativeAcpBox(
  base: string,
  fleetAgentId: string,
): Promise<{ wsUrl: string; sandboxId: string }> {
  const { currentNamespace } = await import("./tenant.server");
  const body = "{}";
  const res = await fetch(`${base}/api/v2/fleet-agents/${encodeURIComponent(fleetAgentId)}/acp-box`, {
    method: "POST",
    headers: partnerHeaders(body, await currentNamespace()),
    body,
    signal: AbortSignal.timeout(150_000),
  });
  if (!res.ok) throw new Error(`acp-box ${res.status}: ${await res.text().catch(() => "")}`);
  return (await res.json()) as { wsUrl: string; sandboxId: string };
}
