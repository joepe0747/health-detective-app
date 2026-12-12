/**
 * Detective de Salud — PWA v0.1 (beta cerrada, SIN IA).
 * Circuito: registro → caso → mapa corporal → línea de tiempo → compartir con médico → notas médicas.
 * Los datos van a Firestore bajo firestore.rules. No usar nombre, DNI ni fecha de nacimiento exacta.
 */
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import { getAuth, onAuthStateChanged, createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut }
  from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { getFirestore, collection, doc, addDoc, setDoc, getDoc, getDocs, updateDoc, deleteDoc, query, where,
  orderBy, serverTimestamp, Timestamp, arrayUnion, arrayRemove }
  from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { firebaseConfig, WORKER_URL } from "./firebase-config.js";

const log = (...a) => console.log("[DS]", ...a);
const fb = initializeApp(firebaseConfig);
const auth = getAuth(fb);
const db = getFirestore(fb);
/** @type {{uid:string, rol:string, medicoVerificado:boolean}|null} */
let me = null;

// ───────── UI helpers (textContent siempre: evita XSS con datos clínicos) ─────────
const app = document.getElementById("app");
const h = (t, a = {}, ...c) => {
  const e = document.createElement(t);
  for (const [k, v] of Object.entries(a)) {
    if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k === "class") e.className = v;
    else e.setAttribute(k, v);
  }
  e.append(...c.flat().filter(x => x != null));
  return e;
};
const show = (...n) => app.replaceChildren(...n);
let tt;
const say = m => {
  const t = document.getElementById("toast");
  t.textContent = m; t.style.display = "block";
  clearTimeout(tt); tt = setTimeout(() => (t.style.display = "none"), 4000);
};
/** Traduce errores de Firebase a mensajes entendibles. */
const mensajeError = e => ({
  "auth/invalid-credential": "Email o contraseña incorrectos. Si todavía no tenés cuenta, registrate en el primer cuadro.",
  "auth/user-not-found": "Ese email no tiene cuenta. Registrate en el primer cuadro.",
  "auth/wrong-password": "Contraseña incorrecta.",
  "auth/email-already-in-use": "Ese email ya tiene cuenta: ingresá en el cuadro de abajo.",
  "auth/weak-password": "La contraseña debe tener al menos 8 caracteres.",
  "auth/invalid-email": "El email no es válido.",
  "auth/network-request-failed": "Sin conexión. Revisá tu internet.",
  "auth/too-many-requests": "Demasiados intentos. Esperá unos minutos.",
  "permission-denied": "Sin permiso para esa acción.",
}[e.code] ?? `Error: ${e.message}`);
/** Ejecuta una acción mostrando errores legibles y registrándolos. */
const safe = fn => async (...a) => {
  try { await fn(...a); } catch (e) { console.error("[DS]", e); say(mensajeError(e)); }
};
const fecha = ts => ts?.toDate ? ts.toDate().toLocaleDateString("es-AR") : "";

const ZONAS = [
  ["cabeza", "Cabeza", "circle", { cx: 100, cy: 40, r: 28 }],
  ["pecho", "Pecho", "rect", { x: 66, y: 76, width: 68, height: 58, rx: 8 }],
  ["abdomen", "Abdomen", "rect", { x: 68, y: 136, width: 64, height: 62, rx: 8 }],
  ["brazo_der", "Brazo derecho", "rect", { x: 38, y: 80, width: 24, height: 124, rx: 10 }],
  ["brazo_izq", "Brazo izquierdo", "rect", { x: 138, y: 80, width: 24, height: 124, rx: 10 }],
  ["pierna_der", "Pierna derecha", "rect", { x: 68, y: 202, width: 30, height: 160, rx: 10 }],
  ["pierna_izq", "Pierna izquierda", "rect", { x: 102, y: 202, width: 30, height: 160, rx: 10 }],
];
const nombreZona = id => ZONAS.find(z => z[0] === id)?.[1] ?? id;

/** Mapa corporal clickeable. onPick recibe el id de zona o null si se deselecciona. */
function mapaCorporal(sel, onPick) {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 200 370"); svg.setAttribute("class", "cuerpo");
  for (const [id, nombre, tag, attrs] of ZONAS) {
    const s = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) s.setAttribute(k, v);
    s.setAttribute("class", "z" + (sel === id ? " sel" : ""));
    s.setAttribute("role", "button"); s.setAttribute("aria-label", nombre);
    s.addEventListener("click", () => onPick(sel === id ? null : id));
    svg.append(s);
  }
  return svg;
}

// ───────── Pantallas ─────────
function pantallaLogin() {
  // ── Cuadro 1: crear cuenta (con consentimiento) ──
  const rEmail = h("input", { type: "email", placeholder: "Tu email", autocomplete: "email" });
  const rPass = h("input", { type: "password", placeholder: "Elegí una contraseña (mín. 8)", autocomplete: "new-password" });
  const rol = h("select", {}, h("option", { value: "paciente" }, "🧍 Soy paciente"), h("option", { value: "medico" }, "👨‍⚕️ Soy médico/a"));
  const consent = h("input", { type: "checkbox", style: "width:auto;margin-right:8px" });
  // ── Cuadro 2: ingresar (ya tengo cuenta) ──
  const iEmail = h("input", { type: "email", placeholder: "Tu email", autocomplete: "email" });
  const iPass = h("input", { type: "password", placeholder: "Tu contraseña", autocomplete: "current-password" });

  show(
    h("div", { style: "text-align:center;margin:8px 0 16px" },
      h("img", { src: "icon.svg", alt: "", width: 72, height: 72, style: "border-radius:16px" }),
      h("h1", {}, "Detective de Salud"),
      h("p", { class: "mut" }, "🔎 Herramienta de apoyo para consultar con tu médico. No diagnostica ni reemplaza una consulta.")),
    h("div", { class: "card" },
      h("h2", {}, "🆕 1. Crear cuenta"),
      h("p", { class: "mut" }, "Si es la primera vez, empezá acá."),
      rEmail, rPass, rol,
      h("label", { class: "mut", style: "display:block;margin:8px 0" }, consent,
        "Acepto cargar datos de salud y que solo se compartan con quien yo autorice."),
      h("button", { style: "width:100%", onclick: safe(async () => {
        if (!consent.checked) return say("Tildá el cuadradito de consentimiento para registrarte.");
        if (rPass.value.length < 8) return say(mensajeError({ code: "auth/weak-password" }));
        const c = await createUserWithEmailAndPassword(auth, rEmail.value.trim(), rPass.value);
        await setDoc(doc(db, "usuarios", c.user.uid), { rol: rol.value, creadoEn: serverTimestamp() });
        log("usuario creado", rol.value);
        location.reload();
      }) }, "✅ Registrarme")),
    h("p", { class: "mut", style: "text-align:center" }, "⬇️ ¿Ya tenés cuenta? Ingresá acá abajo ⬇️"),
    h("div", { class: "card" },
      h("h2", {}, "🔑 2. Ya tengo cuenta"),
      iEmail, iPass,
      h("button", { class: "sec", style: "width:100%", onclick: safe(async () => {
        await signInWithEmailAndPassword(auth, iEmail.value.trim(), iPass.value);
      }) }, "➡️ Ingresar")));
}

async function pantallaHome() {
  const esMed = me.rol === "medico";
  const q = esMed
    ? query(collection(db, "casos"), where("medicosAutorizados", "array-contains", me.uid))
    : query(collection(db, "casos"), where("titularUid", "==", me.uid));
  const snap = await getDocs(q);
  const lista = snap.docs.map(d => h("div", { class: "card" },
    h("strong", {}, d.data().seudonimo || d.id), h("span", { class: "mut" }, ` · ~${d.data().edadAprox} años · ${d.data().sexo}`),
    h("div", {}, h("button", { onclick: () => pantallaCaso(d.id) }, "Abrir"))));
  const seud = h("input", { placeholder: "Seudónimo (ej: P1) — sin nombre real" });
  const edad = h("input", { type: "number", min: 0, max: 120, placeholder: "Edad aproximada" });
  const sexo = h("select", {}, ["femenino", "masculino", "otro"].map(s => h("option", { value: s }, s)));
  show(
    h("div", { class: "row" }, h("h1", {}, "Mis casos"), h("button", { class: "sec", onclick: () => signOut(auth) }, "Salir")),
    h("div", { class: "card mut" }, "Tu ID: ", h("code", {}, me.uid),
      esMed && !me.medicoVerificado ? h("p", { style: "color:var(--err)" }, "Tu matrícula aún no fue verificada: no vas a ver casos hasta que se te habilite.") : null,
      esMed ? h("p", {}, "Pasale este ID al paciente para que te comparta su caso.") : null),
    ...lista, lista.length ? null : h("p", { class: "mut" }, "Sin casos todavía."),
    esMed ? null : h("div", { class: "card" }, h("h2", {}, "Nuevo caso"), seud, edad, sexo,
      h("button", { onclick: safe(async () => {
        const e = parseInt(edad.value, 10);
        if (!seud.value.trim() || !(e >= 0 && e <= 120)) return say("Completá seudónimo y una edad válida.");
        const r = await addDoc(collection(db, "casos"), { titularUid: me.uid, medicosAutorizados: [],
          edadAprox: e, sexo: sexo.value, seudonimo: seud.value.trim(), creadoEn: serverTimestamp() });
        log("caso creado", r.id); pantallaCaso(r.id);
      }) }, "Crear caso")));
}

async function pantallaCaso(id, zonaSel = null) {
  const cref = doc(db, "casos", id);
  const cs = await getDoc(cref);
  if (!cs.exists()) return say("El caso no existe o no tenés acceso.");
  const caso = cs.data();
  const titular = caso.titularUid === me.uid;
  const [evS, notS] = await Promise.all([
    getDocs(query(collection(cref, "eventos"), orderBy("fecha", "desc"))),
    getDocs(query(collection(cref, "notasMedicas"), orderBy("fecha", "desc"))),
  ]);
  const eventos = evS.docs.map(d => ({ id: d.id, ...d.data() }));
  const visibles = zonaSel ? eventos.filter(e => e.zonaCorporal === zonaSel) : eventos;
  const reload = z => pantallaCaso(id, z);

  const tl = visibles.map(e => h("div", { class: "ev" },
    h("strong", {}, `${fecha(e.fecha)} · ${nombreZona(e.zonaCorporal)} · ${e.tipo}`),
    e.intensidad != null ? h("span", { class: "mut" }, ` · intensidad ${e.intensidad}/10`) : null,
    h("div", {}, e.descripcion),
    titular ? h("button", { class: "sec", onclick: safe(async () => { await deleteDoc(doc(cref, "eventos", e.id)); reload(zonaSel); }) }, "Borrar") : null));

  // Formulario de evento (solo paciente)
  const f = { fecha: h("input", { type: "date", value: new Date().toISOString().slice(0, 10) }),
    tipo: h("select", {}, ["sintoma", "habito", "exposicion", "medicacion", "otro"].map(t => h("option", { value: t }, t))),
    desc: h("textarea", { rows: 3, maxlength: 2000, placeholder: "¿Qué pasó? Cuándo empezó, cómo evolucionó…" }),
    int: h("input", { type: "number", min: 0, max: 10, placeholder: "Intensidad 0–10 (opcional)" }) };
  const formEvento = h("div", { class: "card" }, h("h2", {}, `Nuevo evento${zonaSel ? " en " + nombreZona(zonaSel) : ""}`),
    zonaSel ? null : h("p", { class: "mut" }, "Tocá una zona del cuerpo primero."), f.fecha, f.tipo, f.desc, f.int,
    h("button", { onclick: safe(async () => {
      if (!zonaSel) return say("Elegí una zona del cuerpo.");
      if (!f.desc.value.trim()) return say("Escribí una descripción.");
      const ev = { fecha: Timestamp.fromDate(new Date(f.fecha.value + "T12:00:00")), zonaCorporal: zonaSel,
        tipo: f.tipo.value, descripcion: f.desc.value.trim() };
      if (f.int.value !== "") ev.intensidad = parseInt(f.int.value, 10);
      await addDoc(collection(cref, "eventos"), ev); reload(zonaSel);
    }) }, "Guardar evento"));

  // Compartir (solo paciente)
  const uidMed = h("input", { placeholder: "ID del médico" });
  const compartir = h("div", { class: "card" }, h("h2", {}, "Compartir con médicos"),
    ...caso.medicosAutorizados.map(u => h("div", { class: "row" }, h("code", {}, u),
      h("button", { class: "del", onclick: safe(async () => { await updateDoc(cref, { medicosAutorizados: arrayRemove(u) }); reload(zonaSel); }) }, "Revocar"))),
    uidMed, h("button", { onclick: safe(async () => {
      if (uidMed.value.trim().length < 20) return say("ID inválido.");
      await updateDoc(cref, { medicosAutorizados: arrayUnion(uidMed.value.trim()) }); reload(zonaSel);
    }) }, "Dar acceso"),
    h("p", { class: "mut" }, "Quitar el ID corta el acceso de inmediato."));

  // Notas médicas
  const nota = h("textarea", { rows: 3, maxlength: 5000, placeholder: "Examen físico, diagnóstico o nota…" });
  const tipoN = h("select", {}, ["examen_fisico", "diagnostico", "nota"].map(t => h("option", { value: t }, t)));
  const notas = h("div", { class: "card" }, h("h2", {}, "Notas médicas"),
    ...notS.docs.map(d => h("div", { class: "ev" }, h("strong", {}, `${fecha(d.data().fecha)} · ${d.data().tipo}`), h("div", {}, d.data().texto))),
    titular ? null : h("div", {}, tipoN, nota, h("button", { onclick: safe(async () => {
      if (!nota.value.trim()) return say("Escribí la nota.");
      await addDoc(collection(cref, "notasMedicas"), { autorUid: me.uid, fecha: serverTimestamp(), tipo: tipoN.value, texto: nota.value.trim() });
      reload(zonaSel);
    }) }, "Agregar nota")));

  show(h("div", { class: "row" }, h("button", { class: "sec", onclick: pantallaHome }, "← Casos"), h("h1", {}, caso.seudonimo)),
    h("div", { class: "card" }, h("h2", {}, "Mapa corporal"), mapaCorporal(zonaSel, reload),
      h("p", { class: "mut" }, zonaSel ? `Filtrando: ${nombreZona(zonaSel)} (tocá de nuevo para ver todo)` : "Tocá una zona para filtrar o cargar eventos.")),
    titular ? tarjetaIA(cref, reload) : null,
    titular ? formEvento : null,
    h("div", { class: "card" }, h("h2", {}, "Línea de tiempo"), ...tl, tl.length ? null : h("p", { class: "mut" }, "Sin eventos.")),
    notas, titular ? compartir : null,
    titular ? h("button", { class: "del", onclick: safe(async () => {
      if (!confirm("¿Borrar el caso? Los eventos quedan huérfanos hasta que se active la limpieza automática.")) return;
      await deleteDoc(cref); pantallaHome();
    }) }, "Borrar caso") : null);
}


// ───────── Secretaria IA: ordena lo que la persona cuenta (o un archivo) en eventos ─────────
const cargarScript = url => new Promise((ok, no) => {
  const s = document.createElement("script"); s.src = url; s.onload = ok;
  s.onerror = () => no(new Error("No se pudo cargar " + url)); document.head.append(s);
});

/** Extrae texto de PDF, Excel, CSV o TXT en el propio dispositivo (el archivo no se sube a ningún lado). */
async function leerArchivo(file) {
  if (file.size > 10 * 1024 * 1024) throw new Error("El archivo supera 10 MB.");
  const n = file.name.toLowerCase();
  if (n.endsWith(".pdf")) {
    const V = "4.4.168", B = `https://cdnjs.cloudflare.com/ajax/libs/pdf.js/${V}/`;
    const pdfjs = await import(B + "pdf.min.mjs");
    pdfjs.GlobalWorkerOptions.workerSrc = B + "pdf.worker.min.mjs";
    const pdf = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
    let t = "";
    for (let p = 1; p <= pdf.numPages; p++) {
      let prev = null;
      for (const it of (await (await pdf.getPage(p)).getTextContent()).items) {
        if (prev) {
          const salto = Math.abs(it.transform[5] - prev.transform[5]) > 2;
          const hueco = it.transform[4] - (prev.transform[4] + prev.width);
          t += salto ? "\n" : hueco > 1.5 ? " " : "";
        }
        t += it.str; prev = it;
      }
      t += "\n";
    }
    if (t.trim().length < 20) throw new Error("El PDF no tiene texto legible (¿es una imagen escaneada?).");
    return t;
  }
  if (/\.(xlsx|xls)$/.test(n)) {
    if (!window.XLSX) await cargarScript("https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js");
    const wb = window.XLSX.read(await file.arrayBuffer());
    return wb.SheetNames.map(s => `# ${s}\n` + window.XLSX.utils.sheet_to_csv(wb.Sheets[s])).join("\n");
  }
  if (/\.(csv|txt)$/.test(n)) return file.text();
  throw new Error("Formato no soportado todavía. Usá PDF, Excel, CSV o TXT.");
}

function tarjetaIA(cref, reload) {
  const txt = h("textarea", { rows: 5, placeholder: "Contale lo que te pasa, o subí un PDF/Excel/CSV. El texto del archivo aparece acá para que lo revises y borres nombres antes de enviarlo." });
  const file = h("input", { type: "file", accept: ".pdf,.xlsx,.xls,.csv,.txt" });
  const out = h("div");
  file.addEventListener("change", safe(async () => {
    if (!file.files[0]) return;
    say("Leyendo archivo…");
    txt.value = (await leerArchivo(file.files[0])).trim().slice(0, 15000);
    say("Revisá el texto y tapá nombres antes de analizar.");
  }));
  const analizar = safe(async () => {
    if (!WORKER_URL || WORKER_URL.includes("REEMPLAZAR")) return say("Falta configurar WORKER_URL.");
    say("Analizando…");
    const token = await auth.currentUser.getIdToken();
    const r = await fetch(`${WORKER_URL}/extraer`, { method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ texto: txt.value }) });
    const raw = await r.text();
    let d;
    try { d = JSON.parse(raw); } catch { throw new Error(`El servidor respondió vacío o inválido (HTTP ${r.status}). Revisá los logs del Worker.`); }
    if (!r.ok) throw new Error(d.error ?? `Error del servidor (HTTP ${r.status})`);
    log("borradores", d.eventos.length);
    const chks = d.eventos.map(e => {
      const c = h("input", { type: "checkbox", checked: "", style: "width:auto;margin-right:8px" });
      return { e, c, fila: h("label", { class: "ev", style: "display:block" }, c,
        h("strong", {}, `${e.fecha ?? "sin fecha"} · ${nombreZona(e.zonaCorporal)} · ${e.tipo}`), h("div", {}, e.descripcion)) };
    });
    out.replaceChildren(h("p", { class: "mut" }, "📝 Borrador de la IA: revisá y destildá lo que no sea correcto. Nada se guardó todavía."),
      ...chks.map(x => x.fila),
      d.faltantes.length ? h("p", { class: "mut" }, "❓ Datos que faltan: " + d.faltantes.join(" · ")) : null,
      chks.length ? h("button", { onclick: safe(async () => {
        let n = 0;
        for (const { e, c } of chks) if (c.checked) {
          const ev = { fecha: Timestamp.fromDate(new Date((e.fecha ?? new Date().toISOString().slice(0, 10)) + "T12:00:00")),
            zonaCorporal: e.zonaCorporal, tipo: e.tipo, descripcion: e.descripcion };
          if (e.intensidad != null) ev.intensidad = e.intensidad;
          await addDoc(collection(cref, "eventos"), ev); n++;
        }
        log("eventos guardados", n); reload(null);
      }) }, "💾 Guardar seleccionados") : h("p", {}, "No encontré eventos en ese texto."));
  });
  return h("div", { class: "card" }, h("h2", {}, "🗣️ Contale a la IA"),
    h("p", { class: "mut" }, "La IA solo ordena lo que contás: no diagnostica. No escribas nombres reales ni DNI."),
    txt, file, h("button", { onclick: analizar }, "🔎 Analizar"), out);
}

// ───────── Arranque ─────────
onAuthStateChanged(auth, safe(async u => {
  if (!u) { me = null; return pantallaLogin(); }
  const [perfil, tok] = await Promise.all([getDoc(doc(db, "usuarios", u.uid)), u.getIdTokenResult(true)]);
  me = { uid: u.uid, rol: perfil.data()?.rol ?? "paciente", medicoVerificado: tok.claims.medicoVerificado === true };
  log("sesión", me.rol, "verificado:", me.medicoVerificado);
  await pantallaHome();
}));

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(e => console.warn("[DS] SW", e));
