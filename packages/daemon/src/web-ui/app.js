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

  async function loadMemoryMapTab() {
    if (!state.currentProject) return;
    try {
      const q = `projectRoot=${encodeURIComponent(state.currentProject)}`;
      const [ov, ops] = await Promise.all([api(`/api/map/overview?${q}`), api(`/api/opinions?${q}&status=all`)]);
      state.mapOverview = ov;
      state.opinions = ops.opinions || [];
      if (!state.mapSelectedThreadId && ov.threads?.length) state.mapSelectedThreadId = ov.threads[0].id;
      renderMemoryMapTab();
    } catch (e) {
      if ($("mapSummaryGrid")) $("mapSummaryGrid").innerHTML = `<div class="muted">暂无法加载大记忆地图：${esc(e.message)}</div>`;
    }
  }

  function renderMemoryMapTab() {
    const ov = state.mapOverview;
    if (!ov || !$("mapSummaryGrid")) return;
    $("mapSummaryGrid").innerHTML = `
      <div class="stat-card"><div class="stat-label">卡片总数</div><div class="stat-value">${esc(ov.counts?.cards || 0)}</div></div>
      <div class="stat-card"><div class="stat-label">问题演变主线</div><div class="stat-value">${esc(ov.counts?.threads || 0)}</div></div>
      <div class="stat-card"><div class="stat-label">已发现/证实关系</div><div class="stat-value">${esc(ov.counts?.relations || 0)}</div></div>
      <div class="stat-card"><div class="stat-label">待处理意见暂存</div><div class="stat-value">${esc(ov.counts?.openOpinions || 0)} / ${esc(ov.counts?.totalOpinions || 0)}</div></div>
    `;
    const activeEl = $("mapActiveWorkList");
    activeEl.innerHTML = (ov.activeWork || []).length
      ? ov.activeWork.map((w) => `<div class="item-row"><strong>[${esc(w.status)}]</strong> ${esc(w.cardKey ? w.cardKey + " " : "")}${esc(w.title)}</div>`).join("")
      : `<div class="muted">暂无推进中事项</div>`;

    const thEl = $("mapThreadList");
    thEl.innerHTML = "";
    for (const t of ov.threads || []) {
      const btn = document.createElement("button");
      btn.className = `item-row ${t.id === state.mapSelectedThreadId ? "active" : ""}`;
      btn.textContent = `${t.title} (${(t.items || []).length})`;
      btn.onclick = () => { state.mapSelectedThreadId = t.id; renderMemoryMapTab(); };
      thEl.appendChild(btn);
    }

    const curThread = (ov.threads || []).find((x) => x.id === state.mapSelectedThreadId);
    $("mapThreadDetailTitle").textContent = curThread ? `主线沿革：${curThread.title}` : "选择左侧问题主线查看沿革与关系";
    const bodyEl = $("mapThreadDetailBody");
    bodyEl.innerHTML = "";
    if (curThread) {
      for (const it of curThread.items || []) {
        const div = document.createElement("div");
        div.className = "item-row";
        div.innerHTML = `<span>${esc(it.cardKey ? it.cardKey + " · " : "")}${esc(it.title || it.ref)}</span>`;
        const b = document.createElement("button");
        b.className = "btn";
        b.textContent = "展开原文";
        b.onclick = () => expandConsoleMapFile(it.ref, 1, 60);
        div.appendChild(b);
        bodyEl.appendChild(div);
      }
      for (const r of curThread.relations || []) {
        const p = document.createElement("div");
        p.className = "muted";
        p.textContent = `· ${r.fromCard || r.fromRef} —[${r.kind}/${r.source}]→ ${r.toCard || r.toRef}：${r.scopeNote || r.evidenceSnippet || ""}`;
        bodyEl.appendChild(p);
      }
    }

    const opEl = $("mapOpinionList");
    opEl.innerHTML = "";
    if (!state.opinions.length) {
      opEl.innerHTML = `<div class="muted">当前项目暂无暂存意见。</div>`;
    } else {
      for (const o of state.opinions.slice().reverse()) {
        const row = document.createElement("div");
        row.className = "surface-block";
        row.innerHTML = `<div><strong>[${esc(o.status)}] ${esc(o.targetCard || o.targetRef || "项目整体")}</strong> <span class="muted">${esc(o.createdAt)} · 来源 ${esc(o.sourceSurface)}</span></div><div style="margin:6px 0;">${esc(o.text)}</div>`;
        const act = document.createElement("div");
        act.className = "btn-group";
        if (o.status === "open") {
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
  }

  async function expandConsoleMapFile(ref, startLine, endLine) {
    if (!state.currentProject || !ref) return;
    try {
      const r = await api(`/api/map/expand?projectRoot=${encodeURIComponent(state.currentProject)}&ref=${encodeURIComponent(ref)}&startLine=${startLine}&endLine=${endLine}`);
      state.mapExpandState = r;
      $("mapExpandPre").textContent = r.text || r.reason || "";
      $("btnMapExpandPrev").disabled = !r.prevPage;
      $("btnMapExpandNext").disabled = !r.nextPage;
      $("mapExpandBox").classList.remove("hidden");
    } catch (e) {
      showToast(`展开原文失败: ${e.message}`, true);
    }
  }

  if ($("btnRefreshMap")) $("btnRefreshMap").onclick = loadMemoryMapTab;
  if ($("btnMapExpandClose")) $("btnMapExpandClose").onclick = () => $("mapExpandBox").classList.add("hidden");
  if ($("btnMapExpandPrev")) $("btnMapExpandPrev").onclick = () => {
    const p = state.mapExpandState?.prevPage;
    if (p) expandConsoleMapFile(p.ref, p.startLine, p.endLine);
  };
  if ($("btnMapExpandNext")) $("btnMapExpandNext").onclick = () => {
    const p = state.mapExpandState?.nextPage;
    if (p) expandConsoleMapFile(p.ref, p.startLine, p.endLine);
  };
  if ($("btnSubmitOpinion")) $("btnSubmitOpinion").onclick = async () => {
    if (!state.currentProject) return showToast("请先选择顶部项目", true);
    const text = $("opinionTextInput").value.trim();
    if (!text) return showToast("意见内容不能为空", true);
    try {
      await api("/api/opinions", {
        method: "POST",
        body: {
          projectRoot: state.currentProject,
          op: "add",
          text,
          targetCard: $("opinionTargetCardInput").value.trim() || null,
          targetRef: $("opinionTargetRefInput").value.trim() || null,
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
