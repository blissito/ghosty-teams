import { createServerFn } from "@tanstack/react-start";
import { sessionUser } from "./chat";
import { agentPowers } from "./agent-owner";

// El pie de cada mensaje de agente, como el «Lens · Opus 5.5 · Configure» del hilo de Boris:
// quién contestó, con qué modelo, y un atajo para configurarlo. El modelo vive en Studio y
// no en Teams, así que se resuelve aquí (cacheado) y el cliente lo pide UNA vez.
export type AgentMeta = { handle: string; name: string; model: string | null; engine: string | null; configUrl: string | null; /** Su dueño en Studio (nombre). */ owner: string | null; guest: boolean; canManage: boolean };

export const agentMetaFn = createServerFn({ method: "GET" }).handler(async (): Promise<AgentMeta[]> => {
  const me = await sessionUser();
  if (!me) return [];
  const { resolvedAgents, agentModelInfo } = await import("../agents.server");
  const { dbq } = await import("../dbq.server");
  const [agents, ownerRows] = await Promise.all([
    resolvedAgents(),
    dbq("SELECT sub FROM gc_users WHERE is_owner = 1 AND COALESCE(banned,0) = 0 LIMIT 1", []),
  ]);
  const workspaceOwnerSub = ownerRows[0]?.sub ? String(ownerRows[0].sub) : null;
  return Promise.all(
    agents.map(async (a) => {
      const info = await agentModelInfo(a);
      const powers = agentPowers({ me: { sub: me.sub, isOwner: !!me.isOwner }, owner: info.owner, workspaceOwnerSub });
      return {
        handle: a.handle,
        name: a.name,
        model: info.model,
        engine: info.engine,
        owner: info.owner?.name ?? null,
        guest: powers.guest,
        canManage: powers.canManage,
        // Configurar es cosa de quien puede en Studio: a los demás no se les ofrece un enlace
        // que les va a negar.
        configUrl: powers.canConfigure && info.fleetId ? `https://www.ghosty.studio/app/fleet/${info.fleetId}` : null,
      };
    }),
  );
});

/** Pausar o quitar del espacio el agente de OTRA persona. No toca nada en Studio: su dueño lo
 *  conserva y puede volver a conectarlo. */
export const guestAgentFn = createServerFn({ method: "POST" })
  .validator((d: { handle: string; op: "pause" | "remove" }) => d)
  .handler(async ({ data }) => {
    const me = await sessionUser();
    if (!me?.isOwner) throw new Error("Sólo quien administra el espacio puede hacerlo.");
    if (data.op !== "pause" && data.op !== "remove") throw new Error("op desconocida");
    const db = await import("../db.server");
    const row = await db.getAgentByHandle(data.handle);
    if (!row) throw new Error("ese agente ya no está aquí");
    if (data.op === "pause") await db.updateAgent(row.id, { enabled: false });
    // @ghosty es la puerta del espacio (config del wizard): se pausa, no se quita desde el perfil.
    else if (data.handle === db.GHOSTY_HANDLE) throw new Error("@ghosty se cambia en Ajustes → Agentes");
    else await db.deleteAgent(row.id);
    return { ok: true as const };
  });
