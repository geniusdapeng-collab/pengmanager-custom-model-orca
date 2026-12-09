const notice = document.querySelector("#notice");
const form = document.querySelector("#grant");
const refreshButton = document.querySelector("#refresh");
const submitButton = document.querySelector("#submit");
const base = "/api/editorial/inbox/grants";
const statuses = { active: "有效", revoked: "已撤销", accepted: "已接收", processing: "处理中", blocked: "待处理", public_verified: "已核验发布" };
const money = n => (n / 100).toFixed(2) + " 元";
const date = value => new Date(value).toLocaleString("zh-CN", { hour12: false });
function el(tag, text) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}
function message(text, error = false) {
  notice.textContent = text; notice.classList.toggle("error", error);
}
async function api(path, input) {
  const res = await fetch(path, { cache: "no-store", credentials: "same-origin", signal: AbortSignal.timeout(20_000),
    ...(input && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) }) });
  const value = await res.json();
  if (!res.ok) throw new Error(value.error?.message || "读取官网收件箱失败。");
  return value;
}
function renderRows(id, rows, empty, content) {
  const parent = document.getElementById(id);
  const list = el("ul");
  for (const row of rows) { const item = el("li"); content(item, row); list.append(item); }
  parent.replaceChildren(rows.length ? list : el("p", empty));
  parent.setAttribute("aria-busy", "false");
}
async function reload() {
  const value = await api(base);
  renderRows("grants", value.grants, "暂无签发记录。", (item, g) => {
    item.append(el("strong", g.mandateId), el("p", (g.state === "active" && Date.now() >= g.expiresAt ? "已到期" : statuses[g.state]) +
      " · 最多 " + g.maxIssues + " 期 · 到期 " + date(g.expiresAt) + " · 本站预算 " + money(g.reviewBudgetMinor)));
    if (g.state !== "active" || Date.now() >= g.expiresAt) return;
    const stop = el("button", "撤销这项授权"); stop.type = "button";
    stop.onclick = async () => {
      if (!window.confirm("撤销后，这条委托将停止新的投稿和出版动作。确认撤销？")) return;
      await run(stop, async () => { await api(base + "/" + encodeURIComponent(g.mandateId) + "/revoke", { confirm: true }); await reload(); message("本站已撤销这条委托。"); });
    };
    item.append(stop);
  });
  renderRows("entries", [...value.entries].reverse(), "尚未收到稿件。", (item, row) => {
    item.append(el("strong", row.title), el("p", date(row.receivedAt) + " · " + statuses[row.state]),
      el("small", row.code || ""), el("small", row.taskId));
    const cost = row.cost;
    if (cost) item.append(el("p", cost.state === "settled" ? "本站审核实耗 " + money(cost.actualMinor) :
      cost.state === "unknown" ? "本站有一笔审核费等待原始凭据对账。" : "本站审核费将在本期结束后结算。"));
    const url = URL.parse(row.url);
    if (row.state === "public_verified" && url?.origin === location.origin) {
      const link = el("a", "查看本站公开稿件"); link.href = url.href; item.append(link);
    }
  });
}
async function run(control, action) {
  if (control.disabled) return;
  control.disabled = true; message("");
  try { await action(); } catch (error) { message(error.message, true); }
  finally { control.disabled = false; }
}
form.onsubmit = event => {
  event.preventDefault();
  void run(submitButton, async () => {
    const fields = new FormData(form);
    await api(base, { mandateId: fields.get("mandateId").trim(), publicKey: fields.get("publicKey").trim(),
      maxIssues: Number(fields.get("maxIssues")), expiresAt: new Date(fields.get("expiry")).valueOf(),
      reviewBudgetMinor: Math.round(100 * Number(fields.get("budget"))), confirm: fields.has("confirm") });
    message("本站已签发此委托的投稿授权。"); form.reset(); await reload();
  });
};
refreshButton.onclick = () => run(refreshButton, reload);
await run(refreshButton, reload);
