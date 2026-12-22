// Campañas de Ghosty Ads: persistencia, botones y publicación en el hilo.
//
// La plataforma publica las tarjetas y aplica cada cambio con guardia (`WHERE status = ?`):
// dos clics a «Crear en pausa» crean UNA campaña. El agente sólo propone
// (`ads_proposal_submit`); crear, prender, pausar y cambiar presupuesto los pica una persona
// desde su tarjeta, y cada uno queda en el hilo con su nombre.
import { dbq } from "../../dbq.server";
import { adsStatusLabel, nextAdsStatus, type AdsEvent, type AdsPlatform, type AdsStatus } from "./ads-flow";
import {
  attachmentIdOf,
  budgetRejection,
  changedFields,
  describeChanges,
  funnelOf,
  mxn,
  liveChangeDiff,
  parseReview,
  reviewNotice,
  REVIEW_LABELS,
  type Funnel,
  type LiveChange,
  type LiveState,
  type Review,
  type ReviewState,
  type Targeting,
  type Proposal,
  type ProposalField,
  type StoredProposal,
} from "./ads-proposal";
import { googleAds, gsAds, type GsCampaign } from "./ads-gs.server";
import {
  googleChangedFields,
  googleForGs,
  googleMaxTotal,
  describeGoogleChanges,
  isGoogleProposal,
  type GoogleField,
  type GooglePolicyIssue,
  type GoogleProposal,
  type StoredGoogleProposal,
} from "./ads-google-proposal";
import { versionLine } from "../../lib/ads-links";

export const ADS_HANDLE = "ads";

export type PendingChange = LiveChange & { proposedBy: string; at: number };

export type Campaign = {
  id: number;
  channelId: number;
  /** meta | google. En una de Google, `proposal` es sólo la vista común (nombre, presupuesto,
   *  fin) para listas y reportes; la propuesta de Búsqueda completa va en `google`. */
  platform: AdsPlatform;
  google: StoredGoogleProposal | null;
  googleCampaignId: string | null;
  googleAdGroupId: string | null;
  googleAdId: string | null;
  googleBudgetId: string | null;
  rootMsgId: number | null;
  cardMsgId: number | null;
  title: string;
  status: AdsStatus;
  proposal: StoredProposal;
  metaCampaignId: string | null;
  metaAdsetId: string | null;
  metaAdId: string | null;
  adIds: string[];
  requestedBy: string;
  approvedBy: string | null;
  error: string | null;
  imported: boolean;
  /** Cambios a la campaña en Meta que esperan [Aplicar en Meta]. */
  pending: PendingChange | null;
  createdAt: number;
  updatedAt: number;
};

function parseJson<T>(s: unknown, fallback: T): T {
  try {
    return s ? (JSON.parse(String(s)) as T) : fallback;
  } catch {
    return fallback;
  }
}

/** Fin de una campaña de Google (YYYY-MM-DD) como ISO a las 23:59 de la Ciudad de México. */
const endOfDayCdmx = (d: string | undefined) => (d ? `${d}T23:59:00-06:00` : "");

/** Lo común de una propuesta de Google con la forma de la de Meta (nombre, presupuesto, fin). */
export function commonView(g: GoogleProposal): StoredProposal {
  return { name: g.name, dailyBudget: g.dailyBudget, endTime: endOfDayCdmx(g.endDate) } as StoredProposal;
}

const toCampaign = (r: Record<string, any>): Campaign => {
  const adIds = parseJson<string[]>(r.ad_ids, []);
  const platform: AdsPlatform = r.platform === "google" ? "google" : "meta";
  const raw = parseJson<Record<string, unknown>>(r.proposal_json, {});
  const google = platform === "google" && isGoogleProposal(raw) ? (raw as StoredGoogleProposal) : null;
  return {
    id: Number(r.id),
    channelId: Number(r.channel_id),
    platform,
    google,
    googleCampaignId: r.google_campaign_id ?? null,
    googleAdGroupId: r.google_ad_group_id ?? null,
    googleAdId: r.google_ad_id ?? null,
    googleBudgetId: r.google_budget_id ?? null,
    rootMsgId: r.root_msg_id != null ? Number(r.root_msg_id) : null,
    cardMsgId: r.card_msg_id != null ? Number(r.card_msg_id) : null,
    title: String(r.title),
    status: r.status as AdsStatus,
    proposal: google ? commonView(google) : (raw as StoredProposal),
    metaCampaignId: r.meta_campaign_id ?? null,
    metaAdsetId: r.meta_adset_id ?? null,
    metaAdId: r.meta_ad_id ?? null,
    adIds: adIds.length ? adIds : r.meta_ad_id ? [String(r.meta_ad_id)] : [],
    requestedBy: String(r.requested_by),
    approvedBy: r.approved_by ?? null,
    error: r.error ?? null,
    // sqld devuelve TODO como texto: `!!"0"` es true (así salían #2–#5 como «importada»).
    imported: Number(r.imported) === 1,
    pending: parseJson<PendingChange | null>(r.pending_json, null),
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
  };
};

export async function getCampaign(id: number): Promise<Campaign | null> {
  const rows = await dbq("SELECT * FROM gt_ads_campaigns WHERE id = ?", [id]);
  return rows[0] ? toCampaign(rows[0]) : null;
}

/** Campañas de un room (la más nueva primero). */
export async function campaignsOf(channelIds: number[]): Promise<Campaign[]> {
  if (!channelIds.length) return [];
  const rows = await dbq(
    `SELECT * FROM gt_ads_campaigns WHERE channel_id IN (${channelIds.map(() => "?").join(",")}) ORDER BY id DESC LIMIT 500`,
    channelIds,
  ).catch(() => []);
  return rows.map(toCampaign);
}

/** La campaña que se propuso en este hilo (la última), si hay. */
export async function campaignOfThread(channelId: number, rootMsgId: number): Promise<Campaign | null> {
  const rows = await dbq("SELECT * FROM gt_ads_campaigns WHERE channel_id = ? AND root_msg_id = ? ORDER BY id DESC LIMIT 1", [channelId, rootMsgId]);
  return rows[0] ? toCampaign(rows[0]) : null;
}

/**
 * Aplica un evento con guardia: sólo si la fila sigue en el estado leído. Lanza con un
 * mensaje para la persona si no aplica o si otra persona se adelantó.
 */
export async function applyAdsEvent(c: Campaign, event: AdsEvent, patch: Record<string, unknown> = {}): Promise<Campaign> {
  const next = nextAdsStatus(c.status, event);
  if (!next) throw new Error(`la campaña #${c.id} está «${adsStatusLabel(c.status)}»: eso no aplica ahora`);
  const cols = Object.keys(patch);
  const sets = ["status = ?", "updated_at = unixepoch()", ...cols.map((k) => `${k} = ?`)];
  const rows = await dbq(`UPDATE gt_ads_campaigns SET ${sets.join(", ")} WHERE id = ? AND status = ? RETURNING *`, [
    next,
    ...cols.map((k) => patch[k] as never),
    c.id,
    c.status,
  ]);
  if (!rows[0]) throw new Error(`la campaña #${c.id} cambió mientras tanto; vuelve a mirarla`);
  const { refreshRoom } = await import("./factory-runs.server");
  void refreshRoom(c.channelId);
  return toCampaign(rows[0]);
}

// ── Publicar en el room ──────────────────────────────────────────────────────

async function adsIdentity() {
  const { resolvedAgents } = await import("../../agents.server");
  const a = (await resolvedAgents().catch(() => [])).find((x) => x.handle === ADS_HANDLE);
  return { handle: ADS_HANDLE, name: a?.name ?? "Ads", avatar: a?.avatar ?? "" };
}

/** Publica con la cara de @ads (en el hilo si `parentId`). `postAgent` no despierta a nadie. */
export async function postAsAds(channelId: number, parentId: number | null, body: string): Promise<number | null> {
  try {
    const db = await import("../../db.server");
    const bus = await import("../bus.server");
    const { currentNamespace } = await import("../tenant.server");
    const who = await adsIdentity();
    const { id } = await db.postAgent(channelId, parentId, body, "msg", who.handle, who.name, "general", who.avatar);
    const msg = await db.getMessage(id);
    if (msg) bus.publish(bus.ch.room(await currentNamespace(), channelId), { t: "message:new", msg });
    return id;
  } catch (e) {
    console.error("[ads] no pude publicar en el room", e);
    return null;
  }
}

export const adsProposalFence = (campaignId: number) => "```gt-ads-proposal\n" + JSON.stringify({ campaignId }) + "\n```";
export const adsCampaignFence = (campaignId: number) => "```gt-ads-campaign\n" + JSON.stringify({ campaignId }) + "\n```";

/** En el hilo de la campaña; si no tiene hilo (importada), top-level en su room. */
async function postInThread(c: Campaign, body: string) {
  const id = await postAsAds(c.channelId, c.rootMsgId, body);
  // Los de una campaña de Google pueden citar lo que contestó Google: se etiquetan como sus datos.
  if (id && c.platform === "google") await (await import("../../db.server")).setMessageGoogleData(id).catch(() => {});
  return id;
}

/** La tarjeta viva (`gt-ads-campaign`), UNA vez por campaña. Nunca lanza. */
export async function ensureCampaignCard(c: Campaign): Promise<void> {
  try {
    const rows = await dbq("SELECT card_msg_id FROM gt_ads_campaigns WHERE id = ?", [c.id]);
    if (rows[0]?.card_msg_id) return;
    const id = await postInThread(c, adsCampaignFence(c.id));
    if (id) await dbq("UPDATE gt_ads_campaigns SET card_msg_id = ? WHERE id = ? AND card_msg_id IS NULL", [id, c.id]);
  } catch (e) {
    console.error("[ads] no pude publicar la tarjeta de la campaña", e);
  }
}

// ── El creativo ──────────────────────────────────────────────────────────────

/** ¿Ese adjunto se subió a ESTE room? (con el id de otro, se filtraría un archivo ajeno). */
export async function attachmentInChannel(fileId: string, channelId: number): Promise<boolean> {
  const rows = await dbq(
    `SELECT 1 FROM gc_attachments a JOIN gc_messages m ON m.id = a.message_id WHERE a.file_id = ? AND m.channel_id = ? LIMIT 1`,
    [fileId, channelId],
  ).catch(() => []);
  return rows.length > 0;
}

/**
 * La propuesta tal como la necesita gs: un adjunto del room se vuelve una URL firmada
 * fresca (vale ~1 h; se acuña al picar el botón, no al proponer, porque la persona puede
 * tardar días en decidir). Meta la baja una vez al crear el anuncio.
 */
export async function forGs(c: { channelId: number; proposal: StoredProposal }): Promise<Proposal | { error: string }> {
  const { estimate: _e, previewSrc: _p, previewNote: _n, ...p } = c.proposal;
  const fileId = attachmentIdOf(p.mediaUrl);
  if (!fileId) return p;
  if (!(await attachmentInChannel(fileId, c.channelId))) return { error: "el creativo no es un adjunto de este room" };
  const { mintReadUrl } = await import("../easybits-files.server");
  const url = await mintReadUrl(fileId).catch(() => null);
  return url ? { ...p, mediaUrl: url } : { error: "no pude abrir el creativo adjunto" };
}

// ── Versiones de la propuesta ────────────────────────────────────────────────

export const AGENT_EDITOR = "@ads";

export type ProposalVersion = {
  version: number;
  proposal: Proposal;
  previewSrc: string | null;
  previewNote: string | null;
  estimate: { lower: number; upper: number } | null;
  editedBy: string;
  changedFields: ProposalField[];
  createdAt: number;
};

const bare = (p: StoredProposal): Proposal => {
  const { estimate: _e, previewSrc: _s, previewNote: _n, ...rest } = p;
  return rest;
};

export async function listVersions(campaignId: number): Promise<ProposalVersion[]> {
  const rows = await dbq("SELECT * FROM gt_ads_proposal_versions WHERE campaign_id = ? ORDER BY version DESC", [campaignId]).catch(() => []);
  return rows.map((r) => ({
    version: Number(r.version),
    proposal: parseJson<Proposal>(r.proposal_json, {} as Proposal),
    previewSrc: r.preview_src ?? null,
    previewNote: r.preview_note ?? null,
    estimate: parseJson<{ lower: number; upper: number } | null>(r.estimate_json, null),
    editedBy: String(r.edited_by),
    changedFields: parseJson<ProposalField[]>(r.changed_fields, []),
    createdAt: Number(r.created_at ?? 0),
  }));
}

async function insertVersion(campaignId: number, version: number, p: StoredProposal | StoredGoogleProposal, editedBy: string, changed: (ProposalField | GoogleField)[] | null) {
  const { previewSrc, previewNote, estimate } = p as Partial<StoredProposal>;
  await dbq(
    `INSERT INTO gt_ads_proposal_versions (campaign_id, version, proposal_json, preview_src, preview_note, estimate_json, edited_by, changed_fields)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      campaignId,
      version,
      JSON.stringify(isGoogleProposal(p) ? bareGoogle(p) : bare(p as StoredProposal)),
      previewSrc ?? null,
      previewNote ?? null,
      estimate ? JSON.stringify(estimate) : null,
      editedBy,
      changed ? JSON.stringify(changed) : null,
    ],
  );
}

const bareGoogle = (p: StoredGoogleProposal): GoogleProposal => {
  const { policy: _p, ...rest } = p;
  return rest;
};

/** La v1 de una campaña recién propuesta. */
export async function recordFirstVersion(campaignId: number, p: StoredProposal | StoredGoogleProposal, editedBy: string): Promise<void> {
  await insertVersion(campaignId, 1, p, editedBy, null).catch(() => {});
}

/**
 * Estimado y vista previa de gs para una versión. Best-effort: sin ellos la versión se guarda
 * igual y la tarjeta los vuelve a pedir. El estimado se reusa si la segmentación no cambió.
 */
export async function previewFor(channelId: number, p: Proposal, prev?: StoredProposal | null): Promise<StoredProposal & { previewError?: string }> {
  const sameTargeting = !!prev?.estimate && JSON.stringify(prev.targeting) === JSON.stringify(p.targeting) && !prev.link === !p.link;
  const media = await forGs({ channelId, proposal: p });
  const [est, pv] = await Promise.all([
    sameTargeting ? Promise.resolve(null) : gsAds("estimate", { targeting: p.targeting, web: Boolean(p.link) }),
    "error" in media ? Promise.resolve(null) : gsAds("preview", { proposal: media }),
  ]);
  return {
    ...p,
    estimate: sameTargeting ? prev!.estimate : est?.ok ? { lower: est.lower, upper: est.upper } : null,
    previewSrc: pv?.ok ? pv.iframeSrc : null,
    previewNote: pv?.ok ? pv.note : null,
    ...(pv && !pv.ok ? { previewError: pv.error } : "error" in media ? { previewError: media.error } : {}),
  };
}

/**
 * Guarda una versión nueva de la propuesta (de @ads o de una persona que editó la tarjeta)
 * y la vuelve la vigente. La MISMA tarjeta se repinta (refresh del room) y el hilo lo dice en
 * una línea. Sólo mientras la campaña siga en propuesta.
 */
export async function saveVersion(
  c: Campaign,
  next: Proposal,
  editor: { editedBy: string; display: string },
  /** Se pidió desde otro hilo: ahí va también la línea (que abre el panel). */
  alsoIn: { channelId: number; parentId: number | null } | null = null,
): Promise<{ version: number; changed: ProposalField[]; previewError?: string }> {
  if (c.status !== "proposal") throw new Error(`la campaña #${c.id} ya no es propuesta: su propuesta no se edita`);
  const changed = changedFields(bare(c.proposal), next);
  if (!changed.length) throw new Error("no cambió nada respecto a la versión vigente");
  const versions = await listVersions(c.id);
  // Propuestas anteriores a las versiones: la de hoy queda como v1 antes de guardar la v2.
  if (!versions.length) await insertVersion(c.id, 1, c.proposal, AGENT_EDITOR, null).catch(() => {});
  const version = (versions[0]?.version ?? 1) + 1;
  const stored = await previewFor(c.channelId, next, c.proposal);
  const { previewError, ...clean } = stored;
  try {
    await insertVersion(c.id, version, clean, editor.editedBy, changed);
  } catch {
    throw new Error("alguien más guardó una versión al mismo tiempo; vuelve a mirarla");
  }
  const rows = await dbq(
    "UPDATE gt_ads_campaigns SET proposal_json = ?, title = ?, updated_at = unixepoch() WHERE id = ? AND status = 'proposal' RETURNING id",
    [JSON.stringify(clean), next.name.slice(0, 120), c.id],
  );
  if (!rows.length) throw new Error(`la campaña #${c.id} cambió mientras tanto; vuelve a mirarla`);
  await postInThread(
    c,
    // Formato fijo (lib/ads-links): en el hilo la línea se vuelve el link a esa versión.
    editor.editedBy === AGENT_EDITOR ? versionLine("@ads", null, c.id, version) : versionLine(editor.display, describeChanges(changed), c.id, version),
  );
  if (alsoIn) {
    await postAsAds(
      alsoIn.channelId,
      alsoIn.parentId,
      editor.editedBy === AGENT_EDITOR ? versionLine("@ads", null, c.id, version) : versionLine(editor.display, describeChanges(changed), c.id, version),
    );
  }
  const { refreshRoom } = await import("./factory-runs.server");
  void refreshRoom(c.channelId);
  return { version, changed, ...(previewError ? { previewError } : {}) };
}

// ── Versiones de una propuesta de Google ─────────────────────────────────────

export type GoogleVersion = { version: number; proposal: GoogleProposal; editedBy: string; changedFields: GoogleField[]; createdAt: number };

export async function listGoogleVersions(campaignId: number): Promise<GoogleVersion[]> {
  const rows = await dbq("SELECT * FROM gt_ads_proposal_versions WHERE campaign_id = ? ORDER BY version DESC", [campaignId]).catch(() => []);
  return rows
    .map((r) => ({
      version: Number(r.version),
      proposal: parseJson<GoogleProposal>(r.proposal_json, {} as GoogleProposal),
      editedBy: String(r.edited_by),
      changedFields: parseJson<GoogleField[]>(r.changed_fields, []),
      createdAt: Number(r.created_at ?? 0),
    }))
    .filter((v) => isGoogleProposal(v.proposal));
}

/**
 * Versión nueva de una propuesta de Google (de @ads o de una persona en la tarjeta). Mismo
 * patrón que `saveVersion`: la MISMA tarjeta se repinta y el hilo lo dice en una línea. Al
 * guardar se borra el rechazo de política anterior (ya se corrigió o se volverá a validar).
 */
export async function saveGoogleVersion(
  c: Campaign,
  next: GoogleProposal,
  editor: { editedBy: string; display: string },
  alsoIn: { channelId: number; parentId: number | null } | null = null,
): Promise<{ version: number; changed: GoogleField[] }> {
  if (c.platform !== "google" || !c.google) throw new Error(`la campaña #${c.id} no es de Google`);
  if (c.status !== "proposal") throw new Error(`la campaña #${c.id} ya no es propuesta: su propuesta no se edita`);
  const changed = googleChangedFields(bareGoogle(c.google), next);
  if (!changed.length) throw new Error("no cambió nada respecto a la versión vigente");
  const versions = await listGoogleVersions(c.id);
  if (!versions.length) await insertVersion(c.id, 1, c.google, AGENT_EDITOR, null).catch(() => {});
  const version = (versions[0]?.version ?? 1) + 1;
  try {
    await insertVersion(c.id, version, next, editor.editedBy, changed);
  } catch {
    throw new Error("alguien más guardó una versión al mismo tiempo; vuelve a mirarla");
  }
  const rows = await dbq(
    "UPDATE gt_ads_campaigns SET proposal_json = ?, title = ?, updated_at = unixepoch() WHERE id = ? AND status = 'proposal' RETURNING id",
    [JSON.stringify(next), next.name.slice(0, 120), c.id],
  );
  if (!rows.length) throw new Error(`la campaña #${c.id} cambió mientras tanto; vuelve a mirarla`);
  const line = editor.editedBy === AGENT_EDITOR ? versionLine("@ads", null, c.id, version) : versionLine(editor.display, describeGoogleChanges(changed), c.id, version);
  await postInThread(c, line);
  if (alsoIn) await postAsAds(alsoIn.channelId, alsoIn.parentId, line);
  const { refreshRoom } = await import("./factory-runs.server");
  void refreshRoom(c.channelId);
  return { version, changed };
}

/** «Abrir en Google Ads ↗»: la campaña en la cuenta vinculada (`__c` = cliente sin guiones). */
export function googleAdsUrl(campaignId: string, customerId: string | null | undefined): string {
  const q = new URLSearchParams({ campaignId });
  const c = String(customerId ?? "").replace(/\D/g, "");
  if (c) q.set("__c", c);
  return `https://ads.google.com/aw/campaigns?${q.toString()}`;
}

/** Guarda en la fila el rechazo de política de Google (para resaltar el título culpable). */
async function savePolicy(c: Campaign, policy: GooglePolicyIssue[] | undefined) {
  if (!c.google) return;
  await dbq("UPDATE gt_ads_campaigns SET proposal_json = ? WHERE id = ?", [JSON.stringify({ ...c.google, policy: policy?.length ? policy : null }), c.id]).catch(() => {});
}

/** Texto legible de un rechazo de política: «Título 3 («…»): motivo». */
export function policyText(policy: GooglePolicyIssue[] | undefined): string {
  if (!policy?.length) return "";
  const label = { headlines: "Título", descriptions: "Descripción", keywords: "Palabra clave" } as const;
  return policy.map((x) => `${label[x.field] ?? x.field} ${x.index + 1} («${x.text}»): ${x.reason}`).join("; ");
}

/** [Crear en pausa] de Google: presupuesto, campaña, grupo, palabras y anuncio en UN mutate de gs. */
async function createPausedGoogle(c: Campaign, me: Who): Promise<Campaign> {
  if (!c.google) throw new Error("la propuesta de Google no se pudo leer");
  const claimed = await applyAdsEvent(c, "create", { approved_by: me.sub, error: null });
  const r = await googleAds("create_paused", { proposal: googleForGs(c.google), requestedBy: me.sub });
  if (!r.ok) {
    const why = [r.error, policyText(r.policy)].filter(Boolean).join(" — ");
    const failed = await applyAdsEvent(claimed, "create_failed", { error: why.slice(0, 1000) });
    await savePolicy(failed, r.policy);
    await postInThread(
      failed,
      `⚠️ No se pudo crear la campaña #${c.id} en Google Ads: ${why}\nNo se gastó nada. Corrígelo en la tarjeta (o con @ads) y dale «Reintentar».`,
    );
    throw new Error(why);
  }
  const done = await applyAdsEvent(claimed, "created", {
    google_campaign_id: r.campaignId,
    google_ad_group_id: r.adGroupId,
    google_ad_id: r.adId,
    google_budget_id: r.budgetId,
  });
  await savePolicy(done, undefined);
  await postInThread(
    done,
    `⏸️ ${whoName(me)} creó la campaña #${c.id} **en pausa** en Google Ads (Búsqueda). No gasta nada hasta que alguien la prenda desde su tarjeta.` +
      (r.measured ? " Las llamadas desde el anuncio se miden como conversión." : " ⚠️ Sin medición de llamadas: no lleva teléfono."),
  );
  await ensureCampaignCard(done);
  return done;
}

// ── Los botones ──────────────────────────────────────────────────────────────

type Who = { sub: string; name?: string | null };
const whoName = (me: Who) => me.name || "Alguien";

/** [Crear en pausa]: la campaña, el conjunto y el anuncio nacen en PAUSED en Meta. */
export async function createPaused(c: Campaign, me: Who): Promise<Campaign> {
  if (c.platform === "google") return createPausedGoogle(c, me);
  const claimed = await applyAdsEvent(c, "create", { approved_by: me.sub, error: null });
  const p = await forGs(claimed);
  const r = "error" in p ? { ok: false as const, error: p.error } : await gsAds("create_paused", { proposal: p, requestedBy: me.sub });
  if (!r.ok) {
    const failed = await applyAdsEvent(claimed, "create_failed", { error: r.error.slice(0, 1000) });
    await postInThread(failed, `⚠️ No se pudo crear la campaña #${c.id} en Meta: ${r.error}\nNo se gastó nada. Corrígelo con @ads o vuelve a intentarlo desde la tarjeta.`);
    throw new Error(r.error);
  }
  const done = await applyAdsEvent(claimed, "created", {
    meta_campaign_id: r.campaignId,
    meta_adset_id: r.adsetId,
    meta_ad_id: r.adId,
    ad_ids: JSON.stringify([r.adId]),
  });
  await postInThread(
    done,
    `⏸️ ${whoName(me)} creó la campaña #${c.id} **en pausa** en Meta. No gasta nada hasta que alguien la prenda desde su tarjeta.`,
  );
  // La tarjeta de la propuesta ES la de la campaña (card_msg_id apunta a ella desde que se
  // propuso): esto sólo publica otra para las propuestas viejas que no la tenían ligada.
  await ensureCampaignCard(done);
  return done;
}

/** [Cancelar] una propuesta (o una que falló al crearse). No toca Meta ni Google. */
export async function cancelCampaign(c: Campaign, me: Who): Promise<Campaign> {
  const next = await applyAdsEvent(c, "cancel", { approved_by: me.sub });
  await postInThread(next, `✖️ ${whoName(me)} canceló la propuesta #${c.id}. En ${c.platform === "google" ? "Google Ads" : "Meta"} no se creó nada.`);
  return next;
}

/** [Reintentar] tras un error: vuelve a propuesta para picar «Crear en pausa» otra vez. */
export async function retryCampaign(c: Campaign): Promise<Campaign> {
  return applyAdsEvent(c, "retry", { error: null });
}

/**
 * [Prender] / [Pausar]. Se reclama el estado ANTES de llamar a Meta (dos clics = una
 * llamada) y se regresa si Meta dice que no.
 */
export async function setStatus(c: Campaign, me: Who, to: "ACTIVE" | "PAUSED"): Promise<Campaign> {
  const google = c.platform === "google";
  const remoteId = google ? c.googleCampaignId : c.metaCampaignId;
  if (!remoteId) throw new Error(`la campaña todavía no existe en ${google ? "Google Ads" : "Meta"}`);
  const claimed = await applyAdsEvent(c, to === "ACTIVE" ? "activate" : "pause", { approved_by: me.sub });
  const r = google
    ? await googleAds("set_status", { campaignId: remoteId, status: to, by: me.sub })
    : await gsAds("set_status", { campaignId: remoteId, status: to, by: me.sub });
  if (!r.ok) {
    await dbq("UPDATE gt_ads_campaigns SET status = ?, approved_by = ?, updated_at = unixepoch() WHERE id = ? AND status = ?", [
      c.status,
      c.approvedBy,
      c.id,
      claimed.status,
    ]);
    const { refreshRoom } = await import("./factory-runs.server");
    void refreshRoom(c.channelId);
    throw new Error(r.error);
  }
  await postInThread(
    claimed,
    to === "ACTIVE"
      ? `▶️ ${whoName(me)} prendió la campaña #${c.id}${google ? " en Google Ads" : ""}: gasta hasta ${mxn(c.proposal.dailyBudget)} al día.`
      : `⏸️ ${whoName(me)} pausó la campaña #${c.id}${google ? " en Google Ads" : ""}. Deja de gastar.`,
  );
  return claimed;
}

/** [Cambiar presupuesto]: el diario en pesos. */
export async function setBudget(c: Campaign, me: Who, dailyBudget: number): Promise<Campaign> {
  const amount = Math.round(Number(dailyBudget) * 100) / 100;
  const bad = budgetRejection(amount);
  if (bad) throw new Error(bad);
  const google = c.platform === "google";
  const remoteId = google ? c.googleCampaignId : c.metaCampaignId;
  if (!remoteId) throw new Error(`la campaña todavía no existe en ${google ? "Google Ads" : "Meta"}`);
  if (nextAdsStatus(c.status, "budget") == null) throw new Error(`la campaña #${c.id} está «${adsStatusLabel(c.status)}»: su presupuesto ya no se cambia`);
  const r = google
    ? await googleAds("set_budget", { campaignId: remoteId, dailyBudget: amount, by: me.sub })
    : await gsAds("set_budget", { campaignId: remoteId, dailyBudget: amount, by: me.sub });
  if (!r.ok) throw new Error(r.error);
  const before = c.proposal.dailyBudget;
  const next = await applyAdsEvent(c, "budget", {
    approved_by: me.sub,
    proposal_json: JSON.stringify(google && c.google ? { ...c.google, dailyBudget: amount } : { ...c.proposal, dailyBudget: amount }),
  });
  await postInThread(
    next,
    `💰 ${whoName(me)} cambió el presupuesto de la campaña #${c.id}${google ? " en Google Ads" : ""}: ${mxn(before)} → **${mxn(amount)} al día**.` +
      (google && c.google
        ? (() => {
            const m = googleMaxTotal(amount, c.google.endDate, Date.now());
            return ` Máximo ~${mxn(m.total)} en ${m.days} días.`;
          })()
        : ""),
  );
  return next;
}

// ── Cambios a una campaña que ya está en Meta ────────────────────────────────

/** Lo que HOY tiene la campaña en Meta (segmentación, fecha, copy). null si gs no contesta. */
export async function liveDetail(c: Campaign) {
  if (!c.metaCampaignId) return null;
  const r = await gsAds("campaign_detail", { campaignId: c.metaCampaignId });
  return r.ok ? r : null;
}

/**
 * Deja cambios PENDIENTES (se suman a los que ya hubiera, campo por campo). No toca Meta:
 * los aplica una persona con [Aplicar en Meta]. Sólo en campañas en pausa o activas.
 */
export async function setPending(c: Campaign, change: LiveChange, proposedBy: string): Promise<PendingChange> {
  if (c.status !== "paused" && c.status !== "active") throw new Error(`la campaña #${c.id} está «${adsStatusLabel(c.status)}»: no se cambia`);
  const next: PendingChange = { ...(c.pending ?? {}), ...change, proposedBy, at: Math.floor(Date.now() / 1000) };
  await dbq("UPDATE gt_ads_campaigns SET pending_json = ?, updated_at = unixepoch() WHERE id = ?", [JSON.stringify(next), c.id]);
  const { refreshRoom } = await import("./factory-runs.server");
  void refreshRoom(c.channelId);
  return next;
}

export async function clearPending(c: Campaign): Promise<void> {
  await dbq("UPDATE gt_ads_campaigns SET pending_json = NULL, updated_at = unixepoch() WHERE id = ?", [c.id]);
  const { refreshRoom } = await import("./factory-runs.server");
  void refreshRoom(c.channelId);
}

/** Lo que HOY tiene la campaña, para comparar: Meta si contesta; si no, lo guardado. */
export function liveStateOf(c: Campaign, detail: Awaited<ReturnType<typeof liveDetail>>): LiveState {
  return {
    targeting: detail?.targeting ?? c.proposal.targeting ?? null,
    endTime: detail?.endTime ?? c.proposal.endTime ?? null,
    message: detail?.message ?? c.proposal.message ?? null,
    headline: detail?.headline ?? c.proposal.headline ?? null,
    cta: detail?.cta ?? c.proposal.cta ?? null,
    dailyBudget: detail?.dailyBudget ?? c.proposal.dailyBudget ?? null,
  };
}

/**
 * [Aplicar en Meta]: lo pendiente se aplica en este orden — segmentación y fecha
 * (`update_targeting`, a todos los conjuntos), ubicaciones (`set_placements`) y anuncio nuevo
 * (`replace_ad`, el viejo se pausa). Lo pica una persona; queda en el hilo quién y qué.
 * Si una parte falla, lo que ya se aplicó sale de lo pendiente y el resto se queda.
 */
export async function applyPending(c: Campaign, me: Who): Promise<Campaign> {
  const pending = c.pending;
  if (!pending) throw new Error("no hay cambios pendientes");
  if (!c.metaCampaignId) throw new Error("la campaña todavía no existe en Meta");
  if (c.status !== "paused" && c.status !== "active") throw new Error(`la campaña #${c.id} está «${adsStatusLabel(c.status)}»: no se cambia`);
  const detail = await liveDetail(c);
  const before = liveStateOf(c, detail);
  const diff = liveChangeDiff(before, pending);
  let proposal: StoredProposal = { ...c.proposal };
  let rest: PendingChange | null = { ...pending };
  let adIds = [...c.adIds];
  let metaAdId = c.metaAdId;
  const save = async () => {
    const left = rest && (rest.targeting || rest.endTime || rest.publisherPlatforms || rest.ad || rest.dailyBudget != null) ? rest : null;
    await dbq("UPDATE gt_ads_campaigns SET proposal_json = ?, pending_json = ?, meta_ad_id = ?, ad_ids = ?, approved_by = ?, updated_at = unixepoch() WHERE id = ?", [
      JSON.stringify(proposal),
      left ? JSON.stringify(left) : null,
      metaAdId,
      JSON.stringify(adIds),
      me.sub,
      c.id,
    ]);
  };
  try {
    if (pending.targeting || pending.endTime) {
      const targeting = pending.targeting ?? (before.targeting as Targeting | null);
      if (!targeting) throw new Error("no pude leer la segmentación actual de Meta; inténtalo otra vez");
      const r = await gsAds("update_targeting", {
        campaignId: c.metaCampaignId,
        targeting,
        ...(pending.endTime ? { endTime: pending.endTime } : {}),
        by: me.sub,
      });
      if (!r.ok) throw new Error(r.error);
      proposal = { ...proposal, targeting: { ...targeting, ...(proposal.targeting?.publisherPlatforms ? { publisherPlatforms: proposal.targeting.publisherPlatforms } : {}) }, ...(pending.endTime ? { endTime: pending.endTime } : {}) };
      rest = { ...rest!, targeting: undefined, endTime: undefined };
    }
    if (pending.publisherPlatforms) {
      const r = await gsAds("set_placements", { campaignId: c.metaCampaignId, publisherPlatforms: pending.publisherPlatforms, by: me.sub });
      if (!r.ok) throw new Error(r.error);
      proposal = { ...proposal, targeting: { ...(proposal.targeting ?? { ageMin: 25, ageMax: 55 }), publisherPlatforms: pending.publisherPlatforms } };
      rest = { ...rest!, publisherPlatforms: undefined };
    }
    if (pending.dailyBudget != null) {
      const r = await gsAds("set_budget", { campaignId: c.metaCampaignId, dailyBudget: pending.dailyBudget, by: me.sub });
      if (!r.ok) throw new Error(r.error);
      proposal = { ...proposal, dailyBudget: pending.dailyBudget };
      rest = { ...rest!, dailyBudget: undefined };
    }
    if (pending.ad) {
      const media = await forGs({ channelId: c.channelId, proposal: { ...proposal, mediaUrl: pending.ad.mediaUrl } as StoredProposal });
      if ("error" in media) throw new Error(media.error);
      const r = await gsAds("replace_ad", {
        campaignId: c.metaCampaignId,
        message: pending.ad.message,
        ...(pending.ad.headline ? { headline: pending.ad.headline } : {}),
        ...(pending.ad.cta ? { cta: pending.ad.cta } : {}),
        ...(pending.ad.link ? { link: pending.ad.link } : {}),
        mediaUrl: media.mediaUrl,
        by: me.sub,
      });
      if (!r.ok) throw new Error(r.error);
      // Los leads del anuncio viejo siguen contando: se agrega el nuevo, no se reemplaza.
      adIds = [...new Set([...adIds, r.adId])];
      metaAdId = r.adId;
      proposal = { ...proposal, ...pending.ad, previewSrc: null, previewNote: null };
      rest = { ...rest!, ad: undefined };
      await dbq("UPDATE gt_ads_campaigns SET review_state = NULL WHERE id = ?", [c.id]).catch(() => {});
    }
    rest = null;
  } catch (e) {
    await save();
    const { refreshRoom } = await import("./factory-runs.server");
    void refreshRoom(c.channelId);
    throw e;
  }
  await save();
  await postInThread(c, `🎯 ${whoName(me)} aplicó en Meta cambios a la campaña #${c.id}: ${diff.join(" · ") || "sin diferencias visibles"}.`);
  const { refreshRoom } = await import("./factory-runs.server");
  void refreshRoom(c.channelId);
  return (await getCampaign(c.id))!;
}

/**
 * [Archivar campaña]: la archiva en Meta (deja de correr para siempre) y la fila pasa a
 * terminada. Lo pica una persona que escribió el nombre para confirmar.
 */
export async function archiveCampaign(c: Campaign, me: Who): Promise<Campaign> {
  if (!c.metaCampaignId) throw new Error("la campaña no existe en Meta: una propuesta se cancela, no se archiva");
  if (c.status !== "paused" && c.status !== "active" && c.status !== "ended") throw new Error(`la campaña #${c.id} está «${adsStatusLabel(c.status)}»`);
  const r = await gsAds("archive", { campaignId: c.metaCampaignId, by: me.sub });
  if (!r.ok) throw new Error(r.error);
  const next = c.status === "ended" ? c : await applyAdsEvent(c, "end", { approved_by: me.sub, pending_json: null });
  await postInThread(next, `🗄️ ${whoName(me)} archivó la campaña #${c.id} en Meta. Ya no corre; sus números se conservan.`);
  return next;
}

// ── Revisión de Meta ─────────────────────────────────────────────────────────

/** Estado de revisión de Meta ahora mismo. null si gs no contesta. */
export async function reviewOf(c: Campaign): Promise<Review | null> {
  if (!c.metaCampaignId) return null;
  const r = await gsAds("review", { campaignId: c.metaCampaignId });
  return r.ok ? parseReview(r) : null;
}

/**
 * Revisa y, si cambió respecto a lo guardado, lo dice UNA vez en el hilo y avisa con
 * `notify()` a quien pidió, a quien decidió y al dueño del reporte.
 */
export async function syncReview(c: Campaign, ns: string): Promise<Review | null> {
  const review = await reviewOf(c);
  if (!review) return null;
  const rows = await dbq("SELECT review_state FROM gt_ads_campaigns WHERE id = ?", [c.id]).catch(() => []);
  const prev = (rows[0]?.review_state ?? null) as ReviewState | null;
  if (prev === review.state) return review;
  // Guardia: sólo quien mueve el estado avisa (dos ticks a la vez, un aviso).
  const moved = await dbq(
    "UPDATE gt_ads_campaigns SET review_state = ? WHERE id = ? AND COALESCE(review_state, '') = ? RETURNING id",
    [review.state, c.id, prev ?? ""],
  ).catch(() => []);
  if (!moved.length) return review;
  const text = reviewNotice(c.id, prev, review);
  if (text) {
    await postInThread(c, text);
    const owner = (await dbq("SELECT owner_sub FROM gt_ads_schedule WHERE id = 1", []).catch(() => []))[0]?.owner_sub;
    const recipients = [...new Set([c.requestedBy, c.approvedBy, owner].filter(Boolean) as string[])];
    const db = await import("../../db.server");
    const room = await db.getChannelById(c.channelId).catch(() => null);
    const { notify } = await import("../notify.server");
    await notify(
      {
        kind: "ads",
        recipients,
        title: `Ghosty Ads · #${c.id} ${REVIEW_LABELS[review.state].toLowerCase()}`,
        body: text.replace(/^\S+\s/, ""),
        url: room ? `/c/${room.slug}${c.rootMsgId ? `?thread=${c.rootMsgId}&campaign=${c.id}` : ""}` : "/ads",
        tag: `ads-review:${c.id}:${review.state}`,
      },
      ns,
    ).catch(() => {});
  }
  const { refreshRoom } = await import("./factory-runs.server");
  void refreshRoom(c.channelId);
  return review;
}

// ── Números: insights de Meta + leads del tablero ────────────────────────────

/**
 * El embudo de cada campaña que existe en Meta: gasto y mensajes (insights) y leads y
 * calificados del tablero de Ventas (`lead_stats` por los ids de sus anuncios). Una sola
 * llamada de cada tipo para todas. Lo que falle queda en `error` y el resto se pinta.
 */
export async function funnels(cs: Campaign[]): Promise<{ byId: Map<number, Funnel>; error: string | null }> {
  const byId = new Map<number, Funnel>();
  const live = cs.filter((c) => c.metaCampaignId);
  if (!live.length) return { byId, error: null };
  const adIds = [...new Set(live.flatMap((c) => c.adIds))];
  const [ins, leads] = await Promise.all([
    gsAds("insights", { campaignIds: live.map((c) => c.metaCampaignId!) }),
    adIds.length ? gsAds("lead_stats", { adIds }) : Promise.resolve(null),
  ]);
  for (const c of live) {
    const i = ins.ok ? ins.byCampaign?.[c.metaCampaignId!] : undefined;
    let l = 0;
    let q = 0;
    if (leads?.ok)
      for (const ad of c.adIds) {
        l += Number(leads.byAd?.[ad]?.leads ?? 0);
        q += Number(leads.byAd?.[ad]?.qualified ?? 0);
      }
    // Un anuncio web (columna derecha) no abre conversaciones: su paso del embudo son los clics al sitio.
    const web = Boolean(c.proposal.link);
    byId.set(c.id, funnelOf({ spend: i?.spend, conversations: web ? i?.linkClicks : i?.conversations, leads: l, qualified: q, web }));
  }
  const error = !ins.ok ? ins.error : leads && !leads.ok ? leads.error : null;
  return { byId, error };
}

// ── Importar una campaña que ya existe en Meta ───────────────────────────────

/** Estado de Meta → estado nuestro. Lo que no está activo ni pausado ya terminó. */
export function statusFromMeta(s: string): AdsStatus {
  const u = String(s ?? "").toUpperCase();
  if (u === "ACTIVE") return "active";
  if (u === "PAUSED") return "paused";
  return "ended";
}

/** Crea la fila `imported=1` sin tocar Meta. Una campaña se importa una sola vez. */
export async function importCampaign(g: GsCampaign, channelId: number, sub: string): Promise<Campaign> {
  const dup = await dbq("SELECT id FROM gt_ads_campaigns WHERE meta_campaign_id = ?", [g.id]);
  if (dup[0]) throw new Error(`esa campaña ya está importada como #${dup[0].id}`);
  const proposal = { name: g.name, dailyBudget: g.dailyBudget ?? 0, endTime: g.endTime ?? "" } as StoredProposal;
  const rows = await dbq(
    `INSERT INTO gt_ads_campaigns (channel_id, title, status, proposal_json, meta_campaign_id, meta_ad_id, ad_ids, requested_by, imported)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1) RETURNING *`,
    [channelId, g.name.slice(0, 120), statusFromMeta(g.status), JSON.stringify(proposal), g.id, g.adIds[0] ?? null, JSON.stringify(g.adIds ?? []), sub],
  );
  const c = toCampaign(rows[0]);
  const users = await import("../../users.server").then((u) => u.listWorkspaceUsers()).catch(() => []);
  const name = users.find((u) => u.sub === sub)?.name ?? "Alguien";
  // Top-level en el room: el aviso es la raíz del hilo de la campaña y su tarjeta cuelga de ahí.
  const root = await postAsAds(channelId, null, `📥 ${name} importó la campaña de Meta «${g.name}» como **#${c.id}** (${adsStatusLabel(c.status).toLowerCase()}). No se cambió nada en Meta.`);
  if (root) await dbq("UPDATE gt_ads_campaigns SET root_msg_id = ? WHERE id = ?", [root, c.id]);
  const withRoot = (await getCampaign(c.id))!;
  await ensureCampaignCard(withRoot);
  return withRoot;
}
