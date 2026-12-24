(() => {
  const esc = (v) =>
    String(v ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");

  const state = {
    theme: localStorage.getItem("ledger_core_theme") || "light",
    activeTab: "plugins",
    daemon: null,
    projects: [],
    currentProject: null,
    plugins: null,
    ecosystem: null,
    updateCheck: null,
    boardKind: "active",
    boardItem: null,
    historyView: "archives",
    settingsPlatform: "dsh",
    platformProfiles: {},
    platformSettingsValues: {},
    platformSettingSpecs: [],
    settingsPage: "exclusive",
    auditData: null,
    mapOverview: null,
    mapSelectedThreadId: "",
    mapExpandState: null,
    // 六读法（M54）与位置栈（M21）状态
    mapMode: "current",
    mapQueryText: "",
    mapQueryRes: null,
    mapObjectQuery: "",
    mapObjectRes: null,
    mapOccRes: null,
    mapDiffFrom: "",
    mapDiffTo: "",
    mapDiffRes: null,
    mapTrail: [],
    mapSideItem: null,
    mapReply: {},
    opinions: [],
  };

  const $ = (id) => document.getElementById(id);

  function applyTheme(theme) {
    state.theme = theme === "dark" ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", state.theme);
    localStorage.setItem("ledger_core_theme", state.theme);
    $("btnToggleTheme").textContent = state.theme === "light" ? "切换深色" : "切换浅色";
  }

  function showToast(msg, isError = false) {
    const el = $("toastArea");
    el.textContent = msg;
    el.style.borderColor = isError ? "var(--colorStatusDangerBorder2)" : "var(--colorBrandStroke1)";
    el.classList.remove("hidden");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add("hidden"), 3200);
  }

  async function api(url, opts = {}) {
    const headers = {
      Accept: "application/json",
      ...(opts.body ? { "Content-Type": "application/json" } : {}),
    };
    const res = await fetch(url, {
      method: opts.method || "GET",
      credentials: "same-origin",
      headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function switchTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.tab === tabName));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${tabName}`));
    if (tabName === "audit") loadAuditStream();
    if (tabName === "map") loadMemoryMapTab();
    if (tabName === "ecosystem") renderEcosystemTab();
    if (tabName === "settings") loadPlatformSettingsView(state.settingsPlatform);
  }

  async function openPlatformSettings(platformId, preferredPage = "exclusive") {
    state.settingsPlatform = platformId;
    state.settingsPage = preferredPage;
    document.querySelectorAll("#settingsPageTabs .chip").forEach((c) => c.classList.toggle("active", c.dataset.spage === preferredPage));
    switchTab("settings");
  }

  function openModal(title, bodyText, buttons = []) {
    $("modalTitle").textContent = title;
    $("modalBody").textContent = bodyText;
    const foot = $("modalFooter");
    foot.innerHTML = "";
    for (const b of buttons) {
      const btn = document.createElement("button");
      btn.className = `btn ${b.primary ? "btn-primary" : ""}`;
      btn.textContent = b.label;
      btn.onclick = b.onClick;
      foot.appendChild(btn);
    }
    $("modalOverlay").classList.remove("hidden");
  }

  function closeModal() {
    $("modalOverlay").classList.add("hidden");
  }

  function copyText(text, label = "内容") {
    navigator.clipboard?.writeText(text).then(
      () => showToast(`已复制${label}`),
      () => showToast("复制失败，请手动复制", true)
    );
  }

  async function bootstrap() {
    try {
      const q = state.currentProject ? `?projectRoot=${encodeURIComponent(state.currentProject)}` : "";
      const data = await api(`/api/bootstrap${q}`);
      state.daemon = data.daemon;
      state.plugins = data.plugins;
      state.ecosystem = data.ecosystem;
      state.platformProfiles = data.platformProfiles || {};
      state.projects = data.board?.projects || [];

      if (!state.currentProject && state.projects.length > 0) {
        state.currentProject = data.board?.activeProjectRoot || state.projects[0].projectRoot;
      }

      $("daemonVersion").textContent = `Ledger Core · v${state.daemon.version}`;
      $("daemonStatusText").textContent = `独立 Daemon 在线 :${state.daemon.port}`;
      $("daemonEndpointMeta").textContent = state.daemon.mcpEndpoint;

      renderProjectPicker();
      renderPluginsTab();
      renderEcosystemTab();
      await Promise.all([
        loadBoardItems(),
        loadMemoryMapTab(),
        loadHistoryView(),
        loadPrinciples(),
        loadAuditStream(),
        loadPlatformSettingsView(state.settingsPlatform),
      ]);
    } catch (err) {
      $("daemonStatusText").textContent = "Daemon 未连接";
      showToast(`加载失败: ${err.message}`, true);
    }
  }

  function renderProjectPicker() {
    const sel = $("projectSelect");
    sel.innerHTML = "";
    if (state.projects.length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "（本机暂无已登记项目）";
      sel.appendChild(opt);
      $("projectProtoBadge").textContent = "-";
      $("btnMigrateV4").classList.add("hidden");
      return;
    }
    for (const p of state.projects) {
      const opt = document.createElement("option");
      opt.value = p.projectRoot;
      opt.textContent = `${p.name} — ${p.projectRoot}`;
      if (p.projectRoot === state.currentProject) opt.selected = true;
      sel.appendChild(opt);
    }
    const cur = state.projects.find((p) => p.projectRoot === state.currentProject) || state.projects[0];
    if (cur) {
      state.currentProject = cur.projectRoot;
      const pv = Number(cur.protocolVersion || 3);
      const badge = $("projectProtoBadge");
      badge.textContent = `V${pv} · ${cur.manifestFile || (pv >= 4 ? ".ledger-memory.json" : ".dsh-ledger.json")}`;
      badge.className = `proto-badge ${pv >= 4 ? "v4" : "v3"}`;
      $("btnMigrateV4").classList.toggle("hidden", pv >= 4);
    }
  }

  function renderPluginsTab() {
    const pData = state.plugins;
    if (!pData) return;
    const sum = pData.summary;
    $("pluginSummaryGrid").innerHTML = `
      <div class="stat-card"><div class="stat-label">本机探测到宿主</div><div class="stat-value">${esc(sum.hostsDetected)} / ${esc(sum.totalPlatforms)}</div></div>
      <div class="stat-card"><div class="stat-label">已安装本地插件</div><div class="stat-value">${esc(sum.installedCount)}</div></div>
      <div class="stat-card"><div class="stat-label">跨平台已登记项目</div><div class="stat-value">${esc(state.projects.length)}</div></div>
      <div class="stat-card"><div class="stat-label">早于本软件自动发现</div><div class="stat-value">${esc(sum.preExistingDiscovered)}</div></div>
    `;

    const banner = $("preExistingBanner");
    if (sum.preExistingDiscovered > 0) {
      const names = pData.plugins.filter((p) => p.discoveredPreExisting).map((p) => `${p.name}${p.version ? ` v${p.version}` : ""}`).join("、");
      $("preExistingText").textContent = `已自动查找到本机既有插件：${names}。点击右侧一键纳入统一追踪（不改任何原配置）。`;
      banner.classList.remove("hidden");
    } else {
      banner.classList.add("hidden");
    }

    const grid = $("pluginCards");
    grid.innerHTML = "";
    for (const p of pData.plugins) {
      const card = document.createElement("div");
      card.className = "surface-block plugin-card clickable";
      card.title = `点击进入 ${p.name} 独立设置页`;
      const tagClass = p.installed ? (p.serviceEnabled ? "tag-ok" : "tag-warn") : "tag-muted";
      const statusText = p.installed
        ? `${p.serviceEnabled ? "运行中" : "已暂停"} · ${p.adopted ? "已纳管" : "自动发现"}`
        : p.statusLabel;

      card.innerHTML = `
        <div class="plugin-head">
          <div>
            <div class="plugin-name">${esc(p.name)}</div>
            <div class="plugin-pkg">${esc(p.packageName)} · Phase ${esc(p.phase)}</div>
          </div>
          <span class="tag ${esc(tagClass)}">${esc(statusText)}</span>
        </div>
        <div class="muted">${esc(p.description)}</div>
        <div class="plugin-meta">
          <div>宿主目录：<code>${esc(p.hostPath || "-")}</code> (${p.hostDetected ? "已检出" : "未安装宿主"})</div>
          ${p.installed ? `<div>插件位置：<code>${esc(p.installPath)}</code>${p.isLink ? " (Junction/软链)" : ""}</div>` : ""}
          ${p.installed ? `<div>版本：<code>v${esc(p.version || "3.0.0")}</code> · V4 协议：<code>${p.protocolV4Supported ? "支持" : "旧版V3"}</code> · Daemon 协同：<code>${p.daemonBridgeSupported ? "已接入" : "未接入"}</code></div>` : ""}
        </div>
        <div class="plugin-actions">
          <label class="switch-wrap">
            <input type="checkbox" class="toggle-platform-chk" ${p.serviceEnabled ? "checked" : ""} ${!p.installed ? "disabled" : ""} />
            <span>${p.serviceEnabled ? "服务已开启" : "服务已暂停"}</span>
          </label>
          <div class="btn-group act-btns"></div>
        </div>
      `;

      // 点击卡片空白区直接进入该平台的独立设置页
      card.onclick = (ev) => {
        if (ev.target.closest("button, input, label")) return;
        openPlatformSettings(p.id);
      };

      const chk = card.querySelector(".toggle-platform-chk");
      chk.onchange = async () => {
        try {
          const r = await api("/api/plugins/toggle", {
            method: "POST",
            body: { platform: p.id, enabled: chk.checked },
          });
          showToast(r.note || `${p.name} 已${chk.checked ? "开启" : "暂停"}`);
          await bootstrap();
        } catch (e) {
          showToast(e.message, true);
          chk.checked = !chk.checked;
        }
      };

      const act = card.querySelector(".act-btns");
      const bSettings = document.createElement("button");
      bSettings.className = "btn btn-brand-subtle";
      bSettings.textContent = "独立设置 →";
      bSettings.onclick = (e) => {
        e.stopPropagation();
        openPlatformSettings(p.id);
      };
      act.appendChild(bSettings);

      if (p.installed && !p.adopted) {
        const bAdopt = document.createElement("button");
        bAdopt.className = "btn btn-primary";
        bAdopt.textContent = "纳管";
        bAdopt.onclick = async (e) => {
          e.stopPropagation();
          await api("/api/plugins/adopt", { method: "POST", body: { platform: p.id } });
          showToast(`已纳管 ${p.name}`);
          await bootstrap();
        };
        act.appendChild(bAdopt);
      }

      const bCfg = document.createElement("button");
      bCfg.className = "btn";
      bCfg.textContent = "接入信息";
      bCfg.onclick = (e) => {
        e.stopPropagation();
        openModal(
          `${p.name} · 本地 Daemon 接入详情`,
          JSON.stringify(
            {
              platform: p.id,
              mcpEndpoint: state.daemon.mcpEndpoint,
              hookEndpoint: state.daemon.hookEndpoint,
              authorizationHeader: "Bearer <从 ~/.ledger-memory/daemon.json 的 token 字段获取>",
              installPath: p.installPath,
            },
            null,
            2
          )
        );
      };
      act.appendChild(bCfg);

      if (p.installed && ["antigravity", "codex", "pi"].includes(p.id)) {
        const bRb = document.createElement("button");
        bRb.className = "btn";
        bRb.textContent = "回滚备份";
        bRb.onclick = async (e) => {
          e.stopPropagation();
          try {
            const r = await api("/api/plugins/rollback", { method: "POST", body: { platform: p.id } });
            showToast(`已回滚 ${p.name} 备份 ${r.backupId}`);
            await bootstrap();
          } catch (err) {
            showToast(err.message, true);
          }
        };
        act.appendChild(bRb);
      }

      grid.appendChild(card);
    }
  }

  async function loadBoardItems() {
    if (!state.currentProject) return;
    const q = $("boardSearchInput").value.trim();
    const res = await api(
      `/api/board/items?projectRoot=${encodeURIComponent(state.currentProject)}&kind=${encodeURIComponent(state.boardKind)}&query=${encodeURIComponent(q)}`
    );
    const listEl = $("boardItemList");
    listEl.innerHTML = "";
    const items = res.items || [];
    if (!items.length) {
      listEl.innerHTML = `<div class="muted" style="padding:10px;">该类别暂无条目</div>`;
      return;
    }
    for (const item of items) {
      const row = document.createElement("div");
      row.className = "list-row";
      row.tabIndex = 0;
      row.innerHTML = `<div class="list-row-title">${esc(item.title || item.key || state.boardKind)}</div><div class="list-row-sub">${esc(item.key || "")} ${item.status ? "· " + esc(item.status) : ""}</div>`;
      row.onclick = () => openBoardItem(item.key || null, row);
      row.onkeydown = (e) => { if (e.key === "Enter") openBoardItem(item.key || null, row); };
      listEl.appendChild(row);
    }
    if (["active", "journal", "principles"].includes(state.boardKind)) {
      await openBoardItem(null, listEl.firstChild);
    }
  }

  async function openBoardItem(key, rowEl) {
    document.querySelectorAll("#boardItemList .list-row").forEach((r) => r.classList.remove("active"));
    if (rowEl) rowEl.classList.add("active");
    const res = await api(
      `/api/board/item?projectRoot=${encodeURIComponent(state.currentProject)}&kind=${encodeURIComponent(state.boardKind)}${key ? `&key=${encodeURIComponent(key)}` : ""}`
    );
    state.boardItem = res;
    const isReadonly = state.boardKind === "principles";
    $("editorTitle").textContent = `${state.boardKind}${key ? ` / ${key}` : ""}${isReadonly ? "（只读防线）" : ""}`;
    $("editorMeta").textContent = `ETag: ${res.etag || "-"} · 行数: ${(res.content || "").split(/\r?\n/).length}`;
    $("editorTextarea").value = res.content || res.body || "";
    $("editorTextarea").readOnly = isReadonly;
    $("btnSaveItem").disabled = isReadonly;
    $("previewBox").classList.add("hidden");
  }

  async function saveOrPreviewBoard(preview) {
    if (!state.currentProject || !state.boardItem) return;
    try {
      const res = await api("/api/board/save", {
        method: "POST",
        body: {
          projectRoot: state.currentProject,
          kind: state.boardKind,
          key: state.boardItem.key || undefined,
          content: $("editorTextarea").value,
          ifMatch: state.boardItem.etag,
          preview,
        },
      });
      if (preview) {
        $("previewBox").textContent = res.previewText || JSON.stringify(res, null, 2);
        $("previewBox").classList.remove("hidden");
      } else {
        showToast("已保存并同步指纹与热备份");
        await loadBoardItems();
      }
    } catch (e) {
      showToast(`操作失败: ${e.message}`, true);
    }
  }

  async function loadHistoryView() {
    const isPrin = state.historyView === "principles";
    $("historyFileArea").classList.toggle("hidden", isPrin);
    $("principlesArea").classList.toggle("hidden", !isPrin);
    if (isPrin) {
      await loadPrinciples();
      return;
    }
    if (!state.currentProject) return;
    const listEl = $("historyList");
    const viewer = $("historyViewer");
    $("logFilterBar").classList.toggle("hidden", state.historyView !== "logs");
    listEl.innerHTML = "";

    if (state.historyView === "archives") {
      const res = await api(`/api/board/archives?projectRoot=${encodeURIComponent(state.currentProject)}`);
      const files = res.files || [];
      if (!files.length) {
        listEl.innerHTML = `<div class="muted" style="padding:10px;">暂无归档文件</div>`;
        viewer.textContent = "";
        return;
      }
      for (const f of files) {
        const row = document.createElement("div");
        row.className = "list-row";
        row.innerHTML = `<div class="list-row-title">${esc(f.name)}</div><div class="list-row-sub">${esc(f.period || "")} · ${esc(f.size || 0)} B</div>`;
        row.onclick = async () => {
          const doc = await api(`/api/board/readonly-file?projectRoot=${encodeURIComponent(state.currentProject)}&relPath=${encodeURIComponent(f.relPath)}`);
          viewer.textContent = doc.content || JSON.stringify(doc, null, 2);
        };
        listEl.appendChild(row);
      }
    } else if (state.historyView === "capsules") {
      const res = await api(`/api/board/capsules?projectRoot=${encodeURIComponent(state.currentProject)}`);
      const all = [...(res.capsules || []), ...(res.handoffs || [])];
      if (!all.length) {
        listEl.innerHTML = `<div class="muted" style="padding:10px;">暂无逐字胶囊或交接单</div>`;
        viewer.textContent = "";
        return;
      }
      for (const f of all) {
        const row = document.createElement("div");
        row.className = "list-row";
        row.innerHTML = `<div class="list-row-title">${esc(f.name)}</div><div class="list-row-sub">${esc(f.kind || "")} · ${esc(f.relPath)}</div>`;
        row.onclick = async () => {
          const doc = await api(`/api/board/readonly-file?projectRoot=${encodeURIComponent(state.currentProject)}&relPath=${encodeURIComponent(f.relPath)}`);
          viewer.textContent = doc.content || JSON.stringify(doc, null, 2);
        };
        listEl.appendChild(row);
      }
    } else if (state.historyView === "logs") {
      const view = $("logViewSelect").value;
      const query = $("logQueryInput").value.trim();
      const res = await api(
        `/api/board/logs?projectRoot=${encodeURIComponent(state.currentProject)}&view=${encodeURIComponent(view)}&limit=80&query=${encodeURIComponent(query)}`
      );
      const entries = res.entries || res.items || [];
      viewer.textContent = entries.map((e) => (typeof e === "string" ? e : e.line || JSON.stringify(e))).join("\n") || "（无匹配日志）";
      listEl.innerHTML = `<div class="muted" style="padding:10px;">共返回 ${esc(entries.length)} 条记录（视图：${esc(view)}）</div>`;
    } else if (state.historyView === "shadowed") {
      const res = await api("/api/board/shadowed");
      viewer.textContent = JSON.stringify(res, null, 2);
      listEl.innerHTML = `<div class="muted" style="padding:10px;">被压段永久路标（shadowed.json）</div>`;
    }
  }

  async function loadPrinciples() {
    if (!state.currentProject) return;
    const res = await api(`/api/principles?projectRoot=${encodeURIComponent(state.currentProject)}`);
    const aw = res.authWindow || {};
    $("principleWindowStatus").textContent = aw.active
      ? `✅ 限时授权窗口已开启，过期时间：${aw.expiresAt}`
      : "🔒 当前未开启授权窗口（模型无法写入 PRINCIPLES.md）";
    const list = $("principleProposalList");
    list.innerHTML = "";
    const props = res.proposals || [];
    if (!props.length) {
      list.innerHTML = `<div class="surface-block muted">暂无待审批的原则变更提案。</div>`;
      return;
    }
    for (const p of props) {
      const card = document.createElement("div");
      card.className = "surface-block";
      const bodyText = [
        p.title ? `标题：${p.title}` : "",
        p.content || p.proposedText || p.summary || "",
        p.rationale ? `理由：${p.rationale}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      card.innerHTML = `
        <div><strong>${esc(p.id)}</strong> · 状态：${esc(p.status)} · ${esc(p.createdAt || "")}</div>
        <pre class="mono-box" style="margin:8px 0;">${esc(bodyText)}</pre>
        <div class="btn-group">
          <button class="btn btn-primary" data-ok="1">批准写入</button>
          <button class="btn" data-ok="0">拒绝</button>
        </div>
      `;
      card.querySelectorAll("button").forEach((btn) => {
        btn.onclick = async () => {
          await api("/api/principles/decide", {
            method: "POST",
            body: { proposalId: p.id, approve: btn.dataset.ok === "1" },
          });
          showToast(btn.dataset.ok === "1" ? "已批准原则提案" : "已拒绝原则提案");
          await loadPrinciples();
        };
      });
      list.appendChild(card);
    }
  }

  async function loadAuditStream() {
    try {
      const p = $("auditPlatformFilter").value;
      const q = $("auditQueryInput").value.trim();
      const ob = $("auditOnlyBlocked").checked ? "1" : "0";
      const data = await api(
        `/api/audit/tools?platform=${encodeURIComponent(p)}&query=${encodeURIComponent(q)}&onlyBlocked=${ob}&limit=150`
      );
      state.auditData = data;
      const st = data.stats || {};
      const topTool = Object.entries(st.byTool || {})[0];
      $("auditSummaryGrid").innerHTML = `
        <div class="stat-card"><div class="stat-label">累计记录总数</div><div class="stat-value">${esc(data.totalAll || 0)}</div></div>
        <div class="stat-card"><div class="stat-label">当前筛选命中</div><div class="stat-value">${esc(data.total || 0)}</div></div>
        <div class="stat-card"><div class="stat-label">安全拦截 / 追回次数</div><div class="stat-value">${esc(st.blockedCount || 0)}</div></div>
        <div class="stat-card"><div class="stat-label">最常用工具</div><div class="stat-value" style="font-size:16px;">${topTool ? `${esc(topTool[0])} (${esc(topTool[1])})` : "暂无"}</div></div>
      `;
      const tbody = $("auditTableBody");
      tbody.innerHTML = "";
      if (!data.items?.length) {
        tbody.innerHTML = `<tr><td colspan="6" class="muted">暂无工具调用或 Hook 审计流水；当任意平台调用台账工具或触发防线后将实时记录于此。</td></tr>`;
        return;
      }
      for (const r of data.items) {
        const tr = document.createElement("tr");
        const stTag = r.blocked
          ? `<span class="tag tag-warn">拦截/追回</span>`
          : r.ok
            ? `<span class="tag tag-ok">成功</span>`
            : `<span class="tag tag-danger">失败</span>`;
        tr.innerHTML = `
          <td>${esc(r.time)}</td>
          <td><code>${esc(r.platform)}</code></td>
          <td>${esc(r.source)}</td>
          <td><strong>${esc(r.tool)}</strong></td>
          <td>${stTag}</td>
          <td>${esc(r.error || r.summary || r.projectRoot || "-")}</td>
        `;
        tbody.appendChild(tr);
      }
    } catch {
      // 忽略首次加载错误
    }
  }

  async function loadPlatformSettingsView(platformId = state.settingsPlatform) {
    const p = platformId || "dsh";
    state.settingsPlatform = p;
    const data = await api(`/api/settings?platform=${encodeURIComponent(p)}`);
    state.platformSettingSpecs = data.specs || [];
    state.platformSettingsValues = data.values || {};
    const profile = data.profile || state.platformProfiles[p] || { id: p, name: p, badge: "", mechanism: "" };

    $("settingsPlatformTitle").textContent = `${profile.name} · 独立配置`;
    $("settingsPlatformBadge").textContent = profile.badge || p;
    $("settingsPlatformDesc").textContent = `${profile.mechanism || ""}（独立生效并保存至 ~/.ledger-memory/settings/${p}.json，绝不影响其他平台）`;

    const exclCount = state.platformSettingSpecs.filter((s) => s.exclusive).length;
    $("settingsExclBadge").textContent = String(exclCount);
    $("settingsTotalBadge").textContent = String(state.platformSettingSpecs.length);

    // 渲染顶部平台切换胶囊栏
    const sw = $("settingsPlatformSwitcher");
    sw.innerHTML = "";
    const order = ["dsh", "antigravity", "codex", "pi", "opencode", "daemon"];
    for (const id of order) {
      const prof = state.platformProfiles[id];
      if (!prof) continue;
      const btn = document.createElement("button");
      btn.className = `chip ${id === p ? "active" : ""}`;
      btn.textContent = `${prof.name}`;
      btn.onclick = () => loadPlatformSettingsView(id);
      sw.appendChild(btn);
    }

    renderSettingsTab();
  }

  function renderSettingsTab() {
    const form = $("settingsForm");
    form.innerHTML = "";
    const q = $("settingsSearchInput").value.trim().toLowerCase();
    const specs = state.platformSettingSpecs.filter((s) => {
      const pageOk =
        state.settingsPage === "all" ||
        (state.settingsPage === "exclusive" ? Boolean(s.exclusive) : s.page === state.settingsPage);
      if (!pageOk) return false;
      if (!q) return true;
      return `${s.label} ${s.key} ${s.hint || ""}`.toLowerCase().includes(q);
    });

    if (!specs.length) {
      form.innerHTML = `<div class="surface-block muted">当前分类或筛选条件下无匹配设置项（可切到「全部」查看该平台全部 ${state.platformSettingSpecs.length} 项配置）。</div>`;
      return;
    }

    for (const spec of specs) {
      const div = document.createElement("div");
      div.className = "setting-item";
      const val = spec.key in state.platformSettingsValues ? state.platformSettingsValues[spec.key] : spec.default;
      let inputHtml = "";

      if (spec.kind === "boolean") {
        const isOn = Boolean(val);
        inputHtml = `<select class="fluent-select" data-skey="${esc(spec.key)}" data-skind="boolean"><option value="true" ${isOn ? "selected" : ""}>开启</option><option value="false" ${!isOn ? "selected" : ""}>关闭</option></select>`;
      } else if (spec.kind === "choice" && Array.isArray(spec.options)) {
        inputHtml = `<select class="fluent-select" data-skey="${esc(spec.key)}" data-skind="choice">${spec.options.map((o) => `<option value="${esc(o.value)}" ${val === o.value ? "selected" : ""}>${esc(o.label)}</option>`).join("")}</select>`;
      } else if (spec.kind === "tiers") {
        const str = Array.isArray(val) ? val.join(", ") : String(val || "0.3, 0.5, 0.7");
        inputHtml = `<input type="text" class="fluent-input" data-skey="${esc(spec.key)}" data-skind="tiers" value="${esc(str)}" />`;
      } else if (spec.kind === "logLevels") {
        const obj = val && typeof val === "object" ? val : { L0: true, L1: true, L2: true, L3: false, L4: true };
        inputHtml = `<div class="log-levels-grid" data-skey="${esc(spec.key)}" data-skind="logLevels">${["L0", "L1", "L2", "L3", "L4"].map((lv) => `<label class="check-inline"><input type="checkbox" data-lv="${lv}" ${obj[lv] ? "checked" : ""} /> ${lv}</label>`).join("")}</div>`;
      } else {
        inputHtml = `<input type="number" class="fluent-input" data-skey="${esc(spec.key)}" data-skind="number" value="${esc(val ?? spec.default ?? "")}" step="${esc(spec.step || 1)}" />`;
      }

      const scopeTag = spec.exclusive
        ? `<span class="tag tag-brand">平台专属</span>`
        : `<span class="tag tag-muted">通用 · DSH 基准</span>`;
      div.innerHTML = `<div class="setting-head-row"><label>${esc(spec.label)} <span class="setting-key">(${esc(spec.key)})</span></label>${scopeTag}</div>${inputHtml}<div class="muted">${esc(spec.hint || "")}</div>`;
      form.appendChild(div);
    }
  }

  async function saveAllSettings() {
    const patch = {};
    document.querySelectorAll("[data-skey]").forEach((el) => {
      const k = el.dataset.skey;
      const kind = el.dataset.skind;
      if (kind === "boolean") patch[k] = el.value === "true";
      else if (kind === "number") patch[k] = Number(el.value);
      else if (kind === "tiers") patch[k] = el.value;
      else if (kind === "logLevels") {
        const lvObj = {};
        el.querySelectorAll("input[data-lv]").forEach((c) => { lvObj[c.dataset.lv] = c.checked; });
        patch[k] = lvObj;
      } else patch[k] = el.value;
    });
    const p = state.settingsPlatform;
    await api("/api/settings", { method: "POST", body: { platform: p, patch } });
    showToast(`已独立保存 ${state.platformProfiles[p]?.name || p} 的配置（不影响其他平台）`);
    await loadPlatformSettingsView(p);
  }

  function renderEcosystemTab() {
    const eco = state.ecosystem;
    if (!eco) return;
    const grid = $("ecosystemGrid");
    grid.innerHTML = "";
    const mirrorId = $("mirrorSelect").value;
    const mirror = eco.mirrors.find((m) => m.id === mirrorId) || eco.mirrors[0];
    const checkById = new Map((state.updateCheck?.results || []).map((r) => [r.id, r]));

    for (const prod of eco.products) {
      const chk = checkById.get(prod.id);
      const localVerLabel = prod.localVersion ? `v${esc(prod.localVersion)}` : "未安装";
      const badge = chk
        ? chk.status === "update_available"
          ? `<span class="tag tag-warn">有新版本 v${esc(chk.remoteVersion)}</span>`
          : chk.status === "up_to_date"
            ? `<span class="tag tag-ok">已是最新 v${esc(chk.remoteVersion)}</span>`
            : chk.status === "not_installed"
              ? `<span class="tag tag-muted">未安装 · 最新 v${esc(chk.remoteVersion)}</span>`
              : chk.status === "not_published_yet"
                ? `<span class="tag tag-muted">本地开发版 ${localVerLabel}</span>`
                : `<span class="tag tag-muted">远端暂不可达</span>`
        : `<span class="tag tag-muted">本地 ${localVerLabel}</span>`;

      const cmd = prod.npmPackage
        ? (mirror.cliFlag
          ? `npm install -g ${prod.npmPackage} ${mirror.cliFlag}`
          : `npm install -g ${prod.npmPackage}`)
        : `${prod.releasesUrl || prod.githubUrl}`;
      const cmdLabel = prod.npmPackage ? "npm 安装 / 更新命令" : "GitHub Releases 下载页";
      const copyBtnLabel = prod.npmPackage ? "复制安装命令" : "复制下载链接";

      const card = document.createElement("div");
      card.className = "surface-block plugin-card";
      card.innerHTML = `
        <div class="plugin-head">
          <div>
            <div class="plugin-name">${esc(prod.name)}</div>
            <div class="plugin-pkg">${esc(prod.role)}</div>
          </div>
          ${badge}
        </div>
        <div class="muted">${esc(prod.description)}</div>
        <div class="plugin-meta">
          <div>${esc(cmdLabel)}：<code>${esc(cmd)}</code></div>
        </div>
        <div class="plugin-actions">
          <div class="btn-group">
            <button class="btn btn-copy-cmd">${esc(copyBtnLabel)}</button>
            <button class="btn btn-open-repo">${prod.npmPackage ? "插件仓库" : "GitHub Releases"}</button>
          </div>
        </div>
      `;
      card.querySelector(".btn-copy-cmd").onclick = () => copyText(cmd, copyBtnLabel);
      card.querySelector(".btn-open-repo").onclick = () => {
        const target = prod.npmPackage ? prod.githubUrl : (prod.releasesUrl || prod.githubUrl);
        if (window.ledgerDesktop?.openExternal) window.ledgerDesktop.openExternal(target);
        else window.open(target, "_blank", "noopener");
      };
      grid.appendChild(card);
    }
  }

  // ── 命令面板 (Ctrl+K) ───────────────────────────────────────────
  const PALETTE_COMMANDS = [
    { label: "切换到：平台与服务总览", hint: "查看 DSH / AGY / Codex / Pi 状态与启停", run: () => switchTab("plugins") },
    { label: "切换到：全局项目台账看板", hint: "阅读/编辑全部登记项目的六类记忆", run: () => switchTab("board") },
    { label: "切换到：只读回溯与原则防线", hint: "归档、胶囊、L0-L4 日志、原则审批", run: () => switchTab("history") },
    { label: "切换到：工具使用流水审计", hint: "查看跨平台工具调用与拦截记录", run: () => switchTab("audit") },
    { label: "切换到：全量配置面板 (44+ 项)", hint: "Ctrl+,", run: () => switchTab("settings") },
    { label: "切换到：检查更新与生态中心", hint: "npmmirror 国内镜像 / npm / GitHub", run: () => switchTab("ecosystem") },
    { label: "重新扫描本机已安装插件", hint: "自动查找先装插件", run: () => bootstrap() },
    { label: "切换浅色 / 深色主题 (Fluent 2)", hint: "默认浅色", run: () => applyTheme(state.theme === "light" ? "dark" : "light") },
  ];

  function renderPalette(q = "") {
    const list = $("paletteList");
    list.innerHTML = "";
    const low = q.trim().toLowerCase();
    const hits = PALETTE_COMMANDS.filter((c) => !low || `${c.label} ${c.hint}`.toLowerCase().includes(low));
    for (const c of hits) {
      const row = document.createElement("div");
      row.className = "list-row";
      row.tabIndex = 0;
      row.innerHTML = `<div class="list-row-title">${esc(c.label)}</div><div class="list-row-sub">${esc(c.hint)}</div>`;
      const go = () => {
        $("paletteOverlay").classList.add("hidden");
        c.run();
      };
      row.onclick = go;
      row.onkeydown = (e) => { if (e.key === "Enter") go(); };
      list.appendChild(row);
    }
  }

  function openPalette() {
    $("paletteOverlay").classList.remove("hidden");
    $("paletteInput").value = "";
    renderPalette("");
    $("paletteInput").focus();
  }

  // ── 全局桌面原生快捷键（desktop-principles）──────────────────────
  window.addEventListener("keydown", (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "k") {
      e.preventDefault();
      openPalette();
    } else if (mod && e.key === ",") {
      e.preventDefault();
      switchTab("settings");
    } else if (mod && e.key.toLowerCase() === "f") {
      e.preventDefault();
      if (state.activeTab === "board") $("boardSearchInput").focus();
      else if (state.activeTab === "audit") $("auditQueryInput").focus();
      else if (state.activeTab === "settings") $("settingsSearchInput").focus();
      else openPalette();
    } else if (mod && e.key.toLowerCase() === "s") {
      e.preventDefault();
      if (state.activeTab === "board" && !$("btnSaveItem").disabled) saveOrPreviewBoard(false);
      else if (state.activeTab === "settings") saveAllSettings();
    } else if (e.key === "Escape") {
      closeModal();
      $("paletteOverlay").classList.add("hidden");
    }
  });

  // 事件绑定
  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.onclick = () => switchTab(btn.dataset.tab);
  });
  $("btnOpenPalette").onclick = openPalette;
  $("paletteInput").oninput = (e) => renderPalette(e.target.value);
  $("paletteOverlay").onclick = (e) => { if (e.target.id === "paletteOverlay") $("paletteOverlay").classList.add("hidden"); };
  $("btnToggleTheme").onclick = () => applyTheme(state.theme === "light" ? "dark" : "light");
  $("btnRefreshAll").onclick = bootstrap;
  $("btnRescanPlugins").onclick = bootstrap;

  $("projectSelect").onchange = async (e) => {
    state.currentProject = e.target.value;
    renderProjectPicker();
    await Promise.all([loadBoardItems(), loadMemoryMapTab(), loadHistoryView(), loadPrinciples()]);
  };

  // ── 单项目大记忆地图：六读法（M54）+ 共用意见暂存（M57–M69）──────────────
  // ★ 顺序照用户原答：先看目前结论和条件 → 时间顺序 → 树形分支与合流 →
  //   以对象为中心 → 两时点对比 → 原文与归纳左右对照。
  const MAP_READ_MODES = [
    ["current", "① 现行结论与转折"],
    ["timeline", "② 时间顺序"],
    ["tree", "③ 分支与合流"],
    ["object", "④ 对象中心"],
    ["diff", "⑤ 两时点对比"],
    ["side", "⑥ 原文对照"],
  ];
  const MAP_EFFECT_KINDS = new Set(["revises", "supersedes", "revokes", "corrects_error", "contradicts"]);
  const mapTimeOf = (row) => String(row?.effectiveAt || row?.recordedAt || row?.at || row?.date || "");
  const mapByTimeAsc = (a, b) => mapTimeOf(a).localeCompare(mapTimeOf(b));
  const mapByTimeDesc = (a, b) => mapTimeOf(b).localeCompare(mapTimeOf(a));
  function mapRelLabel(r) {
    if (!r) return "";
    return (r.fromCard || r.fromRef || r.fromClaim || "?") + " —[" + (r.kind || "?") + (r.source ? "/" + r.source : "") + "]→ " + (r.toCard || r.toRef || r.toClaim || "?");
  }
  /**
   * ★ 确证与候选必须分开：confirmed !== true 一律当候选，绝不判已生效。
   * ★ Core 现给 confirmedRevisions / revisionCandidates；DSH 端只有 revisions + revisionCandidates。
   *   同一条关系按 id 只落一个桶，避免 revisions 与 revisionCandidates 重复计数。
   */
  function mapSplitRevisions(item) {
    const seen = new Set();
    const keyOf = (r) => r?.id || mapRelLabel(r);
    const take = (list) => (list || []).filter((r) => { const k = keyOf(r); if (seen.has(k)) return false; seen.add(k); return true; });
    if (Array.isArray(item?.confirmedRevisions)) {
      const confirmed = take(item.confirmedRevisions);
      const candidates = take(item.revisionCandidates || []);
      for (const r of item.revisions || []) {
        if (seen.has(keyOf(r))) continue;
        (r.confirmed === true ? confirmed : candidates).push(r);
        seen.add(keyOf(r));
      }
      return { confirmed, candidates };
    }
    const all = take([...(item?.revisions || []), ...(item?.revisionCandidates || [])]);
    return { confirmed: all.filter((r) => r.confirmed === true), candidates: all.filter((r) => r.confirmed !== true) };
  }
  function pushMapTrail() {
    state.mapTrail = [...state.mapTrail.slice(-11), {
      mode: state.mapMode,
      threadId: state.mapSelectedThreadId,
      query: state.mapQueryText,
      objectQuery: state.mapObjectQuery,
      expanded: state.mapExpandState?.address || "",
    }];
  }
  function popMapTrail() {
    const last = state.mapTrail[state.mapTrail.length - 1];
    if (!last) return;
    state.mapTrail = state.mapTrail.slice(0, -1);
    state.mapMode = last.mode || "current";
    if (last.threadId) state.mapSelectedThreadId = last.threadId;
    state.mapQueryText = last.query || "";
    state.mapObjectQuery = last.objectQuery || "";
    if (last.expanded) expandConsoleMapFile({ address: last.expanded });
    else state.mapExpandState = null;
    renderMemoryMapTab();
  }
  const mapQ = () => `projectRoot=${encodeURIComponent(state.currentProject || "")}`;

  async function loadMemoryMapTab() {
    if (!state.currentProject) return;
    try {
      const [ov, ops] = await Promise.all([api(`/api/map/overview?${mapQ()}`), api(`/api/opinions?${mapQ()}&status=all`)]);
      state.mapOverview = ov;
      state.opinions = ops.opinions || [];
      if (ov.ok === false) {
        // ★ 存储损坏 / 读失败：只报缺口，不写任何东西（M99a）。
        $("mapSummaryGrid").innerHTML = `<div class="surface-block"><strong>地图存储不可用</strong><div class="muted">${esc(ov.reason || "未知原因")}</div><div class="muted">${esc(ov.note || "已停止一切写入，原件保持原样。")}</div></div>`;
        return;
      }
      if (!state.mapSelectedThreadId && (ov.threads || []).length) state.mapSelectedThreadId = ov.threads[0].id;
      renderMemoryMapTab();
    } catch (e) {
      if ($("mapSummaryGrid")) $("mapSummaryGrid").innerHTML = `<div class="muted">暂无法加载大记忆地图：${esc(e.message)}</div>`;
    }
  }

  function currentThread() {
    const ov = state.mapOverview;
    if (!ov) return null;
    return (ov.threadDetails || ov.threads || []).find((x) => x.id === state.mapSelectedThreadId) || null;
  }

  function renderMemoryMapTab() {
    const ov = state.mapOverview;
    if (!ov || ov.ok === false || !$("mapSummaryGrid")) return;
    $("mapSummaryGrid").innerHTML = `
      <div class="stat-card"><div class="stat-label">卡片总数</div><div class="stat-value">${esc(ov.counts?.cards || 0)}</div></div>
      <div class="stat-card"><div class="stat-label">问题演变主线</div><div class="stat-value">${esc(ov.counts?.threads || 0)}</div></div>
      <div class="stat-card"><div class="stat-label">已发现/证实关系</div><div class="stat-value">${esc(ov.counts?.confirmedRelations ?? ov.counts?.relations ?? 0)} / ${esc(ov.counts?.relations || 0)}</div></div>
      <div class="stat-card"><div class="stat-label">待处理意见暂存</div><div class="stat-value">${esc(ov.counts?.openOpinions || 0)} / ${esc(ov.counts?.totalOpinions || 0)}</div></div>
    `;
    $("mapActiveWorkList").innerHTML = (ov.activeWork || []).length
      ? ov.activeWork.map((w) => `<div class="item-row"><strong>[${esc(w.status)}]</strong> ${esc(w.cardKey ? w.cardKey + " " : "")}${esc(w.title)}</div>`).join("")
      : `<div class="muted">暂无推进中事项</div>`;
    // ★ 已结束与状态异常的事项单列，绝不冒充「正在做什么」。
    if ((ov.activeWorkEnded || []).length) {
      $("mapActiveWorkList").innerHTML += `<div class="muted">已结束事项 ${esc(ov.activeWorkEnded.length)} 条（不计入正在做什么）。</div>`;
    }
    if ((ov.activeWorkIssues || []).length) {
      $("mapActiveWorkList").innerHTML += `<div class="item-row"><strong>事项状态异常（单列）</strong><span class="muted">${esc(ov.activeWorkIssues.map((w) => `${w.workId || w.id || "?"} ${w.status || ""}${w.reason ? "（" + w.reason + "）" : ""}`).join("；"))}</span></div>`;
    }

    const thEl = $("mapThreadList");
    thEl.innerHTML = "";
    for (const t of ov.threadDetails || ov.threads || []) {
      const btn = document.createElement("button");
      btn.className = `item-row ${t.id === state.mapSelectedThreadId ? "active" : ""}`;
      btn.textContent = `${t.title} (${(t.items || []).length})`;
      btn.onclick = () => {
        if (t.id !== state.mapSelectedThreadId) pushMapTrail();
        state.mapSelectedThreadId = t.id;
        renderMemoryMapTab();
      };
      thEl.appendChild(btn);
    }

    const modeEl = $("mapModeTabs");
    if (modeEl) {
      modeEl.innerHTML = "";
      for (const [mode, label] of MAP_READ_MODES) {
        const chip = document.createElement("button");
        chip.className = `chip ${state.mapMode === mode ? "active" : ""}`;
        chip.textContent = label;
        chip.onclick = () => {
          if (state.mapMode !== mode) { pushMapTrail(); state.mapMode = mode; renderMemoryMapTab(); }
        };
        modeEl.appendChild(chip);
      }
    }
    const backBtn = $("btnMapBack");
    if (backBtn) backBtn.disabled = state.mapTrail.length === 0;

    const body = $("mapModeBody");
    if (!body) return;
    body.innerHTML = "";
    const th = currentThread();
    const title = $("mapThreadDetailTitle");
    if (title) title.textContent = th ? `主线：${th.title}（${th.status || "active"}）` : "选择左侧问题主线查看演变沿革与关系";

    if (state.mapQueryRes) body.appendChild(renderMapQueryResult(state.mapQueryRes));

    if (state.mapMode === "current") body.appendChild(renderMapCurrent(th));
    else if (state.mapMode === "timeline") body.appendChild(renderMapTimeline(th));
    else if (state.mapMode === "tree") body.appendChild(renderMapTree(th));
    else if (state.mapMode === "object") body.appendChild(renderMapObject());
    else if (state.mapMode === "diff") body.appendChild(renderMapDiff());
    else body.appendChild(renderMapSide());

    renderMapOpinions();
  }

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function mapActionButton(label, onClick) {
    const b = el("button", "btn", label);
    b.onclick = onClick;
    return b;
  }
  function mapExpandButton(row, label = "展开原文") {
    return mapActionButton(label, () => expandConsoleMapFile({ address: row.address, ref: row.ref, scope: row.scope, version: row.version }));
  }

  function renderMapQueryResult(res) {
    const box = el("div", "surface-block");
    box.appendChild(el("h3", null, `地图检索结果（${(res.items || []).length}）`));
    if (res.ok === false) {
      box.appendChild(el("div", "muted", res.reason || "检索不可用。"));
      return box;
    }
    for (const it of res.items || []) {
      const row = el("div", "item-row");
      row.appendChild(el("strong", null, `${it.cardKey || it.ref} · ${it.title}`));
      if (it.hasRevision) row.appendChild(el("span", "tag tag-warn", "此处已改"));
      if (it.hasCandidateRevision || mapSplitRevisions(it).candidates.length) row.appendChild(el("span", "tag tag-muted", "有候选修订·未确认"));
      if (it.curated === false) row.appendChild(el("span", "tag tag-muted", "已收录·未整理"));
      if (it.openOpinionsCount) row.appendChild(el("span", "tag tag-muted", `待澄清意见 ${it.openOpinionsCount}`));
      row.appendChild(el("div", "muted", `依据：${it.why || "范围收录"}${it.status ? " · 状态 " + it.status : ""}`));
      const split = mapSplitRevisions(it);
      if (split.confirmed.length) row.appendChild(el("div", "muted", "已确证变更：" + split.confirmed.map(mapRelLabel).join("；")));
      if (split.candidates.length) row.appendChild(el("div", "muted", "候选（未确认，不判已生效）：" + split.candidates.map(mapRelLabel).join("；")));
      if (it.asOfSummary) {
        const s = it.asOfSummary;
        row.appendChild(el("div", "muted", `时点 ${s.asOf}：` +
          ((s.applicableAtDate || []).length ? `当时已生效 ${s.applicableAtDate.length} 条（其中补录 ${s.applicableAtDate.filter((x) => x.backfilled).length} 条）` : "当时没有已生效的变更") +
          ((s.errorFixes || []).length ? `；纠正误记 ${s.errorFixes.length} 条` : "") +
          ((s.laterChanges || []).length ? `；之后才发生 ${s.laterChanges.length} 条` : "") +
          ((s.candidates || []).length ? `；候选（未确认）${s.candidates.length} 条` : "") +
          ((s.unknownEffectiveAt || []).length ? `；生效日未知 ${s.unknownEffectiveAt.length} 条` : "")));
      }
      if ((it.relatedNonEffect || []).length) row.appendChild(el("div", "muted", "仅共同依据、不判继承或替代：" + it.relatedNonEffect.map(mapRelLabel).join("；")));
      const acts = el("div", "btn-group");
      acts.appendChild(mapExpandButton(it, "展开连续原文"));
      acts.appendChild(mapActionButton("对照原文", () => { pushMapTrail(); state.mapSideItem = it; state.mapMode = "side"; renderMemoryMapTab(); expandConsoleMapFile({ address: it.address, ref: it.ref, scope: it.scope, version: it.version }); }));
      row.appendChild(acts);
      box.appendChild(row);
    }
    return box;
  }

  function renderMapCurrent(th) {
    const box = el("div", "stack-list");
    if (!th) { box.appendChild(el("div", "muted", "选择左侧一条问题主线。")); return box; }
    const items = (th.items || []).slice().sort(mapByTimeDesc);
    const head = items[0];
    box.appendChild(el("h3", null, "① 现行结论与条件"));
    if (head) {
      const card = el("div", "surface-block");
      card.appendChild(el("strong", null, `目前结论：${head.cardKey ? head.cardKey + " · " : ""}${head.title || head.ref}`));
      card.appendChild(el("div", "muted", `生效 ${head.at || "未知"} · 记录 ${head.recordedAt || "未知"}${head.status ? " · 状态 " + head.status : ""}`));
      const acts = el("div", "btn-group");
      acts.appendChild(mapExpandButton(head));
      acts.appendChild(mapActionButton("对照原文", () => { pushMapTrail(); state.mapSideItem = head; state.mapMode = "side"; renderMemoryMapTab(); expandConsoleMapFile({ address: head.address, ref: head.ref, scope: head.scope }); }));
      card.appendChild(acts);
      box.appendChild(card);
    }
    const rels = (th.relations || state.mapOverview?.relations || []).filter((r) => MAP_EFFECT_KINDS.has(r.kind));
    const turning = rels.slice().sort(mapByTimeDesc);
    box.appendChild(el("h4", null, `关键转折（${turning.length}）`));
    if (!turning.length) box.appendChild(el("div", "muted", "这条主线还没有已记录的影响有效性的转折。"));
    for (const r of turning) {
      const row = el("div", "item-row");
      row.appendChild(el("div", null, mapRelLabel(r) + (r.confirmed === true ? "" : "（未确认）")));
      row.appendChild(el("div", "muted", `${r.effectiveAt ? "生效 " + r.effectiveAt + " · " : ""}${r.recordedAt ? "记录 " + r.recordedAt + " · " : ""}${r.scopeNote || r.evidenceSnippet || "范围未标注"}`));
      box.appendChild(row);
    }
    box.appendChild(el("h4", null, `其余相关记忆（${Math.max(0, items.length - 1)}）`));
    for (const it of items.slice(1)) {
      const row = el("div", "item-row");
      row.appendChild(el("div", "muted", `${it.at ? "[" + it.at + "] " : ""}${it.cardKey ? it.cardKey + " · " : ""}${it.title || it.ref}`));
      row.appendChild(mapExpandButton(it));
      box.appendChild(row);
    }
    return box;
  }

  function renderMapTimeline(th) {
    const box = el("div", "stack-list");
    box.appendChild(el("h3", null, "② 时间顺序"));
    if (!th) { box.appendChild(el("div", "muted", "选择左侧一条问题主线。")); return box; }
    const items = (th.items || []).slice().sort(mapByTimeAsc);
    if (!items.length) { box.appendChild(el("div", "muted", "这条主线暂无可排序的条目。")); return box; }
    const list = el("ol", "item-list");
    for (const it of items) {
      const li = el("li", "item-row");
      li.appendChild(el("strong", null, `${it.at || "时间未知"} · ${it.cardKey ? it.cardKey + " · " : ""}${it.title || it.ref}`));
      li.appendChild(el("div", "muted", `记录于 ${it.recordedAt || "未知"}${it.status ? " · 状态 " + it.status : ""}`));
      li.appendChild(mapExpandButton(it));
      list.appendChild(li);
    }
    box.appendChild(list);
    return box;
  }

  function renderMapTree(th) {
    const box = el("div", "stack-list");
    box.appendChild(el("h3", null, "③ 分支与合流"));
    if (!th) { box.appendChild(el("div", "muted", "选择左侧一条问题主线。")); return box; }
    const rels = (th.relations || []).filter((r) => r.kind !== "unrelated");
    const incoming = new Map();
    for (const r of rels) {
      const to = String(r.toCard || r.toRef || "").toUpperCase();
      if (!to) continue;
      incoming.set(to, (incoming.get(to) || 0) + 1);
    }
    box.appendChild(el("div", "muted", "分支 = 同一判断按条件分开；合流 = 多条来源指向同一张卡。范围不明时只标未知，不替你判归属。"));
    box.appendChild(el("h4", null, `关系边（${rels.length}）`));
    if (!rels.length) box.appendChild(el("div", "muted", "这条主线还没有已记录的关系边。"));
    for (const r of rels) {
      const row = el("div", "item-row");
      row.appendChild(el("div", null, mapRelLabel(r) + (r.confirmed === true ? "" : "（未确认）")));
      if (r.condition) row.appendChild(el("div", "muted", "适用条件：" + r.condition));
      row.appendChild(el("div", "muted", r.scopeNote || r.evidenceSnippet || "范围未标注"));
      box.appendChild(row);
    }
    const forks = rels.filter((r) => MAP_EFFECT_KINDS.has(r.kind) && r.condition);
    box.appendChild(el("h4", null, `分叉（${forks.length}）`));
    if (!forks.length) box.appendChild(el("div", "muted", "没有按条件分叉的记录。"));
    for (const r of forks) box.appendChild(el("div", "muted", `${r.fromCard || r.fromRef} 按「${r.condition}」分出 → ${r.toCard || r.toRef}`));
    const merges = [...incoming.entries()].filter(([, n]) => n >= 2);
    box.appendChild(el("h4", null, `合流（${merges.length}）`));
    if (!merges.length) box.appendChild(el("div", "muted", "没有多条来源指向同一张卡的情况。"));
    for (const [key, n] of merges) box.appendChild(el("div", "muted", `${key} 收到 ${n} 条来源；先回查原始依据，仍不能判定才并列未决（M43）。`));
    return box;
  }

  function renderMapObject() {
    const box = el("div", "stack-list");
    box.appendChild(el("h3", null, "④ 以对象为中心"));
    const bar = el("div", "toolbar-row");
    const input = el("input", "fluent-input");
    input.type = "search";
    input.value = state.mapObjectQuery || "";
    input.placeholder = "输入对象、别称、卡号或一句原话…";
    input.setAttribute("aria-label", "对象或原话片段");
    input.oninput = (e) => { state.mapObjectQuery = e.target.value; };
    input.onkeydown = (e) => { if (e.key === "Enter") runConsoleMapObject(false); };
    bar.appendChild(input);
    bar.appendChild(mapActionButton("查周围相关", () => runConsoleMapObject(false)));
    bar.appendChild(mapActionButton("展开全部出现", () => runConsoleMapObject(true)));
    box.appendChild(bar);
    const res = state.mapObjectRes;
    if (!res) { box.appendChild(el("div", "muted", "输入对象后查周围直接相关的记忆；同一句原话的出现次数与时间范围一并给出。")); return box; }
    box.appendChild(renderMapQueryResult(res));
    const occ = state.mapOccRes;
    if (occ && occ.ok) {
      box.appendChild(el("h4", null, `出现过 ${occ.totalOccurrences} 次（独立证据 ${occ.independentCount} · 转存副本 ${occ.copyCount}）`));
      if (occ.timeRange) box.appendChild(el("div", "muted", `时间范围：${occ.timeRange.from} ~ ${occ.timeRange.to}`));
      if (occ.representative) {
        const rep = el("div", "surface-block");
        rep.appendChild(el("strong", null, `代表原文（${occ.representative.role}）`));
        rep.appendChild(el("div", null, occ.representative.text));
        rep.appendChild(mapExpandButton(occ.representative, "定位原文"));
        box.appendChild(rep);
      }
      for (const o of occ.occurrences || []) {
        const row = el("div", "item-row");
        row.appendChild(el("div", "muted", `[${o.at || "时间未知"}] ${o.role} · ${o.ref} L${o.line}`));
        row.appendChild(mapActionButton("定位", () => expandConsoleMapFile({ address: o.address, ref: o.ref, scope: o.scope, line: o.line })));
        box.appendChild(row);
      }
      if (occ.collapsed) box.appendChild(el("div", "muted", "已折叠重复出现；点「展开全部出现」按时间列全部并标转存与独立证据（M50/M72）。"));
    } else if (occ) {
      box.appendChild(el("div", "muted", "出现统计：" + (occ.reason || "该端未提供出现统计。")));
    }
    return box;
  }

  function renderMapDiff() {
    const box = el("div", "stack-list");
    box.appendChild(el("h3", null, "⑤ 两时点对比"));
    const bar = el("div", "toolbar-row");
    const from = el("input", "fluent-input");
    from.type = "date";
    from.value = state.mapDiffFrom || "";
    from.setAttribute("aria-label", "起（YYYY-MM-DD）");
    from.onchange = (e) => { state.mapDiffFrom = e.target.value; };
    const to = el("input", "fluent-input");
    to.type = "date";
    to.value = state.mapDiffTo || "";
    to.setAttribute("aria-label", "止（YYYY-MM-DD）");
    to.onchange = (e) => { state.mapDiffTo = e.target.value; };
    bar.appendChild(from);
    bar.appendChild(to);
    bar.appendChild(mapActionButton("对比", runConsoleMapDiff));
    bar.appendChild(el("span", "muted", state.mapSelectedThreadId ? "范围：当前主线" : "范围：全图"));
    box.appendChild(bar);
    const res = state.mapDiffRes;
    if (!res) { box.appendChild(el("div", "muted", "选两个日期，看这段时间内新增、撤销和纠正了什么。")); return box; }
    if (res.ok === false) { box.appendChild(el("div", "muted", res.reason || "对比失败。")); return box; }
    box.appendChild(el("div", "muted", `${res.fromDate} → ${res.toDate}${res.threadId ? " · 主线 " + res.threadId : " · 全图"}`));
    for (const [label, list] of [["新增", res.added], ["修订", res.revised], ["撤销/替代", res.revoked], ["纠正误记", res.errorCorrected]]) {
      box.appendChild(el("h4", null, `${label}（${(list || []).length}）`));
      if (!(list || []).length) { box.appendChild(el("div", "muted", "无")); continue; }
      for (const r of list) {
        const row = el("div", "item-row");
        row.appendChild(el("div", "muted", r.cardKey ? `${r.cardKey} · ${r.title || ""}${r.date ? " · " + r.date : ""}` : mapRelLabel(r)));
        if (r.address) row.appendChild(mapExpandButton(r));
        box.appendChild(row);
      }
    }
    for (const [label, list] of [["候选（未确认，不判已生效）", res.candidates], ["生效日未知（不静默当补记日期）", res.unknownEffectiveAt || res.unknownDate]]) {
      box.appendChild(el("h4", null, `${label}（${(list || []).length}）`));
      for (const r of list || []) box.appendChild(el("div", "muted", mapRelLabel(r)));
    }
    return box;
  }

  function renderMapSide() {
    const box = el("div", "stack-list");
    box.appendChild(el("h3", null, "⑥ 原文与归纳对照"));
    const grid = el("div", "map-side");
    const left = el("div", "map-side-col");
    left.appendChild(el("h4", null, "地图归纳"));
    const item = state.mapSideItem;
    if (item) {
      left.appendChild(el("strong", null, `${item.cardKey || item.ref || ""} · ${item.title || ""}`));
      if (item.why) left.appendChild(el("div", "muted", "依据：" + item.why));
      left.appendChild(el("div", null, item.excerpt || "弱候选不给整段原文，只给标题、理由和入口（M93）。"));
      const split = mapSplitRevisions(item);
      if (split.confirmed.length) left.appendChild(el("div", "muted", "已确证变更：" + split.confirmed.map(mapRelLabel).join("；")));
      if (split.candidates.length) left.appendChild(el("div", "muted", "候选（未确认）：" + split.candidates.map(mapRelLabel).join("；")));
    } else {
      left.appendChild(el("div", "muted", "在检索结果或主线条目上点「对照原文」，这里显示地图归纳。"));
    }
    const right = el("div", "map-side-col");
    right.appendChild(el("h4", null, "原文（按行定位）"));
    const ex = state.mapExpandState;
    if (ex && ex.ok) {
      right.appendChild(el("div", "muted", `${ex.ref || ""} L${ex.startLine || 1}–${ex.endLine || 1}${ex.versionChanged ? " · " + (ex.versionWarning || "原件版本已变化") : ""}`));
      const pre = el("pre", "mono-box", ex.text || "");
      right.appendChild(pre);
    } else {
      right.appendChild(el("div", "muted", ex?.reason || "尚未展开原文。"));
    }
    grid.appendChild(left);
    grid.appendChild(right);
    box.appendChild(grid);
    return box;
  }

  function renderMapOpinions() {
    const opEl = $("mapOpinionList");
    if (!opEl) return;
    opEl.innerHTML = "";
    if (!state.opinions.length) {
      opEl.innerHTML = `<div class="muted">当前项目暂无暂存意见。</div>`;
      return;
    }
    for (const o of state.opinions.slice().reverse()) {
      const row = document.createElement("div");
      row.className = "surface-block";
      row.innerHTML = `<div><strong>[${esc(o.status)}] ${esc(o.targetCard || o.targetRef || "项目整体")}</strong> <span class="muted">${esc(o.createdAt)} · 来源 ${esc(o.sourceSurface)}${o.targetVersion ? " · 版本 " + esc(o.targetVersion) : ""}</span></div><div style="margin:6px 0;">${esc(o.text)}</div>` +
        (o.selectedText ? `<div class="muted">选中原文：${esc(o.selectedText)}</div>` : "") +
        (o.contextSnippet && o.contextSnippet !== o.selectedText ? `<div class="muted">当时上下文：${esc(o.contextSnippet)}</div>` : "") +
        (o.returnLocation ? `<div class="muted">返回位置：${esc(o.returnLocation)}</div>` : "") +
        (o.resolution?.userReply ? `<div class="muted">澄清答复：${esc(o.resolution.userReply)}</div>` : "");
      const act = document.createElement("div");
      act.className = "btn-group";
      if (o.status === "open") {
        const reply = document.createElement("textarea");
        reply.className = "code-editor";
        reply.style.minHeight = "60px";
        reply.style.marginTop = "6px";
        reply.placeholder = "已问过并得到答复？写下答复再结束这条意见（保留问答，M65）";
        reply.value = state.mapReply?.[o.id] || "";
        reply.oninput = (e) => { state.mapReply = { ...(state.mapReply || {}), [o.id]: e.target.value }; };
        row.appendChild(reply);
        const bResolve = document.createElement("button");
        bResolve.className = "btn";
        bResolve.textContent = "记录答复并结束";
        bResolve.onclick = async () => {
          const userReply = (state.mapReply?.[o.id] || "").trim();
          if (!userReply) return showToast("先写下澄清答复", true);
          await api("/api/opinions", { method: "POST", body: { projectRoot: state.currentProject, op: "resolve", id: o.id, userReply } });
          state.mapReply = { ...(state.mapReply || {}), [o.id]: "" };
          loadMemoryMapTab();
        };
        act.appendChild(bResolve);
        const bDis = document.createElement("button");
        bDis.className = "btn";
        bDis.textContent = "标记忽略";
        bDis.onclick = async () => {
          await api("/api/opinions", { method: "POST", body: { projectRoot: state.currentProject, op: "dismiss", id: o.id } });
          loadMemoryMapTab();
        };
        act.appendChild(bDis);
      }
      const bDel = document.createElement("button");
      bDel.className = "btn";
      bDel.textContent = "删除";
      bDel.onclick = async () => {
        await api("/api/opinions", { method: "POST", body: { projectRoot: state.currentProject, op: "delete", id: o.id } });
        loadMemoryMapTab();
      };
      act.appendChild(bDel);
      row.appendChild(act);
      opEl.appendChild(row);
    }
  }

  async function runConsoleMapQuery() {
    if (!state.currentProject) return;
    const query = ($("mapQueryInput")?.value || "").trim();
    state.mapQueryText = query;
    if (!query) { state.mapQueryRes = null; renderMemoryMapTab(); return; }
    try {
      state.mapQueryRes = await api(`/api/map/query?${mapQ()}&query=${encodeURIComponent(query)}&limit=20`);
      renderMemoryMapTab();
    } catch (e) {
      showToast(`地图检索失败: ${e.message}`, true);
    }
  }

  async function runConsoleMapObject(expandAll) {
    if (!state.currentProject) return;
    const query = (state.mapObjectQuery || "").trim();
    if (!query) return showToast("先输入对象或原话片段", true);
    try {
      const [q, occ] = await Promise.all([
        api(`/api/map/query?${mapQ()}&query=${encodeURIComponent(query)}&limit=20`),
        api(`/api/map/occurrences?${mapQ()}&query=${encodeURIComponent(query)}&expandAll=${expandAll ? "true" : "false"}`).catch((e) => ({ ok: false, reason: e.message })),
      ]);
      state.mapObjectRes = q;
      state.mapOccRes = occ;
      renderMemoryMapTab();
    } catch (e) {
      showToast(`对象检索失败: ${e.message}`, true);
    }
  }

  async function runConsoleMapDiff() {
    if (!state.currentProject) return;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(state.mapDiffFrom || "") || !/^\d{4}-\d{2}-\d{2}$/.test(state.mapDiffTo || "")) {
      return showToast("对比需要两个 YYYY-MM-DD 日期", true);
    }
    try {
      const p = `${mapQ()}&fromDate=${encodeURIComponent(state.mapDiffFrom)}&toDate=${encodeURIComponent(state.mapDiffTo)}` +
        (state.mapSelectedThreadId ? `&threadId=${encodeURIComponent(state.mapSelectedThreadId)}` : "");
      state.mapDiffRes = await api(`/api/map/diff?${p}`);
      renderMemoryMapTab();
    } catch (e) {
      showToast(`时点对比失败: ${e.message}`, true);
    }
  }

  async function expandConsoleMapFile(opts = {}) {
    if (!state.currentProject) return;
    const p = new URLSearchParams({ projectRoot: state.currentProject });
    if (opts.address) p.set("address", opts.address);
    if (opts.ref) p.set("ref", opts.ref);
    if (opts.scope) p.set("scope", opts.scope);
    if (opts.version) p.set("version", opts.version);
    if (opts.line) p.set("line", String(opts.line));
    if (opts.startLine) p.set("startLine", String(opts.startLine));
    if (opts.endLine) p.set("endLine", String(opts.endLine));
    try {
      const r = await api(`/api/map/expand?${p.toString()}`);
      state.mapExpandState = r;
      if ($("mapExpandPre")) $("mapExpandPre").textContent = r.text || r.reason || "";
      if ($("btnMapExpandPrev")) $("btnMapExpandPrev").disabled = !r.prevPage;
      if ($("btnMapExpandNext")) $("btnMapExpandNext").disabled = !r.nextPage;
      if ($("mapExpandBox")) $("mapExpandBox").classList.remove("hidden");
      if (state.mapMode === "side") renderMemoryMapTab();
    } catch (e) {
      showToast(`展开原文失败: ${e.message}`, true);
    }
  }

  if ($("btnRefreshMap")) $("btnRefreshMap").onclick = loadMemoryMapTab;
  if ($("btnMapCuratePlan")) $("btnMapCuratePlan").onclick = async () => {
    if (!state.currentProject) return;
    try {
      const res = await api("/api/map/curate", { method: "POST", body: JSON.stringify({ projectRoot: state.currentProject, curateAction: "plan" }) });
      const pending = res.pendingCount ?? res.pending?.length ?? 0;
      const curated = res.curatedCount ?? 0;
      showToast(`整理评估：待核实 ${pending} 项 · 已整理 ${curated} 项（建议批大小 ${res.recommendedBatchSize || 15}）`);
    } catch (e) {
      showToast(`评估整理失败: ${e.message}`, true);
    }
  };
  if ($("btnMapRenderOffline")) $("btnMapRenderOffline").onclick = async () => {
    if (!state.currentProject) return;
    try {
      const res = await api("/api/map/curate", { method: "POST", body: JSON.stringify({ projectRoot: state.currentProject, curateAction: "render_offline" }) });
      showToast(res.ok ? `离线总图已刷新：${res.mapRel || "_memory-map/MAP.md"}（${res.threadPages?.length ?? 0} 条主线页）` : `刷新失败：${res.reason || ""}`, !res.ok);
      await loadMemoryMapTab();
    } catch (e) {
      showToast(`刷新离线总图失败: ${e.message}`, true);
    }
  };
  if ($("btnMapQuery")) $("btnMapQuery").onclick = runConsoleMapQuery;
  if ($("mapQueryInput")) $("mapQueryInput").onkeydown = (e) => { if (e.key === "Enter") runConsoleMapQuery(); };
  if ($("btnMapBack")) $("btnMapBack").onclick = popMapTrail;
  if ($("btnMapExpandClose")) $("btnMapExpandClose").onclick = () => { state.mapExpandState = null; $("mapExpandBox").classList.add("hidden"); if (state.mapMode === "side") renderMemoryMapTab(); };
  if ($("btnMapExpandPrev")) $("btnMapExpandPrev").onclick = () => {
    const p = state.mapExpandState?.prevPage;
    if (p) expandConsoleMapFile({ ref: p.ref, startLine: p.startLine, endLine: p.endLine });
  };
  if ($("btnMapExpandNext")) $("btnMapExpandNext").onclick = () => {
    const p = state.mapExpandState?.nextPage;
    if (p) expandConsoleMapFile({ ref: p.ref, startLine: p.startLine, endLine: p.endLine });
  };
  if ($("btnSubmitOpinion")) $("btnSubmitOpinion").onclick = async () => {
    if (!state.currentProject) return showToast("请先选择顶部项目", true);
    const text = $("opinionTextInput").value.trim();
    if (!text) return showToast("意见内容不能为空", true);
    try {
      const selectedText = String(window.getSelection?.() || "").trim();
      const side = state.mapSideItem;
      const ex = state.mapExpandState;
      await api("/api/opinions", {
        method: "POST",
        body: {
          projectRoot: state.currentProject,
          op: "add",
          text,
          targetCard: $("opinionTargetCardInput").value.trim() || side?.cardKey || null,
          targetRef: $("opinionTargetRefInput").value.trim() || side?.ref || null,
          selectedText: selectedText ? selectedText.slice(0, 600) : null,
          contextSnippet: (selectedText || side?.excerpt || ex?.text || "").slice(0, 600) || null,
          targetVersion: ex?.version || side?.version || null,
          page: "console:map:" + state.mapMode,
          returnLocation: state.mapSelectedThreadId ? "map/" + state.mapSelectedThreadId : "map",
          sourceSurface: "ledger-core-console",
        },
      });
      $("opinionTextInput").value = "";
      $("opinionTargetCardInput").value = "";
      $("opinionTargetRefInput").value = "";
      showToast("意见已暂存（与 DSH 插件页共用同一项目存储）");
      loadMemoryMapTab();
    } catch (e) {
      showToast(`提交失败: ${e.message}`, true);
    }
  };

  $("btnAdoptAll").onclick = async () => {
    const r = await api("/api/plugins/adopt", { method: "POST", body: { all: true } });
    showToast(`已自动纳管 ${r.newlyAdopted?.length || 0} 个本机插件`);
    await bootstrap();
  };

  $("btnMigrateV4").onclick = async () => {
    if (!state.currentProject) return;
    const dry = await api("/api/board/migrate", {
      method: "POST",
      body: { projectRoot: state.currentProject, op: "v4", dryRun: true },
    });
    openModal("V3 → V4 中立协议升级干跑预览（零目录搬家）", JSON.stringify(dry, null, 2), [
      { label: "取消", onClick: closeModal },
      {
        label: "确认执行升级",
        primary: true,
        onClick: async () => {
          const out = await api("/api/board/migrate", {
            method: "POST",
            body: { projectRoot: state.currentProject, op: "v4", dryRun: false },
          });
          closeModal();
          showToast(`升级成功！已重签 ${out.restampedCount || 0} 个指纹文件`);
          await bootstrap();
        },
      },
    ]);
  };

  document.querySelectorAll("#boardKindTabs .chip").forEach((c) => {
    c.onclick = () => {
      document.querySelectorAll("#boardKindTabs .chip").forEach((x) => x.classList.remove("active"));
      c.classList.add("active");
      state.boardKind = c.dataset.kind;
      loadBoardItems();
    };
  });
  $("boardSearchInput").oninput = () => loadBoardItems();
  $("btnPreviewItem").onclick = () => saveOrPreviewBoard(true);
  $("btnSaveItem").onclick = () => saveOrPreviewBoard(false);

  document.querySelectorAll("#historySubTabs .chip").forEach((c) => {
    c.onclick = () => {
      document.querySelectorAll("#historySubTabs .chip").forEach((x) => x.classList.remove("active"));
      c.classList.add("active");
      state.historyView = c.dataset.hview;
      loadHistoryView();
    };
  });
  $("btnQueryLogs").onclick = () => loadHistoryView();

  $("btnGrantPrincipleWindow").onclick = async () => {
    if (!state.currentProject) return;
    await api("/api/principles/grant", { method: "POST", body: { projectRoot: state.currentProject, minutes: 10 } });
    showToast("已开启 10 分钟原则限时授权窗口");
    await loadPrinciples();
  };

  $("btnRefreshAudit").onclick = loadAuditStream;
  $("auditPlatformFilter").onchange = loadAuditStream;
  $("auditOnlyBlocked").onchange = loadAuditStream;
  $("auditQueryInput").oninput = loadAuditStream;
  $("btnExportAuditCsv").onclick = () => {
    const p = $("auditPlatformFilter").value;
    const q = $("auditQueryInput").value.trim();
    const url = `/api/audit/export?platform=${encodeURIComponent(p)}&query=${encodeURIComponent(q)}`;
    window.open(url, "_blank", "noopener");
  };

  document.querySelectorAll("#settingsPageTabs .chip").forEach((c) => {
    c.onclick = () => {
      document.querySelectorAll("#settingsPageTabs .chip").forEach((x) => x.classList.remove("active"));
      c.classList.add("active");
      state.settingsPage = c.dataset.spage;
      renderSettingsTab();
    };
  });
  $("btnBackToPlatforms").onclick = () => switchTab("plugins");
  $("btnResetPlatformSettings").onclick = async () => {
    const p = state.settingsPlatform;
    await api("/api/settings/reset", { method: "POST", body: { platform: p } });
    showToast(`已将 ${state.platformProfiles[p]?.name || p} 恢复为 DSH 对齐默认值`);
    await loadPlatformSettingsView(p);
  };
  $("settingsSearchInput").oninput = renderSettingsTab;
  $("btnSaveSettings").onclick = saveAllSettings;
  $("btnBroadcastSettings").onclick = async () => {
    const p = state.settingsPlatform;
    await api("/api/settings/broadcast", { method: "POST", body: { platform: p } });
    showToast(`已推送设置变更至 ${state.platformProfiles[p]?.name || p} 的活跃对话`);
  };

  $("mirrorSelect").onchange = renderEcosystemTab;
  $("btnCheckUpdates").onclick = async () => {
    const mirror = $("mirrorSelect").value;
    $("updateCheckedMeta").textContent = "正在通过所选源检查最新版本...";
    try {
      const r = await api("/api/ecosystem/check-update", { method: "POST", body: { mirror } });
      state.updateCheck = r;
      $("updateCheckedMeta").textContent = `最近检查：${r.checkedAt} · 镜像源：${r.mirror.name}`;
      renderEcosystemTab();
      showToast("版本检查完成");
    } catch (e) {
      $("updateCheckedMeta").textContent = `检查失败：${e.message}`;
      showToast(e.message, true);
    }
  };

  $("btnCloseModal").onclick = closeModal;
  $("modalOverlay").onclick = (e) => { if (e.target.id === "modalOverlay") closeModal(); };

  applyTheme(state.theme);
  bootstrap();
})();
