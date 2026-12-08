/**
 * 微信 Bot 后台前端。
 *
 * 纯原生模块：无框架、无 CDN、离线可用。
 * 所有动态文本一律 textContent 写入（防注入）；图表用 SVG 手绘。
 */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const SVG_NS = "http://www.w3.org/2000/svg";

const state = {
  range: "7d",
  mask: localStorage.getItem("botAdmin.mask") !== "0",
  theme: localStorage.getItem("botAdmin.theme") || "dark",
  overview: null,
  series: null,
  hours: null,
  users: [],
  usersSummary: null,
  userNames: new Map(),
  permissions: null,
  health: null,
  config: null,
  audit: [],
  feed: [],
  feedPaused: false,
  search: "",
  view: "overview",
  showUnconfigured: false,
  showDeleted: false,
  tagFilter: "",
  sort: { key: "messages", dir: "desc" },
  editing: null,
  profileUser: null,
  deleting: null,
  deletePreview: null,
  drawerData: null,
  loading: false,
};

const PALETTE = {
  dark: {
    accent: "#6ea1ff",
    green: "#4ade80",
    amber: "#fbbf24",
    red: "#fb7185",
    purple: "#b197fc",
    cyan: "#67e8f9",
    pink: "#f9a8d4",
    text: "#94a6c0",
  },
  light: {
    accent: "#2563eb",
    green: "#059669",
    amber: "#b45309",
    red: "#dc2626",
    purple: "#7c3aed",
    cyan: "#0891b2",
    pink: "#db2777",
    text: "#52637c",
  },
};

function palette() {
  return PALETTE[state.theme] || PALETTE.dark;
}

// ---------- 基础工具 ----------

function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  const attrs = props && typeof props === "object" ? props : {};
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "style" && typeof value === "object") Object.assign(node.style, value);
    else if (key === "dataset" && typeof value === "object") Object.assign(node.dataset, value);
    else if (key === "attrs" && typeof value === "object") {
      for (const [name, v] of Object.entries(value)) {
        if (v !== null && v !== undefined) node.setAttribute(name, String(v));
      }
    } else if (key.startsWith("on") && typeof value === "function") {
      node.addEventListener(key.slice(2), value);
    } else {
      node[key] = value;
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(
      typeof child === "string" || typeof child === "number"
        ? document.createTextNode(String(child))
        : child,
    );
  }
  return node;
}

function s(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  const attributes = attrs && typeof attrs === "object" ? attrs : {};
  for (const [key, value] of Object.entries(attributes)) {
    if (value === null || value === undefined) continue;
    node.setAttribute(key, String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child);
  }
  return node;
}

function stext(x, y, text, attrs = {}) {
  const node = s("text", { x, y, ...attrs });
  node.textContent = text;
  return node;
}

function svgTitle(text) {
  const node = s("title");
  node.textContent = text;
  return node;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function fmtInt(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return "—";
  return Number(n).toLocaleString("zh-CN");
}

function fmtCompact(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return "—";
  const v = Number(n);
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e4) return `${(v / 1e4).toFixed(1)}万`;
  return fmtInt(v);
}

function fmtCost(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return "—";
  return `$${Number(n).toFixed(4)}`;
}

function fmtPct(v) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return "—";
  return `${(Number(v) * 100).toFixed(1)}%`;
}

function fmtDuration(ms) {
  if (ms === null || ms === undefined || Number.isNaN(Number(ms))) return "—";
  if (Number(ms) < 1000) return `${Math.round(Number(ms))} ms`;
  return `${(Number(ms) / 1000).toFixed(1)} s`;
}

function fmtTime(ts) {
  if (!ts) return "—";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "—";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function fmtShortTime(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "—";
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function fmtDay(day) {
  return String(day || "").slice(5);
}

function fmtBytes(bytes) {
  const v = Number(bytes);
  if (!Number.isFinite(v)) return "—";
  if (v >= 1024 ** 3) return `${(v / 1024 ** 3).toFixed(2)} GB`;
  if (v >= 1024 ** 2) return `${(v / 1024 ** 2).toFixed(2)} MB`;
  if (v >= 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${v} B`;
}

function maskId(id) {
  if (!id) return "—";
  if (!state.mask) return id;
  const at = id.indexOf("@");
  const local = at >= 0 ? id.slice(0, at) : id;
  const domain = at >= 0 ? id.slice(at) : "";
  if (local.length <= 12) return id;
  return `${local.slice(0, 6)}…${local.slice(-6)}${domain}`;
}

function userName(userId, fallback = "") {
  return String(fallback || state.userNames.get(userId) || "").trim();
}

/** 后台统一显示：备注名（脱敏 ID）；没有备注时只显示脱敏 ID。 */
function userLabel(userId, fallback = "") {
  if (!userId) return "—";
  const name = userName(userId, fallback);
  return name ? `${name}（${maskId(userId)}）` : maskId(userId);
}

/** 结构化位置：名称加粗，ID 用等宽小字；无备注时沿用 .uid 样式。 */
function userLabelNode(userId, fallback = "") {
  if (!userId) return h("span", { class: "uid" }, "—");
  const name = userName(userId, fallback);
  const masked = maskId(userId);
  if (!name) return h("span", { class: "uid" }, masked);
  return h(
    "span",
    { class: "user-label" },
    h("span", { class: "name-text" }, name),
    h("span", { class: "id-text" }, `（${masked}）`),
  );
}

const BACKEND_LABELS = {
  claude: "Claude Code",
  antigravity: "Antigravity (Gemini)",
  grok: "Grok (Grok 4.7 Fast)",
  codex: "Codex CLI",
  gemini: "Gemini CLI",
  opencode: "OpenCode CLI",
  hermes: "Hermes CLI",
  cursor: "Cursor Agent CLI",
  "openai-api": "OpenAI 兼容 API",
  custom: "自定义 CLI",
};

function backendLabel(backend) {
  return BACKEND_LABELS[backend] || "Claude Code";
}

/** 后台展示用：个人覆盖 → 全局默认 → 路径默认。 */
function userModelText(user) {
  if (user?.personalModel) return `个人：${user.personalModel}`;
  if (user?.model) return `全局默认：${user.model}`;
  if (user?.backend === "antigravity") {
    const agy = state.config?.antigravityModel || "gemini-4-neon-medium";
    return `Antigravity 默认（${agy}）`;
  }
  if (user?.backend === "grok") {
    const grok = state.config?.grokModel || "grok-4.7-build-fast";
    const effort = state.config?.grokReasoningEffort || "medium";
    return `Grok 默认（${grok} / ${effort}）`;
  }
  const local = state.config?.localModel || state.config?.model || "—";
  const sandbox = state.health?.sandboxModel || "—";
  return `跟随路径默认（本机 ${local} / 沙箱 ${sandbox}）`;
}

function fmtUptime(sec) {
  const v = Number(sec);
  if (!Number.isFinite(v) || v < 0) return "—";
  if (v < 60) return `${Math.round(v)} 秒`;
  const hours = Math.floor(v / 3600);
  const minutes = Math.floor((v % 3600) / 60);
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  return `${minutes} 分`;
}

async function api(pathname, options) {
  const res = await fetch(pathname, options);
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok || !body || body.ok !== true) {
    throw new Error(body?.error || `请求失败（HTTP ${res.status}）`);
  }
  return body.data;
}

function friendlyError(err) {
  const message = err?.message || String(err);
  if (err instanceof TypeError || message === "Failed to fetch") {
    return "无法连接后台服务，后台进程可能已停止。请重新运行「启动后台.bat」，确认页面能刷新后再保存。";
  }
  return message;
}

let toastTimer = null;
function toast(message, isError = false) {
  const node = $("#toast");
  node.textContent = message;
  node.className = `toast${isError ? " error" : ""}`;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.hidden = true;
  }, 3800);
}

// ---------- 启动 ----------

function applyTheme() {
  document.documentElement.dataset.theme = state.theme;
  $("#themeBtn").textContent = state.theme === "dark" ? "浅色" : "深色";
}

function applyMaskToggle() {
  $("#maskToggle").checked = state.mask;
}

async function init() {
  applyTheme();
  applyMaskToggle();
  bindEvents();
  applyView(state.view, false);

  try {
    await refreshAll();
  } catch (err) {
    console.error("[admin-ui] 初始化失败:", err);
    toast(friendlyError(err), true);
  }

  setInterval(() => {
    if (!state.feedPaused) refreshFeed();
  }, 5000);
}

function applyView(view, redraw = true) {
  state.view = view;
  for (const section of $$("#main > section.view")) {
    section.hidden = section.dataset.view !== view;
  }
  for (const button of $$("#viewTabs button[data-view]")) {
    const active = button.dataset.view === view;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  }
  if (!redraw) return;
  // 图表在隐藏容器里宽度为 0，切回来时按当前宽度重绘
  if (view === "overview") {
    renderCharts();
    renderHeatmap();
  } else if (view === "users") {
    renderUsers();
    renderPermissions();
    renderRisk();
  } else if (view === "ops") {
    renderHealth();
    renderAudit();
    renderFeed();
  }
}

function bindEvents() {
  $("#viewTabs").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-view]");
    if (!button || button.dataset.view === state.view) return;
    applyView(button.dataset.view);
  });

  $("#rangeTabs").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-range]");
    if (!button || button.dataset.range === state.range) return;
    state.range = button.dataset.range;
    for (const btn of $$("#rangeTabs button")) {
      const active = btn === button;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    }
    refreshAll().catch((err) => toast(friendlyError(err), true));
  });

  $("#maskToggle").addEventListener("change", (event) => {
    state.mask = event.target.checked;
    localStorage.setItem("botAdmin.mask", state.mask ? "1" : "0");
    renderUsers();
    renderPermissions();
    renderRisk();
    renderFeed();
    renderAudit();
    renderRestartBanner();
    if (state.drawerData) renderDrawer(state.drawerData);
    if (state.editing) $("#modalUser").textContent = editModalUserText(state.editing);
  });

  $("#refreshBtn").addEventListener("click", () => {
    refreshAll(true).catch((err) => toast(friendlyError(err), true));
  });

  $("#themeBtn").addEventListener("click", () => {
    state.theme = state.theme === "dark" ? "light" : "dark";
    localStorage.setItem("botAdmin.theme", state.theme);
    applyTheme();
    renderCharts();
    renderHeatmap();
  });

  $("#userSearch").addEventListener("input", (event) => {
    state.search = event.target.value.trim().toLowerCase();
    renderUsers();
  });

  $("#showUnconfigured").addEventListener("change", (event) => {
    state.showUnconfigured = event.target.checked;
    renderUsers();
  });

  $("#showDeleted").addEventListener("change", (event) => {
    state.showDeleted = event.target.checked;
    renderUsers();
  });

  $("#tagFilter").addEventListener("change", (event) => {
    state.tagFilter = event.target.value;
    renderUsers();
  });

  $("#userTable").addEventListener("click", (event) => {
    const sortBtn = event.target.closest("thead button[data-sort]");
    if (sortBtn) {
      const key = sortBtn.dataset.sort;
      if (state.sort.key === key) {
        state.sort.dir = state.sort.dir === "desc" ? "asc" : "desc";
      } else {
        state.sort = { key, dir: key === "userId" || key === "tier" || key === "network" ? "asc" : "desc" };
      }
      renderUsers();
      return;
    }
    const actionBtn = event.target.closest("button[data-action]");
    if (!actionBtn || actionBtn.disabled) return;
    const id = actionBtn.dataset.id;
    const user = state.users.find((u) => u.userId === id);
    if (actionBtn.dataset.action === "drawer") openDrawer(id);
    else if (actionBtn.dataset.action === "edit" && user) openEditModal(user);
    else if (actionBtn.dataset.action === "profile" && user) openProfileModal(user);
    else if (actionBtn.dataset.action === "delete" && user) openDeleteModal(user);
  });

  $("#permPanel").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-edit]");
    if (!btn) return;
    const user = state.users.find((u) => u.userId === btn.dataset.edit);
    if (user) openEditModal(user);
  });

  $("#riskPanel").addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-edit]");
    if (!btn) return;
    const id = btn.dataset.edit;
    const user = state.users.find((u) => u.userId === id);
    if (user) {
      openEditModal(user);
      return;
    }
    const defaults = state.config?.defaultPolicy || {};
    openEditModal({
      userId: id,
      sandboxId: "—",
      allowed: false,
      tier: "sandbox",
      network: "gateway",
      dailyReplies: defaults.dailyReplies ?? 100,
      dailyTokens: defaults.dailyTokens ?? 500000,
    });
  });

  $("#pauseFeed").addEventListener("click", () => {
    state.feedPaused = !state.feedPaused;
    $("#pauseFeed").textContent = state.feedPaused ? "继续" : "暂停";
    if (!state.feedPaused) refreshFeed();
  });

  $("#drawerClose").addEventListener("click", closeDrawer);
  $("#drawerBackdrop").addEventListener("click", closeDrawer);
  $("#modalClose").addEventListener("click", closeModal);
  $("#modalCancel").addEventListener("click", closeModal);
  $("#modal").addEventListener("click", (event) => {
    if (event.target === $("#modal")) closeModal();
  });

  $("#profileClose").addEventListener("click", closeProfileModal);
  $("#profileCancel").addEventListener("click", closeProfileModal);
  $("#profileModal").addEventListener("click", (event) => {
    if (event.target === $("#profileModal")) closeProfileModal();
  });
  $("#profileForm").addEventListener("submit", onSubmitProfile);
  $("#pTags").addEventListener("input", updateProfileTagPreview);

  $("#deleteClose").addEventListener("click", closeDeleteModal);
  $("#deleteCancel").addEventListener("click", closeDeleteModal);
  $("#deleteModal").addEventListener("click", (event) => {
    if (event.target === $("#deleteModal")) closeDeleteModal();
  });
  $("#deleteConfirmInput").addEventListener("input", updateDeleteConfirmState);
  $("#deleteAccessBtn").addEventListener("click", onDeleteAccess);
  $("#deletePurgeBtn").addEventListener("click", onDeletePurge);

  $("#policyForm").addEventListener("submit", onSubmitPolicy);
  for (const id of ["#fAllowed", "#fDouyin", "#fTier", "#fNetwork", "#fReplies", "#fTokens", "#fModel", "#fBackend"]) {
    $(id).addEventListener("input", () => {
      syncAllowedState();
      updateDiffPreview();
    });
  }
  $("#defaultModelSave").addEventListener("click", onSaveDefaultModel);
  $("#localBackendSave").addEventListener("click", onSaveLocalBackend);

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (!$("#deleteModal").hidden) closeDeleteModal();
    else if (!$("#profileModal").hidden) closeProfileModal();
    else if (!$("#modal").hidden) closeModal();
    else if (!$("#drawer").hidden) closeDrawer();
  });
}

// ---------- 数据刷新 ----------

function rebuildUserNames() {
  const names = new Map();
  for (const [id, name] of Object.entries(state.permissions?.labels || {})) {
    if (typeof name === "string" && name.trim()) names.set(id, name.trim());
  }
  for (const user of state.users || []) {
    if (user.displayName) names.set(user.userId, user.displayName);
  }
  state.userNames = names;
}

async function refreshAll(showToast = false) {
  if (state.loading) return;
  state.loading = true;
  $("#refreshBtn").disabled = true;
  try {
    const [overview, series, hours, users, permissions, health, config, audit] = await Promise.all([
      api(`/api/overview?range=${state.range}`),
      api(`/api/timeseries?range=${state.range}`),
      api(`/api/hours?range=${state.range}`),
      api(`/api/users?range=${state.range}&includeDeleted=1`),
      api("/api/permissions"),
      api("/api/health"),
      api("/api/config"),
      api("/api/audit?limit=20"),
    ]);

    state.overview = overview;
    state.series = series;
    state.hours = hours;
    state.users = users.users;
    state.usersSummary = users.summary;
    state.permissions = permissions;
    state.health = health;
    state.config = config;
    state.audit = audit.audit || [];
    rebuildUserNames();

    renderHeader();
    renderModelControls();
    renderWarnings();
    renderRestartBanner();
    renderKpis();
    renderCharts();
    renderHeatmap();
    renderUsers();
    renderPermissions();
    renderRisk();
    renderHealth();
    renderAudit();
    await refreshFeed();

    if (showToast) toast("数据已刷新");
  } finally {
    state.loading = false;
    $("#refreshBtn").disabled = false;
  }
}

async function refreshFeed() {
  try {
    const data = await api("/api/events?limit=100");
    state.feed = data.events || [];
    renderFeed();
  } catch {
    /* 事件流失败不弹窗，避免每 5 秒打扰一次 */
  }
}

// ---------- 顶部状态与告警 ----------

function renderHeader() {
  const health = state.health;
  const config = state.config;
  if (!health) return;

  const online = Boolean(health.bot?.online);
  const pill = $("#botStatus");
  pill.className = `status-pill ${online ? "status-online" : "status-offline"}`;
  $("#botStatusText").textContent = online
    ? "Bot 在线"
    : health.bot?.heartbeat
      ? "Bot 离线"
      : "无心跳";

  const localBackend = BACKEND_LABELS[config?.localBackend] ? config.localBackend : "claude";
  const topModel =
    config?.defaultModel ||
    (localBackend === "antigravity"
      ? config?.antigravityModel
      : localBackend === "grok"
        ? config?.grokModel
        : config?.model) ||
    "—";
  $("#modelChip").textContent =
    localBackend === "claude" ? `模型 ${topModel}` : `${backendLabel(localBackend)} · ${topModel}`;
  const sandboxOn = config?.sandboxMode !== false;
  $("#sandboxChip").textContent = sandboxOn ? "沙箱 开启" : "沙箱 关闭（危险）";
  $("#heartbeatText").textContent =
    health.bot?.ageSec === null || health.bot?.ageSec === undefined
      ? "心跳 —"
      : `心跳 ${health.bot.ageSec} 秒前`;
}

function renderModelControls() {
  const config = state.config || {};
  const input = $("#defaultModelInput");
  const defaultModel = config.defaultPolicy?.model || "";
  if (document.activeElement !== input) input.value = defaultModel;

  const local = config.localModel || config.model || "—";
  const sandbox = state.health?.sandboxModel || "—";
  $("#defaultModelHint").textContent = defaultModel
    ? `当前全局默认：${defaultModel}。对所有用户生效（含本机直连）；只想改某些人请用单人覆盖。改完下一条消息生效，不会通知用户。`
    : `未设置全局默认：本机用 ${local}，沙箱用 ${sandbox}。保存后下一条消息生效，不会通知用户。`;

  const localBackend = BACKEND_LABELS[config.localBackend] ? config.localBackend : "claude";
  const agyModel = config.antigravityModel || "gemini-4-neon-medium";
  const backendSelect = $("#localBackendSelect");
  if (document.activeElement !== backendSelect) backendSelect.value = localBackend;
  const agyInput = $("#agyModelInput");
  if (document.activeElement !== agyInput) agyInput.value = agyModel;
  const shownModel =
    localBackend === "antigravity"
      ? agyModel
      : localBackend === "grok"
        ? config.grokModel || "grok-4.7-build-fast"
        : local;
  $("#localBackendHint").textContent =
    `当前直连引擎：${backendLabel(localBackend)}（模型 ${shownModel}）。只影响本机直连（trusted）账号，外部沙箱用户默认仍走 Docker 强隔离；下一条消息生效。`;

  const suggestions = [
    defaultModel,
    agyModel,
    config.model,
    state.health?.sandboxModel,
    "gemini-4-neon-medium",
    "gemini-4-neon-low",
    "gemini-4-neon-high",
    "gemini-4-carbon-low",
    "gemini-4-hydrogen-low",
    "claude-opus-4-6",
    "claude-sonnet-4-6",
    "claude-haiku-4-5-20251001",
    "deepseek-chat",
    "deepseek/deepseek-flash",
  ].filter(Boolean);
  $("#modelSuggestions").replaceChildren(
    ...[...new Set(suggestions)].map((value) => h("option", { value })),
  );
}

function renderWarnings() {
  const container = $("#warnings");
  container.replaceChildren();
  const warnings = state.config?.warnings || [];
  for (const warning of warnings) {
    container.append(
      h(
        "div",
        { class: `warning ${warning.level}` },
        h("span", { class: "warning-tag" }, warning.level === "high" ? "高风险" : "注意"),
        h("span", null, warning.message),
      ),
    );
  }
}

function renderRestartBanner() {
  const banner = $("#restartBanner");
  const pending = state.usersSummary?.pendingRestart;
  if (!pending) {
    banner.hidden = true;
    return;
  }
  const accounts = Array.isArray(pending.accountIds) ? pending.accountIds.length : 0;
  const people = Array.isArray(pending.userIds)
    ? pending.userIds.map((id, index) => userLabel(id, pending.displayNames?.[index])).join("、")
    : "";
  const removedText = accounts ? `已移除 ${accounts} 个附加 Bot 账号` : "附加账号清理已完成";
  $("#restartBannerText").textContent =
    `${people ? `${people}：` : ""}${removedText}，` +
    "需重启 Bot 才会停止旧进程对这些账号的轮询。请停止旧 Bot 进程后重新启动（Windows 可双击「启动机器人.bat」或运行 npm start）；" +
    "后台检测到新进程后会自动隐藏本条提示。";
  banner.hidden = false;
}

// ---------- KPI ----------

function renderKpis() {
  const overview = state.overview;
  const grid = $("#kpiGrid");
  grid.replaceChildren();
  if (!overview) return;

  const successCls =
    overview.successRate === null
      ? ""
      : overview.successRate >= 0.95
        ? "good"
        : overview.successRate >= 0.85
          ? "warn"
          : "bad";

  const cards = [
    {
      label: "消息数",
      value: fmtInt(overview.messages),
      sub: `完成 ${fmtInt(overview.completed)} · 失败 ${fmtInt(overview.failed)}`,
      cls: "info",
    },
    {
      label: "活跃用户",
      value: fmtInt(overview.activeUsers),
      sub: `新增 ${fmtInt(overview.newUsers)}`,
      cls: "",
    },
    {
      label: "成功率",
      value: fmtPct(overview.successRate),
      sub: `空回复 ${fmtInt(overview.empty)}`,
      cls: successCls,
    },
    {
      label: "Token",
      value: fmtCompact(overview.tokensTotal),
      sub: `入 ${fmtCompact(overview.tokens?.input)} · 出 ${fmtCompact(overview.tokens?.output)} · 缓存 ${fmtCompact((overview.tokens?.cacheRead || 0) + (overview.tokens?.cacheWrite || 0))}`,
      cls: "",
    },
    {
      label: "成本",
      value: fmtCost(overview.costUsd),
      sub: "按事件 costUsd 汇总",
      cls: "",
    },
    {
      label: "平均响应",
      value: fmtDuration(overview.avgDurationMs),
      sub: `P95 ${fmtDuration(overview.p95DurationMs)}`,
      cls: "",
    },
    {
      label: "排队等待",
      value: fmtDuration(overview.avgQueueWaitMs),
      sub: `最长 ${fmtDuration(overview.maxQueueWaitMs)}`,
      cls: "",
    },
    {
      label: "配额拒绝",
      value: fmtInt(overview.quotaDenied),
      sub: `余额拒绝 ${fmtInt(overview.balanceDenied)}`,
      cls: overview.quotaDenied || overview.balanceDenied ? "warn" : "",
    },
    {
      label: "被拒用户",
      value: fmtInt(overview.blockedUsers),
      sub: `尝试 ${fmtInt(overview.blocked)} 次`,
      cls: overview.blocked ? "warn" : "",
    },
  ];

  for (const card of cards) {
    grid.append(
      h(
        "div",
        { class: `kpi ${card.cls}` },
        h("div", { class: "kpi-label" }, card.label),
        h("div", { class: "kpi-value" }, card.value),
        h("div", { class: "kpi-sub" }, card.sub),
      ),
    );
  }
}

// ---------- 图表 ----------

function renderLegend(container, items, line = false) {
  if (!container) return;
  container.replaceChildren();
  for (const item of items) {
    const swatch = h("span", { class: line ? "legend-line" : "legend-swatch" });
    swatch.style.background = item.color;
    container.append(h("span", { class: "legend-item" }, swatch, item.label));
  }
}

function chartEmpty(container, legend, items, message = "暂无数据") {
  container.replaceChildren(h("div", { class: "chart-empty", text: message }));
  renderLegend(legend, items);
}

function renderCharts() {
  const days = state.series?.days || [];
  const p = palette();

  renderTrendChart(days, p);
  renderStackedChart(
    $("#tokenChart"),
    $("#tokenLegend"),
    days,
    [
      { label: "输入", color: p.accent, get: (d) => d.tokensIn },
      { label: "输出", color: p.green, get: (d) => d.tokensOut },
      { label: "缓存读", color: p.cyan, get: (d) => d.tokensCacheRead },
      { label: "缓存写", color: p.purple, get: (d) => d.tokensCacheWrite },
    ],
    { formatter: fmtCompact, emptyText: "暂无 token 数据" },
  );

  renderStackedChart(
    $("#failChart"),
    $("#failLegend"),
    days,
    [
      { label: "超时", color: p.red, get: (d) => d.failures?.timeout || 0 },
      { label: "网络", color: p.amber, get: (d) => d.failures?.network || 0 },
      { label: "沙箱", color: p.purple, get: (d) => d.failures?.sandbox || 0 },
      { label: "配额", color: p.pink, get: (d) => d.failures?.quota || 0 },
      { label: "余额", color: "#ef4444", get: (d) => d.failures?.balance || 0 },
      { label: "空回复", color: p.cyan, get: (d) => d.failures?.empty || 0 },
      {
        label: "其他",
        color: p.text,
        get: (d) =>
          (d.failures?.auth || 0) +
          (d.failures?.missing || 0) +
          (d.failures?.delivery || 0) +
          (d.failures?.unknown || 0),
      },
    ],
    { formatter: fmtInt, emptyText: "暂无失败数据" },
  );
}

function renderTrendChart(days, p) {
  const container = $("#trendChart");
  const legend = $("#trendLegend");
  const defs = [
    { label: "消息（左轴）", color: p.accent, line: true },
    { label: "活跃用户（右轴）", color: p.green, line: true },
  ];
  if (!days.length) {
    chartEmpty(container, legend, defs);
    return;
  }

  const W = 880;
  const H = 250;
  const M = { l: 54, r: 54, t: 18, b: 36 };
  const iw = W - M.l - M.r;
  const ih = H - M.t - M.b;
  const n = days.length;
  const leftMax = Math.max(1, ...days.map((d) => Number(d.messages) || 0));
  const rightMax = Math.max(1, ...days.map((d) => Number(d.activeUsers) || 0));
  const xAt = (i) => (n === 1 ? M.l + iw / 2 : M.l + (i / (n - 1)) * iw);
  const yLeft = (v) => M.t + ih - (v / leftMax) * ih;
  const yRight = (v) => M.t + ih - (v / rightMax) * ih;

  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, width: "100%", role: "presentation" });

  for (let i = 0; i <= 4; i++) {
    const y = M.t + (ih / 4) * i;
    svg.append(s("line", { x1: M.l, y1: y, x2: W - M.r, y2: y, class: "grid-line" }));
    svg.append(
      stext(M.l - 8, y + 3, fmtCompact(Math.round(leftMax - (leftMax / 4) * i)), {
        "text-anchor": "end",
      }),
    );
    svg.append(
      stext(W - M.r + 8, y + 3, fmtInt(Math.round(rightMax - (rightMax / 4) * i)), {
        "text-anchor": "start",
      }),
    );
  }

  const labelStep = Math.max(1, Math.ceil(n / 8));
  days.forEach((day, i) => {
    if (i % labelStep !== 0 && i !== n - 1) return;
    svg.append(stext(xAt(i), H - 12, fmtDay(day.day), { "text-anchor": "middle" }));
  });

  const drawLine = (get, yFn, color, label) => {
    const points = days.map((day, i) => [xAt(i), yFn(Number(get(day)) || 0)]);
    const path = points
      .map((pt, i) => `${i ? "L" : "M"}${pt[0].toFixed(1)},${pt[1].toFixed(1)}`)
      .join(" ");
    if (n > 1) {
      svg.append(
        s("path", {
          d: path,
          fill: "none",
          stroke: color,
          "stroke-width": 2.2,
          "stroke-linejoin": "round",
          "stroke-linecap": "round",
        }),
      );
    }
    for (let i = 0; i < points.length; i++) {
      const [cx, cy] = points[i];
      const circle = s("circle", {
        cx,
        cy,
        r: n > 20 ? 2.4 : 3.4,
        fill: color,
        class: "series-point",
      });
      circle.append(svgTitle(`${days[i].day} · ${label} ${fmtInt(get(days[i]))}`));
      svg.append(circle);
    }
  };

  drawLine((d) => d.messages, yLeft, p.accent, "消息");
  drawLine((d) => d.activeUsers, yRight, p.green, "活跃用户");

  container.replaceChildren(svg);
  renderLegend(legend, defs, true);
}

function renderStackedChart(container, legend, days, stacks, { formatter, emptyText }) {
  const defs = stacks.map((st) => ({ label: st.label, color: st.color }));
  const allZero = !days.length || days.every((d) => stacks.every((st) => (Number(st.get(d)) || 0) === 0));
  if (allZero) {
    chartEmpty(container, legend, defs, emptyText);
    return;
  }

  const W = 880;
  const H = 240;
  const M = { l: 54, r: 18, t: 16, b: 36 };
  const iw = W - M.l - M.r;
  const ih = H - M.t - M.b;
  const n = days.length;
  const totals = days.map((d) => stacks.reduce((sum, st) => sum + (Number(st.get(d)) || 0), 0));
  const max = Math.max(1, ...totals);
  const band = iw / n;
  const barW = Math.max(3, Math.min(30, band * 0.62));

  const svg = s("svg", { viewBox: `0 0 ${W} ${H}`, width: "100%", role: "presentation" });

  for (let i = 0; i <= 4; i++) {
    const y = M.t + (ih / 4) * i;
    svg.append(s("line", { x1: M.l, y1: y, x2: W - M.r, y2: y, class: "grid-line" }));
    svg.append(
      stext(M.l - 8, y + 3, formatter(Math.round(max - (max / 4) * i)), {
        "text-anchor": "end",
      }),
    );
  }

  const labelStep = Math.max(1, Math.ceil(n / 10));
  days.forEach((day, i) => {
    if (i % labelStep !== 0 && i !== n - 1) return;
    svg.append(
      stext(M.l + band * i + band / 2, H - 12, fmtDay(day.day), { "text-anchor": "middle" }),
    );
  });

  for (let i = 0; i < n; i++) {
    const x = M.l + band * i + band / 2;
    let acc = 0;
    for (const st of stacks) {
      const value = Number(st.get(days[i])) || 0;
      if (value <= 0) continue;
      const height = (value / max) * ih;
      const y = M.t + ih - ((acc + value) / max) * ih;
      const rect = s("rect", {
        x: x - barW / 2,
        y,
        width: barW,
        height: Math.max(1, height),
        fill: st.color,
        rx: 1.5,
      });
      rect.append(svgTitle(`${days[i].day} · ${st.label} ${fmtInt(value)}`));
      svg.append(rect);
      acc += value;
    }
  }

  container.replaceChildren(svg);
  renderLegend(legend, defs);
}

// ---------- 热力图 ----------

const DOW_NAMES = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function renderHeatmap() {
  const wrap = $("#heatmap");
  wrap.replaceChildren();
  const hours = state.hours;
  if (!hours) return;

  const max = Math.max(1, Number(hours.max) || 0);
  const grid = h("div", { class: "heat-grid" });
  grid.append(h("div"));

  for (let hour = 0; hour < 24; hour++) {
    grid.append(h("div", { class: "heat-hour" }, hour % 3 === 0 ? String(hour) : ""));
  }

  for (const dow of [1, 2, 3, 4, 5, 6, 0]) {
    grid.append(h("div", { class: "heat-day" }, DOW_NAMES[dow]));
    for (let hour = 0; hour < 24; hour++) {
      const count = Number(hours.counts?.[dow]?.[hour]) || 0;
      const ratio = count / max;
      const cell = h("div", {
        class: "heat-cell",
        title: `${DOW_NAMES[dow]} ${pad2(hour)}:00 · ${count} 条`,
        attrs: { "aria-label": `${DOW_NAMES[dow]} ${hour} 点 ${count} 条` },
      });
      if (count > 0) {
        cell.style.background = `rgba(91, 140, 255, ${(0.12 + Math.min(ratio, 1) * 0.86).toFixed(3)})`;
      }
      grid.append(cell);
    }
  }

  wrap.append(grid);
  if (hours.peak) {
    const peak = hours.peak;
    wrap.append(
      h(
        "p",
        { class: "muted", style: { fontSize: "12px", marginTop: "8px" } },
        `高峰：${DOW_NAMES[peak.dow]} ${pad2(peak.hour)}:00–${pad2((peak.hour + 1) % 24)}:00，${peak.count} 条`,
      ),
    );
  }
}

// ---------- 用户表 ----------

function tierBadge(tier) {
  return tier === "trusted"
    ? h("span", { class: "badge badge-trusted" }, "trusted")
    : h("span", { class: "badge badge-sandbox" }, "sandbox");
}

function networkBadge(network) {
  return network === "open"
    ? h("span", { class: "badge badge-open" }, "open")
    : h("span", { class: "badge badge-gateway" }, "gateway");
}

function modeBadge(mode) {
  return mode === "local"
    ? h("span", { class: "badge badge-local" }, "本机直连")
    : h("span", { class: "badge badge-sandbox" }, "沙箱");
}

function quotaText(user) {
  const used = user.today?.quotaReplies;
  if (used === null || used === undefined) return "—";
  if (!user.dailyReplies) return `${used} / 不限`;
  return `${used} / ${user.dailyReplies}`;
}

function renderTagFilter(allUsers) {
  const select = $("#tagFilter");
  const tags = [...new Set(allUsers.flatMap((user) => user.tags || []))].sort((a, b) =>
    String(a).localeCompare(String(b), "zh-CN"),
  );
  if (state.tagFilter && !tags.includes(state.tagFilter)) state.tagFilter = "";
  select.replaceChildren(
    h("option", { value: "" }, "全部标签"),
    ...tags.map((tag) => h("option", { value: tag }, tag)),
  );
  select.value = state.tagFilter;
}

function userStatusBadges(user) {
  const chips = [];
  if (user.deleted) chips.push(h("span", { class: "badge badge-danger" }, "已删除"));
  if (user.previouslyDeleted) chips.push(h("span", { class: "badge badge-prev" }, "曾删除"));
  if (user.sharedIdentity) chips.push(h("span", { class: "badge badge-muted" }, "共享"));
  if (user.profiled && !user.configured && !user.deleted) {
    chips.push(h("span", { class: "badge badge-muted" }, "已备注"));
  }
  if (!user.configured && !user.profiled && !user.deleted) {
    chips.push(h("span", { class: "badge badge-silent" }, "未配置"));
  }
  if (!user.allowed && !user.deleted) {
    chips.push(h("span", { class: "badge badge-silent" }, "未授权"));
  }
  if (user.blockedAttempts > 0) {
    chips.push(h("span", { class: "badge badge-trusted" }, `被拒 ${user.blockedAttempts} 次`));
  }
  if (user.silent) chips.push(h("span", { class: "badge badge-silent" }, "区间沉默"));
  if (user.personalModel && !user.deleted) {
    chips.push(
      h("span", { class: "badge badge-muted badge-model", title: `个人模型：${user.personalModel}` },
        `模型 ${user.personalModel}`),
    );
  }
  if (user.backend && user.backend !== "claude" && !user.deleted) {
    const label = backendLabel(user.backend);
    chips.push(
      h("span", {
        class: "badge badge-open",
        title: user.effectiveMode === "local"
          ? `本机直连引擎：${label}`
          : user.backend === "openai-api"
            ? "纯对话引擎：OpenAI 兼容 API（不碰宿主机文件 + 每日配额）"
            : `软隔离引擎：${label}（独立工作目录 + 每日配额）`,
      }, user.effectiveMode === "local" ? label : `${label} 隔离`),
    );
  }
  return chips;
}

function deletionNeedsRetry(user) {
  // in_progress 通常表示后台在执行清理时被中断；与 partial 一样需要重试入口。
  return Boolean(user?.deleted) && user.deletionStatus !== "complete";
}

function userActions(user) {
  const actions = h(
    "div",
    { class: "row-actions" },
    h("button", { type: "button", class: "link-btn", dataset: { action: "drawer", id: user.userId } }, "详情"),
  );
  if (user.deleted) {
    if (deletionNeedsRetry(user)) {
      actions.append(
        h(
          "button",
          { type: "button", class: "link-btn danger", dataset: { action: "delete", id: user.userId } },
          "重试清理",
        ),
      );
    }
    return actions;
  }
  actions.append(
    h("button", { type: "button", class: "link-btn", dataset: { action: "edit", id: user.userId } }, "权限"),
    h("button", { type: "button", class: "link-btn", dataset: { action: "profile", id: user.userId } }, "资料"),
    h(
      "button",
      { type: "button", class: "link-btn danger", dataset: { action: "delete", id: user.userId } },
      "删除",
    ),
  );
  return actions;
}

function renderUsers() {
  const tbody = $("#userTable tbody");
  tbody.replaceChildren();
  const summary = state.usersSummary;
  const allUsers = state.users;
  const deletedCount = summary?.deleted ?? allUsers.filter((user) => user.deleted).length;

  $("#showUnconfigured").checked = state.showUnconfigured;
  $("#showDeleted").checked = state.showDeleted;
  const unconfiguredCount =
    summary?.unconfigured ??
    allUsers.filter((user) => !user.configured && !user.deleted).length;
  $("#showUnconfiguredLabel").textContent = unconfiguredCount
    ? `显示未配置 ID（${unconfiguredCount}）`
    : "显示未配置 ID";
  $("#showDeletedLabel").textContent = deletedCount
    ? `显示已删除（${deletedCount}）`
    : "显示已删除";
  renderTagFilter(allUsers);

  const configuredActive = allUsers.filter((user) => !user.deleted && user.configured && user.messages > 0).length;
  const bits = [];
  if (summary) {
    bits.push(`已配置 ${summary.configured} 人`);
    bits.push(`区间内说过话 ${configuredActive} 人`);
    if (summary.silent) bits.push(`沉默 ${summary.silent} 人`);
    if (unconfiguredCount) bits.push(`发现 ${unconfiguredCount} 个未配置 ID`);
    if (deletedCount) bits.push(`已删除 ${deletedCount} 人`);
    if (summary.ignoredTest) bits.push(`已排除 ${summary.ignoredTest} 个自测账号`);
  }
  $("#userSummary").textContent = bits.length ? bits.join(" · ") : "—";

  const query = state.search;
  const pool = allUsers.filter((user) => state.showDeleted || !user.deleted);
  let rows = pool.filter((user) => {
    if (!state.showUnconfigured && !user.configured && !user.profiled && !user.deleted) return false;
    if (state.tagFilter && !(user.tags || []).includes(state.tagFilter)) return false;
    if (!query) return true;
    const haystack = [
      user.userId,
      user.sandboxId,
      user.displayName,
      user.note,
      ...(user.tags || []),
    ];
    return haystack.some((value) => String(value || "").toLowerCase().includes(query));
  });

  const { key, dir } = state.sort;
  const valueOf = (user) => {
    if (key === "messages") return Number(user.messages) || 0;
    if (key === "lastActive") return Date.parse(user.lastActive || 0) || 0;
    return String(user[key] ?? "");
  };
  rows = rows.sort((a, b) => {
    const va = valueOf(a);
    const vb = valueOf(b);
    if (typeof va === "number" && typeof vb === "number") {
      return dir === "asc" ? va - vb : vb - va;
    }
    return dir === "asc"
      ? String(va).localeCompare(String(vb))
      : String(vb).localeCompare(String(va));
  });

  $("#userCount").textContent =
    query || state.showUnconfigured || state.showDeleted || state.tagFilter || rows.length !== pool.length
      ? `${rows.length} / ${pool.length}`
      : "";

  for (const button of $$("#userTable thead button[data-sort]")) {
    button.classList.toggle("sorted-asc", state.sort.key === button.dataset.sort && state.sort.dir === "asc");
    button.classList.toggle("sorted-desc", state.sort.key === button.dataset.sort && state.sort.dir === "desc");
  }

  for (const user of rows) {
    const userCell = h("div", { class: "cell-user" });
    userCell.append(
      h(
        "span",
        { class: user.displayName ? "name" : "uid" },
        user.displayName || maskId(user.userId),
      ),
    );
    if (user.displayName) userCell.append(h("span", { class: "uid" }, maskId(user.userId)));
    userCell.append(h("span", { class: "sid" }, user.sandboxId || "—"));
    if (user.tags?.length) {
      userCell.append(
        h("div", { class: "tags" }, ...user.tags.map((tag) => h("span", { class: "badge badge-muted" }, tag))),
      );
    }
    userCell.append(...userStatusBadges(user));

    const quota =
      user.deleted || user.sharedIdentity ? (user.sharedIdentity && !user.deleted ? "共享" : "—") : quotaText(user);

    tbody.append(
      h(
        "tr",
        user.deleted ? { class: "row-deleted" } : {},
        h("td", {}, userCell),
        h("td", {}, tierBadge(user.tier)),
        h("td", {}, networkBadge(user.network)),
        h("td", {}, modeBadge(user.effectiveMode)),
        h("td", { class: "num" }, quota),
        h("td", { class: "num" }, fmtInt(user.messages)),
        h("td", {}, user.lastActive ? fmtTime(user.lastActive) : "—"),
        h("td", {}, userActions(user)),
      ),
    );
  }

  if (!rows.length) {
    const hint = deletedCount && !state.showDeleted
      ? `没有匹配的用户（有 ${deletedCount} 个已删除用户，可勾选“显示已删除”）`
      : state.showUnconfigured
        ? "没有匹配的用户"
        : "没有已配置用户";
    const tr = h("tr");
    tr.append(h("td", { colSpan: 8 }, h("div", { class: "empty-state", text: hint })));
    tbody.append(tr);
  }
}

// ---------- 权限与风险 ----------

function distGroup(title, segments) {
  const total = segments.reduce((sum, seg) => sum + seg.value, 0);
  const track = h("div", { class: "dist-track" });
  for (const seg of segments) {
    if (!seg.value) continue;
    track.append(
      h("div", {
        class: "dist-seg",
        style: {
          width: `${total ? (seg.value / total) * 100 : 0}%`,
          background: seg.color,
        },
        title: `${seg.label} ${seg.value}`,
      }),
    );
  }
  const legend = h("div", { class: "legend", style: { marginTop: "4px", fontSize: "11px" } });
  for (const seg of segments) {
    const swatch = h("span", { class: "legend-swatch" });
    swatch.style.background = seg.color;
    legend.append(h("span", { class: "legend-item" }, swatch, `${seg.label} ${seg.value}`));
  }
  return h(
    "div",
    { class: "dist-group" },
    h("h3", {}, title),
    h(
      "div",
      { class: "dist-row" },
      h("span", { class: "muted" }, "占比"),
      track,
      h("span", { class: "dist-count" }, total ? String(total) : "0"),
    ),
    legend,
  );
}

function renderPermissions() {
  const panel = $("#permPanel");
  panel.replaceChildren();
  const permissions = state.permissions;
  const p = palette();
  if (!permissions) {
    panel.append(h("div", { class: "empty-state", text: "暂无权限数据" }));
    return;
  }

  const dist = permissions.distributions;
  panel.append(
    distGroup("档位", [
      { label: "trusted", value: dist.tier.trusted, color: p.amber },
      { label: "sandbox", value: dist.tier.sandbox, color: p.accent },
    ]),
    distGroup("网络", [
      { label: "gateway", value: dist.network.gateway, color: p.text },
      { label: "open", value: dist.network.open, color: p.pink },
    ]),
    distGroup("实际执行模式", [
      { label: "沙箱", value: dist.effectiveMode.sandbox, color: p.accent },
      { label: "本机直连", value: dist.effectiveMode.local, color: p.red },
    ]),
  );

  const utilSection = h("div", { class: "dist-group" }, h("h3", {}, "今日配额利用率"));
  const utilList = h("div", { class: "util-list" });
  if (!permissions.utilization.length) {
    utilList.append(h("div", { class: "empty-state", text: "还没有配置用户" }));
  }
  for (const item of permissions.utilization) {
    const head = h(
      "div",
      { class: "util-head" },
      userLabelNode(item.userId, item.displayName),
      h(
        "span",
        { class: "detail-chips" },
        tierBadge(item.tier),
        networkBadge(item.network),
        h(
          "button",
          { type: "button", class: "link-btn", dataset: { edit: item.userId } },
          "编辑",
        ),
      ),
    );
    const replyPct = item.replyPct === null ? null : Math.min(item.replyPct, 100);
    const tokenPct = item.tokenPct === null ? null : Math.min(item.tokenPct, 100);
    const replyCls = replyPct === null ? "" : replyPct >= 90 ? "bad" : replyPct >= 70 ? "warn" : "";
    const tokenCls = tokenPct === null ? "" : tokenPct >= 90 ? "bad" : tokenPct >= 70 ? "warn" : "";
    utilList.append(
      h(
        "div",
        { class: "util-item" },
        head,
        h(
          "div",
          { class: "util-bars" },
          h("span", null, "次数"),
          h(
            "div",
            { class: "util-track" },
            h("div", {
              class: `util-fill ${replyCls}`,
              style: { width: `${replyPct ?? 0}%` },
              title: item.replyPct === null ? "不限" : `${item.replyPct}%`,
            }),
          ),
          h(
            "span",
            { style: { textAlign: "right" } },
            item.dailyReplies > 0
              ? `${item.replies} / ${item.dailyReplies}`
              : `${item.replies} / 不限`,
          ),
        ),
        h(
          "div",
          { class: "util-bars" },
          h("span", null, "Token"),
          h(
            "div",
            { class: "util-track" },
            h("div", {
              class: `util-fill ${tokenCls}`,
              style: { width: `${tokenPct ?? 0}%` },
              title: item.tokenPct === null ? "不限" : `${item.tokenPct}%`,
            }),
          ),
          h(
            "span",
            { style: { textAlign: "right" } },
            item.dailyTokens > 0
              ? `${fmtCompact(item.tokens)} / ${fmtCompact(item.dailyTokens)}`
              : `${fmtCompact(item.tokens)} / 不限`,
          ),
        ),
      ),
    );
  }
  utilSection.append(utilList);
  panel.append(utilSection);
}

function renderRisk() {
  const panel = $("#riskPanel");
  panel.replaceChildren();
  const permissions = state.permissions;
  if (!permissions) {
    panel.append(h("div", { class: "empty-state", text: "暂无风险数据" }));
    return;
  }

  const warningSection = h("div", {}, h("div", { class: "section-label" }, "配置告警"));
  const warningList = h("div", { class: "risk-list" });
  const warnings = permissions.warnings || [];
  if (!warnings.length) {
    warningList.append(h("div", { class: "empty-state", text: "未发现配置告警" }));
  }
  for (const warning of warnings) {
    warningList.append(
      h(
        "div",
        { class: `risk-item ${warning.level}` },
        h(
          "div",
          {},
          h("div", {}, warning.message),
          warning.userIds?.length
            ? h("div", { class: "risk-detail" }, warning.userIds.map((id) => userLabel(id)).join("、"))
            : null,
        ),
      ),
    );
  }
  warningSection.append(warningList);
  panel.append(warningSection);

  const riskSection = h("div", {}, h("div", { class: "section-label" }, "高风险用户"));
  const riskList = h("div", { class: "risk-list" });
  const highRisk = permissions.highRisk || [];
  if (!highRisk.length) {
    riskList.append(h("div", { class: "empty-state", text: "没有高风险用户" }));
  }
  const grouped = new Map();
  for (const item of highRisk) {
    if (!grouped.has(item.userId)) grouped.set(item.userId, []);
    grouped.get(item.userId).push(item);
  }
  for (const [userId, items] of grouped) {
    riskList.append(
      h(
        "div",
        { class: `risk-item ${items.some((i) => i.type === "trusted") ? "high" : "medium"}` },
        h(
          "div",
          {},
          h("div", {}, userLabelNode(userId, items[0]?.displayName), h("div", { class: "risk-detail" }, items.map((i) => i.detail).join("；"))),
        ),
        h(
          "button",
          { type: "button", class: "link-btn", dataset: { edit: userId } },
          "编辑",
        ),
      ),
    );
  }
  riskSection.append(riskList);
  panel.append(riskSection);

  const blockedSection = h("div", {}, h("div", { class: "section-label" }, "未授权申请"));
  const blockedList = h("div", { class: "blocked-list" });
  const blocked = permissions.blocked || [];
  if (!blocked.length) {
    blockedList.append(h("div", { class: "empty-state", text: "没有被拒绝的账号" }));
  }
  const sourceLabel = { event: "事件", log: "旧日志", both: "事件 + 旧日志" };
  for (const item of blocked) {
    blockedList.append(
      h(
        "div",
        { class: "risk-item" },
        h(
          "div",
          {},
          userLabelNode(item.userId, item.displayName),
          h(
            "div",
            { class: "risk-detail" },
            `尝试 ${item.attempts} 次 · 最近 ${item.lastTs ? fmtTime(item.lastTs) : "—"} · ${sourceLabel[item.source] || item.source}`,
          ),
        ),
        h(
          "button",
          { type: "button", class: "link-btn", dataset: { edit: item.userId } },
          "开通",
        ),
      ),
    );
  }
  blockedSection.append(blockedList);
  panel.append(blockedSection);
}

// ---------- 健康与审计 ----------

function healthRow(label, value, cls = "") {
  return h(
    "div",
    { class: "health-row" },
    h("span", { class: "label" }, label),
    h("span", { class: `value ${cls}` }, value),
  );
}

function renderHealth() {
  const panel = $("#healthPanel");
  panel.replaceChildren();
  const health = state.health;
  if (!health) return;

  const bot = health.bot || {};
  const docker = health.docker || {};
  const balance = health.balance || {};
  const disk = health.disk;
  const telemetry = health.telemetry || {};
  const hb = bot.heartbeat || {};

  panel.append(
    healthRow("Bot 状态", bot.online ? "在线" : "离线", bot.online ? "good" : "bad"),
    healthRow(
      "心跳",
      bot.ageSec === null || bot.ageSec === undefined ? "无" : `${bot.ageSec} 秒前`,
      bot.online ? "good" : "bad",
    ),
    healthRow("进程 PID", hb.pid ?? "—", bot.pidAlive === false ? "bad" : ""),
    healthRow("运行时长", hb.uptimeSec === undefined || hb.uptimeSec === null ? "—" : fmtUptime(hb.uptimeSec)),
    healthRow("Docker", docker.available ? "可用" : "不可用", docker.available ? "good" : "bad"),
    healthRow(
      "运行中的沙箱",
      docker.runningSandboxes === null || docker.runningSandboxes === undefined
        ? "—"
        : String(docker.runningSandboxes),
    ),
    healthRow(
      "模型余额",
      balance.balance === null || balance.balance === undefined
        ? "未知"
        : `¥${Number(balance.balance).toFixed(2)}`,
      balance.suspended ? "bad" : balance.balance !== null && balance.balance !== undefined ? "good" : "warn",
    ),
    healthRow("沙箱模型", health.sandboxModel || "—"),
    healthRow(
      "磁盘",
      disk ? `${fmtBytes(disk.freeBytes)} 可用 / 已用 ${disk.usedPct}%` : "—",
      disk && disk.usedPct >= 90 ? "bad" : disk && disk.usedPct >= 80 ? "warn" : "",
    ),
    healthRow(
      "事件账本",
      `${telemetry.files ?? 0} 个文件 · ${fmtBytes(telemetry.bytes ?? 0)}`,
    ),
    healthRow("配置修改", health.configMtime ? fmtTime(health.configMtime) : "—"),
    healthRow("最后事件", telemetry.lastEventFileMtime ? fmtTime(telemetry.lastEventFileMtime) : "—"),
  );
}

const AUDIT_ACTION_LABELS = {
  user_policy_updated: "修改权限",
  user_revoked: "撤销权限",
  user_profile_updated: "修改资料",
  user_access_removed: "移除权限",
  user_delete_requested: "删除请求",
  user_deleted: "彻底删除",
  default_model_updated: "修改默认模型",
  local_backend_updated: "修改直连引擎",
};

function auditBadge(action) {
  const label = AUDIT_ACTION_LABELS[action] || "修改权限";
  const cls =
    action === "user_deleted" || action === "user_delete_requested"
      ? "badge-danger"
      : action === "user_profile_updated"
        ? "badge-muted"
        : "badge-open";
  return h("span", { class: `badge ${cls}` }, label);
}

function renderAudit() {
  const list = $("#auditList");
  list.replaceChildren();
  const entries = state.audit || [];
  if (!entries.length) {
    list.append(h("div", { class: "empty-state", text: "暂无审计记录" }));
    return;
  }

  const labels = {
    allowed: "允许使用",
    tier: "档位",
    network: "网络",
    dailyReplies: "每日次数",
    dailyTokens: "每日 token",
    effectiveMode: "实际模式",
    displayName: "备注名",
    note: "说明",
    tags: "标签",
    model: "模型",
    backend: "直连引擎",
    localBackend: "全局直连引擎",
    antigravityModel: "Antigravity 模型",
  };
  const fmtVal = (key, value) => {
    if (key === "allowed") return value ? "是" : "否";
    if ((key === "dailyReplies" || key === "dailyTokens") && Number(value) === 0) return "不限";
    if (Array.isArray(value)) return value.join(", ") || "（空）";
    return value === null || value === undefined ? "—" : String(value);
  };

  for (const entry of entries.slice(0, 20)) {
    const lines = [];
    for (const key of Object.keys(labels)) {
      const before = entry.before?.[key];
      const after = entry.after?.[key];
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        lines.push(`${labels[key]}: ${fmtVal(key, before)} → ${fmtVal(key, after)}`);
      }
    }
    if (entry.action === "user_access_removed") {
      lines.push(`解除共享映射：${entry.removedAliases || 0} 条`);
    } else if (entry.action === "user_delete_requested") {
      lines.push(
        `请求彻底删除：容器 ${entry.containers?.length || 0} 个 · 路径 ${entry.paths?.length || 0} 项 · 附加账号 ${entry.accountIds?.length || 0} 个`,
      );
    } else if (entry.action === "user_deleted") {
      lines.push(
        `清理结果：${entry.status || "—"} · 容器 ${entry.containers?.length || 0} 个 · 路径 ${entry.removedPaths?.length || 0} 项 · 账号 ${entry.removedAccountIds?.length || 0} 个`,
      );
      if (entry.warnings?.length) lines.push(`未完成项：${entry.warnings.length} 条`);
    }
    list.append(
      h(
        "div",
        { class: "audit-item" },
        h(
          "div",
          { class: "audit-top" },
          h("span", { class: "audit-time" }, fmtTime(entry.ts)),
          auditBadge(entry.action),
          userLabelNode(entry.userId, entry.displayName),
          h("span", { class: "muted" }, entry.actor || ""),
        ),
        h("div", { class: "audit-diff" }, lines.join("\n") || "（无字段变化）"),
      ),
    );
  }
}

// ---------- 事件流 ----------

const EVENT_META = {
  message_received: { label: "收到", cls: "type-received" },
  message_completed: { label: "完成", cls: "type-completed" },
  message_failed: { label: "失败", cls: "type-failed" },
  empty_response: { label: "空回复", cls: "type-empty" },
  message_blocked: { label: "被拒", cls: "type-blocked" },
  message_skipped: { label: "跳过", cls: "type-skip" },
  session_reset: { label: "重置", cls: "type-lifecycle" },
  quota_denied: { label: "配额", cls: "type-quota" },
  balance_denied: { label: "余额", cls: "type-balance" },
  delivery_failed: { label: "投递失败", cls: "type-failed" },
  bot_started: { label: "启动", cls: "type-lifecycle" },
  bot_stopped: { label: "停止", cls: "type-lifecycle" },
  session_expired: { label: "登录过期", cls: "type-lifecycle" },
  connection_lost: { label: "断线", cls: "type-lifecycle" },
  connection_restored: { label: "恢复", cls: "type-lifecycle" },
  config_reloaded: { label: "配置", cls: "type-lifecycle" },
  invite_redeemed: { label: "邀请", cls: "type-lifecycle" },
  admin_config_changed: { label: "审计", cls: "type-admin" },
};

const FAILURE_LABELS = {
  timeout: "超时",
  quota: "配额",
  balance: "余额",
  auth: "授权",
  missing: "程序缺失",
  sandbox: "沙箱",
  network: "网络",
  empty: "空回复",
  delivery: "投递",
  unknown: "未知",
};

function eventDetail(event) {
  const parts = [];
  if (event.userId) parts.push(userLabel(event.userId, event.displayName));
  if (event.type === "message_completed") {
    const tokens = event.tokens
      ? Number(event.tokens.input || 0) + Number(event.tokens.output || 0)
      : null;
    if (tokens !== null) parts.push(`${fmtCompact(tokens)} tok`);
    if (event.durationMs !== undefined) parts.push(fmtDuration(event.durationMs));
    if (event.costUsd !== null && event.costUsd !== undefined) parts.push(fmtCost(event.costUsd));
    if (event.toolsTotal) parts.push(`工具 ${event.toolsTotal} 次`);
  } else if (event.type === "message_failed") {
    parts.push(FAILURE_LABELS[event.failure] || event.failure || "失败");
    if (event.reason) parts.push(String(event.reason).slice(0, 60));
  } else if (event.type === "message_received") {
    parts.push(`${event.messageChars ?? 0} 字`);
    if (event.hasVoice) parts.push("语音");
    if (event.effectiveMode === "local") parts.push("本机直连");
  } else if (event.type === "message_blocked") {
    parts.push("不在白名单");
  } else if (event.type === "quota_denied" || event.type === "balance_denied") {
    if (event.reason) parts.push(String(event.reason).slice(0, 60));
  } else if (event.type === "config_reloaded") {
    if (event.changedKeys?.length) parts.push(`变更 ${event.changedKeys.join(", ")}`);
  } else if (event.type === "connection_lost") {
    if (event.reason) parts.push(String(event.reason).slice(0, 60));
  } else if (event.type === "connection_restored") {
    parts.push(`断开 ${event.offlineSec ?? "?"} 秒`);
  } else if (event.type === "bot_started") {
    parts.push(`PID ${event.pid ?? "?"}`);
  } else if (event.type === "admin_config_changed") {
    parts.push(AUDIT_ACTION_LABELS[event.action] || "修改用户权限");
    if (event.action === "user_access_removed") {
      parts.push(`解除共享 ${event.removedAliases || 0} 条`);
    } else if (event.action === "user_deleted") {
      if (event.status) parts.push(event.status === "partial" ? "部分完成" : "完成");
      if (event.warnings?.length) parts.push(`未完成 ${event.warnings.length} 项`);
    } else if (event.action === "user_delete_requested") {
      if (event.containers?.length) parts.push(`容器 ${event.containers.length} 个`);
      if (event.accountIds?.length) parts.push(`账号 ${event.accountIds.length} 个`);
    }
  }
  return parts.filter(Boolean).join(" · ");
}

function renderFeed() {
  const feed = $("#eventFeed");
  feed.replaceChildren();
  const events = state.feed || [];
  if (!events.length) {
    feed.append(h("div", { class: "empty-state", text: "暂无事件" }));
    return;
  }
  for (const event of events) {
    const meta = EVENT_META[event.type] || { label: event.type, cls: "" };
    const row = h("div", { class: "feed-row", title: fmtTime(event.ts) });
    row.append(
      h("span", { class: "feed-time" }, fmtShortTime(event.ts)),
      h("span", { class: `badge ${meta.cls}`, style: { background: "transparent", borderColor: "currentColor", justifySelf: "start" } }, meta.label),
      h("span", { class: "feed-detail" }, eventDetail(event)),
    );
    feed.append(row);
  }
}

// ---------- 用户详情抽屉 ----------

async function openDrawer(userId) {
  $("#drawer").hidden = false;
  $("#drawerBackdrop").hidden = false;
  $("#drawerBody").replaceChildren(h("div", { class: "empty-state", text: "加载中…" }));
  $("#drawerTitle").textContent = userName(userId) || maskId(userId);
  $("#drawerSub").textContent = maskId(userId);
  try {
    const data = await api(`/api/users/${encodeURIComponent(userId)}?range=30d`);
    state.drawerData = data;
    renderDrawer(data);
  } catch (err) {
    $("#drawerBody").replaceChildren(h("div", { class: "empty-state", text: friendlyError(err) }));
  }
}

function closeDrawer() {
  $("#drawer").hidden = true;
  $("#drawerBackdrop").hidden = true;
  state.drawerData = null;
}

function detailSection(title, body) {
  return h("section", { class: "detail-section" }, h("h3", {}, title), body);
}

function renderDrawer(data) {
  const user = data.user;
  const body = $("#drawerBody");
  body.replaceChildren();
  $("#drawerTitle").textContent = user.displayName || maskId(user.userId);
  $("#drawerSub").textContent = `${maskId(user.userId)} · ${user.sandboxId || "—"} · 首次出现 ${user.firstSeen || "—"}`;

  const chips = h(
    "div",
    { class: "detail-chips" },
    tierBadge(user.tier),
    networkBadge(user.network),
    modeBadge(user.effectiveMode),
    user.deleted ? h("span", { class: "badge badge-danger" }, "已删除") : null,
    user.previouslyDeleted ? h("span", { class: "badge badge-prev" }, "曾删除") : null,
    user.sharedIdentity ? h("span", { class: "badge badge-muted" }, "共享") : null,
    user.allowed ? null : h("span", { class: "badge badge-silent" }, "未授权"),
    user.silent ? h("span", { class: "badge badge-silent" }, "30 天沉默") : null,
  );
  if (user.tags?.length) {
    chips.append(...user.tags.map((tag) => h("span", { class: "tag-chip" }, tag)));
  }

  const stat = (label, value) =>
    h("div", { class: "detail-stat" }, h("div", { class: "label" }, label), h("div", { class: "value" }, value));

  const stats = h(
    "div",
    { class: "detail-grid" },
    stat("30 日消息", fmtInt(user.messages)),
    stat("完成", fmtInt(user.completed)),
    stat("失败", fmtInt(user.failed)),
    stat("Token", fmtCompact(user.tokens.input + user.tokens.output + user.tokens.cacheRead + user.tokens.cacheWrite)),
    stat("成本", fmtCost(user.costUsd)),
    stat("平均耗时", fmtDuration(user.avgDurationMs)),
    stat("P95 耗时", fmtDuration(user.p95DurationMs)),
    stat("今日配额", quotaText(user)),
    stat("模型", userModelText(user)),
  );

  // 30 日迷你柱：完成 / 失败
  const mini = h("div", { class: "mini-bars" });
  const maxDaily = Math.max(
    1,
    ...data.daily.map((d) => (Number(d.completed) || 0) + (Number(d.failed) || 0)),
  );
  for (const day of data.daily) {
    const okPct = ((Number(day.completed) || 0) / maxDaily) * 100;
    const badPct = ((Number(day.failed) || 0) / maxDaily) * 100;
    const bar = h("div", { class: "mini-bar", title: `${day.day} · 完成 ${day.completed} · 失败 ${day.failed}` });
    bar.append(h("div", { class: "bad", style: { height: `${badPct}%` } }));
    bar.append(h("div", { class: "ok", style: { height: `${okPct}%` } }));
    mini.append(bar);
  }
  const axis = h(
    "div",
    { class: "mini-axis" },
    h("span", null, data.daily[0]?.day?.slice(5) || ""),
    h("span", null, data.daily[data.daily.length - 1]?.day?.slice(5) || ""),
  );

  // 工具使用
  const tools = Object.entries(user.toolCalls || {}).sort((a, b) => b[1] - a[1]);
  const toolList = h("div", { class: "tool-list" });
  if (!tools.length) {
    toolList.append(h("div", { class: "empty-state", text: "30 天内没有工具调用记录（沙箱路径可能拿不到工具名）" }));
  } else {
    const maxTool = Math.max(...tools.map(([, n]) => n));
    for (const [name, count] of tools) {
      toolList.append(
        h(
          "div",
          { class: "tool-row" },
          h("span", { style: { fontFamily: "var(--mono)" } }, name),
          h(
            "div",
            { class: "tool-track" },
            h("div", { class: "tool-fill", style: { width: `${(count / maxTool) * 100}%` } }),
          ),
          h("span", { style: { textAlign: "right", color: "var(--muted)" } }, String(count)),
        ),
      );
    }
  }

  // 最近事件
  const recent = h("div", { class: "detail-events" });
  for (const event of data.recent.slice(0, 15)) {
    const meta = EVENT_META[event.type] || { label: event.type, cls: "" };
    recent.append(
      h(
        "div",
        { class: "detail-event" },
        h("span", { class: "t" }, fmtShortTime(event.ts)),
        h("span", { class: meta.cls }, meta.label),
        h("span", { class: "d", title: eventDetail(event) }, eventDetail(event)),
      ),
    );
  }
  if (!data.recent.length) recent.append(h("div", { class: "empty-state", text: "暂无事件" }));

  // 审计
  const audits = h("div", { class: "audit-list" });
  for (const entry of data.audits || []) {
    audits.append(
      h(
        "div",
        { class: "audit-item" },
        h(
          "div",
          { class: "audit-top" },
          h("span", { class: "audit-time" }, fmtTime(entry.ts)),
          auditBadge(entry.action),
          h("span", { class: "muted" }, entry.actor || ""),
        ),
      ),
    );
  }
  if (!(data.audits || []).length) audits.append(h("div", { class: "empty-state", text: "暂无审计记录" }));

  const actions = h("div", { class: "detail-actions" });
  if (user.deleted) {
    if (deletionNeedsRetry(user)) {
      actions.append(
        h(
          "button",
          { type: "button", class: "btn danger", onclick: () => openDeleteModal(user) },
          "重试清理",
        ),
      );
    }
  } else {
    actions.append(
      h(
        "button",
        { type: "button", class: "btn primary", onclick: () => openEditModal(user) },
        "编辑权限",
      ),
      h(
        "button",
        { type: "button", class: "btn", onclick: () => openProfileModal(user) },
        "编辑资料",
      ),
      h(
        "button",
        { type: "button", class: "btn danger ghost", onclick: () => openDeleteModal(user) },
        "删除用户",
      ),
    );
  }

  const sections = [
    chips,
    stats,
    detailSection("30 日每日完成 / 失败", h("div", {}, mini, axis)),
    detailSection("工具使用（30 天）", toolList),
    detailSection("最近事件", recent),
    detailSection("该用户的权限变更", audits),
  ];

  if (data.deletion) {
    const cleanup = data.deletion.cleanup || {};
    const deleteInfo = h("div", { class: "detail-events" });
    deleteInfo.append(
      h("div", { class: "detail-event" }, h("span", { class: "t" }, fmtTime(data.deletion.deletedAt)), h("span", { class: "d" }, `删除状态：${cleanup.status || "—"}`)),
    );
    for (const warning of cleanup.warnings || []) {
      deleteInfo.append(h("div", { class: "detail-event" }, h("span", { class: "d" }, warning)));
    }
    sections.push(detailSection("删除与清理", deleteInfo));
  }

  sections.push(actions);
  body.append(...sections);
}

// ---------- 用户资料 ----------

function splitTags(text) {
  const seen = new Set();
  return String(text || "")
    .split(/[,，]/)
    .map((tag) => tag.trim())
    .filter((tag) => {
      if (!tag || seen.has(tag)) return false;
      seen.add(tag);
      return true;
    });
}

function updateProfileTagPreview() {
  const preview = $("#pTagPreview");
  preview.replaceChildren();
  const tags = splitTags($("#pTags").value);
  for (const tag of tags.slice(0, 10)) {
    preview.append(h("span", { class: "tag-chip" }, tag));
  }
  if (tags.length > 10) {
    preview.append(h("span", { class: "form-error" }, `标签最多 10 个，当前 ${tags.length} 个`));
  }
}

function openProfileModal(user) {
  state.profileUser = user;
  $("#profileModal").hidden = false;
  $("#profileUser").textContent = `${user.displayName || "未命名"} · ${user.userId}`;
  $("#pDisplayName").value = user.displayName || "";
  $("#pNote").value = user.note || "";
  $("#pTags").value = (user.tags || []).join(", ");
  $("#profileError").hidden = true;
  $("#profileSave").disabled = false;
  $("#profileSave").textContent = "保存资料";
  updateProfileTagPreview();
  $("#pDisplayName").focus();
}

function closeProfileModal() {
  $("#profileModal").hidden = true;
  state.profileUser = null;
}

async function onSubmitProfile(event) {
  event.preventDefault();
  const user = state.profileUser;
  if (!user) return;

  const tags = splitTags($("#pTags").value);
  const errorBox = $("#profileError");
  if (tags.length > 10) {
    errorBox.textContent = `标签最多 10 个，当前 ${tags.length} 个`;
    errorBox.hidden = false;
    return;
  }
  const tooLong = tags.find((tag) => tag.length > 20);
  if (tooLong) {
    errorBox.textContent = `标签「${tooLong}」超过 20 个字符`;
    errorBox.hidden = false;
    return;
  }

  const saveBtn = $("#profileSave");
  saveBtn.disabled = true;
  saveBtn.textContent = "保存中…";
  errorBox.hidden = true;

  try {
    const result = await api(`/api/users/${encodeURIComponent(user.userId)}/profile`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        displayName: $("#pDisplayName").value.trim(),
        note: $("#pNote").value.trim(),
        tags,
      }),
    });
    closeProfileModal();
    toast(result.changed ? "资料已保存" : "资料没有变化");
    await refreshAll();
  } catch (err) {
    errorBox.textContent = friendlyError(err);
    errorBox.hidden = false;
    saveBtn.disabled = false;
  } finally {
    saveBtn.textContent = "保存资料";
  }
}

// ---------- 删除用户 ----------

let deleteBusy = false;

function deleteExpectedText(preview) {
  return String(preview.displayName || "").trim() || preview.userId;
}

function deleteSection(title, body) {
  return h("section", {}, h("h3", {}, title), body);
}

function deleteList(items) {
  const list = h("ul", { class: "delete-list" });
  for (const item of items) list.append(h("li", {}, item));
  return list;
}

function renderDeletePreview(preview, result = null) {
  const body = $("#deleteBody");
  body.replaceChildren();

  const summary = h("dl", { class: "delete-summary" });
  const rows = [
    ["备注名", preview.displayName || "（未设置）"],
    ["微信 ID", preview.userId],
    ["沙箱 ID", preview.ownSandboxId],
    ["运行沙箱", preview.runtimeSandboxId],
    ["权限", preview.allowed ? `${preview.tier} · ${preview.network} · ${preview.effectiveMode}` : "未授权"],
  ];
  if (preview.deleted) {
    rows.push(["删除时间", preview.tombstone?.deletedAt ? fmtTime(preview.tombstone.deletedAt) : "—"]);
    rows.push(["上次清理", preview.tombstone?.cleanup?.status || "—"]);
  }
  for (const [label, value] of rows) {
    summary.append(h("dt", {}, label), h("dd", {}, h("code", {}, String(value))));
  }
  body.append(summary);

  if (preview.purgeBlockers.length) {
    body.append(
      h("div", { class: "delete-blocker" }, `不能彻底删除：\n${preview.purgeBlockers.join("\n")}`),
    );
  }
  if (preview.warnings.length) {
    body.append(h("div", { class: "delete-warn" }, preview.warnings.join("\n")));
  }

  const containerText = preview.containers.length
    ? deleteList(
        preview.containers.map(
          (item) => `${item.name || item.id} · ${item.status || "未知状态"} · ${item.id}`,
        ),
      )
    : h("p", { class: "muted" }, "没有该用户残留的 Docker 容器。");
  body.append(deleteSection(`Docker 容器（${preview.containerCount}）`, containerText));

  const kindLabels = {
    workspace: "工作目录",
    home: "主目录",
    session: "会话文件",
    usage: "配额账本",
  };
  body.append(
    deleteSection(
      "沙箱数据",
      deleteList(
        preview.paths.map((item) => {
          const stateText = item.error ? `校验失败：${item.error}` : item.exists ? "存在" : "不存在";
          return `${kindLabels[item.kind] || item.kind} · ${item.path} · ${stateText}`;
        }),
      ),
    ),
  );

  if (preview.ownedAccountIds.length) {
    body.append(
      deleteSection(
        `附加 Bot 账号（${preview.ownedAccountIds.length}）`,
        deleteList([
          ...preview.ownedAccountIds.map((id) => `accountId：${id}`),
          "删除后必须手动重启 Bot，旧进程才会停止这些账号的轮询。",
        ]),
      ),
    );
  } else {
    body.append(deleteSection("附加 Bot 账号", h("p", { class: "muted" }, "没有归属该用户的附加账号。")));
  }

  if (preview.inboundAliasIds.length) {
    body.append(
      deleteSection(
        "共享身份",
        deleteList(
          preview.inboundAliasIds.map(
            (id) => `入站共享：${userLabel(id)} → ${userLabel(preview.userId, preview.displayName)}`,
          ),
        ),
      ),
    );
  }

  if (result) {
    const issues = result.cleanup?.warnings || result.warnings || [];
    body.append(
      h(
        "div",
        { class: "delete-blocker" },
        `清理未完成（partial），以下项目需要处理：\n${issues.join("\n") || "未返回具体原因"}\n\n可再次点击“重试清理”。`,
      ),
    );
  }

  $("#deleteConfirmWrap").hidden = preview.purgeBlockers.length > 0;
  $("#deleteExpected").textContent = deleteExpectedText(preview);
  $("#deleteConfirmInput").value = "";
  $("#deleteAccessBtn").hidden = preview.deleted;
  updateDeleteButtons();
}

function updateDeleteButtons() {
  const preview = state.deletePreview;
  const accessBtn = $("#deleteAccessBtn");
  const purgeBtn = $("#deletePurgeBtn");
  if (!preview || deleteBusy) {
    if (!deleteBusy) {
      accessBtn.disabled = true;
      purgeBtn.disabled = true;
    }
    return;
  }
  accessBtn.disabled = preview.deleted || preview.accessBlockers.length > 0;
  const expected = deleteExpectedText(preview);
  const typed = $("#deleteConfirmInput").value.trim() === expected;
  purgeBtn.disabled = preview.purgeBlockers.length > 0 || !typed;
  purgeBtn.textContent = preview.deleted ? "重试清理" : "彻底删除";
}

function updateDeleteConfirmState() {
  updateDeleteButtons();
}

function closeDeleteModal() {
  if (deleteBusy) return;
  $("#deleteModal").hidden = true;
  state.deleting = null;
  state.deletePreview = null;
}

async function openDeleteModal(user) {
  state.deleting = user;
  state.deletePreview = null;
  $("#deleteModal").hidden = false;
  $("#deleteTitle").textContent = user.deleted ? "重试清理已删除用户" : "删除用户";
  $("#deleteUser").textContent = `${user.displayName || maskId(user.userId)} · ${user.userId}`;
  $("#deleteBody").replaceChildren(h("div", { class: "empty-state", text: "正在读取删除预览…" }));
  $("#deleteConfirmWrap").hidden = true;
  $("#deleteConfirmInput").value = "";
  $("#deleteError").hidden = true;
  $("#deleteAccessBtn").hidden = false;
  $("#deleteAccessBtn").disabled = true;
  $("#deletePurgeBtn").disabled = true;
  $("#deletePurgeBtn").textContent = "彻底删除";

  try {
    const preview = await api(`/api/users/${encodeURIComponent(user.userId)}/deletion-preview`);
    if (state.deleting !== user) return;
    state.deletePreview = preview;
    renderDeletePreview(preview);
  } catch (err) {
    $("#deleteBody").replaceChildren(h("div", { class: "empty-state", text: friendlyError(err) }));
  }
}

function showDeleteError(err) {
  const box = $("#deleteError");
  box.textContent = friendlyError(err);
  box.hidden = false;
}

async function onDeleteAccess() {
  const preview = state.deletePreview;
  const user = state.deleting;
  if (!preview || !user || preview.deleted) return;

  const warning = preview.isPrimaryOwner
    ? "这是主账号 owner。移除权限不会删除登录凭证，但该微信号将无法再使用此 Bot。\n\n确定仅移除权限（保留历史、沙箱和账号）？"
    : "仅移除权限会保留聊天历史、沙箱数据和附加账号，之后可以重新添加。\n\n确定继续？";
  const extra = preview.warnings?.length ? `\n\n注意：\n${preview.warnings.join("\n")}` : "";
  if (!window.confirm(warning + extra)) return;

  deleteBusy = true;
  $("#deleteError").hidden = true;
  $("#deleteAccessBtn").disabled = true;
  $("#deletePurgeBtn").disabled = true;
  $("#deleteAccessBtn").textContent = "处理中…";
  try {
    const result = await api(`/api/users/${encodeURIComponent(user.userId)}/access`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: true }),
    });
    deleteBusy = false;
    closeDeleteModal();
    const message = result.changed
      ? `已移除权限，保留历史与沙箱数据${result.removedAliases ? `，并解除 ${result.removedAliases} 条共享映射` : ""}`
      : "该用户本来就没有可移除的权限";
    if (result.warnings?.length) toast(`${message}。注意：${result.warnings.join(" ")}`, true);
    else toast(message);
    await refreshAll();
  } catch (err) {
    deleteBusy = false;
    showDeleteError(err);
  } finally {
    $("#deleteAccessBtn").textContent = "仅移除权限";
    updateDeleteButtons();
  }
}

async function onDeletePurge() {
  const preview = state.deletePreview;
  const user = state.deleting;
  if (!preview || !user) return;
  const expected = deleteExpectedText(preview);
  const confirm = $("#deleteConfirmInput").value.trim();
  if (confirm !== expected) {
    showDeleteError(`确认内容不匹配：请输入「${expected}」`);
    return;
  }

  deleteBusy = true;
  $("#deleteError").hidden = true;
  $("#deleteAccessBtn").disabled = true;
  $("#deletePurgeBtn").disabled = true;
  $("#deletePurgeBtn").textContent = "正在清理…";

  try {
    const result = await api(`/api/users/${encodeURIComponent(user.userId)}`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirm }),
    });
    deleteBusy = false;

    if (result.partial) {
      toast("清理未完成，请查看弹窗内的未完成项", true);
      await refreshAll();
      try {
        const next = await api(`/api/users/${encodeURIComponent(user.userId)}/deletion-preview`);
        if (state.deleting !== user) return;
        state.deletePreview = next;
        renderDeletePreview(next, result);
      } catch {
        renderDeletePreview(preview, result);
      }
      return;
    }

    closeDeleteModal();
    toast(
      `已彻底删除${result.removedAccountIds?.length ? `，并移除 ${result.removedAccountIds.length} 个附加账号` : ""}` +
        `${result.restartRequired ? "；请按页面提示重启 Bot" : ""}`,
    );
    await refreshAll();
  } catch (err) {
    deleteBusy = false;
    showDeleteError(err);
    updateDeleteButtons();
  }
}

// ---------- 权限编辑 ----------

function editModalUserText(user) {
  return `${userLabel(user.userId, user.displayName)} · ${user.sandboxId || "无沙箱 ID"}`;
}

function openEditModal(user) {
  state.editing = user;
  $("#modal").hidden = false;
  $("#modalUser").textContent = editModalUserText(user);
  $("#fAllowed").checked = user.allowed !== false;
  $("#fDouyin").checked = user.douyinComments !== false;
  $("#fTier").value = user.tier === "trusted" ? "trusted" : "sandbox";
  $("#fNetwork").value = user.network === "open" ? "open" : "gateway";
  $("#fReplies").value = Number(user.dailyReplies ?? 0);
  $("#fTokens").value = Number(user.dailyTokens ?? 0);
  $("#fModel").value = user.personalModel || "";
  $("#fModelHint").textContent = `当前实际：${userModelText(user)}`;
  $("#fBackend").value = user.personalBackend || "";
  $("#fBackendHint").textContent =
    user.effectiveMode === "local"
      ? `当前实际：${backendLabel(user.backend)}（${user.personalBackend ? "个人覆盖" : "跟随全局"}）`
      : user.backend === "openai-api"
        ? "当前实际：OpenAI 兼容 API（纯对话模式，不碰宿主机文件 + 每日配额）。"
        : user.backend && user.backend !== "claude"
          ? `当前实际：${backendLabel(user.backend)}（独立工作目录软隔离 + acceptEdits + 每日配额）。`
          : "当前实际：Docker 强隔离沙箱；也可按需切换为其他本机 CLI 或 OpenAI 兼容 API。";
  $("#modalError").hidden = true;
  $("#diffPreview").hidden = false;
  syncAllowedState();
  updateDiffPreview();
  $("#fAllowed").focus();
}

function closeModal() {
  $("#modal").hidden = true;
  state.editing = null;
}

function syncAllowedState() {
  const allowed = $("#fAllowed").checked;
  for (const id of ["#fDouyin", "#fTier", "#fNetwork", "#fReplies", "#fTokens", "#fModel", "#fBackend"]) {
    $(id).disabled = !allowed;
  }
}

function collectPatch() {
  const user = state.editing;
  if (!user) return {};
  const patch = {};
  const allowed = $("#fAllowed").checked;
  if (allowed !== (user.allowed !== false)) patch.allowed = allowed;
  if (allowed) {
    const tier = $("#fTier").value;
    if (tier !== (user.tier === "trusted" ? "trusted" : "sandbox")) patch.tier = tier;
    const network = $("#fNetwork").value;
    if (network !== (user.network === "open" ? "open" : "gateway")) patch.network = network;
    const replies = Number($("#fReplies").value);
    if (replies !== Number(user.dailyReplies ?? 0)) patch.dailyReplies = replies;
    const tokens = Number($("#fTokens").value);
    if (tokens !== Number(user.dailyTokens ?? 0)) patch.dailyTokens = tokens;
    const model = $("#fModel").value.trim();
    if (model !== (user.personalModel || "")) patch.model = model || null;
    const backend = $("#fBackend").value;
    if (backend !== (user.personalBackend || "")) patch.backend = backend || null;
    const douyin = $("#fDouyin").checked;
    if (douyin !== (user.douyinComments !== false)) patch.douyinComments = douyin;
  }
  return patch;
}

function updateDiffPreview() {
  const user = state.editing;
  const box = $("#diffPreview");
  const save = $("#modalSave");
  if (!user) return;
  const patch = collectPatch();
  const lines = [];
  const labels = {
    allowed: "允许使用",
    douyinComments: "抖音评论抓取",
    tier: "执行档位",
    network: "网络策略",
    dailyReplies: "每日次数",
    dailyTokens: "每日 token",
    model: "模型",
    backend: "直连引擎",
  };
  const fmt = (key, value) => {
    if (key === "allowed" || key === "douyinComments") return value ? "是" : "否";
    if (key === "dailyReplies" || key === "dailyTokens") return Number(value) === 0 ? "不限" : String(value);
    if (key === "model") return value ? String(value) : "跟随默认";
    if (key === "backend") return value ? backendLabel(value) : "跟随全局默认";
    return String(value);
  };
  for (const [key, value] of Object.entries(patch)) {
    const before = key === "allowed"
      ? user.allowed !== false
      : key === "douyinComments"
        ? user.douyinComments !== false
        : key === "model"
          ? (user.personalModel || null)
          : key === "backend"
            ? (user.personalBackend || null)
            : user[key];
    lines.push(`${labels[key] || key}: ${fmt(key, before)} → ${fmt(key, value)}`);
  }
  if (patch.tier === "trusted") lines.push("⚠ trusted：该用户可读写整台电脑");
  if (patch.network === "open") lines.push("⚠ open：该用户可以访问外网");
  if (patch.allowed === false) lines.push("⚠ 将撤销该用户：从白名单、信任名单与个人策略中移除");
  if (!Object.keys(patch).length) lines.push("没有修改");
  box.textContent = lines.join("\n");
  save.disabled = !Object.keys(patch).length;
}

async function onSaveDefaultModel() {
  const button = $("#defaultModelSave");
  const model = $("#defaultModelInput").value.trim();
  button.disabled = true;
  button.textContent = "保存中…";
  try {
    const result = await api("/api/config/default-model", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: model || null }),
    });
    toast(result.changed ? "默认模型已保存，下一条消息生效，不会通知用户" : "默认模型没有变化");
    await refreshAll();
  } catch (err) {
    toast(friendlyError(err));
  } finally {
    button.disabled = false;
    button.textContent = "保存默认模型";
  }
}

async function onSaveLocalBackend() {
  const button = $("#localBackendSave");
  const localBackend = $("#localBackendSelect").value;
  const antigravityModel = $("#agyModelInput").value.trim();
  button.disabled = true;
  button.textContent = "保存中…";
  try {
    const result = await api("/api/config/local-backend", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        localBackend,
        antigravityModel: antigravityModel || null,
      }),
    });
    toast(result.changed ? "直连引擎配置已保存，下一条消息生效" : "直连引擎配置没有变化");
    await refreshAll();
  } catch (err) {
    toast(friendlyError(err));
  } finally {
    button.disabled = false;
    button.textContent = "保存直连引擎";
  }
}

async function onSubmitPolicy(event) {  event.preventDefault();
  const user = state.editing;
  if (!user) return;
  const patch = collectPatch();
  if (!Object.keys(patch).length) return;

  if (patch.tier === "trusted" || patch.network === "open") {
    const warning =
      patch.tier === "trusted"
        ? "确认把该用户改为 trusted？\n\n该用户将直连本机，拥有整台电脑的读写权限。"
        : "确认把该用户网络改为 open？\n\n该用户可以访问外网。";
    if (!window.confirm(warning)) return;
  }

  const saveBtn = $("#modalSave");
  saveBtn.disabled = true;
  saveBtn.textContent = "保存中…";
  $("#modalError").hidden = true;

  try {
    const result = await api(`/api/users/${encodeURIComponent(user.userId)}/policy`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    closeModal();
    toast(result.changed ? "已保存，Bot 将在下一次轮询生效" : "没有需要修改的内容");
    await refreshAll();
  } catch (err) {
    const box = $("#modalError");
    box.textContent = friendlyError(err);
    box.hidden = false;
    saveBtn.disabled = false;
    saveBtn.textContent = "保存";
  } finally {
    saveBtn.textContent = "保存";
  }
}

init();
