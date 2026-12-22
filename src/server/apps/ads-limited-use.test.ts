// Google Ads y Uso Limitado: sin el permiso firmado del destino (`lu`) ningún dato de Google Ads le
// llega al modelo de @ads, ni por las tools ni por el contexto; con él, la conversación queda marcada.
import { beforeEach, describe, expect, it, vi } from "vitest";

const google: string[] = [];
const marks: string[] = [];
const tagged: number[] = [];
let agents = [{ handle: "ads", backend: { kind: "fleet", id: "claude1" } }];
const campaign = {
  id: 7, title: "Playeras", platform: "google", status: "proposal", channelId: 3, rootMsgId: 9, googleCampaignId: "555",
  error: "SECRET_ERROR", pending: null, imported: false, proposal: {}, google: { name: "SECRET_PROPOSAL", policy: null },
};
// La regla se prueba con Google Ads prendido; apagado va en ads-google-switch.test.ts.
vi.mock("./ads-google-switch", () => ({ GOOGLE_ADS_IN_TEAMS: true, GOOGLE_ADS_MOVED: "" }));
vi.mock("./installed.server", () => ({ isInstalled: async () => true, getAppConfig: async () => ({ roomId: 3 }) }));
vi.mock("./ads-gs.server", () => ({
  metaStatus: async () => ({ connected: true }),
  googleStatus: async () => ({ link: { status: "linked", name: "SECRET_ACCOUNT", customerId: "123", currency: "MXN" } }),
  googleAds: async (a: string) => (google.push(a), { ok: true, items: [], byCampaign: {} }),
}));
vi.mock("./ads-google-proposal", async (orig) => ({ ...(await orig<any>()), summarizeGoogleProposal: () => "SECRET_PROPOSAL" }));
vi.mock("./ads-campaigns.server", async (orig) => ({
  ...(await orig<any>()),
  AGENT_EDITOR: "@ads",
  campaignOfThread: async () => campaign,
  getCampaign: async () => campaign,
  campaignsOf: async () => [campaign],
  listGoogleVersions: async () => [],
  listVersions: async () => [],
}));
vi.mock("../../db.server", () => ({
  markGoogleConversation: async (k: string) => void marks.push(k),
  setMessageGoogleData: async (id: number) => void tagged.push(id),
}));
vi.mock("../../dbq.server", () => ({ dbq: async () => [] }));
vi.mock("../tenant.server", () => ({ currentNamespace: async () => "t" }));
vi.mock("../ghosty-runtime.server", () => ({ nativeRuntimeBase: async () => "http://gs" }));
vi.mock("../fleet-native.server", () => ({ listNativeFleetAgents: async () => [{ id: "claude1", limitedUse: true }, { id: "deep1", limitedUse: false }] }));
vi.mock("../../agents.server", () => ({ resolvedAgents: async () => agents }));

import { adsContext, adsTools } from "./ads-tools.server";
import { LIMITED_USE_ADS_DENIED } from "../limited-use.server";

const DEST = { channelId: 3, parentId: 9, handle: "ads" } as any;
const run = async (name: string, lu: boolean | undefined, args = {}) => (await adsTools("ana", DEST, lu)).find((t) => t.name === name)!.handler("ana", args);

beforeEach(() => {
  google.length = marks.length = 0;
  agents = [{ handle: "ads", backend: { kind: "fleet", id: "claude1" } }];
});

describe("@ads y los datos de Google Ads", () => {
  it("sin `lu`: ninguna ads_google_* llega a Google", async () => {
    const all = (await adsTools("ana", DEST)).filter((t) => t.name.startsWith("ads_google_"));
    expect(all.length).toBeGreaterThanOrEqual(5);
    for (const t of all) expect(await t.handler("ana", { q: "leon", seeds: ["a"] })).toEqual({ ok: false, error: LIMITED_USE_ADS_DENIED });
    expect(google).toEqual([]);
    expect(marks).toEqual([]);
  });
  it("sin `lu`: ni la cuenta ni la propuesta de Google se cuelan por las tools generales", async () => {
    for (const n of ["ads_account_info", "ads_proposal_get", "ads_campaigns_list", "ads_insights"]) {
      expect(JSON.stringify(await run(n, false, { campaign_id: 7 })), n).not.toMatch(/SECRET|555/);
      // Contraste: con permiso sí está, o sea que arriba había algo que ocultar.
      expect(JSON.stringify(await run(n, true, { campaign_id: 7 })), n).toMatch(/SECRET|555/);
    }
  });
  it("con `lu`: lee y la conversación queda marcada", async () => {
    await run("ads_google_campaigns", true);
    expect(google).toEqual(["campaigns"]);
    expect(marks).toEqual(["ch:3:9"]);
  });
  it("contexto: con un agente DeepSeek en el espacio, la propuesta no entra al turno", async () => {
    agents.push({ handle: "deep", backend: { kind: "fleet", id: "deep1" } });
    const c = await adsContext(DEST);
    expect(c).toContain(LIMITED_USE_ADS_DENIED);
    expect(c).not.toMatch(/SECRET/);
  });
  it("contexto: con todos en Claude, entra y se marca", async () => {
    expect(await adsContext(DEST)).toContain("SECRET_PROPOSAL");
    expect(marks).toEqual(["ch:3:9"]);
  });
});
