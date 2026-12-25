// Python脚本挂机面板 v2.4 — 项目文件夹式（高亮代码块编辑器 / 仅 .py 过滤 / 可折叠区域）
const bridge = window.AstrBotPluginView || window.AstrBotPluginPage;
await bridge.ready();

// ---------- 状态 ----------
let projects = [];
let baseDir = null;               // 默认目录 data/plugin_data/<插件名>
let active = "home";              // 'home' | project id
let currentFile = null;           // 项目内相对路径
const fileStates = {};            // `${pid}|${rel}` -> {code, dirty}
const fileCounts = {};            // pid -> N（文件树缓存计数）
const fileLists = {};             // pid -> {files, truncated}（供「仅 .py」切换时重绘）
const folds = {};                 // `${pid}|${dir}` -> true(收起)
const logOffsets = {};            // pid -> cursor
let logsBusy = false;
let pyOnly = true;                // 仅显示可执行的 .py（默认勾选，状态存插件配置）
let pyPrefLoaded = false;         // 服务端偏好只回填一次，避免轮询覆盖手动切换
const MAX_DOM = 2000;

const $ = (id) => document.getElementById(id);
const esc = (s) => s; // 用 textContent 渲染，无需转义

function toast(msg, kind = "ok") {
  const el = $("toast");
  el.textContent = msg;
  el.className = "show " + kind;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.className = ""; }, 2600);
}

function askConfirm(msg) {
  return new Promise((resolve) => {
    $("modalMsg").textContent = msg;
    $("modalMask").style.display = "flex";
    const done = (v) => { $("modalMask").style.display = "none"; resolve(v); };
    $("modalYes").onclick = () => done(true);
    $("modalNo").onclick = () => done(false);
  });
}

async function apiPost(path, body) {
  const res = await bridge.apiPost(path, body);
  if (res && res.ok === false) { toast(res.message || "操作失败", "err"); throw new Error(res.message); }
  return res;
}

function fmtTime(t) {
  const d = new Date(t * 1000), p = (n) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const projById = (id) => projects.find((p) => p.id === id);
const st = () => fileStates[`${active}|${currentFile}`];
const IMG_EXT = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico"];
const extOf = (rel) => (rel.split(".").pop() || "").toLowerCase();
const iconOf = (rel) => {
  const e = extOf(rel);
  if (e === "py") return "🐍";
  if (IMG_EXT.includes(e)) return "🖼";
  if (["json", "yaml", "yml", "toml", "ini", "conf", "env", "lock"].includes(e)) return "⚙️";
  if (["md", "txt", "log", "csv", "html", "htm", "js", "ts", "css", "xml", "bat", "sh", "ps1"].includes(e)) return "📄";
  return "📦";
};
const fmtSize = (n) => n >= 1024 * 1024 ? (n / 1048576).toFixed(2) + " MB" : (n / 1024).toFixed(1) + " KB";

// ---------- 代码高亮（纯前端离线实现，不依赖 CDN） ----------
const HL_MAX = 120000;            // 超过此长度的文本不做高亮，仅带行号纯文本展示
let edFolded = false, conFolded = false;
let hlKey = "", hlCode = null;    // 高亮缓存，避免轮询/逐字重复渲染
let paintTimer = 0;

const LANG_MAP = {
  py: "python", pyw: "python", pyi: "python",
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript",
  ts: "typescript", tsx: "typescript",
  json: "json", json5: "json",
  yaml: "yaml", yml: "yaml", toml: "toml", ini: "ini", cfg: "ini", conf: "ini",
  env: "ini", properties: "ini", lock: "text",
  md: "markdown", markdown: "markdown",
  html: "html", htm: "html", vue: "html", xml: "xml", svg: "xml",
  css: "css", scss: "css", less: "css",
  sh: "shell", bash: "shell", zsh: "shell",
  bat: "bat", cmd: "bat",
  ps1: "powershell", psm1: "powershell",
  sql: "sql", go: "go", java: "java", c: "c", h: "c", cpp: "cpp", hpp: "cpp",
  cs: "csharp", php: "php", rb: "ruby", lua: "lua", rs: "rust", kt: "kotlin", swift: "swift"
};

function langOf(rel) {
  const name = ((rel || "").split("/").pop() || "").toLowerCase();
  if (!name) return "text";
  if (name.startsWith(".env")) return "ini";
  if (name === "dockerfile") return "shell";
  if (name === "makefile") return "shell";
  const e = name.includes(".") ? name.split(".").pop() : "";
  return LANG_MAP[e] || "text";
}

function escHtml(s) {
  return String(s).replace(/[&<>]/g, (c) => c === "&" ? "&amp;" : c === "<" ? "&lt;" : "&gt;");
}

const KW_PY = "and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case";
const KW_JS = "await async break case catch class const continue debugger default delete do else export extends finally for function if import in instanceof let new of return static super switch this throw try typeof var void while with yield";
const KW_TS = KW_JS + " interface type enum implements readonly public private protected abstract namespace declare as satisfies keyof infer is asserts";
const KW_GO = "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var";
const KW_JAVA = "abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static super switch synchronized this throw throws transient try void volatile while var record";
const KW_C = "auto break case char const continue default do double else enum extern float for goto if inline int long register return short signed sizeof static struct switch typedef union unsigned void volatile while";
const KW_CS = "abstract as base bool break byte case catch char checked class const continue decimal default delegate do double else enum event explicit extern false finally fixed float for foreach goto if implicit in int interface internal is lock long namespace new null object operator out override params private protected public readonly ref return sbyte sealed short sizeof stackalloc static string struct switch this throw true try typeof uint ulong unchecked unsafe ushort using virtual void volatile while var async await";
const KW_SH = "if then else elif fi for while until do done case esac function in return local export readonly declare unset shift exit set trap source alias echo cd test";
const KW_BAT = "if else exist not defined goto call set setlocal endlocal for in do echo pause exit start cd pushd popd shift";
const KW_PS = "begin break catch class continue data define do dynamicparam else elseif end enum exit filter finally for foreach from function if in param process return switch throw trap try until using var while";
const KW_SQL = "select from where insert into values update set delete create table drop alter add column primary key foreign references join left right inner outer on group by order having limit offset union all distinct as and or not null is like between exists case when then else end index view database default";
const KW_RB = "begin break case class def do else elsif end ensure for if in module next nil not or raise rescue return self super then unless until when while yield require attr_accessor";
const KW_LUA = "and break do else elseif end false for function goto if in local nil not or repeat return then true until while";
const KW_PHP = "abstract and array as break callable case catch class clone const continue declare default do echo else elseif empty endfor endforeach endif endswitch endwhile eval exit extends final finally fn for foreach function global goto if implements include interface isset list match namespace new or print private protected public require return static switch throw trait try unset use var while yield";
const KW_RUST = "as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self static struct super trait true type unsafe use where while";

const cLike = (kw) => ({ line: ["//"], blocks: [["/*", "*/"]], strs: ['"', "'"], kw });
const SPEC = {
  python: { line: ["#"], blocks: [["\"\"\"", "\"\"\""], ["'''", "'''"]], strs: ['"', "'"], kw: KW_PY },
  javascript: { line: ["//"], blocks: [["/*", "*/"]], strs: ["`", '"', "'"], multi: ["`"], kw: KW_JS },
  typescript: { line: ["//"], blocks: [["/*", "*/"]], strs: ["`", '"', "'"], multi: ["`"], kw: KW_TS },
  json: { line: [], strs: ['"'], kw: "true false null", keys: true },
  yaml: { line: ["#"], strs: ['"', "'"], kw: "true false null yes no on off", keys: true },
  ini: { line: ["#", ";"], strs: ['"', "'"], keys: true },
  toml: { line: ["#"], strs: ['"', "'"], blocks: [["\"\"\"", "\"\"\""], ["'''", "'''"]], keys: true },
  css: { line: [], blocks: [["/*", "*/"]], strs: ['"', "'"] },
  shell: { line: ["#"], strs: ['"', "'"], kw: KW_SH },
  bat: { line: ["::"], strs: ['"'], kw: KW_BAT },
  powershell: { line: ["#"], blocks: [["<#", "#>"]], strs: ['"', "'"], kw: KW_PS },
  sql: { line: ["--"], blocks: [["/*", "*/"]], strs: ["'", '"'], kw: KW_SQL },
  go: cLike(KW_GO), java: cLike(KW_JAVA), c: cLike(KW_C), cpp: cLike(KW_C),
  csharp: cLike(KW_CS), ruby: { line: ["#"], strs: ['"', "'"], kw: KW_RB },
  lua: { line: ["--"], blocks: [["--[[", "]]"]], strs: ['"', "'"], kw: KW_LUA },
  php: { line: ["//", "#"], blocks: [["/*", "*/"]], strs: ['"', "'"], kw: KW_PHP },
  rust: cLike(KW_RUST), kotlin: cLike(KW_JAVA), swift: cLike(KW_JAVA),
  text: { line: [], strs: [] }
};

function tokGeneric(code, spec) {
  const out = [];
  const n = code.length;
  const kw = new Set((spec.kw || "").split(/\s+/).filter(Boolean));
  const push = (c, t) => { if (t) out.push([c, t]); };
  const lits = /^(true|false|null|None|True|False|undefined|nil)$/;
  let i = 0;
  while (i < n) {
    // 配置类：行首 key / [section]
    if (spec.keys && (i === 0 || code[i - 1] === "\n")) {
      if (code[i] === "[") {
        const j2 = code.indexOf("]", i);
        if (j2 > 0 && j2 - i < 120) { push("tk-key", code.slice(i, j2 + 1)); i = j2 + 1; continue; }
      }
      const m = /^([ \t-]*)([A-Za-z_$][\w.$-]*)([ \t]*[:=])/.exec(code.slice(i, i + 256));
      if (m) { push("tk-txt", m[1]); push("tk-key", m[2]); push("tk-op", m[3]); i += m[0].length; continue; }
    }
    // 块注释
    let hit = null;
    for (const blk of spec.blocks || []) { if (code.startsWith(blk[0], i)) { hit = blk; break; } }
    if (hit) {
      const j2 = code.indexOf(hit[1], i + hit[0].length);
      const end = j2 < 0 ? n : j2 + hit[1].length;
      push("tk-com", code.slice(i, end)); i = end; continue;
    }
    // 行注释
    let lc = null;
    for (const t of spec.line || []) { if (code.startsWith(t, i)) { lc = t; break; } }
    if (lc !== null) {
      let j2 = code.indexOf("\n", i); if (j2 < 0) j2 = n;
      push("tk-com", code.slice(i, j2)); i = j2; continue;
    }
    // 字符串
    let sd = null;
    for (const s of spec.strs || []) { if (code.startsWith(s, i)) { sd = s; break; } }
    if (sd) {
      const multi = sd.length >= 3 || (spec.multi || []).includes(sd);
      let j2 = i + sd.length;
      while (j2 < n) {
        if (code[j2] === "\\" && spec.esc !== false) { j2 += 2; continue; }
        if (code.startsWith(sd, j2)) { j2 += sd.length; break; }
        if (!multi && code[j2] === "\n") break;
        j2++;
      }
      j2 = Math.min(j2, n);
      let k = j2; while (k < n && (code[k] === " " || code[k] === "\t")) k++;
      push(spec.keys && code[k] === ":" ? "tk-key" : "tk-str", code.slice(i, j2)); i = j2; continue;
    }
    const c = code[i];
    // 数字
    if (c >= "0" && c <= "9") {
      const m = /^(0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)/.exec(code.slice(i, i + 48));
      if (m) { push("tk-num", m[0]); i += m[0].length; continue; }
    }
    // 标识符 / 关键字 / 函数名
    if (/[A-Za-z_$]/.test(c)) {
      const m = /^[A-Za-z_$][\w$]*/.exec(code.slice(i, i + 256));
      const w = m[0];
      let k = i + w.length;
      while (k < n && (code[k] === " " || code[k] === "\t")) k++;
      if (kw.has(w)) push("tk-kw", w);
      else if (lits.test(w)) push("tk-num", w);
      else if (code[k] === "(") push("tk-fn", w);
      else push("tk-txt", w);
      i += w.length; continue;
    }
    // 运算符
    if ("=+-*/<>!&|%^~:".includes(c)) { push("tk-op", c); i++; continue; }
    // 其它普通字符（空格、换行、括号、中文…）
    let j2 = i + 1;
    while (j2 < n && !/[A-Za-z0-9_$\"'`\/#<>=+\-*!&|%^~:]/.test(code[j2])) j2++;
    push("tk-txt", code.slice(i, j2)); i = j2;
  }
  return out;
}

function tokMarkup(code) {
  const out = [];
  const n = code.length;
  const push = (c, t) => { if (t) out.push([c, t]); };
  const blank = (s) => (/^\s*$/.test(s) ? "tk-txt" : "tk-txt");
  let i = 0;
  while (i < n) {
    if (code.startsWith("<!--", i)) {
      let j = code.indexOf("-->", i + 4); j = j < 0 ? n : j + 3;
      push("tk-com", code.slice(i, j)); i = j; continue;
    }
    if (code[i] === "<") {
      let j = i + 1;
      while (j < n && !/[\s>\/]/.test(code[j])) j++;
      push("tk-tag", code.slice(i, j));
      while (j < n && code[j] !== ">") {
        if (code[j] === '"' || code[j] === "'") {
          const q = code[j]; let k = code.indexOf(q, j + 1); k = k < 0 ? n : k + 1;
          push("tk-str", code.slice(j, k)); j = k; continue;
        }
        const m = /^[^\s=>\/]+/.exec(code.slice(j, j + 120));
        if (m) { push("tk-attr", m[0]); j += m[0].length; continue; }
        push(blank(code[j]), code[j]); j++;
      }
      if (j < n) { push("tk-tag", ">"); j++; }
      i = j; continue;
    }
    let j = code.indexOf("<", i); if (j < 0) j = n;
    push("tk-txt", code.slice(i, j)); i = j;
  }
  return out;
}

function tokMarkdown(code) {
  const out = [];
  const lines = code.split("\n");
  let fence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i], t = line.trim();
    if (/^(```|~~~)/.test(t)) {
      out.push(["tk-com", line]); fence = !fence;
    } else if (fence) {
      out.push(["tk-str", line]);
    } else if (/^#{1,6}\s/.test(t)) {
      out.push(["tk-h", line]);
    } else if (/^>/.test(t)) {
      out.push(["tk-com", line]);
    } else if (/^([-*+]|\d+\.)\s/.test(t)) {
      const m = /^(\s*)([-*+]|\d+\.)(\s+)/.exec(line);
      out.push(["tk-txt", m[1]]); out.push(["tk-kw", m[2]]); out.push(["tk-txt", line.slice(m[0].length)]);
    } else {
      out.push(["tk-txt", line]);
    }
    if (i < lines.length - 1) out.push(["tk-txt", "\n"]);
  }
  return out;
}

function renderLines(tokens, numbered = true) {
  const lines = [[]];
  for (const pair of tokens) {
    const parts = String(pair[1]).split("\n");
    for (let k = 0; k < parts.length; k++) {
      if (k > 0) lines.push([]);
      if (parts[k]) lines[lines.length - 1].push([pair[0], parts[k]]);
    }
  }
  let out = "";
  for (let i = 0; i < lines.length; i++) {
    let h = "";
    for (const pair of lines[i]) {
      h += pair[0] === "tk-txt" ? escHtml(pair[1]) : `<span class="${pair[0]}">${escHtml(pair[1])}</span>`;
    }
    out += `<div class="cl">${numbered ? `<span class="ln">${i + 1}</span>` : ""}${h}</div>`;
  }
  return out;
}

function plainLines(code, numbered = true) {
  const lines = code.split("\n");
  let out = "";
  for (let i = 0; i < lines.length; i++) {
    out += `<div class="cl">${numbered ? `<span class="ln">${i + 1}</span>` : ""}${escHtml(lines[i])}</div>`;
  }
  return out;
}

function highlightCode(code, lang, numbered = true) {
  if (lang === "html" || lang === "xml") return renderLines(tokMarkup(code), numbered);
  if (lang === "markdown") return renderLines(tokMarkdown(code), numbered);
  return renderLines(tokGeneric(code, SPEC[lang] || SPEC.text), numbered);
}

// 代码编辑器：高亮层跟随透明输入层滚动
function syncScroll() {
  const t = $("edCode");
  if (!t) return;
  const p = $("edPreview"), g = $("edGutter");
  p.scrollTop = t.scrollTop;
  p.scrollLeft = t.scrollLeft;
  g.scrollTop = t.scrollTop;
}

function paintEditor() {
  const s = st();
  if (!s || s.type !== "text") return;
  const code = s.code, lang = langOf(currentFile);
  const key = `${active}|${currentFile}|${lang}`;
  if (key === hlKey && code === hlCode) return;
  hlKey = key; hlCode = code;
  $("edPreview").innerHTML = code.length > HL_MAX ? plainLines(code, false) : highlightCode(code, lang, false);
  const n = code.split("\n").length;
  let gutter = "";
  for (let i = 1; i <= n; i++) gutter += `<span>${i}</span>`;
  $("edGutter").innerHTML = gutter;
  const h = Math.round(n * 19.4 + 30);
  $("edWrap").style.height = Math.max(300, Math.min(Math.round(window.innerHeight * 0.6), h)) + "px";
  syncScroll();
}

function schedulePaint() {
  clearTimeout(paintTimer);
  paintTimer = setTimeout(paintEditor, 40);
}

function applyFold() {
  $("edBody").style.display = edFolded ? "none" : "";
  $("conBody").style.display = conFolded ? "none" : "";
  $("btnCollapseEd").classList.toggle("collapsed", edFolded);
  $("btnCollapseCon").classList.toggle("collapsed", conFolded);
}

// ---------- 侧栏 ----------
function renderTabs() {
  const list = $("tabList");
  list.innerHTML = "";
  const q = $("searchBox").value.trim().toLowerCase();
  const mk = (key, avatar, name, sub, running, isHome) => {
    const el = document.createElement("div");
    el.className = "tab" + (isHome ? " home" : "") + (active === key ? " active" : "");
    const av = document.createElement("div");
    av.className = "avatar"; av.textContent = avatar;
    const meta = document.createElement("div"); meta.className = "meta";
    const t1 = document.createElement("div"); t1.className = "tname"; t1.textContent = name;
    const t2 = document.createElement("div"); t2.className = "tsub"; t2.textContent = sub;
    meta.appendChild(t1); meta.appendChild(t2);
    el.appendChild(av); el.appendChild(meta);
    if (!isHome) {
      const dot = document.createElement("span");
      dot.className = "dot" + (running ? " on" : "");
      el.appendChild(dot);
    }
    el.onclick = () => switchTab(key);
    list.appendChild(el);
  };
  mk("home", "🏠", "首页", "添加项目文件夹 / 使用说明", 0, true);
  for (const p of projects) {
    if (q && !p.name.toLowerCase().includes(q) && !p.path.toLowerCase().includes(q)) continue;
    const n = p.status ? p.status.running : 0;
    const sub = !p.valid ? "⚠ 路径失效" : n ? `运行 ${n} 个脚本` : `${fileCounts[p.id] ?? "-"} 个${pyOnly ? "脚本" : "文件"} · 空闲`;
    mk(p.id, "📁", p.name, sub, n, false);
  }
}

function switchTab(key) {
  if (active === key) return;
  active = key;
  const isHome = key === "home";
  $("homeView").style.display = isHome ? "" : "none";
  $("projView").style.display = isHome ? "none" : "";
  if (!isHome) {
    currentFile = null;
    $("console").innerHTML = "";
    logOffsets[key] = 0;
    renderProjectHead();
    renderEditor();
    loadFiles(key);
    pollLogs(key, true);
  }
  renderTabs();
  renderProjTable();
}

// ---------- 首页 ----------
function renderProjTable() {
  const tb = $("projTable");
  tb.innerHTML = "";
  $("projEmpty").style.display = projects.length ? "none" : "";
  for (const p of projects) {
    const tr = document.createElement("tr");
    const td = (html) => { const c = document.createElement("td"); c.textContent = html; tr.appendChild(c); return c; };
    td(p.name);
    td(p.path);
    const tdS = td("");
    const pill = document.createElement("span");
    const n = p.status ? p.status.running : 0;
    pill.className = "pill" + (n ? " on" : "") + (p.valid ? "" : " bad");
    pill.textContent = !p.valid ? "路径失效" : n ? `运行 ${n}` : "空闲";
    tdS.appendChild(pill);
    const tdO = document.createElement("td");
    const mkB = (t, cls, fn) => { const b = document.createElement("button"); b.className = "btn small " + cls; b.textContent = t; b.onclick = fn; tdO.appendChild(b); };
    mkB("打开", "secondary", () => switchTab(p.id));
    mkB("删除", "danger", async () => {
      if (!await askConfirm(`删除项目「${p.name}」登记？运行中的脚本会被停止，你的文件夹和文件不会被删除。`)) return;
      try {
        await apiPost("projects/delete", { id: p.id });
        if (active === p.id) switchTab("home");
        toast("已删除（文件保留）");
        await refresh();
      } catch {}
    });
    tr.appendChild(tdO);
    tb.appendChild(tr);
  }
}

$("btnPlus").onclick = () => { switchTab("home"); $("projName").focus(); };
$("searchBox").addEventListener("input", renderTabs);

$("btnAddProj").onclick = async () => {
  const name = $("projName").value.trim();
  const path = $("projPath").value.trim();
  if (!name) return toast("请填写项目名", "err");
  // 路径留空：服务端在默认目录下按项目名自动建文件夹
  try {
    const r = await apiPost("projects/save", { project: { name, path } });
    $("projName").value = ""; $("projPath").value = "";
    toast(path ? "项目已创建" : "已在默认目录创建项目文件夹");
    await refresh();
    if (r.id) switchTab(r.id);
  } catch {}
};

// ---------- 目录浏览 ----------
let browseAt = null, browseParent = undefined, browseAtBase = false;
async function openBrowse() {
  $("browseMask").style.display = "flex";
  await browseTo(null);   // 默认从 plugin_data 目录开始
}
async function browseTo(path) {
  try {
    const r = await apiPost("browse", path === null ? {} : { path });
    browseAt = r.at; browseParent = r.parent; browseAtBase = !!r.at_base;
    baseDir = r.base || baseDir;
    $("browsePath").textContent = (r.at || "（选择盘符）") + (r.at_base ? "　【默认目录】" : "");
    $("brUp").disabled = !r.parent;
    $("btnMkDir").disabled = !r.at;
    $("brPick").disabled = !r.at;
    const box = $("browseList");
    box.innerHTML = "";
    if (!r.dirs.length) {
      const d = document.createElement("div"); d.className = "bd"; d.textContent = "（没有子文件夹）"; d.style.cursor = "default";
      box.appendChild(d);
    }
    for (const d of r.dirs) {
      const row = document.createElement("div");
      row.className = "bd";
      row.textContent = "📁 " + d.name;
      row.onclick = () => browseTo(d.path);
      box.appendChild(row);
    }
  } catch { $("browseMask").style.display = "none"; }
}
$("btnBrowse").onclick = openBrowse;
$("brUp").onclick = () => { if (browseParent) browseTo(browseParent); };
$("brHome").onclick = () => browseTo(null);
$("brDrives").onclick = () => browseTo("");
$("btnMkDir").onclick = async () => {
  const name = $("brNewName").value.trim();
  if (!name) return toast("请输入新文件夹名", "err");
  try {
    const r = await apiPost("mkdir", { path: browseAt, name });
    $("brNewName").value = "";
    toast("已创建，进入：" + r.path);
    await browseTo(r.path);
  } catch {}
};
$("brCancel").onclick = () => { $("browseMask").style.display = "none"; };
$("brPick").onclick = () => {
  if (!browseAt) return toast("请先进入一个文件夹", "err");
  $("projPath").value = browseAt;
  if (!$("projName").value.trim()) $("projName").value = browseAt.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "";
  $("browseMask").style.display = "none";
};

// ---------- 项目视图 ----------
function renderProjectHead() {
  const p = projById(active);
  if (!p) return;
  $("pvTitle").textContent = p.name;
  $("pvPath").textContent = p.path;
  $("pvPath").title = p.path;
  const n = p.status ? p.status.running : 0;
  const pill = $("pvState");
  pill.className = "pill" + (n ? " on" : "") + (p.valid ? "" : " bad");
  pill.textContent = !p.valid ? "⚠ 路径失效" : n ? `运行 ${n} 个进程` : "空闲";
  $("btnStopAll").disabled = !n;
  const meta = $("conMeta");
  meta.textContent = p.status && p.status.procs.length
    ? "运行中: " + p.status.procs.map((x) => `${x.file}(pid ${x.pid})`).join("  ")
    : "无运行中的脚本";
}

async function loadFiles(pid) {
  try {
    const r = await apiPost("files", { id: pid });
    if (pid !== active) return;
    fileLists[pid] = { files: r.files, truncated: !!r.truncated };
    fileCounts[pid] = countVisible(r.files);
    renderTree(pid, r.files, r.truncated);
    renderTabs();
  } catch (e) {
    if (pid === active) $("fileTree").innerHTML = "";
    if (pid === active) { const d = document.createElement("div"); d.className = "empty"; d.textContent = "无法读取文件树"; $("fileTree").appendChild(d); }
  }
}

function countVisible(files) {
  return pyOnly ? files.filter((f) => extOf(f) === "py").length : files.length;
}

function renderTree(pid, files, truncated) {
  const box = $("fileTree");
  box.innerHTML = "";
  const shown = pyOnly ? files.filter((f) => extOf(f) === "py") : files;
  if (!shown.length) {
    const d = document.createElement("div"); d.className = "empty";
    d.textContent = pyOnly && files.length
      ? "没有 .py 脚本（取消勾选「仅 .py」可查看全部文件）"
      : "文件夹内没有文件";
    box.appendChild(d); return;
  }
  // 构建树
  const root = { dirs: {}, files: [] };
  for (const f of shown) {
    const parts = f.split("/");
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) node = node.dirs[parts[i]] ??= { dirs: {}, files: [] };
    node.files.push({ name: parts[parts.length - 1], rel: f });
  }
  const walk = (node, prefix, depth) => {
    for (const [name, child] of Object.entries(node.dirs)) {
      const dirKey = `${pid}|${prefix}${name}`;
      const folded = folds[dirKey];
      const row = document.createElement("div");
      row.className = "node folder";
      row.style.paddingLeft = `${6 + depth * 14}px`;
      row.textContent = `${folded ? "▸" : "▾"} 📁 ${name}`;
      row.onclick = () => { folds[dirKey] = !folded; renderTree(pid, files, truncated); };
      box.appendChild(row);
      if (!folded) walk(child, `${prefix}${name}/`, depth + 1);
    }
    for (const f of node.files) {
      const row = document.createElement("div");
      row.className = "node" + (currentFile === f.rel ? " sel" : "");
      row.style.paddingLeft = `${20 + depth * 14}px`;
      row.textContent = iconOf(f.rel) + " " + f.name;
      row.title = f.rel;
      row.onclick = () => selectFile(f.rel);
      box.appendChild(row);
    }
  };
  walk(root, "", 0);
  if (truncated) {
    const d = document.createElement("div"); d.className = "hint"; d.textContent = `文件过多，仅显示前 ${shown.length} 个`;
    box.appendChild(d);
  }
}

async function selectFile(rel) {
  const key = `${active}|${rel}`;
  if (!fileStates[key]) {
    try {
      const r = await apiPost("read_file", { id: active, file: rel });
      if (r.binary) {
        if (IMG_EXT.includes(extOf(rel))) {
          try {
            const pv = await apiPost("preview", { id: active, file: rel });
            fileStates[key] = { type: "image", url: pv.dataUrl, size: pv.size };
          } catch { fileStates[key] = { type: "binary", size: r.size }; }
        } else {
          fileStates[key] = { type: "binary", size: r.size };
        }
      } else if (r.tooBig) {
        fileStates[key] = { type: "toolarge", size: r.size };
      } else {
        fileStates[key] = { type: "text", code: r.content, dirty: false, size: r.size };
      }
    } catch { return; }
  }
  currentFile = rel;
  renderEditor();
  loadFiles(active);   // 重绘选中态
}

function renderEditor() {
  const s = st();
  const rel = currentFile || "";
  $("edFile").textContent = rel || "未选择文件";
  const isText = !!s && s.type === "text";
  const isImg = !!s && s.type === "image";
  const isBin = !!s && s.type === "binary";
  const isPy = !!rel && extOf(rel) === "py";
  const lang = langOf(rel);
  $("edLang").style.display = isText ? "" : "none";
  $("edLang").textContent = isText ? lang : "";
  $("edWrap").style.display = isText ? "" : "none";
  $("edEmpty").style.display = s ? "none" : "";
  if (isText) {
    if ($("edCode").value !== s.code) {
      $("edCode").value = s.code;
      $("edCode").scrollTop = 0;
      $("edCode").scrollLeft = 0;
    }
    paintEditor();
  }
  $("previewBox").style.display = isImg ? "" : "none";
  if (isImg) {
    $("previewImg").src = s.url;
    $("previewInfo").textContent = `${currentFile} · ${fmtSize(s.size)}（图片预览，不支持编辑）`;
  }
  $("binInfo").style.display = isBin || (s && s.type === "toolarge") ? "" : "none";
  if (isBin) $("binInfo").textContent = `二进制文件（${fmtSize(s.size)}），不支持编辑/预览/运行；仍可删除`;
  else if (s && s.type === "toolarge") $("binInfo").textContent = `文件过大（${fmtSize(s.size)}，文本编辑上限 200KB），不支持编辑/预览/运行；仍可删除`;
  $("edDirty").textContent = isText && s.dirty ? "● 未保存" : "";
  $("btnSaveFile").disabled = !isText || !s.dirty;
  $("btnDelFile").disabled = !currentFile;
  const p = projById(active);
  const running = !!(p && p.status && p.status.procs.some((x) => x.file === currentFile));
  $("btnRunFile").disabled = !isPy || running || !p || !p.valid;
  $("btnStopFile").disabled = !running;
  $("btnAutoRun").disabled = !isPy || !p;
  if (p && currentFile && isPy) {
    $("btnAutoRun").textContent = p.autoRun.includes(currentFile) ? "取消自动运行" : "设为自动运行";
    $("btnAutoRun").classList.toggle("secondary", true);
  }
}

// 折叠
$("btnCollapseEd").onclick = () => { edFolded = !edFolded; applyFold(); };
$("btnCollapseCon").onclick = () => { conFolded = !conFolded; applyFold(); };

$("edCode").addEventListener("input", () => {
  const s = st();
  if (!s) return;
  s.code = $("edCode").value;
  s.dirty = true;
  $("edDirty").textContent = "● 未保存";
  $("btnSaveFile").disabled = false;
  schedulePaint();
});
$("edCode").addEventListener("keydown", (e) => {
  if (e.key === "Tab" && st()) {
    e.preventDefault();
    const el = e.target, pos = el.selectionStart;
    el.setRangeText("    ", pos, el.selectionEnd, "end");
    const s = st();
    s.code = el.value; s.dirty = true;
    $("edDirty").textContent = "● 未保存";
    $("btnSaveFile").disabled = false;
    schedulePaint();
  }
  if (e.key === "s" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); $("btnSaveFile").click(); }
});
$("edCode").addEventListener("scroll", syncScroll);
// 输入法组字期间露出输入层文字，避免中文候选/上屏时看不见
$("edCode").addEventListener("compositionstart", () => {
  $("edPreview").style.opacity = "0";
  $("edCode").style.color = "var(--cons-tx)";
});
$("edCode").addEventListener("compositionend", () => {
  $("edPreview").style.opacity = "1";
  $("edCode").style.color = "transparent";
  schedulePaint();
});

// 「仅 .py」过滤（默认勾选，选择写回插件配置记忆）
$("pyOnly").onchange = async () => {
  pyOnly = $("pyOnly").checked;
  pyPrefLoaded = true;
  if (active !== "home") {
    const cached = fileLists[active];
    if (cached) {
      fileCounts[active] = countVisible(cached.files);
      renderTree(active, cached.files, cached.truncated);
    } else {
      loadFiles(active);
    }
  }
  renderTabs();
  toast(pyOnly ? "仅显示 .py 脚本" : "显示全部文件");
  try { await apiPost("ui_pref", { pyOnly }); } catch {}
};

async function saveCurrent() {
  const s = st();
  if (!s || s.type !== "text" || !s.dirty) return true;
  try {
    await apiPost("write_file", { id: active, file: currentFile, content: s.code });
    s.dirty = false;
    renderEditor();
    return true;
  } catch { return false; }
}

$("btnSaveFile").onclick = async () => { if (await saveCurrent()) toast("已保存"); };

$("btnDelFile").onclick = async () => {
  if (!currentFile) return;
  if (!await askConfirm(`删除文件「${currentFile}」？此操作会真实删除磁盘文件，不可恢复！`)) return;
  try {
    await apiPost("delete_file", { id: active, file: currentFile });
    delete fileStates[`${active}|${currentFile}`];
    const p = projById(active);
    if (p) p.autoRun = p.autoRun.filter((x) => x !== currentFile);
    toast("已删除文件");
    currentFile = null;
    renderEditor();
    loadFiles(active);
  } catch {}
};

$("btnRunFile").onclick = async () => {
  if (!await saveCurrent()) return;
  try {
    await apiPost("run", { id: active, file: currentFile });
    toast("已启动 " + currentFile);
    await refresh();
    renderEditor();
  } catch {}
};

$("btnStopFile").onclick = async () => {
  const p = projById(active);
  const proc = p && p.status.procs.find((x) => x.file === currentFile);
  if (!proc) return;
  try {
    await apiPost("stop", { id: active, runId: proc.runId });
    toast("已停止");
    await refresh();
    renderEditor();
  } catch {}
};

$("btnStopAll").onclick = async () => {
  try {
    await apiPost("stop", { id: active });
    toast("已停止全部");
    await refresh();
  } catch {}
};

$("btnAutoRun").onclick = async () => {
  const p = projById(active);
  if (!p || !currentFile) return;
  const list = p.autoRun.includes(currentFile)
    ? p.autoRun.filter((x) => x !== currentFile)
    : [...p.autoRun, currentFile];
  try {
    await apiPost("projects/save", { project: { id: p.id, name: p.name, path: p.path, autoRun: list } });
    toast(list.includes(currentFile) ? "已设为自动运行（插件加载时自动启动）" : "已取消自动运行");
    await refresh();
    renderEditor();
  } catch {}
};

$("btnRename").onclick = () => {
  const h = $("pvTitle");
  const p = projById(active);
  if (!p || h.tagName === "INPUT") return;
  const inp = document.createElement("input");
  inp.value = p.name; inp.style.width = "220px";
  h.replaceWith(inp); inp.focus(); inp.select();
  const finish = async (ok) => {
    const v = inp.value.trim();
    inp.replaceWith(h);
    if (ok && v && v !== p.name) {
      try {
        await apiPost("projects/save", { project: { id: p.id, name: v, path: p.path, autoRun: p.autoRun } });
        toast("已改名"); await refresh();
      } catch {}
    }
  };
  inp.onblur = () => finish(true);
  inp.onkeydown = (e) => { if (e.key === "Enter") inp.blur(); if (e.key === "Escape") { inp.value = p.name; inp.blur(); } };
};

$("btnDelProj").onclick = async () => {
  const p = projById(active);
  if (!p) return;
  if (!await askConfirm(`删除项目「${p.name}」登记？运行中的脚本会被停止，你的文件夹和文件不会被删除。`)) return;
  try {
    await apiPost("projects/delete", { id: p.id });
    toast("已删除（文件保留）");
    switchTab("home");
    await refresh();
  } catch {}
};

$("btnRefreshFiles").onclick = () => { if (active !== "home") loadFiles(active); };
$("btnClear").onclick = async () => {
  try {
    await apiPost("clear_log", { id: active });
    $("console").innerHTML = "";
    logOffsets[active] = 0;
  } catch {}
};

// ---------- 控制台 ----------
function appendConsole(pid, lines) {
  const box = $("console");
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  for (const ln of lines) {
    const span = document.createElement("span");
    span.className = "line" + (ln.text.startsWith("[面板]") ? " sys" : "");
    const ts = document.createElement("span"); ts.className = "ts"; ts.textContent = fmtTime(ln.t);
    const tg = document.createElement("span"); tg.className = "tag"; tg.textContent = `[${ln.tag}]`;
    span.appendChild(ts); span.appendChild(tg);
    span.appendChild(document.createTextNode(" " + ln.text));
    box.appendChild(span);
  }
  while (box.childElementCount > MAX_DOM) box.removeChild(box.firstChild);
  if ($("conFollow").checked && atBottom) box.scrollTop = box.scrollHeight;
}

async function pollLogs(pid, reset) {
  if (active !== pid || logsBusy) return;
  logsBusy = true;
  try {
    if (reset) logOffsets[pid] = 0;
    const r = await apiPost("logs", { id: pid, offset: logOffsets[pid] || 0 });
    if (active !== pid) return;
    if (r.reset) $("console").innerHTML = "";
    if (r.lines.length) appendConsole(pid, r.lines);
    logOffsets[pid] = r.next;
    const p = projById(pid);
    if (p && r.status) { p.status = r.status; renderProjectHead(); renderEditor(); }
  } catch {} finally { logsBusy = false; }
}

// ---------- 轮询 ----------
async function refresh() {
  try {
    const res = await bridge.apiGet("projects");
    if (!res || !res.ok) return;
    projects = res.projects || [];
    if (res.base) {
      baseDir = res.base;
      $("projPath").placeholder = "留空=在默认目录创建：" + baseDir;
    }
    if (!pyPrefLoaded && typeof res.pyOnly === "boolean") {
      pyPrefLoaded = true;
      if (pyOnly !== res.pyOnly) {
        pyOnly = res.pyOnly;
        $("pyOnly").checked = pyOnly;
        if (active !== "home") {
          const cached = fileLists[active];
          if (cached) {
            fileCounts[active] = countVisible(cached.files);
            renderTree(active, cached.files, cached.truncated);
          }
        }
      }
    }
    renderTabs();
    if (active === "home") renderProjTable();
    else {
      const p = projById(active);
      if (!p) { active = "home"; switchTab("home"); return; }
      renderProjectHead();
      renderEditor();
    }
  } catch {}
}

setInterval(refresh, 2500);
setInterval(() => { if (active !== "home") pollLogs(active, false); }, 1200);

await refresh();
$("pyOnly").checked = pyOnly;
renderTabs();
renderProjTable();
applyFold();
renderEditor();
