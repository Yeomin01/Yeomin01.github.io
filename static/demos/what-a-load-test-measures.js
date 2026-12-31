/* 「부하 테스트에서 재는 것」 글의 그림 네 개
 *   lt-knee     : 사용률이 오르면 응답 시간이 꺾여 오르는 모습 (M/M/1 + 실제로 도는 줄)
 *   lt-ramp     : 램업 없이 / 직선 / 계단으로 부하를 올릴 때, 예열 중인 서버의 대기와 오류
 *   lt-omission : 서버가 멈춘 1초를 닫힌 생성기와 열린 생성기가 어떻게 기록하는가
 *   lt-target   : 사용자 수에서 목표 TPS 와 준비할 용량을 거꾸로 계산하기
 */
(function () {
  "use strict";
  var K = window.DemoKit;
  if (!K) return;
  var t = K.t;

  // 시드 고정 난수 (그림이 열 때마다 같은 모양이 되도록)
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
  function expo(r, rate) { return -Math.log(1 - r()) / rate; }
  function line(svg, pts, attrs) {
    var d = pts.map(function (p, i) { return (i ? "L" : "M") + p[0].toFixed(1) + " " + p[1].toFixed(1); }).join(" ");
    var a = { d: d, fill: "none" };
    for (var k in attrs) a[k] = attrs[k];
    return K.svg("path", a, svg);
  }
  function text(svg, x, y, s, attrs) {
    var a = { x: x, y: y, "font-size": 12 };
    for (var k in attrs) a[k] = attrs[k];
    var e = K.svg("text", a, svg);
    e.textContent = s;
    return e;
  }
  function ms(v) { return v >= 1000 ? (v / 1000).toFixed(2) + t("초", " s") : Math.round(v) + "ms"; }

  /* ───────── 1. 사용률과 응답 시간 ───────── */
  K.register("lt-knee", function (root) {
    var MU = 100;                       // 초당 처리 능력 (평균 처리 시간 10ms)
    var lam = 70, paused = K.reduce;
    K.head(root, t("사용률이 1에 가까워지면 응답 시간이 꺾여 오른다", "Response time bends upward as utilization nears 1"),
      t("처리 능력이 초당 100건(평균 10ms)인 서버에 들어오는 요청을 늘려 본다. 곡선은 대기열 모형의 계산값이고, 아래 줄은 같은 조건으로 실제로 돌린 시뮬레이션이다.",
        "Raise the arrival rate on a server that handles 100 requests per second (10 ms on average). The curve is the queueing formula; the line below runs the same setup."));
    var bar = K.el("div", "tca-bar");
    var sl = K.slider({ label: t("들어오는 요청", "Arrivals"), min: 5, max: 98, step: 1, value: lam,
      fmt: function (v) { return v + t("건/초", "/s"); }, onInput: function (v) { lam = v; draw(); } });
    var bPause = K.btn(paused ? t("재생", "Play") : t("일시정지", "Pause"), paused);
    bar.appendChild(sl.el); bar.appendChild(bPause);
    root.appendChild(bar);

    var W = 460, H = 230, L = 46, R = 12, T = 12, B = 34, YMAX = 400;
    var svg = K.svg("svg", { viewBox: "0 0 " + W + " " + H, class: "tca-svg", role: "img",
      "aria-label": t("사용률에 따른 평균 응답 시간과 p99 곡선", "Mean and p99 response time versus utilization") });
    root.appendChild(svg);
    function X(rho) { return L + (W - L - R) * rho; }
    function Y(v) { return T + (H - T - B) * (1 - Math.min(v, YMAX) / YMAX); }
    for (var g = 0; g <= YMAX; g += 100) {
      K.svg("line", { x1: L, x2: W - R, y1: Y(g), y2: Y(g), stroke: "var(--tertiary)", "stroke-width": 1 }, svg);
      text(svg, L - 6, Y(g) + 4, g + "ms", { "text-anchor": "end", class: "muted", "font-size": 11 });
    }
    for (var u = 0; u <= 10; u += 2) text(svg, X(u / 10), H - 14, (u * 10) + "%", { "text-anchor": "middle", class: "muted", "font-size": 11 });
    text(svg, (L + W - R) / 2, H - 1, t("사용률 (들어오는 요청 ÷ 처리 능력)", "Utilization (arrivals ÷ capacity)"), { "text-anchor": "middle", class: "muted", "font-size": 11 });
    var meanPts = [], p99Pts = [];
    for (var i = 0; i <= 98; i++) {
      var rho = i / 100, w = 1000 / (MU * (1 - rho));
      meanPts.push([X(rho), Y(w)]);
      p99Pts.push([X(rho), Y(w * Math.log(100))]);
    }
    line(svg, meanPts, { stroke: "var(--tca-accent)", "stroke-width": 2 });
    line(svg, p99Pts, { stroke: "var(--tca-bad)", "stroke-width": 2, "stroke-dasharray": "5 3" });
    var vline = K.svg("line", { y1: T, y2: H - B, stroke: "var(--secondary)", "stroke-width": 1, "stroke-dasharray": "2 3" }, svg);
    var dotM = K.svg("circle", { r: 5, fill: "var(--tca-accent)" }, svg);
    var dotP = K.svg("circle", { r: 5, fill: "var(--tca-bad)" }, svg);
    var leg = K.el("div", "tca-legend");
    leg.innerHTML = "";
    [[t("평균 응답 시간", "Mean response time"), "var(--tca-accent)"], ["p99", "var(--tca-bad)"]].forEach(function (x) {
      var s = K.el("span"), i2 = K.el("i"); i2.style.background = x[1]; s.appendChild(i2); s.appendChild(document.createTextNode(x[0])); leg.appendChild(s);
    });
    root.appendChild(leg);

    // 실제로 도는 줄
    var qbox = K.el("div", "tca-box");
    qbox.style.marginTop = "10px";
    var qh = K.el("div", "tca-h", "");
    var qdots = K.el("div");
    qdots.style.cssText = "display:flex;flex-wrap:wrap;gap:3px;min-height:16px";
    var qnote = K.el("div", "tca-note", "");
    qbox.appendChild(qh); qbox.appendChild(qdots); qbox.appendChild(qnote);
    root.appendChild(qbox);
    var read = K.el("div", "tca-read");
    read.setAttribute("aria-live", "polite");
    root.appendChild(read);
    root.appendChild(K.el("div", "tca-note", t(
      "M/M/1 모형이다(도착 간격과 처리 시간이 지수 분포, 처리기 하나). 평균 응답 = 처리 시간 ÷ (1 − 사용률), p99 = 평균 × ln100 ≈ 4.6배. 실제 서버는 분포가 다르지만, 1에 가까울수록 급하게 오르는 모양은 같다.",
      "M/M/1 model (exponential gaps and service, one server). Mean = service time ÷ (1 − utilization); p99 = mean × ln 100 ≈ 4.6×. Real servers differ in shape, but the steep rise near 1 is the same.")));

    var rnd = rng(7), simT = 0, nextArr = 0, busyUntil = 0, queue = 0, area = 0, areaT = 0, shown = -1;
    var hist = [];
    function step(dt) {
      if (paused) return;
      var end = simT + dt / 1000 * 0.5;               // 실제의 절반 속도
      while (true) {
        var nextDone = queue > 0 ? busyUntil : Infinity;
        var nxt = Math.min(nextArr, nextDone);
        if (nxt > end) break;
        area += queue * (nxt - simT); simT = nxt;
        if (nxt === nextArr) {
          queue++;
          if (queue === 1) busyUntil = simT + expo(rnd, MU);
          nextArr = simT + expo(rnd, lam);
        } else {
          queue--;
          if (queue > 0) busyUntil = simT + expo(rnd, MU);
        }
      }
      area += queue * (end - simT); simT = end;
      hist.push([simT, area]);
      while (hist.length > 2 && hist[0][0] < simT - 20) hist.shift();
      areaT = hist.length > 1 ? (area - hist[0][1]) / (simT - hist[0][0]) : 0;
      if (queue !== shown) { shown = queue; drawQueue(); }
      qnote.textContent = t("최근 20초 평균 시스템 안 요청 수: ", "In system, 20 s average: ") + areaT.toFixed(1) +
        t(" (식으로는 ", " (formula ") + (lam / (MU - lam)).toFixed(1) + ")";
    }
    function drawQueue() {
      qh.textContent = t("지금 시스템 안의 요청: ", "Requests in the system now: ") + queue + t("건", "");
      qdots.textContent = "";
      var n = Math.min(queue, 60);
      for (var k = 0; k < n; k++) {
        var b = K.el("b");
        b.style.cssText = "width:9px;height:9px;border-radius:50%;background:" + (k === 0 ? "var(--tca-good)" : "var(--secondary)");
        qdots.appendChild(b);
      }
      if (queue > n) qdots.appendChild(K.el("span", "tca-note", "+" + (queue - n)));
    }
    function draw() {
      var rho = lam / MU, w = 1000 / (MU - lam), p99 = w * Math.log(100);
      vline.setAttribute("x1", X(rho)); vline.setAttribute("x2", X(rho));
      dotM.setAttribute("cx", X(rho)); dotM.setAttribute("cy", Y(w));
      dotP.setAttribute("cx", X(rho)); dotP.setAttribute("cy", Y(p99));
      read.textContent = t("사용률 ", "Utilization ") + Math.round(rho * 100) + "% · " + t("평균 응답 ", "mean ") + ms(w) + " · p99 " + ms(p99) +
        " · " + t("처리 시간의 ", "") + (w / 10).toFixed(1) + t("배", "× the service time") +
        " · " + t("동시에 시스템 안 L = λ × W = ", "in system L = λ × W = ") + (lam * w / 1000).toFixed(1) + t("건", "");
      hist = []; area = 0;
    }
    bPause.addEventListener("click", function () { paused = !paused; bPause.textContent = paused ? t("재생", "Play") : t("일시정지", "Pause"); K.press(bPause, paused); });
    draw(); drawQueue();
    K.loop(root, step);
  });

  /* ───────── 2. 램업 ───────── */
  // 유체 근사: 줄 Q 가 (도착 − 처리)로 늘고 줄고, 대기 = Q ÷ 처리 능력. 대기가 시간 초과를 넘는 몫은 오류로 떨어진다.
  function rampSim(target, rampSec, shape) {
    var DT = 0.05, DUR = 40, TIMEOUT = 1.0, CAPMAX = 500, WARM = 8;
    var Q = 0, rows = [], errSum = 0, maxWait = 0;
    var bucket = { a: 0, s: 0, e: 0, w: 0, n: 0 }, tb = 0;
    for (var k = 0; k < DUR / DT; k++) {
      var tt = k * DT;
      var f = rampSec <= 0 ? 1 : shape === "step" ? Math.min(1, (Math.floor(tt / (rampSec / 5)) + 1) / 5) : Math.min(1, tt / rampSec);
      var a = target * f;
      var cap = CAPMAX * (0.3 + 0.7 * Math.min(1, tt / WARM));
      Q += a * DT;
      var served = Math.min(Q, cap * DT);
      Q -= served;
      var drop = 0;
      if (Q / cap > TIMEOUT) { drop = Q - cap * TIMEOUT; Q = cap * TIMEOUT; }
      errSum += drop;
      var wait = Q / cap + 0.01;
      maxWait = Math.max(maxWait, wait);
      bucket.a += a * DT; bucket.s += served; bucket.e += drop; bucket.w = Math.max(bucket.w, wait); bucket.n++;
      if (bucket.n * DT >= 0.5 - 1e-9) {
        rows.push({ t: tb, arr: bucket.a / 0.5, thr: bucket.s / 0.5, err: bucket.e / 0.5, wait: bucket.w, cap: cap });
        tb += 0.5; bucket = { a: 0, s: 0, e: 0, w: 0, n: 0 };
      }
    }
    return { rows: rows, err: errSum, maxWait: maxWait, dur: DUR, timeout: TIMEOUT };
  }

  K.register("lt-ramp", function (root) {
    var target = 400, rampSec = 10, shape = "line", paused = K.reduce, f = K.reduce ? 1 : 0, hold = 0;
    K.head(root, t("예열 중인 서버에 부하를 한꺼번에 넣으면", "Hitting a server that is still warming up"),
      t("서버의 처리 능력이 처음 8초 동안 초당 150건에서 500건으로 오른다고 두었다(캐시·연결·첫 추론 준비, 예시 값). 시간 초과는 1초다. 목표 도착률과 램업 방식을 바꿔 본다.",
        "Capacity rises from 150 to 500 per second over the first 8 s (caches, connections, first inference; example values). Timeout is 1 s. Change the target rate and the ramp."));
    var bar = K.el("div", "tca-bar");
    var sShape = K.seg([{ value: "none", label: t("램업 없음", "No ramp") }, { value: "line", label: t("직선", "Linear") }, { value: "step", label: t("계단 5단", "5 steps") }],
      "line", function (v) { shape = v; rebuild(); }, t("램업 방식", "Ramp shape"));
    var sRamp = K.slider({ label: t("램업", "Ramp"), min: 2, max: 20, step: 1, value: rampSec, fmt: function (v) { return v + t("초", " s"); },
      onInput: function (v) { rampSec = v; rebuild(); } });
    var sTarget = K.slider({ label: t("목표", "Target"), min: 100, max: 650, step: 50, value: target, fmt: function (v) { return v + t("건/초", "/s"); },
      onInput: function (v) { target = v; rebuild(); } });
    var bAgain = K.btn(t("처음부터", "Restart")), bPause = K.btn(paused ? t("재생", "Play") : t("일시정지", "Pause"), paused);
    bar.appendChild(sShape.el); bar.appendChild(sRamp.el); bar.appendChild(sTarget.el); bar.appendChild(bAgain); bar.appendChild(bPause);
    root.appendChild(bar);

    var W = 460, H = 300, L = 44, R = 10;
    var svg = K.svg("svg", { viewBox: "0 0 " + W + " " + H, class: "tca-svg", role: "img",
      "aria-label": t("시간에 따른 도착률·처리 능력·처리량·오류와 응답 시간", "Arrivals, capacity, throughput, errors and response time over time") });
    root.appendChild(svg);
    var top = { y0: 10, y1: 150 }, bot = { y0: 180, y1: 270 };
    var gStatic = K.svg("g", {}, svg), gData = K.svg("g", {}, svg);
    var cur = K.svg("line", { y1: top.y0, y2: bot.y1, stroke: "var(--primary)", "stroke-width": 1.5, opacity: 0.5 }, svg);
    var leg = K.el("div", "tca-legend");
    [[t("도착률", "Arrivals"), "var(--tca-accent)"], [t("처리 능력", "Capacity"), "var(--secondary)"], [t("처리량", "Throughput"), "var(--tca-good)"],
     [t("오류(시간 초과)", "Errors (timeout)"), "var(--tca-bad)"], [t("대기 포함 응답 시간", "Response time incl. waiting"), "var(--tca-warn)"]].forEach(function (x) {
      var s = K.el("span"), i = K.el("i"); i.style.background = x[1]; s.appendChild(i); s.appendChild(document.createTextNode(x[0])); leg.appendChild(s);
    });
    root.appendChild(leg);
    var read = K.el("div", "tca-read");
    read.setAttribute("aria-live", "polite");
    root.appendChild(read);
    root.appendChild(K.el("div", "tca-note", t(
      "줄을 물처럼 다룬 근사다. 대기 = 줄 길이 ÷ 처리 능력이고, 대기가 1초를 넘는 몫은 시간 초과로 떨어진다. 목표를 처리 능력(초당 500건)보다 높이면 램업과 상관없이 오류가 난다 — 램업은 예열 문제를 풀 뿐 용량을 늘리지 않는다.",
      "A fluid approximation: wait = queue ÷ capacity, and anything waiting over 1 s times out. Set the target above capacity (500/s) and errors appear whatever the ramp — ramping fixes warm-up, not capacity.")));

    var sim, X, Yr, Yw, rmax;
    function rebuild() {
      sRamp.input.disabled = shape === "none";
      sim = rampSim(target, shape === "none" ? 0 : rampSec, shape);
      rmax = Math.max(target, 500) * 1.15;
      X = function (s) { return L + (W - L - R) * s / sim.dur; };
      Yr = function (v) { return top.y1 - (top.y1 - top.y0) * Math.min(v, rmax) / rmax; };
      Yw = function (v) { return bot.y1 - (bot.y1 - bot.y0) * Math.min(v, 1.2) / 1.2; };
      gStatic.textContent = "";
      [0, rmax / 2, rmax].forEach(function (v) {
        K.svg("line", { x1: L, x2: W - R, y1: Yr(v), y2: Yr(v), stroke: "var(--tertiary)" }, gStatic);
        text(gStatic, L - 5, Yr(v) + 4, Math.round(v), { "text-anchor": "end", class: "muted", "font-size": 11 });
      });
      text(gStatic, L, top.y0 + 2, t("건/초", "/s"), { class: "muted", "font-size": 11, dy: -2 });
      [0, 0.5, 1].forEach(function (v) {
        K.svg("line", { x1: L, x2: W - R, y1: Yw(v), y2: Yw(v), stroke: v === 1 ? "var(--tca-bad)" : "var(--tertiary)", "stroke-dasharray": v === 1 ? "4 3" : null }, gStatic);
        text(gStatic, L - 5, Yw(v) + 4, v + t("초", "s"), { "text-anchor": "end", class: "muted", "font-size": 11 });
      });
      text(gStatic, W - R, Yw(1) - 4, t("시간 초과 1초", "timeout 1 s"), { "text-anchor": "end", class: "muted", "font-size": 11 });
      for (var s = 0; s <= sim.dur; s += 10) text(gStatic, X(s), H - 12, s + t("초", "s"), { "text-anchor": "middle", class: "muted", "font-size": 11 });
      f = K.reduce ? 1 : 0; hold = 0;
      render();
    }
    function render() {
      var now = f * sim.dur;
      gData.textContent = "";
      var rows = sim.rows.filter(function (r) { return r.t <= now; });
      if (rows.length) {
        rows.forEach(function (r) {
          if (r.err > 0.5) K.svg("rect", { x: X(r.t), width: Math.max(1, X(0.5) - X(0) - 1), y: Yr(r.err), height: top.y1 - Yr(r.err), fill: "var(--tca-bad)", opacity: 0.55 }, gData);
        });
        line(gData, rows.map(function (r) { return [X(r.t), Yr(r.cap)]; }), { stroke: "var(--secondary)", "stroke-width": 1.5, "stroke-dasharray": "4 3" });
        line(gData, rows.map(function (r) { return [X(r.t), Yr(r.arr)]; }), { stroke: "var(--tca-accent)", "stroke-width": 2 });
        line(gData, rows.map(function (r) { return [X(r.t), Yr(r.thr)]; }), { stroke: "var(--tca-good)", "stroke-width": 2 });
        line(gData, rows.map(function (r) { return [X(r.t), Yw(r.wait)]; }), { stroke: "var(--tca-warn)", "stroke-width": 2 });
      }
      cur.setAttribute("x1", X(now)); cur.setAttribute("x2", X(now));
      var errNow = 0, maxW = 0;
      rows.forEach(function (r) { errNow += r.err * 0.5; maxW = Math.max(maxW, r.wait); });
      read.textContent = (f >= 1 ? t("끝 — ", "Done — ") : Math.round(now) + t("초 — ", " s — ")) +
        t("시간 초과로 떨어진 요청 ", "timed-out requests ") + K.fmt(Math.round(errNow)) + t("건 · 가장 긴 응답 ", " · longest response ") + ms(maxW * 1000);
    }
    function step(dt) {
      if (paused) return;
      if (f >= 1) { hold += dt; if (hold > 3000) { f = 0; hold = 0; } }
      else f = Math.min(1, f + dt / 8000);
      render();
    }
    bAgain.addEventListener("click", function () { f = 0; hold = 0; render(); });
    bPause.addEventListener("click", function () { paused = !paused; bPause.textContent = paused ? t("재생", "Play") : t("일시정지", "Pause"); K.press(bPause, paused); });
    rebuild();
    K.loop(root, step);
  });

  /* ───────── 3. 닫힌 생성기와 지연 과소 측정 ───────── */
  // 초당 100건(10ms 간격)을 10초 보낸다. 처리는 건당 5ms. 서버가 4초부터 stall 초 동안 멈춘다.
  function omission(stall, mode) {
    var N = 1000, GAP = 0.01, SVC = 0.005, S0 = 4.0, S1 = 4.0 + stall;
    var done = 0, out = [];
    function startAt(t0) { return (t0 >= S0 && t0 < S1) ? S1 : t0; }
    for (var i = 0; i < N; i++) {
      var intended = i * GAP;
      var send = mode === "closed" ? Math.max(intended, done) : intended;
      var st = startAt(Math.max(send, done));
      var fin = st + SVC;
      done = fin;
      out.push({ intended: intended, lat: (fin - send) * 1000 });
    }
    return out;
  }
  function pct(sorted, p) { var i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1)); return sorted[i]; }
  function summary(samples) {
    var v = samples.map(function (s) { return s.lat; }).sort(function (a, b) { return a - b; });
    return { p50: pct(v, 0.5), p90: pct(v, 0.9), p99: pct(v, 0.99), p999: pct(v, 0.999), max: v[v.length - 1],
      slow: v.filter(function (x) { return x > 100; }).length };
  }

  K.register("lt-omission", function (root) {
    var stall = 1.0, mode = "closed", paused = K.reduce, f = K.reduce ? 1 : 0, hold = 0;
    K.head(root, t("서버가 멈춘 1초를 두 생성기가 다르게 기록한다", "Two generators record the same 1 s stall differently"),
      t("초당 100건을 10초 동안 보낸다. 평소 처리는 5ms인데, 4초 지점에서 서버가 잠시 멈춘다. 닫힌 생성기는 응답을 받은 뒤에야 다음을 보내고, 열린 생성기는 정해진 시각에 보내며 그 시각부터 잰다.",
        "Send 100 requests per second for 10 s. Service is 5 ms, but the server stalls at 4 s. The closed generator sends the next request only after a response; the open one sends on schedule and measures from the scheduled time."));
    var bar = K.el("div", "tca-bar");
    var sMode = K.seg([{ value: "closed", label: t("닫힌 생성기", "Closed") }, { value: "open", label: t("열린 생성기", "Open") }], mode,
      function (v) { mode = v; f = K.reduce ? 1 : 0; hold = 0; draw(); }, t("생성기 방식", "Generator"));
    var sStall = K.slider({ label: t("멈춘 시간", "Stall"), min: 0, max: 2, step: 0.1, value: stall, fmt: function (v) { return v.toFixed(1) + t("초", " s"); },
      onInput: function (v) { stall = v; draw(); } });
    var bPause = K.btn(paused ? t("재생", "Play") : t("일시정지", "Pause"), paused);
    bar.appendChild(sMode.el); bar.appendChild(sStall.el); bar.appendChild(bPause);
    root.appendChild(bar);

    var W = 460, H = 190, L = 50, R = 10, T = 10, B = 30;
    var svg = K.svg("svg", { viewBox: "0 0 " + W + " " + H, class: "tca-svg", role: "img",
      "aria-label": t("요청마다 기록된 응답 시간", "Recorded response time per request") });
    root.appendChild(svg);
    var gAx = K.svg("g", {}, svg), gDots = K.svg("g", {}, svg);
    var cur = K.svg("line", { y1: T, y2: H - B, stroke: "var(--primary)", "stroke-width": 1.5, opacity: 0.45 }, svg);
    var tbl = K.el("div", "tca-two");
    tbl.style.marginTop = "8px";
    var boxC = K.el("div", "tca-box"), boxO = K.el("div", "tca-box");
    tbl.appendChild(boxC); tbl.appendChild(boxO);
    root.appendChild(tbl);
    var read = K.el("div", "tca-read");
    read.setAttribute("aria-live", "polite");
    root.appendChild(read);
    root.appendChild(K.el("div", "tca-note", t(
      "닫힌 생성기는 멈춘 동안 보냈어야 할 요청을 보내지 않으므로, 느린 기록이 한 건만 남는다. 열린 생성기는 그 요청들이 줄을 서서 기다린 시간을 전부 기록한다. 이 차이를 coordinated omission이라 부른다.",
      "The closed generator never sends the requests it should have sent during the stall, so only one slow sample remains. The open generator records the waiting of all of them. This is coordinated omission.")));

    var data, sums, ymax, dots = [];
    function X(s) { return L + (W - L - R) * s / 10; }
    function Y(v) { return T + (H - T - B) * (1 - Math.min(v, ymax) / ymax); }
    function boxFill(box, title, s, on) {
      box.textContent = "";
      box.style.borderColor = on ? "var(--primary)" : "";
      box.appendChild(K.el("div", "tca-h", title));
      [["p50", s.p50], ["p90", s.p90], ["p99", s.p99], ["p99.9", s.p999], [t("가장 느린 것", "max"), s.max]].forEach(function (r) {
        var row = K.el("div", "tca-row");
        row.appendChild(K.el("div", "tca-row-l", r[0]));
        row.appendChild(K.el("div", "tca-row-r", ms(r[1])));
        row.lastChild.style.width = "auto";
        box.appendChild(row);
      });
      box.appendChild(K.el("div", "tca-note", t("100ms 넘게 기록된 요청 ", "samples over 100 ms: ") + s.slow + t("건", "")));
    }
    function draw() {
      data = { closed: omission(stall, "closed"), open: omission(stall, "open") };
      sums = { closed: summary(data.closed), open: summary(data.open) };
      ymax = Math.max(50, stall * 1000 * 1.15 + 20);
      gAx.textContent = "";
      [0, ymax / 2, ymax].forEach(function (v) {
        K.svg("line", { x1: L, x2: W - R, y1: Y(v), y2: Y(v), stroke: "var(--tertiary)" }, gAx);
        text(gAx, L - 5, Y(v) + 4, ms(v), { "text-anchor": "end", class: "muted", "font-size": 11 });
      });
      for (var s = 0; s <= 10; s += 2) text(gAx, X(s), H - 12, s + t("초", "s"), { "text-anchor": "middle", class: "muted", "font-size": 11 });
      text(gAx, W - R, H - 1, t("보내기로 한 시각", "scheduled send time"), { "text-anchor": "end", class: "muted", "font-size": 11 });
      gDots.textContent = "";
      dots = data[mode].map(function (d) {
        return K.svg("circle", { cx: X(d.intended), cy: Y(d.lat), r: d.lat > 100 ? 2.6 : 1.6,
          fill: d.lat > 100 ? "var(--tca-bad)" : "var(--tca-accent)", opacity: 0.85 }, gDots);
      });
      boxFill(boxC, t("닫힌 생성기의 기록", "Closed generator"), sums.closed, mode === "closed");
      boxFill(boxO, t("열린 생성기의 기록", "Open generator"), sums.open, mode === "open");
      read.textContent = stall > 0
        ? t("같은 서버, 같은 멈춤인데 p99가 ", "Same server, same stall: p99 is ") + ms(sums.closed.p99) + t(" 대 ", " vs ") + ms(sums.open.p99) + t("로 갈린다.", ".")
        : t("멈춤이 없으면 두 생성기의 기록이 같다.", "Without a stall, both record the same.");
      render();
    }
    function render() {
      var now = f * 10;
      for (var i = 0; i < dots.length; i++) dots[i].setAttribute("visibility", data[mode][i].intended <= now ? "visible" : "hidden");
      cur.setAttribute("x1", X(now)); cur.setAttribute("x2", X(now));
    }
    function step(dt) {
      if (paused) return;
      if (f >= 1) { hold += dt; if (hold > 3000) { f = 0; hold = 0; } }
      else f = Math.min(1, f + dt / 6000);
      render();
    }
    bPause.addEventListener("click", function () { paused = !paused; bPause.textContent = paused ? t("재생", "Play") : t("일시정지", "Pause"); K.press(bPause, paused); });
    draw();
    K.loop(root, step);
  });

  /* ───────── 4. 목표 TPS 계산 ───────── */
  K.register("lt-target", function (root) {
    var st = { dauV: 50, perUser: 20, peak: 5, fan: 1, util: 70, latMs: 200 };
    function dau(v) { return Math.round(Math.pow(10, 3 + 4 * v / 100)); }
    K.head(root, t("사용자 수에서 목표 TPS를 거꾸로 계산하기", "Working back from users to a target TPS"),
      t("하루 사용자 수와 사용자당 요청 수에서 평균을 구하고, 몰리는 시간대 배수와 내부 호출 배수를 곱한 뒤, 목표 사용률로 나눠 준비할 처리 용량을 정한다.",
        "Average from daily users and requests per user, multiply by the peak factor and the internal fan-out, then divide by the target utilization to get the capacity to prepare."));
    var grid = K.el("div", "tca-bar");
    var sliders = [
      K.slider({ label: t("하루 사용자", "Daily users"), min: 0, max: 100, step: 1, value: st.dauV, fmt: function (v) { return K.fmt(dau(v)) + t("명", ""); }, onInput: function (v) { st.dauV = v; draw(); } }),
      K.slider({ label: t("사용자당 하루 요청", "Requests per user"), min: 1, max: 200, step: 1, value: st.perUser, fmt: function (v) { return v + t("건", ""); }, onInput: function (v) { st.perUser = v; draw(); } }),
      K.slider({ label: t("피크 배수", "Peak factor"), min: 1, max: 20, step: 1, value: st.peak, fmt: function (v) { return "×" + v; }, onInput: function (v) { st.peak = v; draw(); } }),
      K.slider({ label: t("내부 호출 배수", "Fan-out"), min: 1, max: 10, step: 1, value: st.fan, fmt: function (v) { return "×" + v; }, onInput: function (v) { st.fan = v; draw(); } }),
      K.slider({ label: t("목표 사용률", "Target utilization"), min: 50, max: 90, step: 5, value: st.util, fmt: function (v) { return v + "%"; }, onInput: function (v) { st.util = v; draw(); } }),
      K.slider({ label: t("평균 응답 시간", "Mean latency"), min: 10, max: 2000, step: 10, value: st.latMs, fmt: function (v) { return v + "ms"; }, onInput: function (v) { st.latMs = v; draw(); } })
    ];
    sliders.forEach(function (s) { grid.appendChild(s.el); });
    root.appendChild(grid);

    var rows = K.el("div", "tca-rows");
    rows.style.setProperty("--tca-lw", "128px");
    rows.style.setProperty("--tca-rw", "92px");
    function row(label, color) {
      var r = K.el("div", "tca-row"), l = K.el("div", "tca-row-l", label), tr = K.el("div", "tca-track"), fl = K.el("div", "tca-fill"), v = K.el("div", "tca-row-r");
      fl.style.background = color; tr.appendChild(fl); r.appendChild(l); r.appendChild(tr); r.appendChild(v); rows.appendChild(r);
      return { f: fl, v: v };
    }
    var rAvg = row(t("평균 TPS", "Average TPS"), "var(--secondary)");
    var rPeak = row(t("피크 TPS", "Peak TPS"), "var(--tca-accent)");
    var rInt = row(t("내부 호출 피크", "Internal peak"), "var(--tca-warn)");
    var rCap = row(t("준비할 처리 용량", "Capacity to prepare"), "var(--tca-good)");
    root.appendChild(rows);

    var band = K.el("div", "tca-box");
    band.style.marginTop = "10px";
    band.appendChild(K.el("div", "tca-h", t("흔히 도는 규모별 대략치와 비교 (출처 있는 표준값은 아니다)", "Against the commonly quoted rough ranges (not a sourced standard)")));
    var bandRows = K.el("div", "tca-rows");
    bandRows.style.setProperty("--tca-lw", "128px");
    bandRows.style.setProperty("--tca-rw", "92px");
    var BANDS = [[t("스타트업", "Startup"), 10, 100], [t("중소기업", "Small company"), 100, 500], [t("중견기업", "Mid-size"), 500, 2000],
      [t("대기업", "Large"), 2000, 10000], [t("글로벌", "Global"), 50000, 500000]];
    var bandEls = BANDS.map(function (b) {
      var r = K.el("div", "tca-row"), l = K.el("div", "tca-row-l", b[0]), tr = K.el("div", "tca-track"), fl = K.el("div", "tca-fill"), v = K.el("div", "tca-row-r", K.fmt(b[1]) + "~");
      fl.style.background = "var(--tertiary)"; tr.appendChild(fl); r.appendChild(l); r.appendChild(tr); r.appendChild(v); bandRows.appendChild(r);
      var mark = K.el("div"); mark.style.cssText = "position:absolute;top:0;bottom:0;width:2px;background:var(--tca-good)"; tr.appendChild(mark);
      return { f: fl, mark: mark, lo: b[1], hi: b[2] };
    });
    band.appendChild(bandRows);
    root.appendChild(band);
    var read = K.el("div", "tca-read");
    read.setAttribute("aria-live", "polite");
    root.appendChild(read);
    root.appendChild(K.el("div", "tca-note", t(
      "막대는 로그 눈금(1~100만 TPS)이다. 초록 세로선이 준비할 처리 용량이다. 동시에 처리 중인 요청 수는 리틀의 법칙으로 피크 TPS × 평균 응답 시간이다.",
      "Bars use a log scale (1 to 1M TPS). The green line marks the capacity to prepare. In-flight requests follow Little's law: peak TPS × mean latency.")));

    function lw(v) { return Math.max(0, Math.min(1, Math.log10(Math.max(v, 1)) / 6)) * 100 + "%"; }
    function nf(v) { return v >= 100 ? K.fmt(Math.round(v)) : v.toFixed(v >= 10 ? 1 : 2); }
    function draw() {
      var users = dau(st.dauV), perDay = users * st.perUser, avg = perDay / 86400, peak = avg * st.peak, internal = peak * st.fan, cap = internal / (st.util / 100);
      [[rAvg, avg], [rPeak, peak], [rInt, internal], [rCap, cap]].forEach(function (x) { x[0].f.style.width = lw(x[1]); x[0].v.textContent = nf(x[1]); });
      bandEls.forEach(function (b) {
        b.f.style.left = lw(b.lo); b.f.style.width = "calc(" + lw(b.hi) + " - " + lw(b.lo) + ")";
        b.mark.style.left = lw(cap);
      });
      read.textContent = t("하루 요청 ", "Requests per day ") + K.fmt(perDay) + t("건 · 피크 때 동시에 처리 중 ", " · in flight at peak ") +
        nf(peak * st.latMs / 1000) + t("건 (피크 TPS × ", " (peak TPS × ") + st.latMs + "ms)";
    }
    draw();
  });
})();
