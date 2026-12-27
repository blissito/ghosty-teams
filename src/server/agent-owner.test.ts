import { describe, expect, it } from "vitest";
import { agentPowers } from "./agent-owner";

const brenda = { id: "brenda", name: "Brenda" };
const p = (sub: string, isOwner: boolean, owner: typeof brenda | null) => agentPowers({ me: { sub, isOwner }, owner, workspaceOwnerSub: "bliss" });

describe("agentPowers", () => {
  it("el agente de un miembro: su dueño configura; quien administra sólo pausa o quita", () => {
    expect(p("brenda", false, brenda)).toEqual({ guest: true, canConfigure: true, canManage: false });
    expect(p("bliss", true, brenda)).toEqual({ guest: true, canConfigure: false, canManage: true });
    expect(p("ana", false, brenda)).toEqual({ guest: true, canConfigure: false, canManage: false });
  });
  it("el del espacio, o sin dueño conocido: como siempre", () => {
    expect(p("bliss", true, { id: "bliss", name: "B" })).toEqual({ guest: false, canConfigure: true, canManage: false });
    expect(p("staff", true, null)).toEqual({ guest: false, canConfigure: true, canManage: false });
    expect(p("ana", false, null)).toEqual({ guest: false, canConfigure: false, canManage: false });
  });
});
