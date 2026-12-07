"use strict";
/* Limpia Gmail: todo se ejecuta en el navegador usando la Gmail API.
   Nunca borra nada sin confirmación, y solo mueve a la papelera (recuperable 30 días). */

const API = "https://gmail.googleapis.com/gmail/v1/users/me/";
const SCOPE = "https://www.googleapis.com/auth/gmail.modify";
const SAFE = " -is:starred -is:important"; // nunca recomendar destacados ni importantes
const COUNT_CAP = 10000;                   // máximo de correos contados/borrados por categoría
const PAGE = 50;

const CATEGORIES = [
  { id: "old2y",  icon: "🗓️", title: "Más de 2 años",       desc: "Correos que no has tocado en más de 2 años.", q: "older_than:2y -in:sent -in:drafts" },
  { id: "promo",  icon: "🏷️", title: "Promociones",         desc: "Ofertas y publicidad de más de 1 mes.",       q: "category:promotions older_than:1m" },
  { id: "social", icon: "👥", title: "Redes sociales",       desc: "Avisos de redes sociales de más de 1 mes.",   q: "category:social older_than:1m" },
  { id: "news",   icon: "📰", title: "Newsletters",         desc: "Boletines con enlace de baja, de más de 3 meses.", q: "unsubscribe older_than:3m -category:primary" },
  { id: "updates",icon: "🔔", title: "Notificaciones",       desc: "Avisos automáticos de más de 3 meses.",      q: "category:updates older_than:3m" },
  { id: "big",    icon: "📦", title: "Correos grandes",      desc: "Más de 5 MB (adjuntos pesados). Liberan mucho espacio.", q: "larger:5M" },
  { id: "old1y",  icon: "⏳", title: "Más de 1 año sin leer", desc: "Correos que nunca abriste en más de un año.", q: "is:unread older_than:1y" },
];

const ALERTS = [
  { q: "in:inbox is:unread older_than:30d", text: n => `Tienes ${n} correos sin leer en la bandeja de entrada desde hace más de 30 días.`, title: "Sin leer desde hace más de 30 días" },
  { q: "in:inbox older_than:1y",            text: n => `Tienes ${n} correos en la bandeja de entrada con más de 1 año.`, title: "En la bandeja de entrada desde hace más de 1 año" },
];

let token = null, tokenClient = null, tokenExpiry = 0;
let current = null; // vista de lista actual: {title, q, nextPageToken, ids:Set seleccionados}
const $ = id => document.getElementById(id);

/* ---------------- Autenticación ---------------- */
function initAuth() {
  if (!window.GOOGLE_CLIENT_ID || GOOGLE_CLIENT_ID.startsWith("PEGA_AQUI")) {
    $("configWarn").classList.remove("hidden");
    $("loginBtn").disabled = true;
    return;
  }
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: GOOGLE_CLIENT_ID,
    scope: SCOPE,
    callback: onToken,
    error_callback: e => toast("No se pudo iniciar sesión. Si tu cuenta tiene Protección Avanzada, usa el modo sin acceso.", 6000),
  });
  const saved = JSON.parse(sessionStorage.getItem("lg_token") || "null");
  if (saved && saved.exp > Date.now() + 60000) { token = saved.t; tokenExpiry = saved.exp; startApp(); }
}

let pendingAuth = null;
function onToken(resp) {
  if (resp.error) { toast("Permiso denegado"); pendingAuth?.reject(resp); pendingAuth = null; return; }
  if (!google.accounts.oauth2.hasGrantedAllScopes(resp, SCOPE)) {
    toast("Necesito permiso para gestionar tu Gmail. Marca la casilla al iniciar sesión.");
    pendingAuth?.reject(resp); pendingAuth = null; return;
  }
  token = resp.access_token;
  tokenExpiry = Date.now() + (resp.expires_in - 60) * 1000;
  sessionStorage.setItem("lg_token", JSON.stringify({ t: token, exp: tokenExpiry }));
  if (pendingAuth) { pendingAuth.resolve(); pendingAuth = null; } else startApp();
}

function reauth() {
  return new Promise((resolve, reject) => {
    pendingAuth = { resolve, reject };
    tokenClient.requestAccessToken({ prompt: "" });
  });
}

function logout() {
  if (token) google.accounts.oauth2.revoke(token, () => {});
  token = null; sessionStorage.removeItem("lg_token");
  show("loginView"); $("userBox").classList.add("hidden");
}

/* ---------------- Gmail API ---------------- */
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function api(path, opts = {}, attempt = 0) {
  if (Date.now() > tokenExpiry) await reauth();
  const r = await fetch(API + path, {
    ...opts,
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
  });
  if (r.status === 401 && attempt < 1) { await reauth(); return api(path, opts, attempt + 1); }
  if ((r.status === 429 || r.status >= 500) && attempt < 6) {
    await sleep(500 * 2 ** attempt + Math.random() * 300);
    return api(path, opts, attempt + 1);
  }
  if (!r.ok) throw new Error(`Gmail API ${r.status}: ${await r.text()}`);
  return r.status === 204 ? {} : r.json();
}

async function listIds(q, pageToken, max = 500) {
  const p = new URLSearchParams({ q, maxResults: String(max) });
  if (pageToken) p.set("pageToken", pageToken);
  const r = await api("messages?" + p);
  return { ids: (r.messages || []).map(m => m.id), next: r.nextPageToken };
}

async function allIds(q, cap = COUNT_CAP) {
  let ids = [], next;
  do {
    const r = await listIds(q, next);
    ids = ids.concat(r.ids); next = r.next;
  } while (next && ids.length < cap);
  return { ids: ids.slice(0, cap), more: !!next || ids.length > cap };
}

async function getMeta(id) {
  const p = new URLSearchParams({ format: "metadata" });
  ["From", "Subject", "Date", "List-Unsubscribe"].forEach(h => p.append("metadataHeaders", h));
  return api(`messages/${id}?` + p);
}

async function pool(items, n, fn, onProgress) {
  let i = 0, done = 0; const out = new Array(items.length);
  async function worker() {
    while (i < items.length) {
      const k = i++;
      try { out[k] = await fn(items[k]); } catch (e) { out[k] = null; console.warn(e); }
      onProgress?.(++done, items.length);
    }
  }
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

const header = (m, name) => (m.payload?.headers || []).find(h => h.name.toLowerCase() === name.toLowerCase())?.value || "";
function parseFrom(s) {
  const m = s.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>/);
  return m ? { name: m[1] || m[2], email: m[2].toLowerCase() } : { name: s, email: s.trim().toLowerCase() };
}
function decodeHtml(s) { const t = document.createElement("textarea"); t.innerHTML = s; return t.value; }
const fmt = n => n.toLocaleString("es-ES");
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/* ---------------- Vistas ---------------- */
function show(view) {
  ["loginView", "dashView", "listView", "gmailView"].forEach(v => $(v).classList.toggle("hidden", v !== view));
  window.scrollTo(0, 0);
}

function toast(msg, ms = 3500) {
  const t = $("toast"); t.textContent = msg; t.classList.remove("hidden");
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.add("hidden"), ms);
}

async function startApp() {
  show("dashView");
  $("userBox").classList.remove("hidden");
  try {
    const p = await api("profile");
    $("userEmail").textContent = p.emailAddress;
  } catch (e) { toast(e.message); }
  loadDashboard();
}

async function loadDashboard() {
  renderCards();
  loadAlerts();
  for (const c of CATEGORIES) countCategory(c); // en paralelo
}

function renderCards() {
  $("cards").innerHTML = CATEGORIES.map(c => `
    <div class="card" id="card-${c.id}">
      <div class="icon">${c.icon}</div>
      <div class="title">${esc(c.title)}</div>
      <div class="count" id="count-${c.id}"><span class="spinner"></span></div>
      <div class="desc">${esc(c.desc)}</div>
      <button class="btn small" data-cat="${c.id}">Revisar</button>
    </div>`).join("");
}

async function countCategory(c) {
  try {
    const { ids, more } = await allIds(c.q + SAFE);
    c.count = ids.length;
    $("count-" + c.id).textContent = ids.length === 0 ? "0 ✨" : fmt(ids.length) + (more ? "+" : "");
  } catch (e) { $("count-" + c.id).textContent = "–"; console.warn(e); }
}

async function loadAlerts() {
  const box = $("alerts"); box.innerHTML = "";
  let any = false;
  for (const a of ALERTS) {
    try {
      const { ids, more } = await allIds(a.q, 2000);
      if (!ids.length) continue;
      any = true;
      const div = document.createElement("div");
      div.className = "alert";
      div.innerHTML = `<span>⚠️ ${esc(a.text(fmt(ids.length) + (more ? "+" : "")))}</span>`;
      const b = document.createElement("button");
      b.className = "btn small"; b.textContent = "Ver";
      b.onclick = () => openList(a.title, a.q);
      div.appendChild(b); box.appendChild(div);
    } catch (e) { console.warn(e); }
  }
  if (!any) box.innerHTML = `<div class="alert ok">✅ Tu bandeja de entrada está al día: nada lleva demasiado tiempo esperando.</div>`;
}

/* ---------- Remitentes ---------- */
async function analyzeSenders() {
  const btn = $("sendersBtn"); btn.disabled = true;
  const box = $("senders");
  box.innerHTML = `<p class="muted"><span class="spinner"></span> Leyendo tus últimos correos… <span id="sProg"></span></p>`;
  try {
    const { ids } = await allIds("-in:sent -in:drafts -in:chats" + SAFE, 1000);
    const metas = await pool(ids, 10, getMeta, (d, t) => { const el = $("sProg"); if (el) el.textContent = `${d}/${t}`; });
    const map = new Map();
    for (const m of metas) {
      if (!m) continue;
      const f = parseFrom(header(m, "From"));
      const e = map.get(f.email) || { ...f, n: 0, list: false };
      e.n++; if (header(m, "List-Unsubscribe")) e.list = true;
      map.set(f.email, e);
    }
    const top = [...map.values()].sort((a, b) => b.n - a.n).slice(0, 25);
    box.innerHTML = `<p class="tiny muted">Basado en tus últimos ${fmt(ids.length)} correos.</p>
      <ul class="senders">${top.map((s, i) => `
        <li>
          <span class="num">${s.n}</span>
          <div class="who"><div><b>${esc(s.name)}</b>${s.list ? '<span class="badge">newsletter</span>' : ""}</div>
            <div class="tiny muted">${esc(s.email)}</div></div>
          <button class="btn small" data-sender="${i}">Ver todos</button>
        </li>`).join("")}</ul>`;
    box.querySelectorAll("[data-sender]").forEach(b => b.onclick = () => {
      const s = top[+b.dataset.sender];
      openList("De " + s.name, `from:${s.email}`);
    });
  } catch (e) { box.innerHTML = `<p class="warn">${esc(e.message)}</p>`; }
  btn.disabled = false; btn.textContent = "Volver a analizar";
}

/* ---------- Lista de correos ---------- */
async function openList(title, baseQ) {
  const q = baseQ + SAFE;
  current = { title, q, next: undefined, selected: new Set() };
  $("listTitle").textContent = title;
  $("listInfo").innerHTML = `<span class="spinner"></span> Cargando…`;
  $("msgList").innerHTML = "";
  $("selectAll").checked = false;
  updateSelBtn();
  show("listView");
  allIds(q).then(({ ids, more }) => {
    if (current?.q !== q) return;
    current.total = ids.length; current.more = more;
    $("listInfo").textContent = ids.length
      ? `${fmt(ids.length)}${more ? "+" : ""} correos. Destacados e importantes excluidos.`
      : "No hay correos aquí. ✨";
    $("trashAllBtn").disabled = !ids.length;
  });
  loadMore();
}

async function loadMore() {
  const cur = current; $("moreBtn").classList.add("hidden");
  const { ids, next } = await listIds(cur.q, cur.next, PAGE);
  cur.next = next;
  const metas = await pool(ids, 10, getMeta);
  if (cur !== current) return;
  const frag = document.createDocumentFragment();
  for (const m of metas) {
    if (!m) continue;
    const f = parseFrom(header(m, "From"));
    const d = new Date(+m.internalDate);
    const li = document.createElement("li");
    li.innerHTML = `<input type="checkbox" data-id="${m.id}">
      <div class="body">
        <div class="line1"><span class="from">${esc(f.name)}</span><span class="date">${d.toLocaleDateString("es-ES")}</span></div>
        <div class="subj">${esc(header(m, "Subject") || "(sin asunto)")}</div>
        <div class="snip">${esc(decodeHtml(m.snippet || ""))}</div>
      </div>`;
    frag.appendChild(li);
  }
  $("msgList").appendChild(frag);
  $("moreBtn").classList.toggle("hidden", !next);
}

function updateSelBtn() {
  const n = current?.selected.size || 0;
  $("trashSelectedBtn").disabled = !n;
  $("trashSelectedBtn").textContent = n ? `Borrar seleccionados (${n})` : "Borrar seleccionados";
}

/* ---------- Borrado (con confirmación) ---------- */
function confirmDialog(title, text) {
  return new Promise(resolve => {
    $("modalTitle").textContent = title;
    $("modalText").textContent = text;
    $("modalProgress").classList.add("hidden");
    $("modalButtons").classList.remove("hidden");
    $("modal").classList.remove("hidden");
    $("modalOk").onclick = () => resolve(true);
    $("modalCancel").onclick = () => { $("modal").classList.add("hidden"); resolve(false); };
  });
}

async function trashIds(ids) {
  $("modalButtons").classList.add("hidden");
  $("modalProgress").classList.remove("hidden");
  const bar = $("modalProgress").firstElementChild;
  let ok = 0;
  // batchModify mueve hasta 1000 correos por llamada a la papelera
  for (let i = 0; i < ids.length; i += 1000) {
    const chunk = ids.slice(i, i + 1000);
    try {
      await api("messages/batchModify", { method: "POST", body: JSON.stringify({ ids: chunk, addLabelIds: ["TRASH"], removeLabelIds: ["INBOX"] }) });
    } catch (e) {
      // alternativa: uno a uno
      console.warn("batchModify falló, uso trash individual", e);
      await pool(chunk, 8, id => api(`messages/${id}/trash`, { method: "POST" }));
    }
    ok += chunk.length;
    bar.style.width = (100 * ok / ids.length) + "%";
    $("modalText").textContent = `Moviendo a la papelera… ${fmt(ok)} de ${fmt(ids.length)}`;
  }
  $("modal").classList.add("hidden");
  toast(`✅ ${fmt(ok)} correos movidos a la papelera. Puedes recuperarlos durante 30 días.`, 5000);
}

async function trashSelected() {
  const ids = [...current.selected];
  if (!await confirmDialog("¿Mover a la papelera?", `Vas a mover ${fmt(ids.length)} correos a la papelera de Gmail. Podrás recuperarlos durante 30 días.`)) return;
  await trashIds(ids);
  openList(current.title, current.q.replace(SAFE, ""));
}

async function trashAll() {
  const cur = current;
  $("trashAllBtn").disabled = true;
  const { ids, more } = await allIds(cur.q);
  $("trashAllBtn").disabled = false;
  if (!ids.length) return toast("No hay correos que borrar.");
  const extra = more ? ` (máximo ${fmt(COUNT_CAP)} por vez; repite para el resto)` : "";
  if (!await confirmDialog("¿Mover TODOS a la papelera?",
    `Vas a mover ${fmt(ids.length)} correos de "${cur.title}" a la papelera${extra}. No se tocan destacados ni importantes. Podrás recuperarlos durante 30 días.`)) return;
  await trashIds(ids);
  openList(cur.title, cur.q.replace(SAFE, ""));
}

/* ---------------- Modo sin permisos ---------------- */
const gmailUrl = q => "https://mail.google.com/mail/u/0/#search/" + encodeURIComponent(q);
function gCard(c, q) {
  return `<div class="card"><div class="icon">${c.icon || "⚠️"}</div><div class="title">${esc(c.title)}</div>
    <div class="desc">${esc(c.desc || "")}</div><code class="tiny">${esc(q)}</code>
    <a class="btn small primary" target="_blank" rel="noopener" href="${gmailUrl(q)}">Abrir en Gmail</a></div>`;
}
function showGmailMode() {
  $("gAlerts").innerHTML = ALERTS.map(a => gCard({ icon: "⏰", title: a.title, desc: "Revísalos: o los contestas, o los borras." }, a.q)).join("");
  $("gCards").innerHTML = CATEGORIES.map(c => gCard(c, c.q + SAFE)).join("");
  show("gmailView");
}

/* ---------------- Eventos ---------------- */
$("loginBtn").onclick = () => tokenClient?.requestAccessToken({ prompt: "consent" });
$("logoutBtn").onclick = logout;
$("noAuthBtn").onclick = showGmailMode;
$("gBackBtn").onclick = () => show("loginView");
$("gCustomForm").onsubmit = e => {
  e.preventDefault();
  const q = $("gCustomQuery").value.trim(); if (q) window.open(gmailUrl(q), "_blank", "noopener");
};
$("refreshBtn").onclick = loadDashboard;
$("sendersBtn").onclick = analyzeSenders;
$("backBtn").onclick = () => { current = null; show("dashView"); loadDashboard(); };
$("moreBtn").onclick = loadMore;
$("trashSelectedBtn").onclick = trashSelected;
$("trashAllBtn").onclick = trashAll;
$("cards").onclick = e => {
  const id = e.target.dataset?.cat; if (!id) return;
  const c = CATEGORIES.find(x => x.id === id);
  openList(c.title, c.q);
};
$("msgList").onchange = e => {
  const id = e.target.dataset?.id; if (!id) return;
  e.target.checked ? current.selected.add(id) : current.selected.delete(id);
  updateSelBtn();
};
$("selectAll").onchange = e => {
  $("msgList").querySelectorAll("input[type=checkbox]").forEach(cb => {
    cb.checked = e.target.checked;
    cb.checked ? current.selected.add(cb.dataset.id) : current.selected.delete(cb.dataset.id);
  });
  updateSelBtn();
};
$("customForm").onsubmit = e => {
  e.preventDefault();
  const q = $("customQuery").value.trim(); if (q) openList("Búsqueda: " + q, q);
};

window.addEventListener("load", () => {
  const wait = () => window.google?.accounts?.oauth2 ? initAuth() : setTimeout(wait, 100);
  wait();
});
