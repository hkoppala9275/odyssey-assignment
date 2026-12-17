import * as api from "./api/generated";
import { getToken, setToken } from "./api/http";

/** Deliberately minimal operator UI. All calls go through the Orval client generated from the contract. */

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const euros = (c: number) => `€${(c / 100).toFixed(2)}`;
const errText = (body: any) => (body?.error ? `${body.error.code}: ${body.error.message}${body.error.details ? "\n" + JSON.stringify(body.error.details, null, 2) : ""}` : JSON.stringify(body));
const note = (el: HTMLElement, text: string, kind: "ok" | "error") => (el.innerHTML = `<div class="msg ${kind}">${esc(text)}</div>`);

let settingsVersion = 0;
let chat: { role: "user" | "assistant"; content: string }[] = [];

// ---------- Settings ----------
const FIELDS: [string, "bool" | "int" | "text" | "json", string][] = [
  ["acceptingOrders", "bool", "Accepting orders"], ["pickupEnabled", "bool", "Pickup enabled"], ["deliveryEnabled", "bool", "Delivery enabled"],
  ["timezone", "text", "Timezone"], ["prepTimeMinutes", "int", "Prep time (min)"], ["pickupMinSubtotalCents", "int", "Pickup min (cents)"],
  ["deliveryMinSubtotalCents", "int", "Delivery min (cents)"], ["deliveryFeeCents", "int", "Delivery fee (cents)"], ["autoAccept", "bool", "Auto-accept"],
  ["weeklyHours", "json", "Weekly hours"],
];

async function loadSettings() {
  const res = await api.getSettings();
  if (res.status !== 200) return note($("settings-out"), errText(res.data), "error");
  const { settings, version } = res.data as any;
  settingsVersion = version;
  $("version").textContent = `v${version}`;
  $("settings").innerHTML =
    FIELDS.map(([k, type, label]) => {
      const v = settings[k];
      if (type === "bool") return `<label>${label}<input type="checkbox" name="${k}" ${v ? "checked" : ""}></label>`;
      if (type === "json") return `<div>${label}<textarea name="${k}" rows="9">${esc(JSON.stringify(v, null, 1))}</textarea></div>`;
      return `<label>${label}<input name="${k}" type="${type === "int" ? "number" : "text"}" value="${esc(v)}"></label>`;
    }).join("") + `<button class="primary">Save (expects v${version})</button>`;
}

$("settings").addEventListener("submit", async (e) => {
  e.preventDefault();
  const form = e.target as HTMLFormElement;
  const changes: Record<string, unknown> = {};
  try {
    for (const [k, type] of FIELDS) {
      const input = form.elements.namedItem(k) as HTMLInputElement;
      changes[k] = type === "bool" ? input.checked : type === "int" ? Number(input.value) : type === "json" ? JSON.parse(input.value) : input.value;
    }
  } catch {
    return note($("settings-out"), "Weekly hours is not valid JSON", "error");
  }
  const res = await api.patchSettings({ expectedVersion: settingsVersion, changes } as any);
  if (res.status === 200) {
    note($("settings-out"), `Saved. Changed: ${(res.data as any).changed.join(", ") || "nothing"}`, "ok");
    loadSettings();
  } else note($("settings-out"), errText(res.data), "error");
});

$("diagnose").addEventListener("click", async () => {
  const res = await api.getDiagnosis();
  const d = res.data as any;
  $("settings-out").innerHTML = `<div class="msg">${esc(`Local time ${d.restaurantLocalTime}, earliest fulfillment ${d.earliestFulfillmentLocal}`)}\n${d.fulfillment
    .map((f: any) => `${f.fulfillmentType}: ${f.canOrderNow ? "✅ can order" : "⛔ " + f.blockers.map((b: any) => b.message).join("; ")}`)
    .join("\n")}</div>`;
});

// ---------- Orders ----------
async function loadOrders() {
  const res = await api.getOrders({ limit: 20 });
  if (res.status !== 200) return note($("orders"), errText(res.data), "error");
  $("orders").innerHTML = (res.data as any[])
    .map((o) => `<div class="order"><a href="#" data-open="${o.id}">${o.id.slice(-8)}</a> ${esc(o.customerName)} · ${o.fulfillmentType} · ${euros(o.totalCents)} · <b>${o.status}</b> <span class="muted">v${o.version}</span><br>
      ${o.allowedActions.map((a: string) => `<button data-id="${o.id}" data-action="${a}" data-version="${o.version}">${a}</button>`).join(" ")}</div>`)
    .join("");
}

$("orders").addEventListener("click", async (e) => {
  const el = e.target as HTMLElement;
  if (el.dataset.open) {
    e.preventDefault();
    const res = await api.getOrdersId(el.dataset.open);
    $("order-detail").innerHTML = `<pre>${esc(JSON.stringify(res.data, null, 2))}</pre>`;
  }
  if (el.dataset.action) {
    const res = await api.postOrdersIdActions(el.dataset.id!, { action: el.dataset.action, expectedVersion: Number(el.dataset.version) } as any);
    if (res.status !== 200) alertBox(errText(res.data));
    loadOrders();
  }
});

const alertBox = (t: string) => note($("order-detail"), t, "error");

async function renderNewOrder() {
  const [menu, customers] = await Promise.all([api.getMenu(), api.getCustomers()]);
  const items = (menu.data as any[]) ?? [];
  $("new-order").innerHTML = `
    <label>Customer <select id="no-customer">${((customers.data as any[]) ?? []).map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join("")}</select></label>
    <label>Type <select id="no-type"><option>pickup</option><option>delivery</option></select></label>
    <label>Address <input id="no-address" placeholder="delivery only"></label>
    <label>Item <select id="no-item">${items.map((m) => `<option value="${m.id}">${esc(m.name)} ${euros(m.priceCents)}${m.available ? "" : " (unavailable)"}</option>`).join("")}</select></label>
    <label>Quantity <input id="no-qty" type="number" value="1"></label>
    <button id="no-quote">Get quote</button> <span id="no-out"></span>`;
}

let pending: { quoteId: string; key: string } | null = null;
$("new-order").addEventListener("click", async (e) => {
  const id = (e.target as HTMLElement).id;
  const out = $("no-out");
  if (id === "no-quote") {
    const type = $<HTMLSelectElement>("no-type").value;
    const res = await api.postQuotes({
      customerId: $<HTMLSelectElement>("no-customer").value,
      fulfillmentType: type,
      ...(type === "delivery" ? { deliveryAddress: $<HTMLInputElement>("no-address").value } : {}),
      lines: [{ menuItemId: $<HTMLSelectElement>("no-item").value, quantity: Number($<HTMLInputElement>("no-qty").value) }],
    } as any);
    if (res.status !== 201) return (out.innerHTML = `<div class="msg error">${esc(errText(res.data))}</div>`);
    const q = res.data as any;
    // One retry identity per quote: pressing "Place order" twice cannot create two orders.
    pending = { quoteId: q.id, key: crypto.randomUUID() };
    out.innerHTML = `Total ${euros(q.totalCents)} (fee ${euros(q.deliveryFeeCents)}) <button id="no-place" class="primary">Place order</button>`;
  }
  if (id === "no-place" && pending) {
    const res = await api.postOrders({ quoteId: pending.quoteId }, { headers: { "Idempotency-Key": pending.key } });
    out.innerHTML = res.status < 300
      ? `<div class="msg ok">Order ${(res.data as any).order.id.slice(-8)} ${(res.data as any).replayed ? "(replayed)" : "created"}: ${(res.data as any).order.status}</div>`
      : `<div class="msg error">${esc(errText(res.data))}</div>`;
    loadOrders();
  }
});

// ---------- Assistant ----------
function renderChat(extra = "") {
  $("chatlog").innerHTML = chat.map((m) => `<div class="msg ${m.role}">${esc(m.content)}</div>`).join("") + extra;
  $("chatlog").scrollTop = 1e9;
}

$("chat").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $<HTMLTextAreaElement>("chat-input");
  if (!input.value.trim()) return;
  chat.push({ role: "user", content: input.value.trim() });
  input.value = "";
  renderChat(`<div class="muted">thinking…</div>`);
  const res = await api.postAssistantChat({ messages: chat } as any);
  if (res.status !== 200) {
    chat.pop();
    return renderChat(`<div class="msg error">${esc(errText(res.data))}</div>`);
  }
  const r = res.data as any;
  chat.push({ role: "assistant", content: r.reply });
  const proposals = r.proposals
    .map((p: any) => `<div class="proposal" id="op-${p.operationId}"><b>Proposed change (not applied)</b><br>${esc(p.summary)}<br>
      <button class="primary" data-confirm="${p.operationId}">Confirm</button> <button data-decline="${p.operationId}">Decline</button></div>`)
    .join("");
  const trace = `<details><summary class="muted">Tool trace · ${r.steps.length} steps · stop: ${r.stopReason} · run ${r.runId.slice(-8)}</summary><pre>${esc(JSON.stringify(r.steps, null, 2))}</pre></details>`;
  renderChat(proposals + trace);
});

$("chatlog").addEventListener("click", async (e) => {
  const el = e.target as HTMLElement;
  const id = el.dataset.confirm ?? el.dataset.decline;
  if (!id) return;
  const res = el.dataset.confirm ? await api.postAssistantOperationsIdConfirm(id) : await api.postAssistantOperationsIdDecline(id);
  const box = $(`op-${id}`);
  const d = res.data as any;
  const outcome = d?.outcome ?? d?.status;
  box.innerHTML = res.status === 200
    ? `<div class="msg ${outcome === "executed" || outcome === "declined" ? "ok" : "error"}">${esc(outcome)}${d?.operation?.result?.error ? ": " + errText(d.operation.result) : ""}</div>`
    : `<div class="msg error">${esc(errText(d))}</div>`;
  // Tell the assistant what happened so the next turn is grounded.
  chat.push({ role: "user", content: `[Operator ${outcome} operation ${id}]` });
  loadSettings();
  loadOrders();
});

// ---------- Boot ----------
async function boot() {
  $<HTMLSelectElement>("token").value = getToken();
  const me = await api.getMe();
  $("restaurant").textContent = me.status === 200 ? (me.data as any).name : "API not reachable on :8787";
  chat = [];
  renderChat();
  $("order-detail").innerHTML = "";
  $("settings-out").innerHTML = "";
  await Promise.all([loadSettings(), loadOrders(), renderNewOrder()]);
}
$("token").addEventListener("change", (e) => {
  setToken((e.target as HTMLSelectElement).value);
  boot();
});
$("refresh").addEventListener("click", loadOrders);
boot();
