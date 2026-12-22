// Cliente de la API de partner de gs para Ghosty Ads (`POST /api/v2/partners/meta-ads`).
//
// gs guarda la credencial de Meta (cifrada, por espacio) y es el único que habla con la
// Marketing API; Teams sólo firma con el workspace de ESTE host, igual que
// `room-sales-board.ts`. Contrato: ghosty-studio/docs/claude/ghosty-ads-app.md.
//
// Nunca lanza: devuelve `{ ok: false, error }` con un error en español que se puede enseñar
// tal cual (a la persona en la tarjeta, o al modelo en una tool).
import { GOOGLE_ADS_IN_TEAMS, GOOGLE_ADS_MOVED } from "./ads-google-switch";
import type { Proposal, Targeting } from "./ads-proposal";
import type { GoogleProposal, GooglePolicyIssue } from "./ads-google-proposal";

/** La propuesta de Búsqueda tal como la recibe gs (sin `platform` ni volúmenes). */
type GoogleProposalForGs = Omit<GoogleProposal, "platform">;

export type GsResult<T> = ({ ok: true } & T) | { ok: false; error: string };

export type MetaStatus = {
  connected: boolean;
  /** Cuándo vence el token de Meta (ISO) o null si no vence / no se sabe. */
  expiresAt: string | null;
  /** Días para que venza el token (null si no vence o no se sabe). */
  daysLeft?: number | null;
  adAccount: { id: string; name: string; currency: string } | null;
  page: { id: string; name: string } | null;
};

export type GsInsights = { spend: number; impressions: number; clicks: number; linkClicks?: number; conversations: number };
export type GsLeadStats = { byAd: Record<string, { leads: number; qualified: number }>; leads: number; qualified: number };
export type GsLocation = { key: string; name: string; type: "country" | "region" | "city"; countryCode: string; region?: string | null };
export type GsPlacementRow = { platform: string; position: string; spend: number; impressions: number; conversations: number };
export type GsCampaignDetail = {
  id: string;
  name: string;
  status: string;
  dailyBudget: number | null;
  endTime: string | null;
  targeting: Targeting | null;
  message: string | null;
  headline: string | null;
  cta: string | null;
};
export type GsCampaign = { id: string; name: string; status: string; dailyBudget: number | null; endTime: string | null; adIds: string[] };

type Ops = {
  status: [Record<string, never>, MetaStatus];
  // `returnTo` tiene que ser https y de *.ghosty.studio (gs lo valida); `email` = quien conecta.
  connect_url: [{ returnTo: string; email?: string | null }, { url: string }];
  assets: [Record<string, never>, { adAccounts: { id: string; name: string; currency: string }[]; pages: { id: string; name: string }[] }];
  select: [{ adAccountId: string; pageId: string }, Record<string, never>];
  locations: [{ q: string }, { items: GsLocation[] }];
  interests: [{ q: string }, { items: { id: string; name: string; audienceMin: number; audienceMax: number; path: string[] }[] }];
  estimate: [{ targeting: Targeting; web?: boolean }, { lower: number; upper: number }];
  // En video Meta no da iframe: viene `note` para enseñarla en su lugar.
  preview: [{ proposal: Proposal }, { iframeSrc: string | null; note: string | null }];
  campaigns: [Record<string, never>, { items: GsCampaign[] }];
  insights: [{ campaignIds: string[] }, { byCampaign: Record<string, GsInsights> }];
  lead_stats: [{ adIds: string[] }, GsLeadStats];
  create_paused: [{ proposal: Proposal; requestedBy: string }, { campaignId: string; adsetId: string; adId: string }];
  set_status: [{ campaignId: string; status: "ACTIVE" | "PAUSED"; by: string }, Record<string, never>];
  // Lo que HOY tiene la campaña en Meta (la segmentación, en nuestro formato).
  campaign_detail: [{ campaignId: string }, GsCampaignDetail];
  // Cambia la segmentación (y la fecha de fin) de TODOS sus conjuntos. Lo pica una persona.
  update_targeting: [{ campaignId: string; targeting: Targeting; endTime?: string; by: string }, Record<string, never>];
  review: [{ campaignId: string }, { state: string; reasons: string[]; ads: { id: string; status: string; reasons: string[] }[] }];
  placements: [{ campaignId: string }, { rows: GsPlacementRow[] }];
  set_placements: [{ campaignId: string; publisherPlatforms: string[]; by: string }, Record<string, never>];
  // Anuncio nuevo con otro copy/botón/creativo; el viejo se pausa. Meta lo revisa de nuevo.
  replace_ad: [{ campaignId: string; message: string; headline?: string; cta?: string; mediaUrl: string; link?: string; by: string }, { adId: string }];
  archive: [{ campaignId: string; by: string }, Record<string, never>];
  set_budget: [{ campaignId: string; dailyBudget: number; by: string }, Record<string, never>];
};

export type AdsOp = keyof Ops;

export async function gsAds<K extends AdsOp>(op: K, args: Ops[K][0] = {} as Ops[K][0]): Promise<GsResult<Ops[K][1]>> {
  const t0 = Date.now();
  const done = <R extends { ok: boolean }>(r: R): R => {
    // Traza de cada llamada: si una tool de ads «se cuelga», el journal dice si fue gs o no.
    console.log(`[ads gs ${op} ${Date.now() - t0}ms] ${r.ok ? "ok" : `error: ${String((r as { error?: string }).error).slice(0, 160)}`}`);
    return r;
  };
  return done(await gsAdsRaw(op, args));
}

async function gsAdsRaw<K extends AdsOp>(op: K, args: Ops[K][0]): Promise<GsResult<Ops[K][1]>> {
  try {
    const { nativeRuntimeBase, partnerHeaders } = await import("../ghosty-runtime.server");
    const { currentNamespace } = await import("../tenant.server");
    const base = await nativeRuntimeBase();
    if (!base) return { ok: false, error: "este espacio no está conectado a Ghosty Studio" };
    const body = JSON.stringify({ op, ...args });
    const res = await fetch(`${base}/api/v2/partners/meta-ads`, {
      method: "POST",
      headers: partnerHeaders(body, await currentNamespace()),
      body,
      signal: AbortSignal.timeout(op === "create_paused" ? 120_000 : ["update_targeting", "replace_ad", "set_placements", "set_budget", "archive"].includes(op) ? 60_000 : 20_000),
    });
    const j = (await res.json().catch(() => null)) as ({ ok?: boolean; error?: string } & Record<string, unknown>) | null;
    if (res.status === 404 && !j?.error) return { ok: false, error: "Ghosty Studio todavía no tiene la conexión con Meta Ads" };
    if (!j) return { ok: false, error: `Ghosty Studio no contestó bien (${res.status})` };
    if (!res.ok || j.ok === false) return { ok: false, error: String(j.error ?? `error ${res.status}`) };
    return { ...(j as object), ok: true } as GsResult<Ops[K][1]>;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: /timeout|aborted/i.test(msg) ? "Meta tardó demasiado en contestar; inténtalo otra vez" : `no pude hablar con Ghosty Studio: ${msg}` };
  }
}

/** Estado de la conexión con Meta; desconectado si gs no contesta (la UI no se rompe). */
export async function metaStatus(): Promise<MetaStatus & { error?: string }> {
  const r = await gsAds("status");
  if (!r.ok) return { connected: false, expiresAt: null, daysLeft: null, adAccount: null, page: null, error: r.error };
  return { connected: !!r.connected, expiresAt: r.expiresAt ?? null, daysLeft: r.daysLeft ?? null, adAccount: r.adAccount ?? null, page: r.page ?? null };
}

// ── Google Ads (`POST /api/v2/partners/google-ads`) ─────────────────────────────────────────
// Sin OAuth del cliente: gs lee con su service account, a la que el cliente agrega como usuario
// Estándar en su cuenta de Google Ads (o vincula a la MCC de Ghosty). Mismo «nunca lanza».

export type GoogleLink = { customerId: string; name: string | null; currency: string | null; status: "pending" | "choose" | "linked"; via: "direct" | "mcc"; oauthEmail?: string | null; oauth?: boolean };
export type GoogleAccount = { customerId: string; name: string; currency: string | null; loginCustomerId: string | null; taken: boolean };
export type GoogleStatus = { configured: boolean; serviceAccount: string | null; mcc: string | null; link: GoogleLink | null };
export type GoogleCampaign = { id: string; name: string; status: string; configured: string | null; reasons: string[]; channel: string | null; dailyBudget: number | null };
export type GoogleInsights = { spend: number; impressions: number; clicks: number; conversions: number; conversionsValue: number };
export type GoogleGeoSuggestion = { id: string; name: string; canonicalName: string; type: string; countryCode: string };
export type GoogleKeywordIdea = { text: string; avgMonthlySearches: number | null; competition: string | null; lowBid: number | null; highBid: number | null };
/** Una falla de Google Ads: con `policy` cuando un título o descripción violó una política. */
export type GoogleResult<T> = ({ ok: true } & T) | { ok: false; error: string; policy?: GooglePolicyIssue[] };

type GoogleOps = {
  status: [Record<string, never>, GoogleStatus];
  link: [{ customerId: string; by: string }, GoogleStatus];
  connect_url: [{ returnTo: string; email: string | null; locale?: string }, { url: string }];
  accounts: [Record<string, never>, { items: GoogleAccount[] }];
  select: [{ customerId: string; by: string }, GoogleStatus];
  unlink: [{ by: string }, Record<string, never>];
  campaigns: [Record<string, never>, { items: GoogleCampaign[] }];
  insights: [{ campaignIds?: string[]; days?: number }, { desde: string; hasta: string; currency: string | null; byCampaign: Record<string, GoogleInsights> }];
  set_status: [{ campaignId: string; status: "ACTIVE" | "PAUSED"; by: string }, Record<string, never>];
  // Campañas de Búsqueda (2026-10-22): buscar zonas e ideas de palabras, validar (validateOnly),
  // crear EN PAUSA en un solo mutate y cambiar el presupuesto. Crear/presupuesto los pica una persona.
  locations: [{ q: string }, { locations: GoogleGeoSuggestion[] }];
  keyword_ideas: [{ seeds: string[]; url?: string; locationIds: string[] }, { ideas: GoogleKeywordIdea[] }];
  validate: [{ proposal: GoogleProposalForGs }, Record<string, never>];
  create_paused: [{ proposal: GoogleProposalForGs; requestedBy: string }, { campaignId: string; adGroupId: string; adId: string; budgetId: string; measured: boolean }];
  set_budget: [{ campaignId: string; dailyBudget: number; by: string }, Record<string, never>];
};
export type GoogleAdsOp = keyof GoogleOps;

/** Cuánto se espera a gs por operación: crear hace validateOnly + el mutate real. */
const GOOGLE_TIMEOUT: Partial<Record<GoogleAdsOp, number>> = { create_paused: 120_000, set_status: 60_000, set_budget: 60_000, validate: 60_000 };

export async function googleAds<K extends GoogleAdsOp>(op: K, args: GoogleOps[K][0] = {} as GoogleOps[K][0]): Promise<GoogleResult<GoogleOps[K][1]>> {
  if (!GOOGLE_ADS_IN_TEAMS) return { ok: false, error: GOOGLE_ADS_MOVED };
  const t0 = Date.now();
  let r: GoogleResult<GoogleOps[K][1]>;
  try {
    const { nativeRuntimeBase, partnerHeaders } = await import("../ghosty-runtime.server");
    const { currentNamespace } = await import("../tenant.server");
    const base = await nativeRuntimeBase();
    if (!base) return { ok: false, error: "este espacio no está conectado a Ghosty Studio" };
    const body = JSON.stringify({ op, ...args });
    const res = await fetch(`${base}/api/v2/partners/google-ads`, {
      method: "POST",
      headers: partnerHeaders(body, await currentNamespace()),
      body,
      signal: AbortSignal.timeout(GOOGLE_TIMEOUT[op] ?? 30_000),
    });
    const j = (await res.json().catch(() => null)) as ({ ok?: boolean; error?: string } & Record<string, unknown>) | null;
    if (res.status === 404 && !j?.error) r = { ok: false, error: "Ghosty Studio todavía no tiene la conexión con Google Ads" };
    else if (!j) r = { ok: false, error: `Ghosty Studio no contestó bien (${res.status})` };
    else if (!res.ok || j.ok === false)
      r = { ok: false, error: String(j.error ?? `error ${res.status}`), ...(Array.isArray(j.policy) ? { policy: j.policy as GooglePolicyIssue[] } : {}) };
    else r = { ...(j as object), ok: true } as GoogleResult<GoogleOps[K][1]>;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    r = { ok: false, error: /timeout|aborted/i.test(msg) ? "Google Ads tardó demasiado en contestar; inténtalo otra vez" : `no pude hablar con Ghosty Studio: ${msg}` };
  }
  console.log(`[ads gs google ${op} ${Date.now() - t0}ms] ${r.ok ? "ok" : `error: ${String((r as { error?: string }).error).slice(0, 160)}`}`);
  return r;
}

/** Estado de Google Ads; sin vincular si gs no contesta (la UI no se rompe). */
export async function googleStatus(): Promise<GoogleStatus & { error?: string }> {
  if (!GOOGLE_ADS_IN_TEAMS) return { configured: false, serviceAccount: null, mcc: null, link: null };
  const r = await googleAds("status");
  if (!r.ok) return { configured: false, serviceAccount: null, mcc: null, link: null, error: r.error };
  return { configured: r.configured, serviceAccount: r.serviceAccount, mcc: r.mcc, link: r.link };
}
