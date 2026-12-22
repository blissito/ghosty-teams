// Google Ads apagado en Teams: ni tools, ni datos en las tools generales, ni contexto, ni llamadas a gs,
// aunque el espacio tenga cuenta vinculada y todos sus agentes cumplan Uso Limitado.
import { afterEach, describe, expect, it, vi } from "vitest";

const campaign = {
  id: 7, title: "Playeras", platform: "google", status: "proposal", channelId: 3, rootMsgId: 9, googleCampaignId: "555",
  error: "SECRET_ERROR", pending: null, imported: false, proposal: {}, google: { name: "SECRET_PROPOSAL", policy: null },
};
vi.mock("./installed.server", () => ({ isInstalled: async () => true, getAppConfig: async () => ({ roomId: 3 }) }));
vi.mock("./ads-campaigns.server", async (orig) => ({
  ...(await orig<any>()),
  campaignOfThread: async () => campaign,
  getCampaign: async () => campaign,
  campaignsOf: async () => [campaign],
  listGoogleVersions: async () => [],
  listVersions: async () => [],
}));
vi.mock("../../db.server", () => ({ markGoogleConversation: async () => {}, setMessageGoogleData: async () => {} }));
vi.mock("../../dbq.server", () => ({ dbq: async () => [] }));
vi.mock("../tenant.server", () => ({ currentNamespace: async () => "t" }));
vi.mock("../ghosty-runtime.server", () => ({ nativeRuntimeBase: async () => "http://gs", partnerHeaders: () => ({}) }));
vi.mock("../fleet-native.server", () => ({ listNativeFleetAgents: async () => [{ id: "claude1", limitedUse: true }] }));
vi.mock("../../agents.server", () => ({ resolvedAgents: async () => [{ handle: "ads", backend: { kind: "fleet", id: "claude1" } }] }));

import { googleAds, googleStatus } from "./ads-gs.server";
import { GOOGLE_ADS_MOVED } from "./ads-google-switch";
import { adsContext, adsTools } from "./ads-tools.server";

const DEST = { channelId: 3, parentId: 9, handle: "ads" } as any;
afterEach(() => vi.unstubAllGlobals());

describe("Google Ads apagado en Teams", () => {
  it("no llama a gs y se ve sin vincular", async () => {
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    expect(await googleAds("campaigns")).toEqual({ ok: false, error: GOOGLE_ADS_MOVED });
    expect(await googleStatus()).toMatchObject({ configured: false, link: null });
    expect(f).not.toHaveBeenCalled();
  });
  it("@ads no tiene tools de Google y las de Meta siguen", async () => {
    const names = (await adsTools("ana", DEST, true)).map((t) => t.name);
    expect(names.filter((n) => n.includes("google"))).toEqual([]);
    expect(names).toContain("ads_proposal_submit");
  });
  it("una campaña vieja de Google no suelta sus datos", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ok: true, connected: true })));
    const tools = await adsTools("ana", DEST, true);
    for (const n of ["ads_account_info", "ads_proposal_get", "ads_campaigns_list", "ads_insights"])
      expect(JSON.stringify(await tools.find((t) => t.name === n)!.handler("ana", { campaign_id: 7 })), n).not.toMatch(/SECRET|555/);
  });
  it("las instrucciones mandan a Studio y no nombran las tools", async () => {
    const c = (await adsContext(DEST))!;
    expect(c).toContain(GOOGLE_ADS_MOVED);
    expect(c).not.toMatch(/SECRET|ads_google_/);
  });
});
