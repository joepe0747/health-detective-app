/**
 * Detective de Salud — Worker "secretaria IA" (Cloudflare).
 * POST /extraer  {texto}  →  {eventos:[...], faltantes:[...]}
 * La IA SOLO ordena lo que la persona contó: no diagnostica, no infiere, no sugiere causas.
 *
 * Variables (Settings → Variables and Secrets):
 *   GROQ_API_KEY (Secret) · FIREBASE_PROJECT_ID · ALLOWED_ORIGIN · GROQ_MODEL (opcional)
 * Privacidad: los logs NO incluyen texto clínico, solo tamaños y estados.
 */
const ZONAS = ["cabeza", "pecho", "abdomen", "brazo_der", "brazo_izq", "pierna_der", "pierna_izq", "general"];
const TIPOS = ["sintoma", "habito", "exposicion", "medicacion", "otro"];
const MAX_TEXTO = 15000;
let jwks = { keys: null, t: 0 };

const json = (o, status, origin) => new Response(status === 204 ? null : JSON.stringify(o), { status, headers: {
  "Content-Type": "application/json", "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Allow-Methods": "POST, OPTIONS", "Vary": "Origin" } });

const b64 = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - s.length % 4) % 4)), c => c.charCodeAt(0));
const dec = s => JSON.parse(new TextDecoder().decode(b64(s)));

/** Verifica el ID token de Firebase (RS256) sin librerías. Lanza error si es inválido. */
async function verificar(token, projectId) {
  const [h, p, s] = String(token).split(".");
  if (!s) throw new Error("token mal formado");
  const head = dec(h), pay = dec(p), now = Math.floor(Date.now() / 1000);
  if (head.alg !== "RS256" || pay.aud !== projectId || pay.iss !== `https://securetoken.google.com/${projectId}` || pay.exp < now || !pay.sub)
    throw new Error("token inválido");
  if (!jwks.keys || now - jwks.t > 3600) {
    const r = await fetch("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com");
    jwks = { keys: (await r.json()).keys, t: now };
  }
  const jwk = jwks.keys.find(k => k.kid === head.kid);
  if (!jwk) throw new Error("clave desconocida");
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64(s), new TextEncoder().encode(`${h}.${p}`));
  if (!ok) throw new Error("firma inválida");
  return pay.sub;
}

/** Saca datos identificatorios obvios antes de enviar a la IA externa. */
const limpiar = t => t.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "[email]").replace(/\d{7,}/g, "[número]");

const SISTEMA = (hoy) => `Sos un asistente que ORDENA relatos de salud en eventos para una línea de tiempo. Hoy es ${hoy}.
Reglas estrictas: usá solo lo que la persona dijo. NO diagnostiques, NO sugieras causas ni tratamientos, NO inventes fechas ni datos.
Respondé SOLO un objeto JSON: {"eventos":[{"fecha":"YYYY-MM-DD o null","zonaCorporal":"${ZONAS.join("|")}","tipo":"${TIPOS.join("|")}","descripcion":"texto breve fiel al relato","intensidad":0-10 o null}],"faltantes":["preguntas cortas sobre datos que faltan"]}.
Si dice "hace dos semanas", calculá la fecha desde hoy. Si no hay zona clara, usá "general". Máximo 30 eventos.`;

export default {
  async fetch(req, env) {
    const origin = env.ALLOWED_ORIGIN;
    if (req.method === "OPTIONS") return json({}, 204, origin);
    if (req.headers.get("Origin") !== origin) return json({ error: "origen no permitido" }, 403, origin);
    const url = new URL(req.url);
    if (req.method !== "POST" || url.pathname !== "/extraer") return json({ error: "no encontrado" }, 404, origin);
    try {
      const uid = await verificar((req.headers.get("Authorization") ?? "").replace(/^Bearer /, ""), env.FIREBASE_PROJECT_ID);
      const { texto } = await req.json();
      if (typeof texto !== "string" || texto.trim().length < 3) return json({ error: "texto vacío" }, 400, origin);
      if (texto.length > MAX_TEXTO) return json({ error: `Máximo ${MAX_TEXTO} caracteres por envío` }, 413, origin);

      const hoy = new Date().toISOString().slice(0, 10);
      const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { Authorization: `Bearer ${String(env.GROQ_API_KEY ?? "").trim()}`, "Content-Type": "application/json" },   // trim: evita espacios o saltos de línea al pegar la clave
        body: JSON.stringify({ model: env.GROQ_MODEL ?? "openai/gpt-oss-120b", temperature: 0.1,
          response_format: { type: "json_object" },
          messages: [{ role: "system", content: SISTEMA(hoy) }, { role: "user", content: limpiar(texto) }] }),
      });
      console.log("groq", r.status, "chars", texto.length, "uid", uid.slice(0, 6));
      if (!r.ok) {
        // Registramos el motivo que informa Groq (mensaje de error de la API; no incluye tu texto) para poder diagnosticar.
        console.log("groq_error", (await r.text()).slice(0, 300), "key_len", String(env.GROQ_API_KEY ?? "").trim().length);
        return json({ error: `La IA no respondió (código ${r.status}). Probá de nuevo.` }, 502, origin);
      }
      const out = JSON.parse((await r.json()).choices?.[0]?.message?.content ?? "{}");

      // Validación estricta: nunca confiar en la salida del modelo.
      const eventos = (Array.isArray(out.eventos) ? out.eventos : []).slice(0, 30).map(e => ({
        fecha: /^\d{4}-\d{2}-\d{2}$/.test(e?.fecha) ? e.fecha : null,
        zonaCorporal: ZONAS.includes(e?.zonaCorporal) ? e.zonaCorporal : "general",
        tipo: TIPOS.includes(e?.tipo) ? e.tipo : "otro",
        descripcion: String(e?.descripcion ?? "").slice(0, 2000),
        intensidad: Number.isInteger(e?.intensidad) && e.intensidad >= 0 && e.intensidad <= 10 ? e.intensidad : null,
      })).filter(e => e.descripcion.trim());
      const faltantes = (Array.isArray(out.faltantes) ? out.faltantes : []).slice(0, 5).map(x => String(x).slice(0, 200));
      return json({ eventos, faltantes }, 200, origin);
    } catch (e) {
      console.error("error", e.message);
      return json({ error: e.message.includes("token") || e.message.includes("firma") || e.message.includes("clave") ? "sesión inválida" : "error interno" },
        e.message.includes("token") || e.message.includes("firma") || e.message.includes("clave") ? 401 : 500, origin);
    }
  },
};
