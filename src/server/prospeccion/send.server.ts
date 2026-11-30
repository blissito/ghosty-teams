/**
 * Envío de prospección — el paso "abrir" del loop.
 *
 * El diseño entero cabe en una frase: **el correo abre, WhatsApp cierra.** El correo lleva
 * un enlace `wa.me`; cuando el prospecto le da clic y escribe, es ÉL quien inicia la
 * conversación, lo que abre la ventana de 24 h de Meta y permite contestar con text libre.
 *
 * Eso evita el sistema de plantillas de WhatsApp entero, y no por comodidad: una plantilla
 * fría a una lista comprada es lo que quema un número, y un número quemado no se recupera.
 * Es el mismo orden que usan Blue Gate y Unify.
 *
 * Cuatro cosas pasan ANTES de cada envío, y ninguna es opcional:
 *  1. ¿Está dado de baja? → no se manda.
 *  2. ¿Ya se le tocó 2 veces sin respuesta? → no se manda.
 *  3. Se RESERVA la tocada (índice único) → dos procesos no mandan lo mismo.
 *  4. Se instrumenta el HTML: pixel, enlaces firmados y la baja de un clic.
 */
import { currentNamespace } from "../tenant.server";
import { isOptedOut } from "./optout.server";
import { COOLDOWN_DAYS, contactedElsewhere, elsewhereNote, lastTouch, markError, markSent, reserveTouch, touchCount, type ElsewhereTouch } from "./touches.server";
import { instrument } from "./track.server";
import { waLink } from "../../lib/prospeccion-wa";
import type { InlineImage } from "../ses.server";
import type { ProspRow } from "./lists.server";

/** Tope de intentos por fila y canal. Al tercero se deja en paz. */
export const MAX_ATTEMPTS = 2;

/**
 * Pausa entre envíos.
 *
 * Copiado del criterio de Formmy, y la razón está en su comentario: "una campaña que sale
 * de golpe concentra los bloqueos y baja la calidad del número". Vale igual para el
 * dominio de correo — un pico de mil correos en un minuto es una señal de spam por sí sola.
 */
const PAUSE_MS = 400;
const BATCH_MAX = 50;

export type SendResult = {
  sent: number;
  skippedOptOut: number;
  skippedRepeat: number;
  skippedNoEmail: number;
  failed: number;
  errors: string[];
};

export type Drafted = { rowId: number; subject: string; html: string; text?: string };

/**
 * Qué pasaría si se manda: se calcula SIN mandar nada.
 *
 * El spec lo pide como invariante — «el agente propone, la persona confirma todo lo que
 * sale hacia fuera» — y además es lo único honesto: «Mandar a 312» no dice que 40 están
 * dadas de baja, 60 tienen el correo muerto y 12 ya recibieron dos intentos. El número que
 * de verdad sale es otro, y hay que verlo ANTES.
 */
export type SendPlan = {
  total: number;
  irian: number;
  optOut: number;
  sinCorreo: number;
  correoMuerto: number;
  yaTocados: number;
  /** Tocados hace poco por ALGUIEN del equipo: descansan antes del siguiente. */
  enDescanso: number;
  /** Quién los tocó y cuándo, para poder hablarlo en vez de sólo bloquear. */
  descansoNota: string | null;
  /** Ya les escribió OTRA campaña del espacio en los últimos 90 días (mismo correo, otra lista). */
  otraCampana: number;
  otraCampanaNota: string | null;
  /** Si se pidió incluirlos: cuentan en `irian` y `otraCampana` sólo informa. */
  incluyeOtras: boolean;
  /** Los primeros, para poder mirar a quién se le va a escribir. */
  muestra: { rowId: number; name: string | null; email: string }[];
};

export async function planSend(args: {
  listId: number;
  campaign: string;
  rows: ProspRow[];
  /** Incluir a quienes ya recibieron otra campaña (apagado por defecto, como en Instantly). */
  includeOtherCampaigns?: boolean;
}): Promise<SendPlan> {
  const { optOutSet } = await import("./optout.server");
  const otras = await contactedElsewhere(args.listId);
  const otrasHits: ElsewhereTouch[] = [];
  const bajas = await optOutSet("email", args.rows.map((r) => r.email));
  const { normalize } = await import("./optout.server");

  const plan: SendPlan = {
    total: args.rows.length,
    irian: 0,
    optOut: 0,
    sinCorreo: 0,
    correoMuerto: 0,
    yaTocados: 0,
    enDescanso: 0,
    descansoNota: null,
    otraCampana: 0,
    otraCampanaNota: null,
    incluyeOtras: !!args.includeOtherCampaigns,
    muestra: [],
  };
  const quienes = new Map<string, number>();

  for (const row of args.rows) {
    if (!row.email) { plan.sinCorreo++; continue; }
    const n = normalize("email", row.email);
    if (n && bajas.has(n)) { plan.optOut++; continue; }
    // El veredicto del verificador, si esa columna se corrió: no se re-verifica aquí
    // (serían N consultas DNS por cada previsualización).
    const veredicto = Object.values(row.data).find((c) => c?.src === "correo_sirve")?.v ?? "";
    if (veredicto && veredicto !== "sirve" && veredicto !== "buzón de rol") { plan.correoMuerto++; continue; }
    if ((await touchCount(row.id, "email")) >= MAX_ATTEMPTS) { plan.yaTocados++; continue; }

    // ⚠️ El guard del EQUIPO: una lista es del workspace, y sin esto Ana manda su campaña y
    // Luis la suya el mismo día — la llave de idempotencia incluye la campaña, así que son
    // dos llaves y salen los dos correos.
    const ultimo = await lastTouch(row.id);
    if (ultimo && ultimo.days < COOLDOWN_DAYS) {
      plan.enDescanso++;
      const quien = ultimo.byName ?? "alguien del equipo";
      quienes.set(quien, (quienes.get(quien) ?? 0) + 1);
      continue;
    }

    const otra = n ? otras.get(n) : undefined;
    if (otra) {
      plan.otraCampana++;
      otrasHits.push(otra);
      if (!args.includeOtherCampaigns) continue;
    }

    plan.irian++;
    if (plan.muestra.length < 5) plan.muestra.push({ rowId: row.id, name: row.name, email: row.email });
  }

  plan.otraCampanaNota = elsewhereNote(otrasHits);
  if (quienes.size) {
    const [quien] = [...quienes.entries()].sort((a, b) => b[1] - a[1])[0];
    plan.descansoNota =
      quienes.size === 1
        ? `${quien} ya les escribió esta semana`
        : `${quien} y otros ya les escribieron esta semana`;
  }
  return plan;
}

/**
 * Manda un lote ya redactado.
 *
 * Recibe el contenido HECHO en vez de redactar aquí porque quien escribe es el agente, y
 * separar las dos cosas permite revisar y corregir los mensajes antes de que salga uno solo
 * — que es exactamente lo que un dueño quiere hacer la primera vez.
 */
export async function sendBatch(args: {
  listId: number;
  campaign: string;
  rows: ProspRow[];
  redactados: Drafted[];
  fromName?: string;
  /** El `From` completo del sobre. Sin él, el de casa. */
  from?: string;
  replyTo?: string;
  /** Quién manda. Va a la bitácora de cada toque. */
  bySub?: string | null;
  byName?: string | null;
  /** El número al que el prospecto va a escribir, en E.164 sin signos. */
  waPhone?: string | null;
  /** Mandar también a quien ya recibió otra campaña (la persona lo prendió a propósito). */
  includeOtherCampaigns?: boolean;
}): Promise<SendResult> {
  const { sendSesEmail, sesConfigured } = await import("../ses.server");
  const ns = await currentNamespace();
  const cta = await (await import("./sender.server")).getCta();
  const out: SendResult = { sent: 0, skippedOptOut: 0, skippedRepeat: 0, skippedNoEmail: 0, failed: 0, errors: [] };

  if (!sesConfigured()) {
    // Mismo criterio: el nombre de la credencial va al log, no a la pantalla.
    console.warn("[prospeccion] SES sin credenciales: faltan SES_KEY/SES_SECRET en el env de Teams");
    out.errors.push("El correo todavía no está configurado en este workspace.");
    return out;
  }

  const byId = new Map(args.rows.map((r) => [r.id, r]));
  // El tope cuenta correos que de verdad salen (o se intentan), no filas: si se recortara la
  // vista antes de filtrar, las filas ya enviadas o sin correo se comían el cupo y las de más
  // abajo nunca salían (lista #38, 30-nov-2026: «Send 28» mandaba 0 sin error).
  const batch = args.redactados;
  const otras = args.includeOtherCampaigns ? new Map() : await contactedElsewhere(args.listId);
  const { trackingOrigin } = await import("./track.server");
  const base = await trackingOrigin();

  for (const draft of batch) {
    const row = byId.get(draft.rowId);
    if (!row) continue;

    if (!row.email) { out.skippedNoEmail++; continue; }

    // 1. La baja gana sobre todo lo demás.
    if (await isOptedOut("email", row.email)) { out.skippedOptOut++; continue; }

    // 2. Parar after 2 intentos sin respuesta. Insistir una tercera vez no convierte: molesta.
    if ((await touchCount(row.id, "email")) >= MAX_ATTEMPTS) { out.skippedRepeat++; continue; }

    // El mismo guard del equipo, también aquí: el plan es una previsualización y puede
    // haber pasado tiempo (o haber mandado otra persona) entre verlo y confirmar.
    const ultimo = await lastTouch(row.id);
    if (ultimo && ultimo.days < COOLDOWN_DAYS) { out.skippedRepeat++; continue; }

    // Y entre campañas: el mismo correo en otra lista. El plan lo enseñó; aquí se cumple.
    if (!args.includeOtherCampaigns && otras.has(row.email.trim().toLowerCase())) { out.skippedRepeat++; continue; }

    // Tope por tanda, contado sobre filas que sí se van a intentar.
    if (out.sent + out.failed >= BATCH_MAX) break;

    // 3. Reservar. Si devuelve null, otro proceso ya la tomó o ya se mandó.
    const touchId = await reserveTouch({
      listId: args.listId,
      rowId: row.id,
      channel: "email",
      campaign: args.campaign,
      subject: draft.subject,
      body: draft.html.slice(0, 4000),
      bySub: args.bySub,
      byName: args.byName,
    });
    if (touchId == null) { out.skippedRepeat++; continue; }

    // 4. Instrumentar: pixel, enlaces firmados, baja de un clic.
    const withWa = args.waPhone ? injectWaLink(draft.html, args.waPhone, cta.waText, row.name ?? "") : draft.html;
    const { html, unsubUrl } = instrument(appendUnsubFooter(withWa, UNSUB_PLACEHOLDER), touchId, ns, base);
    const finalHtml = html.replace(UNSUB_PLACEHOLDER, unsubUrl);

    try {
      let sesId: string | null = null;
      const ok = await sendSesEmail({
        to: row.email,
        personal: { ns },
        onMessageId: (id) => { sesId = id; },
        subject: draft.subject,
        html: finalHtml,
        text: draft.text,
        from: args.from,
        replyTo: args.replyTo,
        headers: {
          // Gmail y Yahoo lo exigen a quien manda en volumen. Los dos juntos son lo que
          // habilita el botón nativo de "cancelar suscripción" del cliente de correo.
          "List-Unsubscribe": `<${unsubUrl}>`,
          "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        },
      });
      if (ok) { await markSent(touchId, sesId); out.sent++; }
      else { await markError(touchId, "sendSesEmail devolvió false"); out.failed++; }
    } catch (e) {
      const msg = String(e instanceof Error ? e.message : e);
      await markError(touchId, msg);
      out.failed++;
      if (out.errors.length < 5) out.errors.push(msg);
    }

    await new Promise((r) => setTimeout(r, PAUSE_MS));
  }

  return out;
}

/** Marcador que se sustituye por la URL real cuando ya existe el touchId. */
const UNSUB_PLACEHOLDER = "%%UNSUB%%";

/**
 * El pie de baja VISIBLE.
 *
 * El header `List-Unsubscribe` no basta: no todos los clientes lo pintan, y quien no
 * encuentra cómo salir usa el botón de spam. Un enlace visible es más barato que una queja.
 */
function appendUnsubFooter(html: string, url: string): string {
  const footer = `<p style="margin:24px 0 0;font-size:11px;color:#8b8b8b;text-align:center">
<a href="${url}" style="color:#8b8b8b">Ya no quiero recibir estos emails</a></p>`;
  return /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${footer}</body>`) : html + footer;
}

/**
 * Sustituye el marcador del botón de WhatsApp por el enlace real.
 *
 * `wa.me` con text prellenado: el prospecto llega al chat con el mensaje ya escrito, sólo
 * le da enviar. Ese envío es lo que abre la ventana de 24 h.
 */
function injectWaLink(html: string, phone: string, template: string, business: string): string {
  return html.replace(/%%WA%%/g, waLink(phone, template, business));
}


/**
 * El HTML de un correo, con su botón de WhatsApp ya resuelto.
 *
 * Sacado aparte para que la PREVISUALIZACIÓN y el ENVÍO usen exactamente el mismo código.
 * Si fueran dos caminos, la previsualización enseñaría una cosa y saldría otra — que es el
 * fallo clásico de este paso y la razón por la que existe la previsualización.
 */
export async function renderDraft(args: {
  subject: string;
  body: string;
  businessName?: string | null;
  waPhone?: string | null;
  /** Quién manda: su nombre firma si el workspace no puso un remitente con nombre. */
  bySub?: string | null;
}): Promise<{ html: string; text: string; inline: InlineImage[]; preview: string; sinBoton: boolean; marca: string | null }> {

  /**
   * La MARCA del workspace en el sobre.
   *
   * ⚠️ Cambia quién habla. La plantilla por defecto es «Ghosty hablando» —mascot y globo de
   * cómic— y eso está bien para una notificación del producto. A un prospecto de Deník
   * tiene que hablarle Deník: si al abrir el correo ve el mascot de Ghosty, el remitente no
   * es quien dice ser, y eso es exactamente lo que la gente lee como spam.
   *
   * Si el workspace no tiene marca activa, sale como siempre. `activeBrandKit` ya cachea 20
   * segundos, así que mandar mil correos no son mil consultas.
   */
  const { activeBrandKit } = await import("../brand.server");
  const kit = await activeBrandKit().catch(() => null);
  const brand = kit
    ? {
        name: kit.name,
        logoUrl: kit.logoUrl ?? null,
        accent: kit.colors?.primary ?? null,
        fontFamily: kit.fonts?.body ?? kit.fonts?.heading ?? null,
      }
    : null;

  /**
   * Quién firma y con qué cierra. Los dos son del WORKSPACE (remitente y CTA), no de la
   * lista: es la misma persona escribiendo a todos sus prospectos.
   *
   * ⚠️ El cierre va por `cta`, NO metido en el `body`: el cuerpo lo escribió un agente y
   * se escapa siempre. Al meter ahí el `<a href>` del botón, llegaba como texto literal.
   */
  const { getSender, getCta, getSignatureBusiness, getSignatureTagline, getSignatureExtras } = await import("./sender.server");
  const [sender, cta, empresaPropia, tagline, extras] = await Promise.all([getSender(), getCta(), getSignatureBusiness(), getSignatureTagline(), getSignatureExtras()]);
  const wa = args.waPhone ? waLink(args.waPhone, cta.waText, args.businessName) : "";
  const empresa = empresaPropia || brand?.name || null;
  const firma = sender.name || (await getUserName(args.bySub ?? null)) || empresa || "El equipo";
  // Si la firma es de OTRA empresa que la marca activa, su logo no le corresponde.
  const logoUrl = extras.logoUrl || (empresaPropia && empresaPropia !== brand?.name ? null : (brand?.logoUrl ?? null));

  const cierre =
    cta.kind === "wa" ? (wa ? { kind: "wa" as const, label: cta.label, url: wa } : null)
    : cta.kind === "link" ? (cta.url ? { kind: "link" as const, label: cta.label, url: cta.url } : null)
    : { kind: "reply" as const, label: cta.label };

  const { prospectEmail } = await import("../email-template.server");
  const { stripNarration } = await import("./write.server");
  const out = prospectEmail({
    body: stripNarration(args.body),
    signature: {
      name: firma,
      business: empresa,
      tagline: tagline || null,
      title: extras.title || null,
      website: extras.website || null,
      phone: args.waPhone ? prettyPhone(args.waPhone) : null,
      logoUrl,
    },
    cta: cierre,
    fontFamily: brand?.fontFamily ?? null,
    accent: extras.accent || brand?.accent || null,
  });

  let paraMirar = out.html;
  for (const img of out.inline ?? []) {
    paraMirar = paraMirar.replaceAll(`cid:${img.cid}`, `data:${img.mime};base64,${img.bytes.toString("base64")}`);
  }

  // La «marca» que se enseña es la de la FIRMA (la empresa que prospecta), no el kit del
  // workspace: con Normi firmando, decir «sale con la marca de Formmy» era falso.
  return { ...out, preview: paraMirar, sinBoton: cta.kind === "wa" && !wa, marca: empresa ?? brand?.name ?? null };
}

/** El correo de quien está usando la app, para mandarle la prueba a él y no al prospecto. */
export async function getUserEmail(sub: string): Promise<string | null> {
  const { dbq } = await import("../../dbq.server");
  const r = await dbq(`SELECT email FROM gc_users WHERE sub = ? LIMIT 1`, [sub]).catch(() => []);
  return r[0]?.email ? String(r[0].email) : null;
}

export async function getUserName(sub: string | null): Promise<string | null> {
  if (!sub) return null;
  const { dbq } = await import("../../dbq.server");
  const r = await dbq(`SELECT name FROM gc_users WHERE sub = ? LIMIT 1`, [sub]).catch(() => []);
  return r[0]?.name ? String(r[0].name) : null;
}

/** +52 771 446 0521, para la firma. */
function prettyPhone(e164: string): string {
  const d = e164.replace(/\D/g, "");
  const m = /^52(\d{3})(\d{3})(\d{4})$/.exec(d);
  return m ? `+52 ${m[1]} ${m[2]} ${m[3]}` : `+${d}`;
}

/**
 * Manda UNA prueba del correo (la primera fila de la vista con mensaje y correo, o el
 * mensaje base) a direcciones sueltas. Lo usan el botón «Mandarme una prueba» y la tool
 * del agente: «mándame una prueba a X y Y» no debería exigir meter X y Y como prospectos.
 * No toca la bitácora: una prueba no es un toque.
 */
export async function sendTestEmail(args: {
  listId: number;
  f?: string;
  messageKey: string;
  subject: string;
  to: string[];
  bySub: string | null;
}): Promise<{ ok: true; sent: string[]; from: string } | { ok: false; error: string }> {
  const { listRows, listColumns } = await import("./lists.server");
  const { decodeFilter, matches } = await import("../../lib/prospeccion-filter");
  const { getMessageBase, effectiveFrom } = await import("./sender.server");
  const { getConfig } = await import("./campaign-config.server");
  const { sendSesEmail } = await import("../ses.server");

  const destinos = [...new Set(args.to.map((t) => t.trim().toLowerCase()).filter((t) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t)))].slice(0, 5);
  if (!destinos.length) return { ok: false, error: "Ningún correo válido a quien mandar la prueba" };

  const cols = await listColumns(args.listId);
  const fields = ["name", "phone", "email", "website", "address", "category", ...cols.map((c) => c.key)];
  const todas = await listRows(args.listId, 20000);
  const filtro = decodeFilter(args.f);
  const rows = filtro.length ? todas.filter((r) => matches(r as unknown as Record<string, unknown>, filtro, fields)) : todas;
  const esBase = args.messageKey === "__base__";
  const base = esBase ? await getMessageBase() : "";
  if (esBase && !base) return { ok: false, error: "Todavía no hay mensaje base." };
  const row = esBase ? rows.find((r) => r.email) : rows.find((r) => r.data[args.messageKey]?.v?.trim() && r.email);
  if (!row) return { ok: false, error: "Ninguna fila de la vista tiene mensaje y correo todavía." };

  const waPhone = await getConfig("prospeccion_wa_phone");
  const { fillVars } = await import("../../lib/prospeccion-vars");
  const asunto = fillVars(args.subject || "(sin asunto)", row, cols);
  const { html, text, inline } = await renderDraft({
    subject: asunto,
    body: fillVars(esBase ? base : row.data[args.messageKey]!.v!, row, cols),
    businessName: row.name,
    waPhone,
    bySub: args.bySub,
  });
  const sender = await effectiveFrom();
  const sent: string[] = [];
  for (const to of destinos) {
    const ok = await sendSesEmail({
      to,
      subject: `[PRUEBA] ${asunto}`,
      html,
      text,
      inline,
      from: sender.own ? sender.from : undefined,
      replyTo: sender.replyTo,
    });
    if (ok) sent.push(to);
  }
  if (sent.length) await (await import("./campaign-config.server")).setConfig("prospeccion_test_sent_at", String(Date.now())).catch(() => {});
  return sent.length ? { ok: true, sent, from: sender.from } : { ok: false, error: "SES no aceptó la prueba" };
}
