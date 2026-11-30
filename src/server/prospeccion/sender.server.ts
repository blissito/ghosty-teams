/**
 * El remitente de los correos de prospección.
 *
 * Por defecto todo sale de `SES_FROM` (noreply@ghosty.studio). Un workspace puede poner el
 * SUYO —«Luis de Contadores MX <luis@contadoresmx.com>»— y para eso su dominio tiene que
 * estar verificado en NUESTRA cuenta de SES (Easy DKIM: 3 CNAME en su DNS). Sin esa
 * verificación SES rechaza el envío, así que el `From` propio sólo se usa cuando el dominio
 * ya está en `Success`; mientras tanto se sigue mandando con el de casa y la pantalla lo dice.
 *
 * Las respuestas no pasan por aquí: el prospecto contesta al buzón real del dominio, y
 * ése es del usuario (su Google Workspace, su alias, lo que sea).
 */
import {
  GetIdentityDkimAttributesCommand,
  GetIdentityVerificationAttributesCommand,
  SESClient,
  VerifyDomainDkimCommand,
} from "@aws-sdk/client-ses";
import { getConfigMany, setConfig } from "./campaign-config.server";

const REGION = process.env.SES_REGION || "us-east-1";
const KEY = process.env.SES_KEY;
const SECRET = process.env.SES_SECRET;

let client: SESClient | null = null;
function ses(): SESClient | null {
  if (!KEY || !SECRET) return null;
  client ??= new SESClient({ region: REGION, credentials: { accessKeyId: KEY, secretAccessKey: SECRET } });
  return client;
}

export type DomainStatus = "verified" | "pending" | "failed" | "none";

export type SenderInfo = {
  email: string;
  name: string;
  domain: string | null;
  status: DomainStatus;
  /** Los 3 CNAME de Easy DKIM que hay que poner en el DNS del dominio. */
  dns: { name: string; value: string }[];
  /** Lo que de verdad va en el sobre ahora mismo. */
  effectiveFrom: string;
  error?: string;
};

const DEFAULT_FROM = process.env.SES_FROM || "Ghosty <noreply@ghosty.studio>";

function domainOf(email: string): string | null {
  const m = /^[^\s@]+@([^\s@]+\.[^\s@]+)$/.exec(email.trim().toLowerCase());
  return m ? m[1] : null;
}

/** Sin URLs ni saltos: el sitio va en `website`, y en la firma cada cosa va en su campo. */
function plain(v: string): string {
  return v.replace(/https?:\/\/\S+/gi, "").replace(/\s+/g, " ").replace(/^[\s,·—-]+|[\s,·—-]+$/g, "").trim();
}

/**
 * El logo, sacado del sitio. Orden: un <img> que se llame logo, el apple-touch-icon (un
 * cuadrado limpio de 180px, pensado para esto), el favicon en png/svg, y al final og:image
 * (suele ser un banner 1200×630, mal como logo pero mejor que nada).
 */
export async function discoverLogo(website: string): Promise<string | null> {
  try {
    // Tres intentos: muchos sitios pequeños (los nuestros incluidos) duermen y el primer
    // golpe devuelve 502 mientras despiertan.
    let res: Response | null = null;
    for (let i = 0; i < 3; i++) {
      const ctrl = new AbortController();
      const to = setTimeout(() => ctrl.abort(), 8000);
      res = await fetch(website, { signal: ctrl.signal, headers: { "user-agent": "Mozilla/5.0 (compatible; GhostyTeams/1.0)" } }).catch(() => null);
      clearTimeout(to);
      if (res?.ok) break;
      await new Promise((r) => setTimeout(r, 2500));
    }
    if (!res?.ok) return null;
    const html = (await res.text()).slice(0, 400_000);
    const abs = (u: string) => { try { return new URL(u, website).toString(); } catch { return null; } };
    const attr = (tag: string, key: string) => new RegExp(`<${tag}[^>]*\\b${key}=["']([^"']+)["'][^>]*>`, "i").exec(html)?.[1];
    const imgLogo = /<img[^>]+(?:src|alt|class|id)=["'][^"']*logo[^"']*["'][^>]*>/i.exec(html)?.[0];
    const imgSrc = imgLogo ? /src=["']([^"']+)["']/i.exec(imgLogo)?.[1] : undefined;
    const candidates = [
      imgSrc,
      /<link[^>]+rel=["'][^"']*apple-touch-icon[^"']*["'][^>]*>/i.exec(html)?.[0] && /href=["']([^"']+)["']/i.exec(/<link[^>]+rel=["'][^"']*apple-touch-icon[^"']*["'][^>]*>/i.exec(html)![0])?.[1],
      (() => { const m = /<link[^>]+rel=["'](?:shortcut )?icon["'][^>]*>/i.exec(html)?.[0]; const h = m ? /href=["']([^"']+)["']/i.exec(m)?.[1] : undefined; return h && /\.(png|svg)(\?|$)/i.test(h) ? h : undefined; })(),
      attr("meta", "property=[\"']og:image[\"'][^>]*content") ?? /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1],
    ].filter((u): u is string => !!u).map(abs).filter((u): u is string => !!u && /^https:\/\//.test(u));
    return candidates[0] ?? null;
  } catch {
    return null;
  }
}

function formatFrom(name: string, email: string): string {
  const n = name.trim().replace(/["<>\r\n]/g, "");
  return n ? `${n} <${email}>` : email;
}

type DkimResult = { status: DomainStatus; dns: { name: string; value: string }[]; error?: string };

/**
 * Caché del estado del dominio en SES.
 *
 * ⚠️ `renderDraft` pide el remitente POR FILA: un envío de 62 eran 124 lecturas a SES a la vez,
 * SES contestaba «Rate exceeded» y el dominio salía «sin verificar» — y entonces el correo
 * cambiaba solo a noreply@ghosty.studio (30-nov-2026). Ahora: una lectura en vuelo por dominio,
 * verificado se recuerda 10 min, lo demás 60 s, y si SES frena se usa lo último que se supo.
 */
const DKIM_TTL_OK = 10 * 60_000;
const DKIM_TTL_OTHER = 60_000;
const dkimCache = new Map<string, { at: number; r: DkimResult }>();
const dkimInFlight = new Map<string, Promise<DkimResult>>();

function dkimOf(domain: string): Promise<DkimResult> {
  const hit = dkimCache.get(domain);
  if (hit && Date.now() - hit.at < (hit.r.status === "verified" ? DKIM_TTL_OK : DKIM_TTL_OTHER)) return Promise.resolve(hit.r);
  const pending = dkimInFlight.get(domain);
  if (pending) return pending;
  const p = (async () => {
    let r = await dkimOfUncached(domain);
    // Throttling: un reintento corto antes de rendirse.
    if (r.status === "none" && r.error && /rate exceeded|throttl/i.test(r.error)) {
      await new Promise((res) => setTimeout(res, 1200));
      r = await dkimOfUncached(domain);
    }
    // Si la lectura falló pero ya se sabía el estado, gana lo último que se supo.
    if (r.status === "none" && r.error && hit) return hit.r;
    dkimCache.set(domain, { at: Date.now(), r });
    return r;
  })().finally(() => dkimInFlight.delete(domain));
  dkimInFlight.set(domain, p);
  return p;
}

async function dkimOfUncached(domain: string): Promise<DkimResult> {
  const c = ses();
  if (!c) return { status: "none", dns: [], error: "Correo no configurado en este servidor" };
  const toDns = (tokens: string[]) => tokens.map((t) => ({ name: `${t}._domainkey.${domain}`, value: `${t}.dkim.amazonses.com` }));
  // Se LEE primero. Un dominio ya verificado no necesita que se pida nada, y la lectura es
  // lo único que seguro permite la llave: si `VerifyDomainDkim` no está en su policy, antes
  // esto caía al catch y un dominio en `Success` salía como «sin verificar».
  let dk: { status?: string; tokens: string[] } = { tokens: [] };
  let vs: string | undefined;
  try {
    const [d, ver] = await Promise.all([
      c.send(new GetIdentityDkimAttributesCommand({ Identities: [domain] })),
      c.send(new GetIdentityVerificationAttributesCommand({ Identities: [domain] })),
    ]);
    const a = d.DkimAttributes?.[domain];
    dk = { status: a?.DkimVerificationStatus, tokens: a?.DkimTokens ?? [] };
    vs = ver.VerificationAttributes?.[domain]?.VerificationStatus;
  } catch (e) {
    return { status: "none", dns: [], error: String(e instanceof Error ? e.message : e).slice(0, 200) };
  }
  if (dk.status === "Success" && vs === "Success") return { status: "verified", dns: toDns(dk.tokens) };

  // No está verificado: se piden (o se repiten) los tokens. Es idempotente.
  let tokens = dk.tokens;
  let error: string | undefined;
  if (!tokens.length) {
    try {
      const v = await c.send(new VerifyDomainDkimCommand({ Domain: domain }));
      tokens = v.DkimTokens ?? [];
    } catch (e) {
      error = String(e instanceof Error ? e.message : e).slice(0, 200);
    }
  }
  if (!tokens.length) return { status: "none", dns: [], error: error ?? "SES no devolvió registros" };
  return { status: dk.status === "Failed" || vs === "Failed" ? "failed" : "pending", dns: toDns(tokens), error };
}

export async function getSender(): Promise<SenderInfo> {
  const c = await getConfigMany(["prospeccion_from_email", "prospeccion_from_name"]);
  const email = (c.prospeccion_from_email ?? "").trim();
  const name = (c.prospeccion_from_name ?? "").trim();
  const domain = email ? domainOf(email) : null;
  if (!domain) return { email, name, domain: null, status: "none", dns: [], effectiveFrom: DEFAULT_FROM };
  const d = await dkimOf(domain);
  return {
    email,
    name,
    domain,
    status: d.status,
    dns: d.dns,
    effectiveFrom: d.status === "verified" ? formatFrom(name, email) : DEFAULT_FROM,
    error: d.error,
  };
}

export async function setSender(args: { email: string; name: string }): Promise<SenderInfo | { error: string }> {
  const email = args.email.trim().toLowerCase();
  if (email && !domainOf(email)) return { error: "No parece un correo" };
  await setConfig("prospeccion_from_email", email);
  await setConfig("prospeccion_from_name", args.name.trim().slice(0, 80));
  return getSender();
}

/** El `From` que va en el sobre HOY. Barato de llamar: sólo pega a SES si hay dominio propio. */
export async function effectiveFrom(): Promise<{ from: string; own: boolean; replyTo?: string }> {
  const [s, replyTo] = await Promise.all([getSender(), getReplyTo()]);
  return { from: s.effectiveFrom, own: s.status === "verified", replyTo: replyTo || undefined };
}

/**
 * A dónde llegan las respuestas por CORREO de esta campaña (`Reply-To`).
 *
 * Sin esto el correo sale de `noreply@` y quien contesta el correo en vez de tocar el botón de
 * WhatsApp se pierde. Se pone una dirección de MailMask (p. ej. `experts@ghosty.studio`): su
 * webhook le pasa la respuesta al agente, que contesta en el mismo hilo, y marca la fila
 * «Contestó» (`api.hooks.mailmask`). Nunca el correo personal de quien manda: se expondría a
 * miles de desconocidos.
 */
export async function getReplyTo(): Promise<string> {
  return ((await getConfigMany(["prospeccion_reply_to"])).prospeccion_reply_to ?? "").trim();
}

export async function setReplyTo(v: string): Promise<{ replyTo: string } | { error: string }> {
  const e = v.trim().toLowerCase();
  if (e && !domainOf(e)) return { error: "No parece un correo" };
  await setConfig("prospeccion_reply_to", e);
  return { replyTo: e };
}

// ── El cierre del correo (CTA) ───────────────────────────────────────────────────────────
//
// Un correo de prospección pide UNA cosa. Se decide por workspace, igual que el WhatsApp:
// `wa` (botón a tu WhatsApp), `reply` (una frase que invita a contestar) o `link` (una URL
// tuya: agenda, landing, formulario). El agente lo sabe al redactar para no inventar otro.
export type CtaKind = "wa" | "reply" | "link";
/** `waText`: el mensaje que llega YA escrito al abrir el botón de WhatsApp (`{negocio}` = la fila). Vacío = el de siempre. */
export type CtaConfig = { kind: CtaKind; label: string; url: string; waText: string };

const CTA_DEFAULT_LABEL: Record<CtaKind, string> = {
  wa: "Escríbenos por WhatsApp",
  reply: "Si te interesa, responde a este correo y te cuento más.",
  link: "Agenda una llamada",
};

export async function getCta(): Promise<CtaConfig> {
  const c = await getConfigMany(["prospeccion_cta_kind", "prospeccion_cta_label", "prospeccion_cta_url", "prospeccion_cta_wa_text"]);
  const kind = (["wa", "reply", "link"].includes(c.prospeccion_cta_kind ?? "") ? c.prospeccion_cta_kind : "wa") as CtaKind;
  return {
    kind,
    label: (c.prospeccion_cta_label ?? "").trim() || CTA_DEFAULT_LABEL[kind],
    url: (c.prospeccion_cta_url ?? "").trim(),
    waText: (c.prospeccion_cta_wa_text ?? "").trim(),
  };
}

export async function setCta(args: { kind: CtaKind; label: string; url: string; waText?: string }): Promise<CtaConfig | { error: string }> {
  const url = args.url.trim();
  if (args.kind === "link" && !/^https?:\/\/\S+$/.test(url)) return { error: "Pon un enlace completo, con https://" };
  await setConfig("prospeccion_cta_kind", args.kind);
  await setConfig("prospeccion_cta_label", args.label.trim().slice(0, 80));
  await setConfig("prospeccion_cta_url", args.kind === "link" ? url : "");
  // Sólo se toca si viene: quien guarda el CTA sin este campo no borra el texto de la campaña.
  if (args.waText !== undefined) await setConfig("prospeccion_cta_wa_text", args.waText.trim().slice(0, 300));
  return getCta();
}

/** Cómo se le describe el cierre al agente que redacta, para que no invente otro. */
export function describeCta(c: CtaConfig, waPhone: string | null): string {
  if (c.kind === "wa") return waPhone ? `un botón «${c.label}» a WhatsApp` : "un botón a WhatsApp (todavía sin número configurado)";
  if (c.kind === "link") return `un botón «${c.label}» que abre ${c.url}`;
  return `la frase «${c.label}»`;
}

// ── El mensaje BASE ──────────────────────────────────────────────────────────────────────
//
// «Primero el general, luego lead por lead»: el usuario y el agente acuerdan un texto base
// (qué ofrecemos, tono, estructura) y la columna `pitch` lo personaliza fila por fila con lo
// que investiga. Es texto plano con párrafos, NO HTML: la plantilla (firma, cierre, pie) es
// de la plataforma y el agente no la arma.
export async function getMessageBase(): Promise<string> {
  const c = await getConfigMany(["prospeccion_message_base"]);
  return (c.prospeccion_message_base ?? "").trim();
}

export async function setMessageBase(text: string): Promise<string> {
  // Sin HTML ni markdown: es un correo, no un chat. Las negritas se quitan, el texto queda.
  // Sin HTML ni títulos; las **negritas** sí se conservan porque la plantilla las pinta.
  const clean = text.replace(/<[^>]+>/g, "").replace(/^#{1,6}\s+/gm, "").replace(/\r/g, "").trim().slice(0, 4000);
  await setConfig("prospeccion_message_base", clean);
  return clean;
}

/**
 * Lo que el agente tiene que saber del correo ANTES de proponer nada. Va en el contexto
 * del panel y en el prompt de cada columna escrita. Sin esto armaba su propio HTML con
 * placeholders y preguntaba quién firma.
 */
export async function outreachBrief(bySub: string | null): Promise<string> {
  const { getUserName } = await import("./send.server");
  const { getConfig } = await import("../../config.server");
  const { activeBrandKit } = await import("../brand.server");
  const [sender, cta, wa, kit, base] = await Promise.all([
    getSender().catch(() => null),
    getCta(),
    getConfig("prospeccion_wa_phone"),
    activeBrandKit().catch(() => null),
    getMessageBase(),
  ]);
  const empresa = (await getSignatureBusiness()) || kit?.name || null;
  const nombre = sender?.name || (await getUserName(bySub)) || empresa || "quien manda";
  const remitente = sender?.status === "verified" ? sender.effectiveFrom : `${sender?.effectiveFrom ?? "noreply@ghosty.studio"}${sender?.email ? ` (su dominio ${sender.domain} aún no está verificado)` : " (sin dominio propio todavía)"}`;
  return [
    "[CÓMO SALE EL CORREO — lo arma la plataforma, tú NO escribes HTML ni plantillas]",
    `Cada correo = tu texto (párrafos) + cierre + firma + pie legal. Eso ya está hecho.`,
    `Firma: ${nombre}${empresa ? `, de ${empresa}` : ""}${wa ? `, WhatsApp ${wa}` : ""}. Remitente: ${remitente}.`,
    `Membrete y firma: ${(await getSignatureExtras()).logoUrl ? "logo propio" : kit?.logoUrl ? "logo de la marca activa" : "sin logo"}${(await getSignatureExtras()).website ? `, sitio ${(await getSignatureExtras()).website}` : ", sin sitio web"}${(await getSignatureExtras()).title ? `, cargo «${(await getSignatureExtras()).title}»` : ""}. Botón del cierre: color ${(await getSignatureExtras()).accent || "de la marca activa"}. Se cambian con \`title\`, \`website\`, \`logoUrl\` y \`accent\` (hex; «del color del logo» = mira el logo o el sitio y elige el hex) en \`prospect_outreach_setup\`. Al poner \`website\` la plataforma saca el logo del sitio sola; \`logoUrl\` sólo si quieren otro. El sitio va SÓLO en \`website\` (se pinta como membrete y bajo el cierre): no lo repitas en tagline, business ni name. El cargo va en \`title\`, no dentro de \`name\`.`,
    `Pie del correo: «Te escribe ${nombre}${empresa ? ` de ${empresa}` : ""}${(await getSignatureTagline()) ? `, ${await getSignatureTagline()}` : ""}. Si no esperabas este correo, puedes ignorarlo.» La frase de ignorar es fija (es lo honesto en un correo frío); lo que dice de la empresa se cambia con \`tagline\` en \`prospect_outreach_setup\`.`,
    "Si te piden cambiar la firma, la empresa, el remitente, el cierre o el WhatsApp: hazlo con `prospect_outreach_setup`, no lo pidas por chat.",
    "Si preguntan cuántos negocios hay (en una ciudad, de un giro): `prospect_count` con los criterios; nunca la web ni un ayudante.",
    "CÓMO SE LLAMAN estas tools (`prospect_*`): son tools nativas de Teams. En code-mode: `const { run } = await import('/opt/gs-sdk/connectors.mjs'); await run('prospect_outreach_setup', { name: 'Héctor', business: 'Normi' })` — no hace falta que aparezcan en tu lista de tools, `run` las ejecuta por nombre. Si tienes tools MCP, es la del mismo nombre. Sólo si la llamada devuelve error, repórtalo tal cual; nunca digas que lo hiciste sin haberla llamado.",
    `Cierre: ${describeCta(cta, wa)}. No inventes otro cierre ni pidas dos cosas.`,
    base ? `Mensaje base acordado (lo personalizas por fila):\n«${base}»` : "Todavía no hay mensaje base.",
    "",
    "⚠️ REGLA DURA: los mensajes a prospectos NUNCA se escriben en el chat. Lo que escribas aquí no llega a",
    "ningún correo ni a la tabla: sólo existe lo que está en una columna (o en el mensaje base). Si te piden",
    "«escribe el mensaje para X filas», la respuesta correcta es crear/correr la columna con `prospect_column`",
    "y decir «ya va, lo ves en la columna y en la vista previa» — no redactarlos tú en el chat ni investigar",
    "tú desde aquí. Tampoco preguntes «¿los pongo?»: ponlos.",
    "",
    "Tu trabajo con el correo, en orden:",
    "1. Si no hay mensaje base o te piden «el general / la plantilla»: escríbelo como TEXTO (3-4 párrafos,",
    "   sin asunto, sin firma, sin HTML, sin #títulos ni viñetas; **negritas** y enlaces [texto](https://…) SÍ se pintan y son lo único de markdown que vale; variables SÓLO {negocio}, {sitio}, {giro} con respaldo {sitio|su sitio}) y guárdalo: `run('prospect_message_base', { text })`.",
    "   La persona lo ve renderizado en su panel al instante.",
    "2. Para personalizar lead por lead: `prospect_column` con `kind: \"ai\"`, `mode: \"pitch\"` y como prompt",
    "   qué ofrecemos. Crea DOS columnas: «Investigación» (hallazgos por negocio, que la persona puede revisar y",
    "   borrar) y el mensaje que los lee. Empieza con `limit: 3`; después «para toda la vista».",
    "3. Prueba: `prospect_test_send` manda el correo a los buzones que te digan (sin tocar prospectos).",
    "4. Mandar: `prospect_send` abre la revisión; nunca se manda sin que la persona confirme.",
  ].join("\n");
}

/**
 * La EMPRESA de la firma, si no es la marca activa del workspace.
 *
 * Un workspace prospecta a veces para otra marca (una agencia, un producto nuevo). Con esto
 * la firma dice esa empresa y NO pinta el logo de la marca activa, que sería de otra.
 */
/** Una línea de qué hace la empresa: va bajo la firma y en el pie. */
export async function getSignatureTagline(): Promise<string> {
  const c = await getConfigMany(["prospeccion_signature_tagline"]);
  // Se limpia también al LEER: lo guardado antes de la limpieza traía la URL del sitio.
  return plain(c.prospeccion_signature_tagline ?? "");
}

/** Cargo, sitio y logo propios de la firma. Vacíos = no se pintan (o el logo de la marca). */
export async function getSignatureExtras(): Promise<{ title: string; website: string; logoUrl: string; accent: string }> {
  const c = await getConfigMany(["prospeccion_signature_title", "prospeccion_signature_website", "prospeccion_signature_logo", "prospeccion_accent"]);
  return {
    title: plain(c.prospeccion_signature_title ?? ""),
    website: (c.prospeccion_signature_website ?? "").trim(),
    logoUrl: (c.prospeccion_signature_logo ?? "").trim(),
    accent: (c.prospeccion_accent ?? "").trim(),
  };
}

export async function getSignatureBusiness(): Promise<string> {
  const c = await getConfigMany(["prospeccion_signature_business"]);
  return plain(c.prospeccion_signature_business ?? "");
}

/** Todo lo del remitente en una llamada, para el agente: lo que venga vacío no se toca. */
export async function setupOutreach(args: {
  name?: string;
  business?: string;
  /** Qué hace la empresa, en una línea. Va bajo la firma y en el pie. */
  tagline?: string;
  /** Cargo de quien firma («Founder», «Directora comercial»). */
  title?: string;
  /** Sitio web: membrete, enlace bajo el cierre y firma. */
  website?: string;
  /** URL pública de un logo (png/svg/jpg). Sustituye al de la marca activa. */
  logoUrl?: string;
  /** Color del botón de cierre, hex `#rrggbb`. Sin él, el de la marca activa. */
  accent?: string;
  email?: string;
  ctaKind?: CtaKind;
  ctaLabel?: string;
  ctaUrl?: string;
  ctaWaText?: string;
  waPhone?: string;
}): Promise<{ ok: true; resumen: string } | { ok: false; error: string }> {
  if (args.name !== undefined || args.email !== undefined) {
    const cur = await getConfigMany(["prospeccion_from_email", "prospeccion_from_name"]);
    const r = await setSender({
      email: args.email ?? cur.prospeccion_from_email ?? "",
      name: args.name !== undefined ? plain(args.name) : (cur.prospeccion_from_name ?? ""),
    });
    if ("error" in r && typeof r.error === "string") return { ok: false, error: r.error };
  }
  if (args.business !== undefined) await setConfig("prospeccion_signature_business", plain(args.business).slice(0, 80));
  if (args.tagline !== undefined) await setConfig("prospeccion_signature_tagline", plain(args.tagline).slice(0, 140));
  if (args.title !== undefined) await setConfig("prospeccion_signature_title", plain(args.title).slice(0, 60));
  if (args.website !== undefined) {
    const w = args.website.trim();
    if (w && !/^https?:\/\/\S+$/.test(w)) return { ok: false, error: "El sitio va completo, con https://" };
    await setConfig("prospeccion_signature_website", w.slice(0, 200));
    // Sin logo explícito, se saca del sitio: «pon el logo» no debería exigir la URL exacta.
    if (w && args.logoUrl === undefined) {
      const found = await discoverLogo(w);
      if (found) await setConfig("prospeccion_signature_logo", found.slice(0, 300));
    }
  }
  if (args.accent !== undefined) {
    const a = args.accent.trim();
    if (a && !/^#[0-9a-f]{6}$/i.test(a)) return { ok: false, error: "El color va en hex de 6 dígitos, como #f5b800" };
    await setConfig("prospeccion_accent", a.toLowerCase());
  }
  if (args.logoUrl !== undefined) {
    const l = args.logoUrl.trim();
    if (l && !/^https:\/\/\S+$/i.test(l)) return { ok: false, error: "El logo tiene que ser una URL https a la imagen" };
    await setConfig("prospeccion_signature_logo", l.slice(0, 300));
  }
  if (args.ctaKind || args.ctaLabel !== undefined || args.ctaUrl !== undefined || args.ctaWaText !== undefined) {
    const cur = await getCta();
    const r = await setCta({
      kind: args.ctaKind ?? cur.kind,
      label: args.ctaLabel ?? (args.ctaKind && args.ctaKind !== cur.kind ? "" : cur.label),
      url: args.ctaUrl ?? cur.url,
      waText: args.ctaWaText,
    });
    if ("error" in r) return { ok: false, error: r.error };
  }
  if (args.waPhone !== undefined) {
    const { normalizeWaPhone } = await import("../../lib/prospeccion-wa-phone");
    const n = normalizeWaPhone(args.waPhone);
    if (args.waPhone.trim() && !n) return { ok: false, error: "No parece un número de WhatsApp" };
    await setConfig("prospeccion_wa_phone", n ?? "");
  }
  return { ok: true, resumen: await outreachBrief(null) };
}
