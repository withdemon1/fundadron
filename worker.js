/* ============================================================
   FundaDron — Worker (13-dic-2026)
   Sirve la web estática (ASSETS) y recibe los avisos de pedido
   en POST /api/pedido, que reenvía por Telegram al dueño.
   Motivo: la web era 100 % estática y un pedido pagado por PayPal
   no dejaba rastro ni avisaba a nadie (primer pedido real, 13-dic).
   Secretos (wrangler secret put): TG_TOKEN, TG_CHAT.
   ============================================================ */

const FASES = {
  iniciado: "🛒 Pedido INICIADO (aún sin pagar)",
  aprobado: "🟡 Pago APROBADO en PayPal (cobrando…)",
  cobrado: "✅ Pedido PAGADO",
  error: "⚠️ Pedido con ERROR al cobrar"
};

function limpia(v, max) {
  return String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
}

async function avisoPedido(request, env) {
  if (!env.TG_TOKEN || !env.TG_CHAT) return new Response("sin config", { status: 503 });
  const len = Number(request.headers.get("content-length") || 0);
  if (len > 8000) return new Response("grande", { status: 413 });
  let d;
  try { d = JSON.parse(await request.text()); } catch (e) { return new Response("json", { status: 400 }); }

  const fase = FASES[d.fase] ? d.fase : null;
  const orden = limpia(d.orden, 40);
  // Los ID de pedido de PayPal son 17 caracteres alfanuméricos en mayúsculas
  if (!fase || !/^[A-Z0-9]{10,30}$/.test(orden)) return new Response("datos", { status: 400 });

  const lineas = [FASES[fase], "Pedido PayPal: " + orden];
  if (d.total) lineas.push("Total: " + limpia(d.total, 20) + " €");
  if (Array.isArray(d.articulos)) {
    d.articulos.slice(0, 15).forEach(function (a) {
      lineas.push("· " + limpia(a && a.cant, 4) + " × " + limpia(a && a.nombre, 80));
    });
  }
  if (d.email) lineas.push("Correo: " + limpia(d.email, 120));
  if (d.punto) lineas.push("Punto recogida: " + limpia(d.punto, 160));
  if (d.pagador) lineas.push("Pagador PayPal: " + limpia(d.pagador, 160));
  if (d.estado) lineas.push("Estado PayPal: " + limpia(d.estado, 40));
  if (d.cobro) lineas.push("ID cobro: " + limpia(d.cobro, 40));
  if (d.error) lineas.push("Error: " + limpia(d.error, 300));
  if (fase === "cobrado") lineas.push("→ Revisa el pago en PayPal y escribe al cliente.");
  if (fase === "aprobado") lineas.push("Si no llega «PAGADO» en 1-2 min, mira en PayPal si el pago consta.");

  const r = await fetch("https://api.telegram.org/bot" + env.TG_TOKEN + "/sendMessage", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: env.TG_CHAT, text: "FundaDron · " + lineas.join("\n"), disable_web_page_preview: true })
  });
  console.log("pedido", fase, orden, r.status);
  return new Response(r.ok ? "ok" : "tg", { status: r.ok ? 200 : 502 });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/pedido") {
      if (request.method !== "POST") return new Response("método", { status: 405 });
      return avisoPedido(request, env);
    }
    return env.ASSETS.fetch(request);
  }
};
