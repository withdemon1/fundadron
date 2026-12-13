/* ============================================================
   FundaDron — Worker (13-dic-2026)
   Sirve la web estática (ASSETS) y atiende los pedidos:
   · POST /api/pedido  ← main.js avisa en cada paso del pago PayPal.
       - Guarda un aviso corto (iniciado / pagado / error) en el buzón.
       - Si está PAGADO, manda el correo de confirmación al cliente (Resend).
   · GET  /api/avisos      → el homelab (CT105, cron cada minuto) recoge los avisos
     POST /api/avisos/ok   → y confirma los que ya ha mandado al grupo Casa.
     Así el token del bot de casa NO sale del homelab y no se abre nada hacia casa;
     si casa está caída, los avisos esperan aquí y llegan al volver.
   Secretos (wrangler secret put): RESEND_KEY, AVISOS_CLAVE.
   Variable CORREO_PRUEBA (wrangler.jsonc): si existe, TODOS los correos van a esa
   dirección con «[PRUEBA]» y no a los clientes. Quitarla = correos reales.
   OJO: los datos llegan del navegador (sin clave PayPal de servidor no se puede
   comprobar el cobro). Por eso hay topes: 1 correo por pedido, 3 por destinatario
   y 20 al día; 40 avisos al día. Los artículos se contrastan con el catálogo.
   ============================================================ */
import { DurableObject } from "cloudflare:workers";

const MAX_CORREOS_DIA = 20;
const MAX_CORREOS_DESTINO_DIA = 3;
const MAX_AVISOS_DIA = 40;
const DIA = 86400000;

/* Buzón: una sola instancia («principal») con SQLite. */
export class Buzon extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS avisos (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, texto TEXT, enviado INTEGER DEFAULT 0)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS correos (orden TEXT PRIMARY KEY, destino TEXT, ts INTEGER)");
  }
  guardar(texto) {
    const ahora = Date.now();
    this.sql.exec("DELETE FROM avisos WHERE enviado = 1 AND ts < ?", ahora - 30 * DIA);
    const hoy = this.sql.exec("SELECT COUNT(*) AS n FROM avisos WHERE ts > ?", ahora - DIA).one().n;
    if (hoy > MAX_AVISOS_DIA) return false;
    if (hoy === MAX_AVISOS_DIA) texto = "⚠️ FundaDron: más de " + MAX_AVISOS_DIA + " avisos de pedido en 24 h. Paro de avisar hasta mañana; revisa PayPal (¿abuso?).";
    this.sql.exec("INSERT INTO avisos (ts, texto) VALUES (?, ?)", ahora, texto);
    return true;
  }
  pendientes() {
    return this.sql.exec("SELECT id, ts, texto FROM avisos WHERE enviado = 0 ORDER BY id LIMIT 20").toArray();
  }
  confirmar(ids) {
    for (const id of ids) this.sql.exec("UPDATE avisos SET enviado = 1 WHERE id = ?", id);
  }
  /* Devuelve "ok" y lo apunta, o el motivo por el que no se manda. */
  permitirCorreo(orden, destino) {
    const ahora = Date.now();
    this.sql.exec("DELETE FROM correos WHERE ts < ?", ahora - 90 * DIA);
    if (this.sql.exec("SELECT COUNT(*) AS n FROM correos WHERE orden = ?", orden).one().n) return "ya enviado antes";
    if (this.sql.exec("SELECT COUNT(*) AS n FROM correos WHERE ts > ?", ahora - DIA).one().n >= MAX_CORREOS_DIA) return "tope diario";
    if (this.sql.exec("SELECT COUNT(*) AS n FROM correos WHERE destino = ? AND ts > ?", destino, ahora - DIA).one().n >= MAX_CORREOS_DESTINO_DIA) return "tope por destinatario";
    this.sql.exec("INSERT INTO correos (orden, destino, ts) VALUES (?, ?, ?)", orden, destino, ahora);
    return "ok";
  }
  olvidarCorreo(orden) {
    this.sql.exec("DELETE FROM correos WHERE orden = ?", orden);
  }
}

function buzon(env) {
  return env.BUZON.get(env.BUZON.idFromName("principal"));
}

function limpia(v, max) {
  return String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
}
function html(s) {
  return String(s).replace(/[&<>"']/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
  });
}
function euros(v) {
  const n = Number(v);
  return isFinite(n) ? n.toFixed(2).replace(".", ",") + " €" : "";
}
const EMAIL_RE = /^[^\s@<>",;]+@[^\s@<>",;]+\.[A-Za-z]{2,}$/;

/* Solo nombres que existen en el catálogo (lib/manifest.js). */
async function articulosValidos(request, env, lista) {
  if (!Array.isArray(lista) || !lista.length) return null;
  let catalogo = "";
  try {
    const r = await env.ASSETS.fetch(new Request(new URL("/lib/manifest.js", request.url)));
    catalogo = await r.text();
  } catch (e) { return null; }
  const out = [];
  for (const a of lista.slice(0, 15)) {
    const nombre = limpia(a && a.nombre, 80);
    const cant = parseInt(a && a.cant, 10);
    if (!nombre || !(cant >= 1 && cant <= 20) || catalogo.indexOf('name: "' + nombre + '"') < 0) return null;
    out.push({ cant: cant, nombre: nombre });
  }
  return out;
}

async function mandarCorreo(env, p) {
  const prueba = env.CORREO_PRUEBA ? String(env.CORREO_PRUEBA) : "";
  const filas = p.articulos.map(function (a) {
    return '<tr><td style="padding:4px 12px 4px 0">' + a.cant + ' ×</td><td style="padding:4px 0">' + html(a.nombre) + "</td></tr>";
  }).join("");
  const cuerpo =
    '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#1a1a1a;max-width:560px">' +
    "<p>¡Hola!</p>" +
    "<p>Hemos recibido tu pedido y el pago está confirmado. Gracias por comprar en FundaDron.</p>" +
    '<p style="margin:18px 0 6px"><b>Nº de pedido:</b> ' + html(p.orden) + "</p>" +
    '<table style="border-collapse:collapse;margin:6px 0 10px">' + filas + "</table>" +
    "<p><b>Total pagado:</b> " + html(euros(p.total)) + " (PayPal)</p>" +
    "<p><b>Punto de recogida InPost:</b><br>" + html(p.punto) + "</p>" +
    "<p>Lo preparamos y lo enviamos a ese punto. InPost te avisará cuando esté listo para recoger; desde ese aviso tienes 5 días para pasar a por él.</p>" +
    "<p>Si quieres cambiar algo o tienes cualquier duda, responde a este correo.</p>" +
    "<p>Un saludo,<br>FundaDron<br>" +
    '<a href="https://fundadron.com" style="color:#1a1a1a">fundadron.com</a></p></div>';
  const texto =
    "¡Hola!\n\nHemos recibido tu pedido y el pago está confirmado. Gracias por comprar en FundaDron.\n\n" +
    "Nº de pedido: " + p.orden + "\n" +
    p.articulos.map(function (a) { return a.cant + " × " + a.nombre; }).join("\n") + "\n" +
    "Total pagado: " + euros(p.total) + " (PayPal)\n" +
    "Punto de recogida InPost: " + p.punto + "\n\n" +
    "Lo preparamos y lo enviamos a ese punto. InPost te avisará cuando esté listo para recoger; desde ese aviso tienes 5 días para pasar a por él.\n\n" +
    "Si quieres cambiar algo o tienes cualquier duda, responde a este correo.\n\nUn saludo,\nFundaDron\nfundadron.com\n";
  const msg = {
    from: "FundaDron <pedidos@fundadron.com>",
    to: [prueba || p.email],
    reply_to: "hola@fundadron.com",
    subject: (prueba ? "[PRUEBA para " + p.email + "] " : "") + "Pedido confirmado · FundaDron",
    html: cuerpo,
    text: texto
  };
  if (!prueba) msg.bcc = ["hola@fundadron.com"];
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + env.RESEND_KEY, "idempotency-key": "pedido-" + p.orden },
    body: JSON.stringify(msg)
  });
  return { ok: r.ok, status: r.status, prueba: prueba };
}

async function pedido(request, env) {
  const len = Number(request.headers.get("content-length") || 0);
  if (len > 8000) return new Response("grande", { status: 413 });
  let d;
  try { d = JSON.parse(await request.text()); } catch (e) { return new Response("json", { status: 400 }); }

  const fase = d.fase;
  const orden = limpia(d.orden, 40);
  if (!/^[A-Z0-9]{10,30}$/.test(orden)) return new Response("datos", { status: 400 });
  // Nico (13-dic): aviso solo de iniciado / pagado / error
  if (fase === "aprobado") return new Response("ok");
  if (fase !== "iniciado" && fase !== "cobrado" && fase !== "error") return new Response("datos", { status: 400 });

  const articulos = await articulosValidos(request, env, d.articulos);
  const email = limpia(d.email, 120);
  const punto = limpia(d.punto, 160);
  // 13-dic (Nico): teléfono obligatorio en la web; aquí solo se deja en dígitos y +.
  const telefono = limpia(d.telefono, 24).replace(/[^\d+]/g, "").slice(0, 16);
  const total = euros(limpia(d.total, 12));
  const cab = { iniciado: "🛒 FundaDron · pedido INICIADO (sin pagar aún)", cobrado: "✅ FundaDron · pedido PAGADO", error: "⚠️ FundaDron · ERROR al cobrar" }[fase];
  const l = [cab + (total ? " · " + total : "")];
  if (articulos) l.push(articulos.map(function (a) { return a.cant + "× " + a.nombre; }).join(" + "));
  else l.push("(artículos no reconocidos en el catálogo)");
  if (punto) l.push("📍 " + punto);
  if (email) l.push("✉️ " + email);
  l.push("📞 " + (telefono || "(sin teléfono)"));
  if (fase === "cobrado" && d.pagador) l.push("PayPal: " + limpia(d.pagador, 120));
  if (fase === "error" && d.error) l.push("Error: " + limpia(d.error, 200));
  l.push("Pedido " + orden);

  if (fase === "cobrado") {
    const cobro = limpia(d.cobro, 40);
    let res = "";
    if (!env.RESEND_KEY) res = "sin clave de Resend";
    else if (!EMAIL_RE.test(email)) res = "correo no válido";
    else if (!articulos || !punto) res = "datos incompletos";
    else if (limpia(d.estado, 20) !== "COMPLETED" || !/^[A-Z0-9]{10,30}$/.test(cobro)) res = "PayPal no da el cobro por completado (" + limpia(d.estado, 20) + ")";
    else {
      const permiso = await buzon(env).permitirCorreo(orden, email.toLowerCase());
      if (permiso !== "ok") res = permiso;
      else {
        try {
          const r = await mandarCorreo(env, { orden: orden, email: email, punto: punto, total: d.total, articulos: articulos });
          if (r.ok) res = r.prueba ? "OK (modo PRUEBA: enviado a " + r.prueba + ")" : "OK";
          else { res = "Resend respondió " + r.status; await buzon(env).olvidarCorreo(orden); }
        } catch (e) { res = "fallo al enviar"; await buzon(env).olvidarCorreo(orden); }
      }
    }
    l.push("📧 Confirmación al cliente: " + res);
    console.log("correo", orden, res);
  }

  await buzon(env).guardar(l.join("\n"));
  return new Response("ok");
}

function autorizado(request, env) {
  const h = request.headers.get("authorization") || "";
  return !!env.AVISOS_CLAVE && h === "Bearer " + env.AVISOS_CLAVE;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/pedido") {
      if (request.method !== "POST") return new Response("método", { status: 405 });
      return pedido(request, env);
    }
    if (url.pathname === "/api/avisos" || url.pathname === "/api/avisos/ok") {
      if (!autorizado(request, env)) return new Response("no", { status: 401 });
      if (url.pathname === "/api/avisos" && request.method === "GET") {
        return Response.json({ avisos: await buzon(env).pendientes() }, { headers: { "cache-control": "no-store" } });
      }
      if (url.pathname === "/api/avisos/ok" && request.method === "POST") {
        let d = {};
        try { d = await request.json(); } catch (e) {}
        const ids = (Array.isArray(d.ids) ? d.ids : []).map(Number).filter(Number.isInteger).slice(0, 50);
        await buzon(env).confirmar(ids);
        return new Response("ok");
      }
      return new Response("método", { status: 405 });
    }
    return env.ASSETS.fetch(request);
  }
};
