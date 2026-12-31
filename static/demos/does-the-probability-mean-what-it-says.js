/* 「모델 캘리브레이션」 글의 그림 세 개
 *   cal-temp  : 과신하는 모델에 온도 T 를 걸면 신뢰도 그림·ECE·MCE·NLL·Brier 가 어떻게 바뀌나 (정확도는 그대로)
 *   cal-fit   : 보정 데이터 크기에 따라 플랫 스케일링과 등위 회귀 중 무엇이 나은가
 *   cal-prior : 반반 데이터로 맞춘 확률을 양성이 드문 운영에 쓰면 — 사전 확률 보정
 */
(function () {
  "use strict";
  var K = window.DemoKit;
  if (!K) return;
  var t = K.t;

  function rng(seed) {
    var s = seed >>> 0;
    return function () {
      s = (s + 0x6d2b79f5) >>> 0;
      var x = s;
      x = Math.imul(x ^ (x >>> 15), x | 1);
      x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
      return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
    };
  }
  function gauss(r) { var u = 1 - r(), v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }
  function sig(x) { return 1 / (1 + Math.exp(-x)); }
  function logit(p) { return Math.log(p / (1 - p)); }
  function clip(p) { return Math.min(1 - 1e-3, Math.max(1e-3, p)); }
  function txt(svg, x, y, s, a) { var o = { x: x, y: y, "font-size": 11, class: "muted" }; for (var k in a) o[k] = a[k]; var e = K.svg("text", o, svg); e.textContent = s; return e; }
  function pathOf(pts) { return pts.map(function (p, i) { return (i ? "L" : "M") + p[0].toFixed(1) + " " + p[1].toFixed(1); }).join(" "); }
  function legend(root, items) {
    var leg = K.el("div", "tca-legend");
    items.forEach(function (x) { var s = K.el("span"), i = K.el("i"); i.style.cssText = x[2] || ("background:" + x[1]); s.appendChild(i); s.appendChild(document.createTextNode(x[0])); leg.appendChild(s); });
    root.appendChild(leg);
  }

  // 예측 확률 p 와 정답 y 로 지표를 잰다. 구간은 같은 폭.
  function metrics(ps, ys, nb) {
    var cnt = [], sp = [], sy = [], n = ps.length, nll = 0, brier = 0, acc = 0;
    for (var b = 0; b < nb; b++) { cnt.push(0); sp.push(0); sy.push(0); }
    for (var i = 0; i < n; i++) {
      var p = ps[i], y = ys[i], k = Math.min(nb - 1, Math.floor(p * nb));
      cnt[k]++; sp[k] += p; sy[k] += y;
      var pc = clip(p);
      nll -= y ? Math.log(pc) : Math.log(1 - pc);
      brier += (p - y) * (p - y);
      if ((p >= 0.5 ? 1 : 0) === y) acc++;
    }
    var ece = 0, mce = 0, bins = [];
    for (var j = 0; j < nb; j++) {
      if (!cnt[j]) { bins.push(null); continue; }
      var conf = sp[j] / cnt[j], fr = sy[j] / cnt[j], gap = Math.abs(conf - fr);
      ece += cnt[j] / n * gap;
      if (cnt[j] >= 10) mce = Math.max(mce, gap);
      bins.push({ conf: conf, freq: fr, n: cnt[j], lo: j / nb, hi: (j + 1) / nb });
    }
    return { ece: ece, mce: mce, nll: nll / n, brier: brier / n, acc: acc / n, bins: bins };
  }

  /* ───────── 1. 온도 스케일링 ───────── */
  // 실제 로짓 s 를 뽑고 y ~ Bernoulli(σ(s)). 모델 로짓은 z = 2.5·(s + 작은 잡음) 이라 과신한다.
  function tempData() {
    var r = rng(21), z = [], y = [];
    for (var i = 0; i < 4000; i++) {
      var s = gauss(r) * 1.3;
      y.push(r() < sig(s) ? 1 : 0);
      z.push(2.5 * (s + gauss(r) * 0.25));
    }
    return { cal: { z: z.slice(0, 2000), y: y.slice(0, 2000) }, test: { z: z.slice(2000), y: y.slice(2000) } };
  }
  function nllAt(set, T) {
    var s = 0;
    for (var i = 0; i < set.z.length; i++) { var p = clip(sig(set.z[i] / T)); s -= set.y[i] ? Math.log(p) : Math.log(1 - p); }
    return s / set.z.length;
  }
  function fitT(set) {
    var a = Math.log(0.2), b = Math.log(10), g = (Math.sqrt(5) - 1) / 2;
    var c = b - g * (b - a), d = a + g * (b - a);
    for (var k = 0; k < 60; k++) {
      if (nllAt(set, Math.exp(c)) < nllAt(set, Math.exp(d))) b = d; else a = c;
      c = b - g * (b - a); d = a + g * (b - a);
    }
    return Math.exp((a + b) / 2);
  }

  K.register("cal-temp", function (root) {
    var data = tempData(), T = 1, nb = 10, anim = null;
    var Tfit = fitT(data.cal);
    K.head(root, t("온도 하나로 과신을 누그러뜨리기", "Softening overconfidence with one temperature"),
      t("정답을 알고 만든 예시 데이터다. 모델은 실제보다 확신이 2.5배쯤 크다. 로짓을 T로 나누면 확률만 바뀌고 판정(0.5 기준)은 그대로다. 보정 셋 2,000건으로 T를 맞추고, 시험 셋 2,000건에서 잰다.",
        "Synthetic data with known truth. The model is about 2.5× too confident. Dividing logits by T changes probabilities but not decisions at 0.5. T is fit on 2,000 calibration samples and measured on 2,000 test samples."));
    var bar = K.el("div", "tca-bar");
    function vOf(T0) { return Math.round(Math.log(T0 / 0.3) / Math.log(5 / 0.3) * 100); }
    function TOf(v) { return 0.3 * Math.pow(5 / 0.3, v / 100); }
    var sT = K.slider({ label: "T", min: 0, max: 100, step: 1, value: vOf(1), fmt: function (v) { return TOf(v).toFixed(2); },
      onInput: function (v) { anim = null; T = TOf(v); draw(); } });
    var sBins = K.seg([{ value: 5, label: t("구간 5", "5 bins") }, { value: 10, label: "10" }, { value: 20, label: "20" }, { value: 40, label: "40" }], nb,
      function (v) { nb = v; draw(); }, t("구간 수", "Number of bins"));
    var b1 = K.btn(t("T = 1 (원래)", "T = 1 (raw)")), bFit = K.btn(t("보정 셋 NLL로 맞추기", "Fit on calibration NLL"));
    bar.appendChild(sT.el); bar.appendChild(sBins.el); bar.appendChild(b1); bar.appendChild(bFit);
    root.appendChild(bar);

    var W = 420, H = 300, L = 40, R = 10, Tp = 10, Hb = 48, B = 30, Hc = H - Tp - Hb - B;
    var svg = K.svg("svg", { viewBox: "0 0 " + W + " " + H, class: "tca-svg", role: "img",
      "aria-label": t("신뢰도 그림: 구간별 예측 확률과 실제 양성 비율", "Reliability diagram: predicted probability vs observed positive rate per bin") });
    root.appendChild(svg);
    function X(p) { return L + (W - L - R) * p; }
    function Y(p) { return Tp + Hc * (1 - p); }
    var gAx = K.svg("g", {}, svg), gBars = K.svg("g", {}, svg), gHist = K.svg("g", {}, svg);
    [0, 0.25, 0.5, 0.75, 1].forEach(function (v) {
      K.svg("line", { x1: L, x2: W - R, y1: Y(v), y2: Y(v), stroke: "var(--tertiary)" }, gAx);
      txt(gAx, L - 5, Y(v) + 4, v.toFixed(2), { "text-anchor": "end" });
      txt(gAx, X(v), H - 8, v.toFixed(2), { "text-anchor": "middle" });
    });
    K.svg("line", { x1: X(0), y1: Y(0), x2: X(1), y2: Y(1), stroke: "var(--secondary)", "stroke-dasharray": "4 3" }, gAx);
    txt(gAx, (L + W - R) / 2, H - 20 + 26, "", {});
    txt(gAx, L + 4, Tp + 12, t("실제 양성 비율", "observed positive rate"), {});
    txt(gAx, W - R, Tp + Hc + Hb - 2, t("구간별 개수", "count per bin"), { "text-anchor": "end" });
    legend(root, [[t("구간별 실제 비율", "Observed rate per bin"), "var(--tca-accent)"], [t("예측과의 차이", "Gap to prediction"), "", "background:var(--tca-bad);opacity:.5"],
      [t("완벽한 보정(대각선)", "Perfect calibration (diagonal)"), "", "border-top:2px dashed var(--secondary);height:0"]]);
    var read = K.el("div", "tca-read");
    read.setAttribute("aria-live", "polite");
    root.appendChild(read);
    root.appendChild(K.el("div", "tca-note", t(
      "가로축은 양성일 예측 확률, 세로축은 그 구간에 든 시험 데이터의 실제 양성 비율이다. ECE는 구간 차이를 개수로 가중 평균한 값이고, MCE는 10건 이상 든 구간의 차이 중 가장 큰 값이다. 구간 수를 바꾸면 같은 모델의 ECE가 달라진다.",
      "x is the predicted probability of positive, y the observed positive rate in that bin. ECE weights bin gaps by count; MCE is the largest gap among bins with at least 10 samples. Changing the number of bins changes ECE for the same model.")));

    function draw() {
      var ps = data.test.z.map(function (z) { return sig(z / T); });
      var m = metrics(ps, data.test.y, nb);
      gBars.textContent = ""; gHist.textContent = "";
      var maxN = Math.max.apply(null, m.bins.map(function (b) { return b ? b.n : 0; }));
      m.bins.forEach(function (b, j) {
        var x0 = X(j / nb) + 1, w = X(1 / nb) - X(0) - 2;
        if (!b) return;
        var top = Math.min(b.freq, b.conf), bot = Math.max(b.freq, b.conf);
        K.svg("rect", { x: x0, y: Y(b.freq), width: w, height: Math.max(0, Y(0) - Y(b.freq)), fill: "var(--tca-accent)", opacity: 0.75 }, gBars);
        K.svg("rect", { x: x0, y: Y(bot), width: w, height: Math.max(1, Y(top) - Y(bot)), fill: "var(--tca-bad)", opacity: 0.45 }, gBars);
        var hh = b.n / maxN * (Hb - 10);
        K.svg("rect", { x: x0, y: Tp + Hc + Hb - 6 - hh, width: w, height: hh, fill: "var(--secondary)", opacity: 0.6 }, gHist);
      });
      read.textContent = "T " + T.toFixed(2) + t(" · 정확도 ", " · accuracy ") + (m.acc * 100).toFixed(1) + t("%(T와 무관) · ECE ", "% (independent of T) · ECE ") + m.ece.toFixed(3) +
        " · MCE " + m.mce.toFixed(3) + " · NLL " + m.nll.toFixed(3) + " · Brier " + m.brier.toFixed(3) +
        (Math.abs(T - Tfit) < 0.02 ? t(" — 보정 셋으로 맞춘 값", " — fitted on calibration set") : "");
    }
    function step(dt) {
      if (!anim) return;
      anim.f = Math.min(1, anim.f + dt / 900);
      var e = 1 - Math.pow(1 - anim.f, 3);
      T = Math.exp(Math.log(anim.from) + (Math.log(anim.to) - Math.log(anim.from)) * e);
      sT.set(vOf(T)); draw();
      if (anim.f >= 1) { T = anim.to; anim = null; draw(); }
    }
    function goTo(T1) { if (K.reduce) { T = T1; sT.set(vOf(T)); draw(); } else anim = { from: T, to: T1, f: 0 }; }
    b1.addEventListener("click", function () { goTo(1); });
    bFit.addEventListener("click", function () { goTo(Tfit); });
    draw();
    K.loop(root, step);
  });

  /* ───────── 2. 플랫 스케일링 대 등위 회귀 ───────── */
  // 실제 양성 확률이 로지스틱이 아닌 모양: 0.05 + 0.9·σ(3(z − 0.5)). 바닥과 천장이 있어 σ(a·z + b) 로는 못 맞춘다.
  function trueQ(z) { return 0.05 + 0.9 * sig(3 * (z - 0.5)); }
  function sample(n, seed) {
    var r = rng(seed), z = [], y = [];
    for (var i = 0; i < n; i++) { var v = gauss(r) * 1.5; z.push(v); y.push(r() < trueQ(v) ? 1 : 0); }
    return { z: z, y: y };
  }
  function fitPlatt(set) {
    var a = 1, b = 0, lam = 1e-3;
    for (var it = 0; it < 50; it++) {
      var ga = lam * a, gb = 0, haa = lam, hab = 0, hbb = 1e-9;
      for (var i = 0; i < set.z.length; i++) {
        var z = set.z[i], p = sig(a * z + b), e = p - set.y[i], w = p * (1 - p);
        ga += e * z; gb += e; haa += w * z * z; hab += w * z; hbb += w;
      }
      var det = haa * hbb - hab * hab;
      if (Math.abs(det) < 1e-12) break;
      var da = (hbb * ga - hab * gb) / det, db = (haa * gb - hab * ga) / det;
      a -= da; b -= db;
      if (Math.abs(da) + Math.abs(db) < 1e-8) break;
    }
    return function (z) { return sig(a * z + b); };
  }
  function fitIso(set) {
    var idx = set.z.map(function (z, i) { return i; }).sort(function (i, j) { return set.z[i] - set.z[j]; });
    var blocks = [];
    idx.forEach(function (i) {
      blocks.push({ s: set.y[i], n: 1, lo: set.z[i], hi: set.z[i] });
      while (blocks.length > 1) {
        var p = blocks[blocks.length - 2], q = blocks[blocks.length - 1];
        if (p.s / p.n <= q.s / q.n) break;
        blocks.splice(blocks.length - 2, 2, { s: p.s + q.s, n: p.n + q.n, lo: p.lo, hi: q.hi });
      }
    });
    var cuts = blocks.map(function (b) { return b.hi; }), vals = blocks.map(function (b) { return b.s / b.n; });
    var f = function (z) {
      var lo = 0, hi = cuts.length - 1;
      if (z <= cuts[0]) return vals[0];
      while (lo < hi) { var mid = (lo + hi) >> 1; if (cuts[mid] < z) lo = mid + 1; else hi = mid; }
      return vals[lo];
    };
    f.steps = blocks.length;
    return f;
  }

  K.register("cal-fit", function (root) {
    var sizes = [30, 100, 300, 1000, 3000], n = 100, seed = 1, test = sample(5000, 999);
    K.head(root, t("보정 데이터가 적으면 유연한 방법이 외워 버린다", "With little calibration data, the flexible method memorizes"),
      t("실제 양성 확률이 바닥(0.05)과 천장(0.95)이 있는 모양인 예시다. 보정 데이터 크기를 바꾸며 플랫 스케일링(σ(a·z + b))과 등위 회귀(단조 계단 함수)를 맞추고, 따로 뽑은 시험 데이터 5,000건에서 잰다.",
        "Synthetic: the true positive rate has a floor (0.05) and a ceiling (0.95). Fit Platt scaling (σ(a·z + b)) and isotonic regression (a monotone step function) on calibration sets of different sizes, and measure on 5,000 separate test samples."));
    var bar = K.el("div", "tca-bar");
    var sN = K.seg(sizes.map(function (s) { return { value: s, label: K.fmt(s) + t("건", "") }; }), n, function (v) { n = v; draw(); }, t("보정 데이터 크기", "Calibration set size"));
    var bRe = K.btn(t("보정 데이터 다시 뽑기", "Resample calibration set"));
    bar.appendChild(sN.el); bar.appendChild(bRe);
    root.appendChild(bar);
    var W = 420, H = 250, L = 40, R = 10, Tp = 10, B = 28, ZL = -4, ZH = 4;
    var svg = K.svg("svg", { viewBox: "0 0 " + W + " " + H, class: "tca-svg", role: "img",
      "aria-label": t("원 점수에서 보정 확률로 가는 곡선", "Mapping from raw score to calibrated probability") });
    root.appendChild(svg);
    function X(z) { return L + (W - L - R) * (z - ZL) / (ZH - ZL); }
    function Y(p) { return Tp + (H - Tp - B) * (1 - p); }
    var gAx = K.svg("g", {}, svg), gPts = K.svg("g", {}, svg);
    [0, 0.5, 1].forEach(function (v) { K.svg("line", { x1: L, x2: W - R, y1: Y(v), y2: Y(v), stroke: "var(--tertiary)" }, gAx); txt(gAx, L - 5, Y(v) + 4, v.toFixed(1), { "text-anchor": "end" }); });
    [-4, -2, 0, 2, 4].forEach(function (z) { txt(gAx, X(z), H - 10, String(z), { "text-anchor": "middle" }); });
    txt(gAx, W - R, H - 0, t("모델의 원 점수(로짓)", "model raw score (logit)"), { "text-anchor": "end" });
    var zs = []; for (var z0 = ZL; z0 <= ZH + 1e-9; z0 += 0.05) zs.push(z0);
    K.svg("path", { d: pathOf(zs.map(function (z) { return [X(z), Y(sig(z))]; })), fill: "none", stroke: "var(--tertiary)", "stroke-width": 2 }, gAx);
    K.svg("path", { d: pathOf(zs.map(function (z) { return [X(z), Y(trueQ(z))]; })), fill: "none", stroke: "var(--secondary)", "stroke-width": 2, "stroke-dasharray": "5 3" }, gAx);
    var pPlatt = K.svg("path", { fill: "none", stroke: "var(--tca-accent)", "stroke-width": 2.2 }, svg);
    var pIso = K.svg("path", { fill: "none", stroke: "var(--tca-warn)", "stroke-width": 2.2 }, svg);
    legend(root, [[t("실제 확률", "True probability"), "", "border-top:2px dashed var(--secondary);height:0"], [t("보정 전 σ(z)", "Raw σ(z)"), "var(--tertiary)"],
      [t("플랫 스케일링", "Platt scaling"), "var(--tca-accent)"], [t("등위 회귀", "Isotonic regression"), "var(--tca-warn)"], [t("보정 데이터(위=양성, 아래=음성)", "Calibration points (top = positive)"), "var(--secondary)"]]);
    var rows = K.el("div", "tca-rows");
    rows.style.setProperty("--tca-lw", "110px"); rows.style.setProperty("--tca-rw", "150px");
    function row(label, color) { var r = K.el("div", "tca-row"), l = K.el("div", "tca-row-l", label), tr = K.el("div", "tca-track"), f = K.el("div", "tca-fill"), v = K.el("div", "tca-row-r"); f.style.background = color; tr.appendChild(f); r.appendChild(l); r.appendChild(tr); r.appendChild(v); rows.appendChild(r); return { f: f, v: v }; }
    var rRaw = row(t("보정 전", "Raw"), "var(--tertiary)"), rP = row(t("플랫", "Platt"), "var(--tca-accent)"), rI = row(t("등위 회귀", "Isotonic"), "var(--tca-warn)");
    root.appendChild(rows);
    var read = K.el("div", "tca-read");
    read.setAttribute("aria-live", "polite");
    root.appendChild(read);
    root.appendChild(K.el("div", "tca-note", t(
      "막대는 시험 데이터의 ECE(구간 10개, 0~0.15 눈금)이고 오른쪽 숫자는 ECE와 NLL이다. NLL을 잴 때 확률은 0.001~0.999로 자른다. 등위 회귀는 구간 사이를 이어 붙이지 않은 계단 함수로 그렸다.",
      "Bars show test ECE (10 bins, 0–0.15 scale); numbers show ECE and NLL. Probabilities are clipped to 0.001–0.999 for NLL. Isotonic is drawn as a plain step function.")));

    function draw() {
      var cal = sample(n, seed * 7919 + n);
      var fp = fitPlatt(cal), fi = fitIso(cal);
      pPlatt.setAttribute("d", pathOf(zs.map(function (z) { return [X(z), Y(fp(z))]; })));
      var isoPts = [], prev = null;
      zs.forEach(function (z) { var v = fi(z); if (prev !== null && v !== prev) isoPts.push([X(z), Y(prev)]); isoPts.push([X(z), Y(v)]); prev = v; });
      pIso.setAttribute("d", pathOf(isoPts));
      gPts.textContent = "";
      var show = Math.min(cal.z.length, 300);
      for (var i = 0; i < show; i++) {
        var zz = Math.max(ZL, Math.min(ZH, cal.z[i]));
        K.svg("line", { x1: X(zz), x2: X(zz), y1: cal.y[i] ? Y(1) - 2 : Y(0) + 2, y2: cal.y[i] ? Y(1) + 4 : Y(0) - 4, stroke: "var(--secondary)", opacity: 0.6 }, gPts);
      }
      function evalF(f) { var ps = test.z.map(f); return metrics(ps, test.y, 10); }
      var mR = evalF(sig), mP = evalF(fp), mI = evalF(fi);
      [[rRaw, mR], [rP, mP], [rI, mI]].forEach(function (x) { x[0].f.style.width = Math.min(100, x[1].ece / 0.15 * 100) + "%"; x[0].v.textContent = "ECE " + x[1].ece.toFixed(3) + " · NLL " + x[1].nll.toFixed(3); });
      var better = mI.nll < mP.nll ? t("등위 회귀", "isotonic") : t("플랫 스케일링", "Platt");
      read.textContent = t("보정 데이터 ", "Calibration set ") + K.fmt(n) + t("건 — 시험 NLL은 ", " — lower test NLL: ") + better + t("이 낮다. 등위 회귀의 계단 수 ", ". Isotonic steps: ") + fi.steps;
    }
    bRe.addEventListener("click", function () { seed++; draw(); });
    draw();
  });

  /* ───────── 3. 사전 확률이 바뀌면 ───────── */
  // 점수 z 의 분포: 양성 N(+1,1), 음성 N(−1,1). 반반 데이터로 맞추면 p = σ(2z). 운영 양성 비율이 π 면 실제는 σ(2z + logit π).
  function phi(x) { return Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI); }
  function Phi(x) { var tt = 1 / (1 + 0.2316419 * Math.abs(x)), d = 0.3989423 * Math.exp(-x * x / 2), p = d * tt * (0.3193815 + tt * (-0.3565638 + tt * (1.781478 + tt * (-1.821256 + tt * 1.330274)))); return x > 0 ? 1 - p : p; }

  K.register("cal-prior", function (root) {
    var pi = 0.05, fix = false;
    K.head(root, t("반반 데이터로 맞춘 확률을 양성이 드문 운영에 쓰면", "Probabilities calibrated on balanced data, used where positives are rare"),
      t("검증 셋은 양성과 음성이 반반이었고, 그 셋에서는 확률이 정확히 맞는다. 운영의 양성 비율을 낮춰 보면 같은 모델의 0.8이 더는 80%를 뜻하지 않는다. 사전 확률 보정을 켜면 다시 맞는다.",
        "The validation set was half positive and probabilities were exact there. Lower the deployment positive rate and the same model's 0.8 no longer means 80%. Turn on prior correction to fix it."));
    var bar = K.el("div", "tca-bar");
    var sPi = K.slider({ label: t("운영 양성 비율", "Deployment positive rate"), min: 1, max: 50, step: 1, value: 5, fmt: function (v) { return v + "%"; }, onInput: function (v) { pi = v / 100; draw(); } });
    var bFix = K.btn(t("사전 확률 보정", "Prior correction"), false);
    bar.appendChild(sPi.el); bar.appendChild(bFix);
    root.appendChild(bar);
    var W = 420, H = 260, L = 40, R = 10, Tp = 10, B = 28;
    var svg = K.svg("svg", { viewBox: "0 0 " + W + " " + H, class: "tca-svg", role: "img",
      "aria-label": t("운영 데이터에서 예측 확률과 실제 양성 비율", "Predicted probability vs actual positive rate in deployment") });
    root.appendChild(svg);
    function X(p) { return L + (W - L - R) * p; }
    function Y(p) { return Tp + (H - Tp - B) * (1 - p); }
    var gAx = K.svg("g", {}, svg);
    [0, 0.25, 0.5, 0.75, 1].forEach(function (v) {
      K.svg("line", { x1: L, x2: W - R, y1: Y(v), y2: Y(v), stroke: "var(--tertiary)" }, gAx);
      txt(gAx, L - 5, Y(v) + 4, v.toFixed(2), { "text-anchor": "end" }); txt(gAx, X(v), H - 10, v.toFixed(2), { "text-anchor": "middle" });
    });
    K.svg("line", { x1: X(0), y1: Y(0), x2: X(1), y2: Y(1), stroke: "var(--secondary)", "stroke-dasharray": "4 3" }, gAx);
    txt(gAx, W - R, H, t("모델이 낸 확률", "model probability"), { "text-anchor": "end" });
    txt(gAx, L + 4, Tp + 12, t("운영에서 실제 양성 비율", "actual positive rate in deployment"), {});
    var gH = K.svg("g", {}, svg);
    var pCurve = K.svg("path", { fill: "none", stroke: "var(--tca-bad)", "stroke-width": 2.4 }, svg);
    var mark = K.svg("circle", { r: 5, fill: "var(--tca-bad)" }, svg);
    legend(root, [[t("실제 양성 비율", "Actual positive rate"), "var(--tca-bad)"], [t("완벽한 보정", "Perfect calibration"), "", "border-top:2px dashed var(--secondary);height:0"],
      [t("운영에서 나오는 확률의 분포", "Distribution of probabilities in deployment"), "var(--tertiary)"]]);
    var rows = K.el("div", "tca-rows");
    rows.style.setProperty("--tca-lw", "150px"); rows.style.setProperty("--tca-rw", "64px");
    function row(label, color) { var r = K.el("div", "tca-row"), l = K.el("div", "tca-row-l", label), tr = K.el("div", "tca-track"), f = K.el("div", "tca-fill"), v = K.el("div", "tca-row-r"); f.style.background = color; tr.appendChild(f); r.appendChild(l); r.appendChild(tr); r.appendChild(v); rows.appendChild(r); return { f: f, v: v }; }
    var rErr = row(t("평균 보정 오차", "Mean calibration error"), "var(--tca-bad)");
    var rPrec = row(t("0.5 기준 정밀도", "Precision at 0.5"), "var(--tca-accent)");
    var rRec = row(t("0.5 기준 재현율", "Recall at 0.5"), "var(--tca-good)");
    root.appendChild(rows);
    var read = K.el("div", "tca-read");
    read.setAttribute("aria-live", "polite");
    root.appendChild(read);
    root.appendChild(K.el("div", "tca-note", t(
      "점수가 양성 N(+1, 1)·음성 N(−1, 1)인 예시라 계산이 정확하다. 보정은 p′ = σ(logit p + logit π − logit 0.5)다. 보정 오차는 운영 분포로 가중한 평균 |예측 − 실제|다. 보정하면 0.5 기준의 정밀도는 오르고 재현율은 내려가므로, 임계값은 목적에 맞게 다시 정해야 한다.",
      "Scores are N(+1, 1) for positives and N(−1, 1) for negatives, so the math is exact. Correction: p′ = σ(logit p + logit π − logit 0.5). The error is the deployment-weighted mean |predicted − actual|. Correction raises precision and lowers recall at 0.5, so the threshold has to be chosen again for the goal.")));

    function draw() {
      var lp = logit(pi);
      var model = function (z) { var p = sig(2 * z); return fix ? sig(2 * z + lp) : p; };
      var truth = function (z) { return sig(2 * z + lp); };
      var pts = [];
      for (var z = -5; z <= 5.001; z += 0.05) { var p = model(z); pts.push([X(p), Y(truth(z))]); }
      pts.sort(function (a, b) { return a[0] - b[0]; });
      pCurve.setAttribute("d", pathOf(pts));
      // 운영 분포 막대(예측 확률 히스토그램)
      gH.textContent = "";
      var nb = 20, hist = [];
      for (var k = 0; k < nb; k++) hist.push(0);
      var err = 0, wsum = 0, tp = 0, fpv = 0, pos = 0;
      for (var z2 = -6; z2 <= 6; z2 += 0.01) {
        var w = pi * phi(z2 - 1) + (1 - pi) * phi(z2 + 1), pm = model(z2), tr = truth(z2);
        hist[Math.min(nb - 1, Math.floor(pm * nb))] += w;
        err += w * Math.abs(pm - tr); wsum += w;
      }
      var hmax = Math.max.apply(null, hist);
      hist.forEach(function (h, k) {
        var hh = h / hmax * 40;
        K.svg("rect", { x: X(k / nb) + 1, y: Y(0) - hh, width: X(1 / nb) - X(0) - 2, height: hh, fill: "var(--tertiary)", opacity: 0.7 }, gH);
      });
      var cut = fix ? -lp / 2 : 0;            // p ≥ 0.5 이 되는 z
      var recall = 1 - Phi(cut - 1), fpr = 1 - Phi(cut + 1);
      var prec = pi * recall / (pi * recall + (1 - pi) * fpr);
      var p8z = fix ? (logit(0.8) - lp) / 2 : logit(0.8) / 2;
      mark.setAttribute("cx", X(0.8)); mark.setAttribute("cy", Y(truth(p8z)));
      var e = err / wsum;
      rErr.f.style.width = Math.min(100, e / 0.5 * 100) + "%"; rErr.v.textContent = e.toFixed(3);
      rPrec.f.style.width = (prec * 100) + "%"; rPrec.v.textContent = (prec * 100).toFixed(1) + "%";
      rRec.f.style.width = (recall * 100) + "%"; rRec.v.textContent = (recall * 100).toFixed(1) + "%";
      read.textContent = t("모델이 0.8이라고 한 요청 중 실제 양성: ", "Of requests the model scores 0.8, actually positive: ") + (truth(p8z) * 100).toFixed(1) + "%" +
        (fix ? t(" (보정 후)", " (corrected)") : t(" (보정 전)", " (uncorrected)"));
    }
    bFix.addEventListener("click", function () { fix = !fix; K.press(bFix, fix); draw(); });
    draw();
  });

  if (typeof globalThis !== "undefined") globalThis.__calTest = { tempData: tempData, fitT: fitT, metrics: metrics, sample: sample, fitPlatt: fitPlatt, fitIso: fitIso, sig: sig };
})();
