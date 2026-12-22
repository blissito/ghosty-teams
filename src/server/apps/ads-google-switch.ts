// Google Ads se maneja en Ghosty Studio (/c/ads), no en Teams (decisión de bliss, 22-dic-2026): es el
// único punto donde la app usa el permiso `adwords`, y es lo que Google revisa. Aquí queda apagado de
// punta a punta: ni pantalla, ni tools, ni reporte, ni llamadas a gs. gs también lo rechaza.
// Ficha: ghosty-studio/docs/claude/google-ads-search-console.md. Meta no cambia.
export const GOOGLE_ADS_IN_TEAMS: boolean = false;
export const GOOGLE_ADS_MOVED = "Google Ads ya no se maneja en Teams: está en Ghosty Studio → Anuncios (www.ghosty.studio/c/ads?p=google).";
