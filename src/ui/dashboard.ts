/**
 * The dashboard, as one string so the Worker can serve it without a bundler or
 * an asset binding. It talks to `/api/*` and stores the Owner's bearer token in
 * `localStorage`; nothing else leaves the page.
 */
export const DASHBOARD_HTML = String.raw`<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Pisen</title>
<style>
  :root { color-scheme: dark; --bg:#111214; --panel:#191b1f; --line:#2a2d33; --ink:#e8e6e3; --dim:#8b8f98; --accent:#c9a227; --bad:#e2645a; }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--ink); font:14px/1.6 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }
  header { display:flex; align-items:center; gap:16px; padding:14px 20px; border-bottom:1px solid var(--line); position:sticky; top:0; background:var(--bg); z-index:2; }
  h1 { font-size:15px; margin:0; letter-spacing:.14em; text-transform:uppercase; }
  .pill { border:1px solid var(--line); border-radius:999px; padding:2px 10px; color:var(--dim); font-size:12px; }
  .pill.bad { color:var(--bad); border-color:var(--bad); }
  .grow { flex:1; }
  main { display:grid; grid-template-columns: 1fr 340px; gap:20px; padding:20px; max-width:1180px; margin:0 auto; }
  @media (max-width: 900px) { main { grid-template-columns: 1fr; } }
  section { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:14px; }
  h2 { font-size:12px; letter-spacing:.12em; text-transform:uppercase; color:var(--dim); margin:0 0 10px; }
  #feed { display:flex; flex-direction:column; gap:10px; max-height:62vh; overflow:auto; }
  .line { border-left:2px solid var(--line); padding-left:10px; }
  .line.owner { border-color:var(--accent); }
  .line.pisen { border-color:#5b8def; }
  .line.tool { border-color:#3f7f5f; color:var(--dim); font-family:ui-monospace, monospace; font-size:12px; white-space:pre-wrap; }
  .line.system { border-color:#6b5b95; color:var(--dim); }
  .meta { color:var(--dim); font-size:11px; }
  button { background:#22252b; color:var(--ink); border:1px solid var(--line); border-radius:7px; padding:6px 11px; cursor:pointer; font-size:13px; }
  button:hover { border-color:#3a3e46; }
  button.ok { border-color:#3f7f5f; color:#9fe0bb; }
  button.no { border-color:#7f3f3f; color:#f0a8a3; }
  textarea, input { width:100%; background:#141619; color:var(--ink); border:1px solid var(--line); border-radius:7px; padding:8px; font:inherit; }
  .row { display:flex; gap:8px; align-items:center; margin-top:8px; flex-wrap:wrap; }
  .compose { margin-top:0; margin-bottom:14px; }
  .compose-actions { margin-bottom:14px; }
  .pending { border:1px dashed #5a4b1a; border-radius:8px; padding:10px; margin-bottom:10px; }
  .task { border:1px solid var(--line); border-radius:8px; padding:9px; margin-bottom:8px; }
  .task .title { font-weight:600; }
  .task .row { margin-top:6px; }
  label.check { display:inline-flex; gap:6px; align-items:center; color:var(--dim); font-size:12px; }
  label.check input { width:auto; }
  code { font-family:ui-monospace, monospace; font-size:12px; color:#cfd3da; word-break:break-all; }
</style>
</head>
<body>
<header>
  <h1>Pisen</h1>
  <span id="halted" class="pill">—</span>
  <span id="busy" class="pill">—</span>
  <span id="usage" class="pill">—</span>
  <span id="kpi-open" class="pill">未完了 —</span>
  <span id="kpi-stale" class="pill">滞留 —</span>
  <span id="kpi-review" class="pill">確認待ち —</span>
  <span id="kpi-mail" class="pill">未返信 —</span>
  <span class="grow"></span>
  <button id="halt">停止</button>
  <button id="resume">再開</button>
</header>
<main>
  <section>
    <h2>会話</h2>
    <div class="row compose">
      <textarea id="say" rows="2" placeholder="Pisen への指示（例: この下書きを送って）"></textarea>
    </div>
    <div class="row">
      <label class="check"><input type="checkbox" id="task-as" /> タスクとして依頼</label>
    </div>
    <div class="row compose-actions">
      <button data-motion="digest">ダイジェスト</button>
      <button data-motion="sweep">フォローアップ</button>
      <button data-motion="briefing">ブリーフィング</button>
      <button data-motion="dreaming">Dreaming</button>
      <button id="send" class="ok">送信</button>
    </div>
    <div id="feed"></div>
  </section>
  <aside>
    <section>
      <h2>承認待ち</h2>
      <div id="pending"><span class="meta">なし</span></div>
    </section>
    <section style="margin-top:20px">
      <h2>未完了タスク</h2>
      <div id="tasks"><span class="meta">なし</span></div>
    </section>
    <section style="margin-top:20px">
      <h2>監視サイト</h2>
      <div id="watches"><span class="meta">なし</span></div>
      <div class="row">
        <button id="check-watches">今すぐ確認</button>
      </div>
    </section>
    <section style="margin-top:20px">
      <h2>トークン</h2>
      <input id="token" placeholder="PISEN_TOKEN（任意）" />
      <div class="meta" style="margin-top:6px">設定した場合、全 API に Bearer で送られます。</div>
    </section>
  </aside>
</main>
<script>
(function () {
  const tokenInput = document.getElementById("token");
  tokenInput.value = localStorage.getItem("pisen.token") || "";
  tokenInput.addEventListener("change", function () {
    localStorage.setItem("pisen.token", tokenInput.value.trim());
  });

  function headers(extra) {
    const h = Object.assign({}, extra || {});
    const token = localStorage.getItem("pisen.token");
    if (token) h["authorization"] = "Bearer " + token;
    return h;
  }
  async function post(path, body) {
    const response = await fetch(path, {
      method: "POST",
      headers: headers({ "content-type": "application/json" }),
      body: JSON.stringify(body || {})
    });
    if (!response.ok) throw new Error(path + " -> " + response.status);
    return response;
  }
  function esc(text) {
    return String(text).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function when(at) {
    if (!at) return "";
    return new Date(at).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
  }
  function whenFull(at) {
    if (!at) return "未確認";
    return new Date(at).toLocaleString("ja-JP", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  }
  function fail(error) {
    document.getElementById("busy").textContent = "失敗: " + error.message;
  }

  async function refresh() {
    // Do not spend five API requests every few seconds while the tab is hidden.
    if (document.hidden) return;
    try {
      const status = await (await fetch("/api/status", { headers: headers() })).json();
      const halted = document.getElementById("halted");
      halted.textContent = status.halted ? "停止中" : "稼働";
      halted.className = "pill" + (status.halted ? " bad" : "");
      const busyPill = document.getElementById("busy");
      if (status.busy) {
        busyPill.textContent = "実行中";
      } else if (status.queued) {
        busyPill.textContent = "待機（" + status.queued + "件待ち）";
      } else if (status.failure) {
        busyPill.textContent = "前回失敗: " + status.failure.reason;
      } else {
        busyPill.textContent = "待機";
      }
      busyPill.className = "pill" + (status.failure && !status.busy ? " bad" : "");
      const usage = status.usage || {};
      document.getElementById("usage").textContent = (usage.totalTokens || 0).toLocaleString() + " tokens";

      const pending = await (await fetch("/api/pending", { headers: headers() })).json();
      const box = document.getElementById("pending");
      if (!pending.pending || pending.pending.length === 0) {
        box.innerHTML = '<span class="meta">なし</span>';
      } else {
        box.innerHTML = pending.pending.map(function (item) {
          return '<div class="pending"><div><strong>' + esc(item.tool) + "</strong></div>" +
            '<div><code>' + esc(JSON.stringify(item.arguments)) + "</code></div>" +
            '<div class="row"><button class="ok" data-approve="' + esc(item.taskId) + '">承認</button>' +
            '<button class="no" data-deny="' + esc(item.taskId) + '">拒否</button></div></div>';
        }).join("");
      }

      const watches = await (await fetch("/api/watches", { headers: headers() })).json();
      const watchBox = document.getElementById("watches");
      if (!watches.watches || watches.watches.length === 0) {
        watchBox.innerHTML = '<span class="meta">なし</span>';
      } else {
        watchBox.innerHTML = watches.watches.map(function (entry) {
          const state = entry.enabled ? "" : "（停止中）";
          const error = entry.lastError ? '<div class="meta" style="color:var(--bad)">エラー: ' + esc(entry.lastError) + "</div>" : "";
          return '<div class="pending"><div><strong>' + esc(entry.name) + state + "</strong></div>" +
            '<div><code>' + esc(entry.url) + "</code></div>" +
            '<div class="meta">' + esc(entry.intervalMinutes) + "分ごと / 最終確認: " + esc(whenFull(entry.lastCheckedAt)) + "</div>" + error + "</div>";
        }).join("");
      }

      const tasks = await (await fetch("/api/tasks", { headers: headers() })).json();
      const taskKpi = tasks.kpi || {};
      document.getElementById("kpi-open").textContent = "未完了 " + (taskKpi.openTasks || 0);
      document.getElementById("kpi-stale").textContent = "滞留 " + (taskKpi.staleTasks || 0);
      document.getElementById("kpi-stale").className = "pill" + (taskKpi.staleTasks ? " bad" : "");
      document.getElementById("kpi-review").textContent = "確認待ち " + (taskKpi.readyForReviewTasks || 0);
      const latestKpi = (tasks.kpiHistory || []).slice(-1)[0] || {};
      document.getElementById("kpi-mail").textContent = "未返信 " + (typeof latestKpi.unansweredThreads === "number" ? latestKpi.unansweredThreads : "—");
      const activeTasks = (tasks.tasks || []).filter(function (task) {
        return task.status === "open" || task.status === "waiting" || task.status === "ready_for_review";
      });
      const taskBox = document.getElementById("tasks");
      if (activeTasks.length === 0) {
        taskBox.innerHTML = '<span class="meta">なし</span>';
      } else {
        taskBox.innerHTML = activeTasks.map(function (task) {
          const due = task.dueAt !== undefined ? " / 期限: " + esc(new Date(task.dueAt).toLocaleString("ja-JP")) : "";
          const note = task.lastProgressNote ? '<div class="meta">' + esc(task.lastProgressNote) + "</div>" : "";
          return '<div class="task"><div class="title">[' + esc(task.id) + "] " + esc(task.title) + '</div>' +
            '<div class="meta">status: ' + esc(task.status) + " / source: " + esc(task.source) + due + '</div>' + note +
            '<div class="row"><button class="ok" data-task-done="' + esc(task.id) + '">完了</button>' +
            '<button class="no" data-task-open="' + esc(task.id) + '">差し戻し</button></div></div>';
        }).join("");
      }

      const transcript = await (await fetch("/api/transcript", { headers: headers() })).json();
      const feed = document.getElementById("feed");
      // Twitter-like order: newest entry at the top, lines within an entry keep their order.
      // Follow new arrivals only while the reader is near the top; otherwise anchor the
      // first visible line so prepended entries do not shift the reader's place.
      const nearTop = feed.scrollTop <= 32;
      const previousTop = feed.scrollTop;
      const feedTop = feed.getBoundingClientRect().top;
      let anchor = null;
      if (!nearTop) {
        const visible = Array.prototype.find.call(feed.querySelectorAll(".line"), function (el) {
          return el.getBoundingClientRect().bottom > feedTop;
        });
        if (visible) anchor = { key: visible.dataset.line, offset: visible.getBoundingClientRect().top - feedTop };
      }
      const groups = [];
      (transcript.lines || []).forEach(function (line) {
        const last = groups[groups.length - 1];
        if (last && last.id === line.id) {
          last.lines.push(line);
        } else {
          groups.push({ id: line.id, lines: [line] });
        }
      });
      groups.reverse();
      feed.innerHTML = groups.map(function (group) {
        return group.lines.map(function (line, lineIndex) {
          const key = esc(group.id + ":" + lineIndex);
          return '<div class="line ' + esc(line.role) + '" data-line="' + key + '"><div class="meta">' + esc(line.kind) + " " + when(line.at) + "</div>" + esc(line.text) + "</div>";
        }).join("");
      }).join("");
      if (nearTop) {
        feed.scrollTop = 0;
      } else if (anchor) {
        const target = Array.prototype.find.call(feed.querySelectorAll(".line"), function (el) {
          return el.dataset.line === anchor.key;
        });
        if (target) {
          feed.scrollTop += (target.getBoundingClientRect().top - feedTop) - anchor.offset;
        } else {
          feed.scrollTop = previousTop;
        }
      } else {
        feed.scrollTop = previousTop;
      }
    } catch (error) {
      document.getElementById("busy").textContent = "接続できません";
    }
  }

  document.addEventListener("click", function (event) {
    const target = event.target;
    if (target.dataset.approve) {
      post("/api/approve", { taskId: target.dataset.approve, allow: true }).then(refresh).catch(fail);
    }
    if (target.dataset.deny) {
      post("/api/approve", { taskId: target.dataset.deny, allow: false }).then(refresh).catch(fail);
    }
    if (target.dataset.motion) {
      post("/api/motion", { motion: target.dataset.motion }).then(refresh).catch(fail);
    }
    if (target.dataset.taskDone) {
      post("/api/tasks/status", { taskId: target.dataset.taskDone, status: "done" }).then(refresh).catch(fail);
    }
    if (target.dataset.taskOpen) {
      post("/api/tasks/status", { taskId: target.dataset.taskOpen, status: "open", note: "オーナーが差し戻し" }).then(refresh).catch(fail);
    }
  });

  document.getElementById("send").addEventListener("click", function () {
    const text = document.getElementById("say").value.trim();
    if (!text) return;
    const asTask = document.getElementById("task-as").checked;
    post("/api/say", { text: text, steer: true, asTask: asTask })
      .then(function () {
        document.getElementById("say").value = "";
        document.getElementById("task-as").checked = false;
        refresh();
      })
      .catch(fail);
  });
  document.getElementById("check-watches").addEventListener("click", function () {
    post("/api/watches/check", { force: true }).then(refresh).catch(fail);
  });
  document.getElementById("halt").addEventListener("click", function () {
    post("/api/halt", { reason: "ダッシュボードから停止" }).then(refresh).catch(fail);
  });
  document.getElementById("resume").addEventListener("click", function () {
    post("/api/resume", {}).then(refresh).catch(fail);
  });

  refresh();
  setInterval(refresh, 10000);
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) refresh();
  });
})();
</script>
</body>
</html>`;
