// Qué puede hacer quien mira con un agente que quizá es de otra persona (27-dic-2026).
// El agente de un miembro se usa en el espacio, pero lo configura y lo paga su dueño; quien
// administra el espacio sólo lo pausa o lo quita. gs aplica la misma regla: esto decide botones.

export type AgentOwner = { id: string; name: string | null };

export function agentPowers(o: {
  me: { sub: string; isOwner: boolean };
  /** `null` = no se sabe (webhook, A2A o Studio viejo): como siempre, manda quien administra. */
  owner: AgentOwner | null;
  workspaceOwnerSub: string | null;
}): { guest: boolean; canConfigure: boolean; canManage: boolean } {
  const guest = !!o.owner && !!o.workspaceOwnerSub && o.owner.id !== o.workspaceOwnerSub;
  const mine = !!o.owner && o.owner.id === o.me.sub;
  return { guest, canConfigure: mine || (o.me.isOwner && !guest), canManage: guest && o.me.isOwner && !mine };
}
