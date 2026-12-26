/* GPUWorks Edge · 算力盒子运营台 前端（零依赖） */
(function () {
  "use strict";

  var S = null;            // 服务端状态快照
  var role = "provider";   // provider | tenant
  var tenantId = "t_qm";
  var busy = false;        // 弹窗/动画期间暂停轮询
  var timer = null;

  var view = document.getElementById("view");
  var modal = document.getElementById("modal");
  var modalSteps = document.getElementById("modalSteps");
  var modalTitle = document.getElementById("modalTitle");
  var modalKicker = document.getElementById("modalKicker");
  var modalOk = document.getElementById("modalOk");
  var clockEl = document.getElementById("clock");

  var MODEL_LABEL = { "qwen3-32b": "Qwen3-32B", "glm-4.5-air": "GLM-4.5-Air" };
  var MODE_LABEL = {
    exclusive: "独占", shared_standby: "共享 · 待命中",
    shared_serving: "共享 · 承载中", draining: "召回 · 排空中"
  };

  /* ---------------- 工具 ---------------- */
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function money(x) { return "¥" + Number(x || 0).toFixed(2); }
  function fmtAmt(x) {
    x = Math.abs(Number(x || 0));
    return x > 0 && x < 0.01 ? x.toFixed(3) : x.toFixed(2);
  }
  function signed(x) {
    var n = Number(x || 0);
    return (n >= 0 ? "+" : "−") + "¥" + Math.abs(n).toFixed(2);
  }
  function fmtTok(n) {
    n = Number(n || 0);
    if (n >= 1e6) return (n / 1e6).toFixed(2) + "M";
    if (n >= 1e3) return (n / 1e3).toFixed(1) + "k";
    return String(Math.round(n));
  }
  function fmtInt(n) { return Number(n || 0).toLocaleString("en-US"); }
  function fmtTime(ts) {
    var d = new Date(ts * 1000);
    function p(x) { return (x < 10 ? "0" : "") + x; }
    return p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
  }
  function modelLabel(k) { return MODEL_LABEL[k] || k; }

  function api(path, body) {
    var opt = { method: body === undefined ? "GET" : "POST", headers: {} };
    if (body !== undefined) {
      opt.headers["Content-Type"] = "application/json";
      opt.body = JSON.stringify(body);
    }
    return fetch(path, opt).then(function (r) { return r.json(); });
  }

  var toastTimer = null;
  function toast(msg) {
    var old = document.querySelector(".toast");
    if (old) old.remove();
    var el = document.createElement("div");
    el.className = "toast";
    el.textContent = msg;
    document.body.appendChild(el);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.remove(); }, 2600);
  }

  /* ---------------- 弹窗：步骤动效 ---------------- */
  function runSteps(kicker, title, steps) {
    return new Promise(function (resolve) {
      busy = true;
      modalKicker.textContent = kicker || "";
      modalTitle.textContent = title || "";
      modalSteps.innerHTML = "";
      modalOk.classList.remove("show");
      modal.hidden = false;
      var i = 0;
      function next() {
        if (i >= steps.length) {
          modalOk.classList.add("show");
          var done = false;
          function finish() {
            if (done) return; done = true;
            modal.hidden = true;
            modalOk.removeEventListener("click", finish);
            busy = false;
            resolve();
          }
          modalOk.addEventListener("click", finish);
          setTimeout(finish, 1600);
          return;
        }
        var st = steps[i++];
        var li = document.createElement("li");
        li.innerHTML =
          '<span class="ic"><span class="spin"></span>' +
          '<svg width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 6.2 5 8.6 9.5 3.6"/></svg></span>' +
          '<span><span class="st-l">' + esc(st.label) + '</span><div class="st-d">' + esc(st.detail || "") + "</div></span>";
        modalSteps.appendChild(li);
        setTimeout(function () { li.classList.add("ok"); next(); }, 420);
      }
      next();
    });
  }

  /* ---------------- 状态刷新 ---------------- */
  function pull() {
    return api("/api/state").then(function (s) { S = s; render(); });
  }
  function poll() {
    if (busy || !S) return;
    api("/api/tick", {}).then(function () { return pull(); }).catch(function () {});
  }

  /* ---------------- 渲染：服务商视角 ---------------- */
  function chip(mode) {
    return '<span class="chip ' + mode + '"><i></i>' + esc(MODE_LABEL[mode] || mode) + "</span>";
  }

  function renderProvider() {
    var boxes = S.boxes, cap = S.cap, models = S.models;
    var myModelCount = models.filter(function (m) { return m.boxes.length > 0; }).length;
    var servingModels = models.filter(function (m) { return m.boxes.length > 0; }).map(function (m) { return m.label; }).join(" · ") || "—";

    var kpis =
      '<section class="kpis">' +
        kpi("接入盒子", boxes.length, "台", "", S.tenants.length + " 家租户 · 资产归租户所有") +
        kpi("池内可调度", cap.serving + cap.standby, "台", "teal", "承载中 " + cap.serving + " · 待命中 " + cap.standby) +
        kpi("在池模型", myModelCount, "/ " + models.length, "", servingModels) +
        kpi("今日推理", fmtTok(S.pool.tokens), "tokens", "", "共 " + fmtInt(S.pool.requests_total) + " 次请求") +
        kpi("今日平台收入", "¥" + Number(S.pool.revenue).toFixed(2), "", "", "按 token 计费 · 实时累计") +
      "</section>";

    // 容量构成
    var segs = "";
    if (cap.serving) segs += '<i class="seg-serving" style="--g:' + cap.serving + '"></i>';
    if (cap.standby) segs += '<i class="seg-standby" style="--g:' + cap.standby + '"></i>';
    if (cap.draining) segs += '<i class="seg-draining" style="--g:' + cap.draining + '"></i>';
    if (cap.exclusive) segs += '<i class="seg-exclusive" style="--g:' + cap.exclusive + '"></i>';

    var legend =
      '<div class="caplegend">' +
        '<span><i class="sw serving"></i>共享 · 承载中 <b>' + cap.serving + "</b></span>" +
        '<span><i class="sw standby"></i>共享 · 待命中 <b>' + cap.standby + "</b></span>" +
        '<span><i class="sw draining"></i>召回排空中 <b>' + cap.draining + "</b></span>" +
        '<span><i class="sw exclusive"></i>独占（池外，不可调度） <b>' + cap.exclusive + "</b></span>" +
      "</div>";

    var tiles = models.map(function (m) {
      var bchips = m.boxes.length
        ? m.boxes.map(function (id) { return '<span class="mbox">' + esc(id) + "</span>"; }).join("")
        : '<span class="mbox idle">暂无承载盒子 · 等待调度</span>';
      return (
        '<div class="model">' +
          '<div class="model-top"><span class="model-name">' + esc(m.label) + "</span>" +
          '<span class="model-price">¥' + m.price + " / 百万 tokens</span></div>" +
          '<div class="model-boxes">' + bchips + "</div>" +
          '<div class="model-stats">' +
            "<div><div class=\"ms-k\">今日 tokens</div><div class=\"ms-v\">" + fmtTok(m.tokens) + "</div></div>" +
            "<div><div class=\"ms-k\">今日收入</div><div class=\"ms-v\">¥" + Number(m.revenue).toFixed(2) + "</div></div>" +
            "<div><div class=\"ms-k\">承载盒子</div><div class=\"ms-v\">" + m.boxes.length + "</div></div>" +
          "</div>" +
        "</div>"
      );
    }).join("");

    var poolCard =
      '<div class="card">' +
        '<div class="sec-head">' +
          '<h2 class="sec-title">统一推理池</h2>' +
          '<span class="sec-sub">所有共享中的盒子 → 服务商对外推理容量</span>' +
        "</div>" +
        '<div class="capbar">' + segs + "</div>" +
        legend +
        '<div class="models">' + tiles + "</div>" +
        '<div class="flowbar">' +
          '<span>共享盒子仅在「承载任务」的时段按有效卡时计贡献；待命不计；召回中断的任务不计费。</span>' +
          '<span class="grow"></span>' +
          '<button type="button" class="btn sm ' + (S.config.auto_flow ? "ghost" : "primary") + '" data-act="toggleflow">自动流量：' + (S.config.auto_flow ? "开" : "关") + "</button>" +
          '<button type="button" class="btn sm primary" data-act="newreq">发起 20 次推理</button>' +
        "</div>" +
      "</div>";

    // 请求流水
    var reqRows = S.requests.slice(0, 9).map(function (r) {
      return (
        '<div class="feed-row">' +
          '<span class="tm">' + fmtTime(r.ts) + "</span>" +
          '<span class="tx">' + esc(r.model_label) + " · " + esc(r.box_id) + " · " + fmtInt(r.tokens) + " tok ← " + esc(r.consumer_name) + "</span>" +
          '<span class="am neg">¥' + Number(r.amount).toFixed(3) + "</span>" +
        "</div>"
      );
    }).join("") || '<div class="feed-empty">暂无请求。打开自动流量，或点「发起 20 次推理」。</div>';

    var reqCard =
      '<div class="card">' +
        '<div class="sec-head"><h2 class="sec-title">推理流水</h2><span class="sec-sub">最近 ' + S.requests.length + " 条</span></div>" +
        '<div class="feed">' + reqRows + "</div>" +
      "</div>";

    // 接入盒子表
    var boxRows = boxes.map(function (b) {
      var poolCell;
      if (b.mode === "exclusive") {
        poolCell = b.private_model
          ? '<span style="color:var(--ink-3)">租户私有（平台不可见）</span>'
          : '<span style="color:var(--ink-3)">—</span>';
      } else if (b.mode === "shared_standby") {
        poolCell = '<span style="color:var(--ink-3)">等待调度</span>';
      } else if (b.mode === "draining") {
        poolCell = esc(modelLabel(b.pool_model)) + ' <span style="color:var(--ink-3)">· 排空 ' + b.drain_left + "s</span>";
      } else {
        poolCell = esc(modelLabel(b.pool_model));
      }
      return (
        "<tr>" +
          '<td><span class="bid">' + esc(b.name) + "</span></td>" +
          '<td><span class="tname">' + esc(b.tenant_name) + "</span></td>" +
          '<td class="hware">' + esc(b.site) + "</td>" +
          '<td class="hware">' + esc(b.gpus + "× " + b.gpu) + ' <span style="color:var(--ink-3)">' + esc(b.vram) + "</span></td>" +
          "<td>" + chip(b.mode) + "</td>" +
          '<td class="hware">' + poolCell + "</td>" +
          '<td class="num">' + fmtTok(b.today_tokens) + "</td>" +
          '<td class="num">' + Number(b.total_card_hours).toFixed(2) + "</td>" +
        "</tr>"
      );
    }).join("");

    var boxCard =
      '<div class="card">' +
        '<div class="sec-head"><h2 class="sec-title">接入盒子</h2><span class="sec-sub">全部 ' + boxes.length + ' 台 · 服务商只读：模式切换权在租户手里，平台不能动「独占」的盒子</span></div>' +
        '<div class="tbl-wrap"><table class="tbl">' +
          "<thead><tr><th>盒子</th><th>归属租户</th><th>站点</th><th>算力</th><th>模式</th><th>池内模型</th><th class=\"num\">今日 tokens</th><th class=\"num\">累计贡献 卡时</th></tr></thead>" +
          "<tbody>" + boxRows + "</tbody>" +
        "</table></div>" +
      "</div>";

    // 计量台账（按租户）
    var sumRows = S.summary.map(function (s) {
      var tb = boxes.filter(function (b) { return b.tenant_id === s.tenant_id; });
      var ex = tb.filter(function (b) { return b.mode === "exclusive"; }).length;
      var sh = tb.length - ex;
      return (
        "<tr>" +
          '<td><span class="tname">' + esc(s.tenant_name) + '</span></td>' +
          '<td class="hware">' + tb.length + ' 台 <span style="color:var(--ink-3)">（独占 ' + ex + " · 共享 " + sh + "）</span></td>" +
          '<td class="num">' + s.card_hours.toFixed(2) + "</td>" +
          '<td class="num pos">' + signed(s.credit) + "</td>" +
          '<td class="num">' + fmtTok(s.consume_tokens) + ' <span style="color:var(--ink-3)">' + money(s.consume) + "</span></td>" +
          '<td class="num ' + (s.net >= 0 ? "pos" : "neg") + '">' + signed(s.net) + "</td>" +
        "</tr>"
      );
    }).join("");

    var totCr = S.summary.reduce(function (a, x) { return a + x.credit; }, 0);
    var totCn = S.summary.reduce(function (a, x) { return a + x.consume; }, 0);
    var totCh = S.summary.reduce(function (a, x) { return a + x.card_hours; }, 0);
    var totTok = S.summary.reduce(function (a, x) { return a + x.consume_tokens; }, 0);

    var ledgerCard =
      '<div class="card">' +
        '<div class="sec-head"><h2 class="sec-title">计量台账 · 按租户</h2><span class="sec-sub">双向记账：共享贡献抵扣 ↔ 池内推理消费</span></div>' +
        '<div class="tbl-wrap"><table class="tbl">' +
          "<thead><tr><th>租户</th><th>盒子</th><th class=\"num\">累计贡献 卡时</th><th class=\"num\">抵扣额度</th><th class=\"num\">推理消费</th><th class=\"num\">净额</th></tr></thead>" +
          "<tbody>" + sumRows + "</tbody>" +
          "<tfoot><tr><td colspan=\"2\">合计</td><td class=\"num\">" + totCh.toFixed(2) + "</td><td class=\"num pos\">" + signed(totCr) + "</td><td class=\"num\">" + fmtTok(totTok) + " " + money(totCn) + "</td><td class=\"num\">" + signed(totCr - totCn) + "</td></tr></tfoot>" +
        "</table></div>" +
        '<div class="settle-note" style="margin-top:10px">净额 = 共享贡献抵扣 − 推理池消费。为正 → 结余可结转下期；为负 → 租户应结算的推理费。平台收入 = 直客收入 + 租户消费，抵扣是给租户的返还。</div>' +
      "</div>";

    // 事件
    var evs = S.events.slice(0, 10).map(function (e) {
      return (
        '<div class="ev-row">' +
          '<span class="tm">' + fmtTime(e.ts) + "</span>" +
          '<span class="tag ' + esc(e.level) + '">' + tagName(e.level) + "</span>" +
          '<span class="tx">' + esc(e.text) + "</span>" +
        "</div>"
      );
    }).join("");
    var evCard =
      '<div class="card">' +
        '<div class="sec-head"><h2 class="sec-title">平台事件</h2><span class="sec-sub">调度 · 召回 · 租户操作</span></div>' +
        '<div>' + (evs || '<div class="feed-empty">暂无事件</div>') + "</div>" +
      "</div>";

    view.innerHTML =
      '<div class="stack">' + kpis +
        '<div class="grid-main">' + poolCard + reqCard + "</div>" +
        boxCard + ledgerCard + evCard +
      "</div>";
  }

  function tagName(level) {
    return { pool: "调度", recall: "召回", tenant: "租户", info: "平台" }[level] || "平台";
  }

  function kpi(label, value, unit, cls, sub) {
    return (
      '<div class="kpi">' +
        '<div class="k-label">' + esc(label) + "</div>" +
        '<div class="k-value ' + (cls || "") + '">' + esc(value) + (unit ? "<small>" + esc(unit) + "</small>" : "") + "</div>" +
        '<div class="k-sub">' + esc(sub) + "</div>" +
      "</div>"
    );
  }

  /* ---------------- 渲染：租户视角 ---------------- */
  function renderTenant() {
    var t = S.tenants.filter(function (x) { return x.id === tenantId; })[0] || S.tenants[0];
    var boxes = S.boxes.filter(function (b) { return b.tenant_id === t.id; });
    var sum = S.summary.filter(function (x) { return x.tenant_id === t.id; })[0] || { card_hours: 0, credit: 0, consume: 0, net: 0, consume_tokens: 0 };

    var nEx = boxes.filter(function (b) { return b.mode === "exclusive"; }).length;
    var nSh = boxes.filter(function (b) { return b.mode !== "exclusive"; }).length;

    var tbar =
      '<div class="tbar">' +
        '<span class="lbl">当前租户身份</span>' +
        S.tenants.map(function (x) {
          return '<button type="button" class="tchip ' + (x.id === t.id ? "active" : "") + '" data-tenant="' + x.id + '">' + esc(x.name) + "</button>";
        }).join("") +
        '<span class="rule">' +
          "空闲判定 <b>手动</b>（租户点击后才共享） · 共享期间运行 <b>仅服务商指定模型</b> · 私有模型 <b>数据不出盒</b>" +
        "</span>" +
      "</div>";

    var kpis =
      '<section class="kpis">' +
        kpi("我的盒子", boxes.length, "台", "", "只显示归属本租户的资产") +
        kpi("独占中", nEx, "台", "amber", "本地私有模型 · 平台不可调度") +
        kpi("共享中", nSh, "台", "teal", "承载 " + boxes.filter(function (b) { return b.mode === "shared_serving"; }).length + " · 待命 " + boxes.filter(function (b) { return b.mode === "shared_standby"; }).length) +
        kpi("累计共享贡献", sum.card_hours.toFixed(2), "卡时", "teal", "1 卡时 = ¥4.00 抵扣") +
        kpi("本期推理消费", "¥" + sum.consume.toFixed(2), "", "", fmtTok(sum.consume_tokens) + " tokens") +
      "</section>";

    var cards = boxes.map(renderBoxCard).join("");

    var ledgerRows = S.ledger.filter(function (l) { return l.tenant_id === t.id; }).slice(0, 12).map(function (l) {
      var pos = l.kind === "credit";
      return (
        '<div class="feed-row">' +
          '<span class="tm">' + fmtTime(l.ts) + "</span>" +
          '<span class="tx" title="' + esc(l.note) + '">' + esc(l.note) + "</span>" +
          '<span class="am ' + (pos ? "pos" : "neg") + '">' + (pos ? "+" : "−") + "¥" + fmtAmt(l.amount) + "</span>" +
        "</div>"
      );
    }).join("") || '<div class="feed-empty">还没有账目。开放一台盒子的共享，或调用一次推理池。</div>';

    var settle =
      '<div class="card">' +
        '<div class="sec-head"><h2 class="sec-title">本期结算</h2><span class="sec-sub">' + esc(t.name) + "</span></div>" +
        '<div class="settle-row"><span class="lbl">共享贡献抵扣 <span class="sub">' + sum.card_hours.toFixed(2) + " 卡时 × ¥4.00</span></span><span class=\"val\" style=\"color:var(--teal)\">+" + signed(sum.credit).replace("+", "") + "</span></div>" +
        '<div class="settle-row"><span class="lbl">推理池消费 <span class="sub">' + fmtTok(sum.consume_tokens) + " tokens</span></span><span class=\"val\">−" + money(sum.consume) + "</span></div>" +
        '<div class="settle-net"><span class="nl">' + (sum.net >= 0 ? "结余（结转下期）" : "本期应付") + '</span><span class="nv ' + (sum.net >= 0 ? "pos" : "neg") + '">' + (sum.net >= 0 ? "" : "−") + money(Math.abs(sum.net)) + "</span></div>" +
        '<div class="settle-note">净额 = 共享贡献抵扣 − 推理池消费。共享越多、抵扣越多；贡献来自「承载中」的有效卡时，待命时段不计。</div>' +
      "</div>";

    var ledgerCard =
      '<div class="card">' +
        '<div class="sec-head"><h2 class="sec-title">我的账本流水</h2><span class="sec-sub">贡献计「卡时」· 消费计「tokens」</span></div>' +
        '<div class="feed">' + ledgerRows + "</div>" +
      "</div>";

    view.innerHTML =
      '<div class="stack">' + tbar + kpis +
        '<div class="grid-main">' +
          '<div class="stack">' + cards + "</div>" +
          '<div class="stack">' + settle + ledgerCard + "</div>" +
        "</div>" +
      "</div>";
  }

  function lockSvg() {
    return '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"><rect x="2.2" y="5.4" width="7.6" height="5.2" rx="1.2"/><path d="M4 5.4V4a2 2 0 0 1 4 0v1.4"/></svg>';
  }

  function renderBoxCard(b) {
    var head =
      '<div class="bc-head">' +
        '<span class="bc-id">' + esc(b.name) + "</span>" +
        '<span class="bc-site">' + esc(b.site) + " · " + esc(b.gpus + "× " + b.gpu + " " + b.vram) + "</span>" +
        "</div>";

    var stateCls = "", stateHtml = "", desc = "", extra = "", actions = "", meta = "";

    if (b.mode === "exclusive") {
      stateCls = "exclusive";
      stateHtml = b.private_model ? "独占 · 本地私有模型" : "独占 · 空置";
      desc = b.private_model
        ? "这台盒子只服务你自己。私有模型权重与请求数据都留在盒内，服务商既看不到、也调度不了它。"
        : "尚未部署模型。你可以部署本地私有模型，或者直接开放共享，空闲算力换抵扣额度。";
      extra = b.private_model ? '<div class="bc-priv">' + lockSvg() + "<span>私有模型 · " + esc(b.private_model) + "</span></div>" : "";
      if (b.private_model) {
        actions = '<button type="button" class="btn amber" data-act="share" data-box="' + esc(b.id) + '">开放共享</button>';
      } else {
        actions =
          '<button type="button" class="btn primary" data-act="deploy" data-box="' + esc(b.id) + '">部署私有模型</button>' +
          '<button type="button" class="btn amber" data-act="share" data-box="' + esc(b.id) + '">开放共享</button>';
      }
    } else if (b.mode === "shared_standby") {
      stateCls = "shared_standby";
      stateHtml = "共享 · 待命中";
      desc = "已加入服务商算力池，等待调度器分配模型。待命时段不计卡时，随时可以召回。";
      actions = '<button type="button" class="btn" data-act="recall" data-box="' + esc(b.id) + '">召回 · 独占</button>';
    } else if (b.mode === "shared_serving") {
      stateCls = "shared_serving";
      stateHtml = "共享 · 承载 " + modelLabel(b.pool_model);
      desc = "正在承载服务商池内模型 " + modelLabel(b.pool_model) + "，按有效卡时累计抵扣。随时可召回：停止接新请求、排空在途任务后收回盒子。";
      actions = '<button type="button" class="btn" data-act="recall" data-box="' + esc(b.id) + '">召回 · 独占</button>';
    } else {
      stateCls = "draining";
      stateHtml = "召回过渡 · 排空在途请求";
      desc = "已停止接收新请求，剩余 " + Number(b.drain_left).toFixed(1) + " 秒排空（演示压缩，正式默认 5 分钟）。未完成请求迁移到池内其他节点，不计费。";
      var total = S.consts.drain_seconds || 5;
      var pct = Math.max(0, Math.min(100, (b.drain_left / total) * 100));
      extra = '<div class="drainbar"><i style="width:' + pct.toFixed(0) + '%"></i></div>';
      actions = '<button type="button" class="btn" data-act="finalize" data-box="' + esc(b.id) + '">立即完成排空</button>';
    }

    meta =
      '<div class="bc-meta">' +
        "<span>本盒累计贡献 <b>" + Number(b.total_card_hours).toFixed(2) + " 卡时</b></span>" +
        "<span>今日承载 <b>" + fmtTok(b.today_tokens) + " tokens</b></span>" +
        "<span>模式 <b>" + esc(MODE_LABEL[b.mode]) + "</b></span>" +
      "</div>";

    return (
      '<div class="boxcard st-' + stateCls + '">' + head +
        '<div class="bc-body">' +
          '<div class="bc-info">' +
            '<div class="bc-state">' + esc(stateHtml) + "</div>" +
            '<div class="bc-desc">' + esc(desc) + "</div>" +
            extra + meta +
          "</div>" +
          '<div class="bc-actions">' + actions + "</div>" +
        "</div>" +
      "</div>"
    );
  }

  /* ---------------- 渲染入口 ---------------- */
  function render() {
    if (!S) return;
    clockEl.textContent = fmtTime(S.now);
    document.querySelectorAll("#roleTabs button").forEach(function (b) {
      b.classList.toggle("active", b.dataset.role === role);
    });
    if (role === "provider") renderProvider(); else renderTenant();
  }

  /* ---------------- 事件 ---------------- */
  document.getElementById("roleTabs").addEventListener("click", function (e) {
    var b = e.target.closest("button[data-role]");
    if (!b || b.dataset.role === role) return;
    role = b.dataset.role;
    location.hash = role === "provider" ? "#provider" : "#tenant/" + tenantId;
    render();
  });

  document.getElementById("resetBtn").addEventListener("click", function () {
    if (!window.confirm("重置演示数据？所有模式、账本、流水会回到初始状态。")) return;
    busy = true;
    api("/api/reset", {}).then(function () { busy = false; return pull(); }).then(function () { toast("演示已重置"); });
  });

  view.addEventListener("click", function (e) {
    var tc = e.target.closest("[data-tenant]");
    if (tc) { tenantId = tc.dataset.tenant; location.hash = "#tenant/" + tenantId; render(); return; }

    var b = e.target.closest("[data-act]");
    if (!b || busy) return;
    var act = b.dataset.act, box = b.dataset.box, t = tenantId;

    if (act === "share") {
      busy = true;
      api("/api/boxes/" + box + "/share", { tenant: t }).then(function (r) {
        if (!r.ok) { busy = false; toast(r.error || "操作失败"); return null; }
        return runSteps("开放共享 · " + box, "把盒子加入服务商算力池", r.steps).then(function () { return pull(); });
      }).catch(function () { busy = false; toast("请求失败"); });
      return;
    }
    if (act === "recall") {
      busy = true;
      api("/api/boxes/" + box + "/recall", { tenant: t }).then(function (r) {
        if (!r.ok) { busy = false; toast(r.error || "操作失败"); return null; }
        return runSteps("召回 · " + box, "收回盒子自用", r.steps).then(function () { return pull(); });
      }).catch(function () { busy = false; toast("请求失败"); });
      return;
    }
    if (act === "finalize") {
      busy = true;
      api("/api/boxes/" + box + "/finalize", { tenant: t }).then(function () { busy = false; return pull(); });
      return;
    }
    if (act === "deploy") {
      busy = true;
      api("/api/boxes/" + box + "/deploy-private", { tenant: t }).then(function (r) {
        if (!r.ok) { busy = false; toast(r.error || "操作失败"); return null; }
        return runSteps("部署私有模型 · " + box, "本地私有模型，数据不出盒", r.steps).then(function () { return pull(); });
      }).catch(function () { busy = false; toast("请求失败"); });
      return;
    }
    if (act === "newreq") {
      api("/api/pool/requests", { n: 20 }).then(function (r) {
        if (!r.ok) toast(r.error || "暂无承载中的盒子"); else toast("已发起 20 次推理请求");
        return pull();
      });
      return;
    }
    if (act === "toggleflow") {
      api("/api/config", { auto_flow: !S.config.auto_flow }).then(function () { return pull(); });
      return;
    }
  });

  /* ---------------- 启动 ---------------- */
  (function initFromHash() {
    var m = /^#(provider|tenant)(?:\/([a-z_]+))?/.exec(location.hash || "");
    if (m) { role = m[1]; if (m[2]) tenantId = m[2]; }
  })();

  pull().then(function () {
    timer = setInterval(poll, 2000);
  });
})();
